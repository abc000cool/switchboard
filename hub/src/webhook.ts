// Room-event webhook (--webhook <url>): small factual texts POSTed fire-and-forget on
// a fixed set of room events. The tee below is how it observes them — it wraps the
// Store's event sink, so the webhook sees exactly the persisted event stream and
// nothing volatile. A dead webhook never touches the hub: short timeout, no retry
// queue, one log line on first failure, counters on /healthz.
//
// Never in a payload: keys, tokens, prompt text, transcript text. Titles, ids, paths
// and outcomes only — the same discipline /healthz applies.

import type { EventSink } from './wal.ts'
import type { WalEntry } from './types.ts'

export type WebhookCounters = { configured: boolean; delivered: number; failed: number }

export type Webhook = {
  /** Called with every persisted event; filters internally, never throws. */
  consider(entry: WalEntry): void
  counters(): WebhookCounters
}

/** A delivery gets this long, total. Longer would let a slow endpoint pile up sockets. */
const WEBHOOK_TIMEOUT_MS = 3_000

/**
 * Discord ingests {content}; everything else gets the Slack-compatible {text}. Matched
 * on label boundaries, not a bare endsWith — 'notdiscord.com' is somebody else's host
 * and gets the default shape.
 */
export function isDiscordHost(hostname: string): boolean {
  for (const root of ['discord.com', 'discordapp.com']) {
    if (hostname === root || hostname.endsWith(`.${root}`)) return true
  }
  return false
}

const rec = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {}
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

/**
 * The event catalog: which persisted events become a text, and what that text says.
 * Everything else — prompt.queue and session.prompt above all, whose payloads carry an
 * operator's or agent's words — returns null and never leaves the process. Exported so
 * the filter is testable without a socket.
 */
export function webhookText(entry: WalEntry): string | null {
  const p = rec(entry.payload)
  switch (entry.kind) {
    case 'task.update': {
      if (rec(p.patch).status !== 'done') return null
      return `Task ${str(p.taskId) ?? '(unknown)'} is done.`
    }
    case 'sync.record': {
      const ev = rec(p.event)
      if (ev.kind !== 'merge') return null
      const files = Array.isArray(ev.files) ? ev.files.length : 0
      const taskId = str(ev.taskId)
      const sha = str(ev.sha)
      return (
        `Merge landed on the live branch (gate ${str(ev.buildResult) ?? 'unknown'}): ` +
        `${files} file${files === 1 ? '' : 's'}${taskId ? ` for ${taskId}` : ''}${sha ? ` at ${sha.slice(0, 8)}` : ''}.`
      )
    }
    case 'build.status':
      // 'failing' from the GATE is the only build.status worth a ping: green/unknown
      // ride the merge text, and a session's local `npm test` exit code (source
      // 'session', hooks.ts Bash inference) is that clone's business, not the room's.
      return p.status === 'failing' && p.source === 'gate'
        ? 'Build gate red: the candidate merge is held and the live branch is unchanged.'
        : null
    case 'denial.record':
      return `Edit denied: ${str(rec(p.record).path) ?? '(unknown path)'} is held by another session.`
    case 'notice.queue':
    case 'notice.replace': {
      // A revised proposal dedups into 'notice.replace' (notices.ts) — same fact,
      // different event kind; both carry the notice in the payload.
      const notice = rec(p.notice)
      if (notice.kind !== 'contract_proposed') return null
      const name = str(notice.contractName)
      return `Contract proposed${name ? `: ${name}` : ''}.`
    }
    case 'activity.add': {
      // Reaper landings carry the structured tag (types.ts ActivityEntry.tag) — never a
      // text match: the reap sentence is quotable inside OTHER activity lines (a prompt
      // excerpt, a task title), and a substring test over text would let those lines —
      // prompt words included — ride an outbound POST. The tag is set by reap.ts alone.
      const entry = rec(p.entry)
      if (entry.tag !== 'reap.landed') return null
      return (str(entry.text) ?? '').slice(0, 400) || null
    }
    default:
      return null
  }
}

export function createWebhook(url: string | undefined): Webhook {
  if (url === undefined) {
    // The toggle: no URL, no subsystem — an inert passthrough, not a paused one.
    return {
      consider: () => {},
      counters: () => ({ configured: false, delivered: 0, failed: 0 }),
    }
  }
  const target = new URL(url) // config.ts normalized this; a throw here is a config bug
  const discord = isDiscordHost(target.hostname)
  let delivered = 0
  let failed = 0
  let loggedFirstFailure = false
  const recordFailure = (reason: string): void => {
    failed += 1
    if (loggedFirstFailure) return
    loggedFirstFailure = true
    // Once per process: a dead endpoint at 5s per event would otherwise own the log.
    console.error(
      `[hub] webhook: delivery to ${target.hostname} failed (${reason}); further failures are counted on /healthz, not logged`,
    )
  }
  const post = (text: string): void => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS)
    // A pending delivery must never hold the process open past shutdown.
    timer.unref()
    void fetch(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(discord ? { content: text } : { text }),
      signal: controller.signal,
    })
      .then((res) => {
        // The response body is noise, but an unread body is a held socket.
        void res.body?.cancel().catch(() => {})
        if (res.ok) delivered += 1
        else recordFailure(`HTTP ${res.status}`)
      })
      .catch((err: unknown) => {
        recordFailure(err instanceof Error ? err.message : String(err))
      })
      .finally(() => clearTimeout(timer))
  }
  return {
    consider: (entry) => {
      // Never throws: a malformed payload is somebody's bug, not the append path's.
      let text: string | null = null
      try {
        text = webhookText(entry)
      } catch {
        return
      }
      if (text !== null) post(text)
    },
    counters: () => ({ configured: true, delivered, failed }),
  }
}

/** The Store's sink, with the webhook listening in. Primary append always runs first. */
export function teeSink(primary: EventSink, webhook: Webhook): EventSink {
  return {
    append(entry: WalEntry): void {
      primary.append(entry)
      try {
        webhook.consider(entry)
      } catch {
        // advisory surface; a webhook bug must never reach the append path
      }
    },
  }
}
