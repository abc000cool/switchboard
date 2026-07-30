// MCP tool surface (spec §23; ARCHITECTURE §§3b, 4): the 12 hub_* tools over
// Streamable HTTP, mounted by the http server at ALL /v1/mcp. Stateless mode —
// a fresh McpServer + transport per request, so no session bookkeeping beyond
// the hub's own. Identity: ?t= machine token → clone → its active session; a
// request that cannot be bound to a session gets a JSON-RPC error, never a tool.
// Hooks are the budget-capped push channel; these tools are the unlimited pull
// channel (§17 rule 4) plus the action surface.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { Contract, HubState, Session } from './types.ts'
import type { Store } from './state.ts'
import { sessionForClone } from './sessions.ts'
import { isHeld, ownLease, releaseLease } from './leases.ts'
import { pendingFor } from './notices.ts'
import { sessionsOnContract, sessionsTouchingPaths, toDashboard, toRoom, toSession } from './routing.ts'
import { findingRelay, helpWanted, noteRelay, sequencingFreed } from './messages.ts'
import { emitSequencingNotices } from './sync/engine.ts'
import { claimTask } from './tasks.ts'
import { proposeContract, respondContract } from './contracts/lifecycle.ts'
import {
  claimRefusedBySync,
  contractFacts,
  contractNotFound,
  findingQueuedLine,
  helpRoutedToRoom,
  helpRoutedToSession,
  leaseReleased,
  leaseRetained,
  noHeldLease,
  resyncPullQueued,
  syncErrorLine,
  syncGreenLine,
  syncNoopLine,
  syncRedLine,
  noLiveSessionForToken,
  noTokenPresented,
  noteQueuedLine,
  noUndeliveredNotices,
  releasedActivity,
  sequencingQueuedLine,
  sessionNotRegistered,
  taskClaimedLine,
  unknownMachineToken,
} from './mcp-strings.ts'

export type McpDeps = {
  store: Store
  newId: () => string
  now: () => number
  performSync: (args: { sessionId: string; taskId: string | null; trigger: string }) => Promise<{ result: string }>
  performRevert: (args: { taskId: string; invoker: string; reason: string }) => Promise<{ result: string }>
  resyncSummary: (sessionId: string) => Promise<string>
  boardSnapshot: () => unknown
  /** Contract drift check on lease grants made through MCP (claim pre-leasing, §12). */
  onLeaseActivity?: (args: { lease: import('./types.ts').ScopeLease; now: number }) => void
}

type TextResult = {
  content: { type: 'text'; text: string }[]
  structuredContent?: Record<string, unknown>
  isError?: boolean
}

function ok(text: string, structured: Record<string, unknown>): TextResult {
  return { content: [{ type: 'text', text }], structuredContent: structured }
}

/** isError results skip output-schema validation; used only for identity loss mid-request. */
function fail(text: string): TextResult {
  return { content: [{ type: 'text', text }], isError: true }
}

function liveSessionIdsExcept(state: HubState, excludeId: string): string[] {
  return Object.values(state.sessions)
    .filter((s) => s.status !== 'gone' && s.id !== excludeId)
    .map((s) => s.id)
}

function contractByName(state: HubState, name: string): Contract | null {
  for (const c of Object.values(state.contracts)) if (c.name === name) return c
  return null
}

/** Area owner per the context pack (§26): a profile whose `owns` entries prefix-match the paths or name the task area. */
function areaOwnerHumanId(state: HubState, paths: string[], area: string | undefined, excludeHumanId: string): string | null {
  for (const profile of Object.values(state.profiles)) {
    if (profile.humanId === excludeHumanId) continue
    const matches = profile.owns.some((own) => {
      if (area && own === area) return true
      return paths.some((p) => p === own || p.startsWith(own.endsWith('/') ? own : `${own}/`))
    })
    if (matches) return profile.humanId
  }
  return null
}

function mostRecentLiveSessionOf(state: HubState, humanId: string, excludeSessionId: string): Session | null {
  let best: Session | null = null
  for (const s of Object.values(state.sessions)) {
    if (s.humanId !== humanId || s.status === 'gone' || s.id === excludeSessionId) continue
    if (!best || s.lastSeen > best.lastSeen) best = s
  }
  return best
}

function buildServer(deps: McpDeps, sessionId: string): McpServer {
  const server = new McpServer({ name: 'switchboard-hub', version: '2.0.0' })

  const session = (): Session | null => deps.store.state.sessions[sessionId] ?? null

  server.registerTool(
    'hub_get_notices',
    {
      title: 'Undelivered notices',
      description:
        'Returns every undelivered notice queued for this session, in full, and marks them delivered. The push channel is budget-capped; this channel is not.',
      inputSchema: {},
      outputSchema: {
        count: z.number(),
        notices: z.array(
          z.object({ kind: z.string(), severity: z.string(), message: z.string(), at: z.number() }),
        ),
      },
      annotations: { readOnlyHint: true },
    },
    async () => {
      const now = deps.now()
      if (!session()) return fail(sessionNotRegistered(sessionId))
      const pending = pendingFor(deps.store.state, sessionId).sort((a, b) => a.at - b.at)
      if (pending.length === 0) return ok(noUndeliveredNotices(), { count: 0, notices: [] })
      deps.store.mutate('notice.delivered', { ids: pending.map((n) => n.id) }, now)
      return ok(
        pending.map((n) => n.message).join('\n'),
        {
          count: pending.length,
          notices: pending.map((n) => ({ kind: n.kind, severity: n.severity, message: n.message, at: n.at })),
        },
      )
    },
  )

  server.registerTool(
    'hub_get_board',
    {
      title: 'Board snapshot',
      description:
        'Returns the current board: open tasks, active sessions with human, machine, intent and status, held scopes, sync state, and build status.',
      inputSchema: {},
      outputSchema: z.object({}).passthrough(),
      annotations: { readOnlyHint: true },
    },
    async () => {
      if (!session()) return fail(sessionNotRegistered(sessionId))
      const snapshot = deps.boardSnapshot() as Record<string, unknown>
      return ok(JSON.stringify(snapshot, null, 2), snapshot)
    },
  )

  server.registerTool(
    'hub_get_contract',
    {
      title: 'Contract detail',
      description: 'Returns a registered contract: shape, lifecycle state, version, definer, and consumers.',
      inputSchema: { name: z.string() },
      outputSchema: {
        found: z.boolean(),
        name: z.string(),
        kind: z.string().optional(),
        lifecycle: z.string().optional(),
        version: z.number().optional(),
        shape: z.string().optional(),
        definedIn: z.string().optional(),
        definer: z.string().optional(),
        consumers: z.array(z.string()).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ name }) => {
      if (!session()) return fail(sessionNotRegistered(sessionId))
      const state = deps.store.state
      const contract = contractByName(state, name)
      if (!contract) return ok(contractNotFound(name), { found: false, name })
      const definerSession = contract.lastChangedBy ? state.sessions[contract.lastChangedBy] : undefined
      const definer = definerSession ? `${definerSession.humanName}'s session` : (contract.lastChangedBy ?? undefined)
      return ok(contractFacts(contract, definer ?? null), {
        found: true,
        name: contract.name,
        kind: contract.kind,
        lifecycle: contract.lifecycle,
        version: contract.version,
        ...(contract.proposedShape !== undefined ? { shape: contract.proposedShape } : {}),
        definedIn: contract.definedIn,
        ...(definer !== undefined ? { definer } : {}),
        consumers: [...contract.consumedBy],
      })
    },
  )

  server.registerTool(
    'hub_claim_task',
    {
      title: 'Claim a task',
      description:
        'Claims an open task for this session. Suggested paths are pre-leased; any stored handoff packet from completed dependencies is included.',
      inputSchema: { taskId: z.string() },
      outputSchema: {
        claimed: z.boolean(),
        detail: z.string().optional(),
        taskId: z.string().optional(),
        title: z.string().optional(),
        suggestedPaths: z.array(z.string()).optional(),
        handoffPacket: z.string().optional(),
      },
    },
    async ({ taskId }) => {
      const now = deps.now()
      const sess = session()
      if (!sess) return fail(sessionNotRegistered(sessionId))

      // Claiming a new task IS a task boundary (spec §5 step 1): a previous task
      // still in progress syncs first, so its micro-commits land under its own id
      // and its lease never has the next task's paths glued onto it.
      const prevTaskId = ownLease(deps.store.state, sessionId, now)?.taskId ?? sess.currentTaskId
      const prevTask = prevTaskId ? deps.store.state.tasks[prevTaskId] : undefined
      if (
        prevTaskId &&
        prevTaskId !== taskId &&
        prevTask?.status === 'in_progress' &&
        prevTask.claimedBy === sessionId
      ) {
        const sync = await deps.performSync({ sessionId, taskId: prevTaskId, trigger: 'claim_next' })
        if (sync.result === 'noop') {
          // Nothing new to merge (investigation work): close the boundary here,
          // mirroring the release-with-taskDone noop branch.
          const prevLease = ownLease(deps.store.state, sessionId, now)
          if (prevLease) {
            const { deferredEdits } = releaseLease(deps.store, prevLease.id, now)
            emitSequencingNotices(
              deps.store,
              deps.newId,
              sess,
              deps.store.state.tasks[prevTaskId] ?? null,
              deferredEdits,
              now,
            )
            deps.store.mutate(
              'activity.add',
              { entry: { at: now, text: releasedActivity(sess.humanName, prevLease.paths), sessionId, severity: 'info' } },
              now,
            )
          }
          deps.store.mutate('task.update', { taskId: prevTaskId, patch: { status: 'done' } }, now)
          deps.store.mutate('session.task', { sessionId, taskId: null }, now)
        } else if (sync.result !== 'green') {
          // Red or error: everything stays held with this session (§6).
          const line =
            sync.result === 'red'
              ? syncRedLine()
              : syncErrorLine((sync as { reason?: string }).reason ?? sync.result)
          const detail = claimRefusedBySync(taskId, prevTaskId, line)
          return ok(detail, { claimed: false, detail })
        }
        // Green: the engine flipped the previous task done, released its lease,
        // and drained its deferred edits — the boundary is closed.
      }

      const result = claimTask(deps.store, sessionId, taskId, now, deps.newId)
      if (!result.ok) return ok(result.detail, { claimed: false, detail: result.detail })
      if (result.preLeasedPaths.length > 0) {
        // Pre-leasing is a lease grant: contract drift fires here too (§12).
        const lease = ownLease(deps.store.state, sessionId, now)
        if (lease) deps.onLeaseActivity?.({ lease, now })
      }
      const parts = [taskClaimedLine(result.task, result.preLeasedPaths)]
      if (result.handoffPacket) parts.push(result.handoffPacket)
      return ok(parts.join('\n'), {
        claimed: true,
        taskId: result.task.id,
        title: result.task.title,
        suggestedPaths: result.preLeasedPaths,
        ...(result.handoffPacket !== undefined ? { handoffPacket: result.handoffPacket } : {}),
      })
    },
  )

  server.registerTool(
    'hub_release_scope',
    {
      title: 'Release held scope',
      description:
        "Releases this session's lease; edits deferred behind it receive sequencing notices. With taskDone, the task summary is recorded and a task-boundary sync runs; the build-gate outcome is reported.",
      inputSchema: { taskDone: z.boolean().optional(), summary: z.string().optional() },
      outputSchema: {
        released: z.boolean(),
        freedPaths: z.array(z.string()),
        sequencingNoticesQueued: z.number(),
        syncResult: z.string().optional(),
      },
    },
    async ({ taskDone, summary }) => {
      const now = deps.now()
      const sess = session()
      if (!sess) return fail(sessionNotRegistered(sessionId))
      const state = deps.store.state
      const lease = ownLease(state, sessionId, now)
      const freedPaths = lease ? [...lease.paths] : []
      const leaseTask = lease?.taskId ? (state.tasks[lease.taskId] ?? null) : null
      const taskId = lease?.taskId ?? sess.currentTaskId ?? null

      let sequencingNoticesQueued = 0
      const releaseHere = () => {
        if (!lease) return
        const { deferredEdits } = releaseLease(deps.store, lease.id, now)
        const byRecipient = new Map<string, string[]>()
        for (const edit of deferredEdits) {
          if (edit.sessionId === sessionId) continue
          const paths = byRecipient.get(edit.sessionId) ?? []
          if (!paths.includes(edit.path)) paths.push(edit.path)
          byRecipient.set(edit.sessionId, paths)
        }
        for (const [recipient, paths] of byRecipient) {
          toSession(
            deps.store,
            recipient,
            {
              id: deps.newId(),
              kind: 'sequencing',
              severity: 'info',
              message: sequencingFreed({
                path: paths.join(', '),
                releasedBy: sess,
                task: leaseTask,
                handoffPacket: leaseTask?.handoffPacket,
              }),
              relatedSessionId: sessionId,
              relatedPaths: paths,
              at: now,
            },
            now,
          )
          sequencingNoticesQueued += 1
        }
        deps.store.mutate(
          'activity.add',
          { entry: { at: now, text: releasedActivity(sess.humanName, freedPaths), sessionId, severity: 'info' } },
          now,
        )
      }

      const parts: string[] = []
      let syncResult: string | undefined
      let released = false

      if (taskDone) {
        // Spec §6: the gate decides first. Red holds the merge AND retains the lease —
        // releasing before the verdict made the buildGateRed notice factually false.
        if (taskId && summary) deps.store.mutate('task.update', { taskId, patch: { summary } }, now)
        const sync = await deps.performSync({ sessionId, taskId, trigger: 'task_done' })
        syncResult = sync.result
        if (sync.result === 'green') {
          // The sync engine released the lease and drained deferred edits itself.
          released = true
          parts.push(
            leaseReleased(freedPaths, sess.humanName),
            syncGreenLine(deps.store.state.repo.liveBranch, (sync as { sha?: string }).sha),
          )
        } else if (sync.result === 'noop') {
          // Task done with nothing new to merge (e.g. investigation work): release here.
          releaseHere()
          released = !!lease
          if (taskId) {
            deps.store.mutate('task.update', { taskId, patch: { status: 'done' } }, now)
            deps.store.mutate('session.task', { sessionId, taskId: null }, now)
          }
          parts.push(lease ? leaseReleased(freedPaths, sess.humanName) : noHeldLease(), syncNoopLine())
        } else if (sync.result === 'red') {
          parts.push(syncRedLine(), leaseRetained(freedPaths))
        } else {
          // Surface the engine's factual reason (e.g. the behind-origin facts when a
          // bg push has not landed) — the result token alone hides the remedy.
          parts.push(syncErrorLine((sync as { reason?: string }).reason ?? sync.result), leaseRetained(freedPaths))
        }
      } else if (lease) {
        releaseHere()
        released = true
        parts.push(leaseReleased(freedPaths, sess.humanName))
      } else {
        parts.push(noHeldLease())
      }

      if (sequencingNoticesQueued > 0) parts.push(sequencingQueuedLine(sequencingNoticesQueued))
      return ok(parts.join('\n'), {
        released,
        freedPaths,
        sequencingNoticesQueued,
        ...(syncResult !== undefined ? { syncResult } : {}),
      })
    },
  )

  server.registerTool(
    'hub_send_note',
    {
      title: 'Send a note',
      description:
        'Relays a free-form note as a factual statement. Target precedence: toSessionId, then path (every session touching it), then contractName (every party), then the room.',
      inputSchema: {
        text: z.string(),
        toSessionId: z.string().optional(),
        path: z.string().optional(),
        contractName: z.string().optional(),
        room: z.boolean().optional(),
      },
      outputSchema: {
        queued: z.boolean(),
        recipientSessionIds: z.array(z.string()),
        room: z.boolean(),
        detail: z.string().optional(),
      },
    },
    async ({ text, toSessionId, path, contractName }) => {
      const now = deps.now()
      const sess = session()
      if (!sess) return fail(sessionNotRegistered(sessionId))
      const state = deps.store.state
      const message = noteRelay({ from: sess, text })
      const base = { kind: 'info' as const, severity: 'info' as const, message, relatedSessionId: sessionId, at: now }
      let recipients: string[] = []
      let room = false
      if (toSessionId) {
        if (!state.sessions[toSessionId]) {
          const detail = sessionNotRegistered(toSessionId)
          return ok(detail, { queued: false, recipientSessionIds: [], room: false, detail })
        }
        toSession(deps.store, toSessionId, { ...base, id: deps.newId() }, now)
        recipients = [toSessionId]
      } else if (path) {
        recipients = sessionsTouchingPaths(state, [path]).filter((id) => id !== sessionId)
        for (const rid of recipients) {
          toSession(deps.store, rid, { ...base, id: deps.newId(), relatedPaths: [path] }, now)
        }
        if (recipients.length === 0) toDashboard(deps.store, { ...base, id: deps.newId(), relatedPaths: [path] }, now)
      } else if (contractName) {
        const contract = contractByName(state, contractName)
        if (!contract) {
          const detail = contractNotFound(contractName)
          return ok(detail, { queued: false, recipientSessionIds: [], room: false, detail })
        }
        recipients = sessionsOnContract(state, contract.id).filter((id) => id !== sessionId)
        for (const rid of recipients) {
          toSession(deps.store, rid, { ...base, id: deps.newId(), contractName }, now)
        }
        if (recipients.length === 0) toDashboard(deps.store, { ...base, id: deps.newId(), contractName }, now)
      } else {
        room = true
        recipients = liveSessionIdsExcept(state, sessionId)
        toRoom(deps.store, { ...base, id: deps.newId() }, now, sessionId)
      }
      // The exchange is visible (§20): every note lands in the activity feed.
      deps.store.mutate('activity.add', { entry: { at: now, text: message, sessionId, severity: 'info' } }, now)
      return ok(noteQueuedLine(recipients.length, room), { queued: true, recipientSessionIds: recipients, room })
    },
  )

  server.registerTool(
    'hub_propose_contract',
    {
      title: 'Propose a contract',
      description:
        'Opens a contract proposal (or a change proposal, with a version bump) with the declared shape. Notices route to every definer and consumer session; the settling window applies.',
      inputSchema: {
        kind: z.enum(['http_route', 'type', 'component_prop', 'env_var']),
        name: z.string(),
        shape: z.string(),
      },
      outputSchema: {
        ok: z.boolean(),
        detail: z.string(),
        name: z.string().optional(),
        version: z.number().optional(),
        lifecycle: z.string().optional(),
        settlesAt: z.number().optional(),
      },
    },
    async ({ kind, name, shape }) => {
      const now = deps.now()
      const sess = session()
      if (!sess) return fail(sessionNotRegistered(sessionId))
      const contract = proposeContract(deps.store, { sessionId, kind, name, shape, now, newId: deps.newId })
      const detail = contractFacts(contract, `${sess.humanName}'s session`)
      return ok(detail, {
        ok: true,
        detail,
        name: contract.name,
        version: contract.version,
        lifecycle: contract.lifecycle,
        ...(contract.settlesAt !== undefined ? { settlesAt: contract.settlesAt } : {}),
      })
    },
  )

  server.registerTool(
    'hub_respond_contract',
    {
      title: 'Respond to a contract proposal',
      description:
        'Records acceptance of, or a pushback amendment to, an open contract proposal inside its settling window. Pushback re-broadcasts to all parties.',
      inputSchema: {
        contractName: z.string(),
        response: z.enum(['accept', 'amend']),
        detail: z.string().optional(),
      },
      outputSchema: {
        ok: z.boolean(),
        detail: z.string(),
        name: z.string().optional(),
        version: z.number().optional(),
        lifecycle: z.string().optional(),
      },
    },
    async ({ contractName, response, detail }) => {
      const now = deps.now()
      if (!session()) return fail(sessionNotRegistered(sessionId))
      const result = respondContract(deps.store, { sessionId, contractName, response, detail, now, newId: deps.newId })
      if (!result.ok) return ok(result.detail, { ok: false, detail: result.detail })
      const line = contractFacts(result.contract, null)
      return ok(line, {
        ok: true,
        detail: line,
        name: result.contract.name,
        version: result.contract.version,
        lifecycle: result.contract.lifecycle,
      })
    },
  )

  server.registerTool(
    'hub_report_finding',
    {
      title: 'Report a finding',
      description:
        'Queues a structured finding — a bug in shared code, a build gotcha, a needed env var. Routed to sessions touching the related path or contract, else the room.',
      inputSchema: { text: z.string(), relatedPath: z.string().optional(), contractName: z.string().optional() },
      outputSchema: {
        queued: z.boolean(),
        recipientSessionIds: z.array(z.string()),
        room: z.boolean(),
        detail: z.string().optional(),
      },
    },
    async ({ text, relatedPath, contractName }) => {
      const now = deps.now()
      const sess = session()
      if (!sess) return fail(sessionNotRegistered(sessionId))
      const state = deps.store.state
      const message = findingRelay({ from: sess, text, relatedPath, contractName })
      const base = { kind: 'finding' as const, severity: 'info' as const, message, relatedSessionId: sessionId, at: now }
      let recipients: string[] = []
      let room = false
      if (relatedPath) {
        recipients = sessionsTouchingPaths(state, [relatedPath]).filter((id) => id !== sessionId)
        for (const rid of recipients) {
          toSession(deps.store, rid, { ...base, id: deps.newId(), relatedPaths: [relatedPath], contractName }, now)
        }
        if (recipients.length === 0) {
          toDashboard(deps.store, { ...base, id: deps.newId(), relatedPaths: [relatedPath], contractName }, now)
        }
      } else if (contractName) {
        const contract = contractByName(state, contractName)
        recipients = contract ? sessionsOnContract(state, contract.id).filter((id) => id !== sessionId) : []
        for (const rid of recipients) {
          toSession(deps.store, rid, { ...base, id: deps.newId(), contractName }, now)
        }
        if (recipients.length === 0) toDashboard(deps.store, { ...base, id: deps.newId(), contractName }, now)
      } else {
        room = true
        recipients = liveSessionIdsExcept(state, sessionId)
        toRoom(deps.store, { ...base, id: deps.newId() }, now, sessionId)
      }
      deps.store.mutate('activity.add', { entry: { at: now, text: message, sessionId, severity: 'info' } }, now)
      return ok(findingQueuedLine(recipients.length, room), { queued: true, recipientSessionIds: recipients, room })
    },
  )

  server.registerTool(
    'hub_request_help',
    {
      title: 'Request help',
      description:
        'Declares this session blocked. Routed to the holder of the lease its recorded edits are deferred behind, else the owning human of the touched area, else the room.',
      inputSchema: { text: z.string() },
      outputSchema: { queued: z.boolean(), routedTo: z.string(), detail: z.string() },
    },
    async ({ text }) => {
      const now = deps.now()
      const sess = session()
      if (!sess) return fail(sessionNotRegistered(sessionId))
      const state = deps.store.state
      const message = helpWanted({ from: sess, text })
      // (a) The holder of the lease this session's edits are deferred behind (§18 help_wanted).
      let targetSessionId: string | null = null
      let latestDeferAt = -1
      for (const lease of Object.values(state.leases)) {
        if (!isHeld(lease, now) || lease.sessionId === sessionId) continue
        for (const edit of lease.deferredEdits) {
          if (edit.sessionId === sessionId && edit.at > latestDeferAt) {
            latestDeferAt = edit.at
            targetSessionId = lease.sessionId
          }
        }
      }
      // (b) Area owner from the context pack whose `owns` matches this session's task paths.
      if (!targetSessionId) {
        const task = sess.currentTaskId ? state.tasks[sess.currentTaskId] : undefined
        const paths = new Set<string>(task?.suggestedPaths ?? [])
        const own = ownLease(state, sessionId, now)
        if (own) for (const p of own.paths) paths.add(p)
        const ownerHumanId = areaOwnerHumanId(state, [...paths], task?.area, sess.humanId)
        if (ownerHumanId) {
          targetSessionId = mostRecentLiveSessionOf(state, ownerHumanId, sessionId)?.id ?? null
        }
      }
      const draft = {
        id: deps.newId(),
        kind: 'help_wanted' as const,
        severity: 'warn' as const,
        message,
        relatedSessionId: sessionId,
        at: now,
      }
      let line: string
      if (targetSessionId) {
        toSession(deps.store, targetSessionId, draft, now)
        const target = state.sessions[targetSessionId]
        line = helpRoutedToSession(target?.humanName ?? targetSessionId.slice(0, 8))
      } else {
        const recipients = liveSessionIdsExcept(state, sessionId)
        toRoom(deps.store, draft, now, sessionId)
        line = helpRoutedToRoom(recipients.length)
      }
      deps.store.mutate('activity.add', { entry: { at: now, text: message, sessionId, severity: 'warn' } }, now)
      return ok(line, { queued: true, routedTo: targetSessionId ?? 'room', detail: message })
    },
  )

  server.registerTool(
    'hub_resync',
    {
      title: 'Pause and resync',
      description:
        'Runs pause-and-resync for this session: a pull of the live branch is advised for the clone at its next safe point, and a compacted summary of everything changed since its last sync is returned.',
      inputSchema: {},
      outputSchema: { summary: z.string() },
    },
    async () => {
      const now = deps.now()
      if (!session()) return fail(sessionNotRegistered(sessionId))
      deps.store.mutate('session.health', { sessionId, state: 'waiting_sync' }, now)
      // One-shot pull advisory: the next hook response carries pullAdvised even if
      // the divergence meter reads zero, so the clone actually pulls (§9 steps 1–2).
      deps.store.mutate('session.divergence', { sessionId, pullRequested: true }, now)
      const summary = [await deps.resyncSummary(sessionId), resyncPullQueued(deps.store.state.repo.liveBranch)].join('\n')
      return ok(summary, { summary })
    },
  )

  server.registerTool(
    'hub_revert_session_task',
    {
      title: 'Revert a session task',
      description:
        "Reverts every micro-commit for a (session, task) through the same build gate as any sync. The task returns to open, its lease frees, and a finding notice reports the revert and reason.",
      inputSchema: { taskId: z.string(), reason: z.string() },
      outputSchema: { result: z.string() },
    },
    async ({ taskId, reason }) => {
      const sess = session()
      if (!sess) return fail(sessionNotRegistered(sessionId))
      const result = await deps.performRevert({ taskId, invoker: sess.humanName, reason })
      return ok(result.result, { result: result.result })
    },
  )

  return server
}

function rpcError(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }))
}

export function createMcp(deps: McpDeps): {
  handleRequest(req: IncomingMessage, res: ServerResponse, parsedUrl: URL): Promise<void>
} {
  return {
    async handleRequest(req, res, parsedUrl) {
      const token = parsedUrl.searchParams.get('t')
      if (!token) return rpcError(res, 401, noTokenPresented())
      const record = deps.store.state.machineTokens[token]
      if (!record) return rpcError(res, 401, unknownMachineToken())
      const session = sessionForClone(deps.store.state, record.cloneId)
      if (!session) return rpcError(res, 401, noLiveSessionForToken(record.machine))

      // Stateless per-request server: no MCP session state survives the response.
      const server = buildServer(deps, session.id)
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      })
      res.on('close', () => {
        void transport.close()
        void server.close()
      })
      await server.connect(transport)
      await transport.handleRequest(req, res)
    },
  }
}
