// Never-throw hub HTTP wrapper (runner/src/index.ts idiom). Any failure —
// timeout, refused connection, non-2xx, bad JSON — returns null; hooks fail open.
//
// Every /v1/hooks/* request carries the clone token as `Authorization: Bearer`
// (docs/AUTH.md). A 401 is not special here: it comes back as a status like any
// other, and the caller treats it exactly as it treats an unreachable hub.

import http from 'node:http'

import { PROTOCOL_VERSION } from './wire.ts'

// 2500ms is the product deadline: a hook sits on the agent's critical path, so a
// slow hub must degrade to the offline tiers, not stall the turn. The env knob
// exists for environments where the *machine* is the slow part — CI runners under
// load blow a 2.5s budget on a localhost roundtrip and turn fail-open into test
// flakes. It widens the deadline; the fail-open contract is unchanged.
const envHubTimeout = Number(process.env.SWITCHBOARD_HUB_TIMEOUT_MS ?? '')
export const HUB_TIMEOUT_MS = Number.isFinite(envHubTimeout) && envHubTimeout > 0 ? envHubTimeout : 2500

/**
 * The hub's answer to a legacy `machineToken` presented as a bearer credential:
 * it accepts it once and hands back the clone token that replaces it
 * (docs/AUTH.md "Compatibility"). A response header carries it because the two
 * wire dialects on /v1/hooks/* have different body shapes — the platform's
 * hookSpecificOutput for pre-tool-use, our HookResponse elsewhere — and one
 * mechanism has to work for both, including the daemon's heartbeat.
 * `cloneTokenFrom` below also accepts the same two fields in a JSON body, so a
 * hub that chooses the body instead is understood without a CLI change.
 */
export const CLONE_TOKEN_HEADER = 'X-Switchboard-Clone-Token'
export const CLONE_ID_HEADER = 'X-Switchboard-Clone-Id'

export type HubHttpReply<T> = {
  status: number
  body: T | null
  /** Present only when the hub upgraded the presented credential. */
  cloneToken?: string
  cloneId?: string
}

function headers(token?: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'X-Switchboard-Version': String(PROTOCOL_VERSION),
    ...(token !== undefined && token.length > 0 ? { Authorization: `Bearer ${token}` } : {}),
  }
}

/** Node lowercases incoming header names; a repeated header arrives as an array. */
function headerValue(headers: http.IncomingHttpHeaders, name: string): string | null {
  const raw = headers[name.toLowerCase()]
  const value = Array.isArray(raw) ? raw[0] : raw
  return typeof value === 'string' && value.length > 0 ? value : null
}

function upgradeHeaders(headers: http.IncomingHttpHeaders): { cloneToken?: string; cloneId?: string } {
  const token = headerValue(headers, CLONE_TOKEN_HEADER)
  if (token === null) return {}
  const id = headerValue(headers, CLONE_ID_HEADER)
  return { cloneToken: token, ...(id !== null ? { cloneId: id } : {}) }
}

type RawReply = { status: number; headers: http.IncomingHttpHeaders; text: string }

/**
 * One POST over `node:http`, resolving null for every transport failure.
 *
 * Deliberately not `fetch`: a hook is a cold process that makes exactly one request
 * and exits, and the first `fetch` in a fresh Node bootstraps undici before any bytes
 * move — measured at ~14ms here against ~2ms for this path, while the hub's own
 * decision costs well under a millisecond. Every hook an agent triggers paid that
 * bootstrap, twice per gated edit, to talk to a server on loopback.
 *
 * `https` is loaded only when a hub is actually addressed over it, so the common
 * LAN case does not pay for TLS module init either.
 */
async function postOnce(
  url: URL,
  payload: string,
  headerBag: Record<string, string>,
  timeoutMs: number,
): Promise<RawReply | null> {
  const isTls = url.protocol === 'https:'
  const agent = isTls ? ((await import('node:https')).default as unknown as typeof http) : http
  return await new Promise<RawReply | null>((resolve) => {
    let settled = false
    const done = (value: RawReply | null): void => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const req = agent.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port === '' ? (isTls ? 443 : 80) : Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: { ...headerBag, 'Content-Length': String(Buffer.byteLength(payload)) },
      },
      (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => (text += chunk))
        res.on('end', () => done({ status: res.statusCode ?? 0, headers: res.headers, text }))
        res.on('error', () => done(null))
      },
    )
    // A hub that accepts the connection and then goes quiet must not hold the hook open
    // past its platform timeout, so the deadline covers the whole exchange rather than
    // only the connect. `destroy()` is not guaranteed to raise 'error', so the timeout
    // settles the promise itself: the worst failure this file can have is not slowness
    // but a hook that never returns, and every tool call would pay it.
    req.setTimeout(timeoutMs, () => {
      req.destroy()
      done(null)
    })
    req.on('error', () => done(null))
    req.end(payload)
  })
}

/**
 * POST that surfaces the HTTP status and any JSON body even on non-2xx — the CLI
 * commands use it to print the hub's own 4xx `detail`, and the hooks use it to
 * tell a 401 (this clone is not enrolled) from a dead hub. Collapsing every
 * non-2xx to null — which the CLI did until the clone token existed — makes a
 * refused credential indistinguishable from a hub that is simply down.
 * Returns null only when the hub is unreachable (network error, timeout).
 */
export async function hubPostRaw<T>(
  hubUrl: string,
  pathName: string,
  body: unknown,
  timeoutMs = HUB_TIMEOUT_MS,
  token?: string,
): Promise<HubHttpReply<T> | null> {
  try {
    const url = new URL(`${hubUrl.replace(/\/$/, '')}${pathName}`)
    const reply = await postOnce(url, JSON.stringify(body), headers(token), timeoutMs)
    if (reply === null) return null
    let parsed: T | null = null
    try {
      parsed = JSON.parse(reply.text) as T
    } catch {
      parsed = null
    }
    return { status: reply.status, body: parsed, ...upgradeHeaders(reply.headers) }
  } catch {
    return null
  }
}

export async function hubGet<T>(hubUrl: string, pathName: string, timeoutMs = HUB_TIMEOUT_MS): Promise<T | null> {
  try {
    const res = await fetch(`${hubUrl.replace(/\/$/, '')}${pathName}`, {
      method: 'GET',
      headers: { 'X-Switchboard-Version': String(PROTOCOL_VERSION) },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return null
    return (await res.json()) as T
  } catch {
    return null
  }
}
