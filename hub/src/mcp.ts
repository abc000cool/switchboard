// MCP tool surface (spec §23; ARCHITECTURE §§3b, 4): the 12 hub_* tools over
// Streamable HTTP, mounted by the http server at ALL /v1/mcp. Stateless mode —
// a fresh McpServer + transport per request, so no session bookkeeping beyond
// the hub's own. Hooks are the budget-capped push channel; these tools are the
// unlimited pull channel (§17 rule 4) plus the action surface.
//
// IDENTITY — two paths, strongest first:
//
//  1. A clone token → the enrolled checkout (clones.ts) → that clone's active
//     session, and that session must be BOUND to the same token (identity.ts). When a
//     valid token resolves, it wins outright and any sessionId argument is ignored.
//     The token arrives as an `Authorization: Bearer` header — the same shape every
//     other clone-gated surface takes (http/clone-gate.ts: a query parameter is a
//     credential in every proxy log), expanded from the committed `.mcp.json`'s
//     `${SWITCHBOARD_CLONE_TOKEN:-}` header template against the env var the join
//     step writes into `.claude/settings.local.json`. The legacy `?t=<token>` query
//     is still read when no bearer is presented: clones initialised before the
//     header template registered a local-scope URL that way, and legacy
//     machineTokens still resolve there until the docs/AUTH.md §Compatibility
//     exchange retires them. A presented bearer outranks the query outright —
//     a caller who can set headers is never judged by a stale URL.
//  2. No valid token → the `sessionId` AND `sessionKey` arguments each tool accepts.
//     `sessionId` must name a registered, non-gone session; `sessionKey` must be
//     that session's own key (identity.ts: HMAC over id, registration epoch and the
//     fingerprint of the clone's machine token — never in HubState, never in a board
//     snapshot, never in a notice). This path exists because the tools
//     have to be present in the FIRST Claude Code session in a fresh clone: Claude
//     Code reads its MCP server list before any hook runs, so a `claude mcp add`
//     performed inside SessionStart cannot reach the session that performed it. The
//     fix is a committed project-scope `.mcp.json` — and a committed file cannot
//     carry a per-clone secret, so a token-less connection identifies itself with
//     the pair its own SessionStart seed states.
//
// Why the key exists, and why an id alone was not enough: presenting the machine
// token is the CLIENT's choice, so a binding that a client can discard by dropping
// `?t=` is not a binding at all. With the id as the only fallback, escalation needed
// nothing but the caller's own session id — hub_get_board reports every peer's id in
// heldScopes, and hub_release_scope{sessionId: peer, taskDone: true} then runs that
// peer's task-boundary sync: its branch squash-merged onto the live branch and
// pushed to origin, its task flipped done, its lease freed. That is exactly the
// capability ops.ts withholds from agents and /v1/ops gates behind the board key,
// and no /v1/hooks/* endpoint can do any of it — so the fallback was a strictly
// larger authority than the LAN-trust hook surface, not the same one.
//
// The key is only as good as where it is published, which is the fix an adversarial
// audit forced: `/v1/hooks/session-start` was unauthenticated then, and answered a POST
// naming ANY registered session with that session's own seed, key included, so
// "possess" meant "ask for it by name". The key derives from the clone token the real
// clone holds, and the seed states it only to a request that authenticated with that
// token; the registration epoch in the derivation kills it when the session ends
// (hub/src/identity.ts, sessions.ts). Session-start now requires that token outright
// (docs/AUTH.md), so the seed is stated to an authenticated caller and to nobody else.
//
// Trust posture, stated plainly: the key rides in one agent's context window and
// dies with that session. Anyone who can read a session's context can act as that
// session while it lives; nobody who can only reach the port can. It is one credential
// per checkout scoped to that checkout's sessions, not per-user auth —
// docs/SAAS_UPGRADE.md §3 owns that. The board key still gates the board and /v1/ops,
// and the token path above stays the strong binding.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import pkg from '../package.json' with { type: 'json' }
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { Contract, HubState, Session } from './types.ts'
import type { Store } from './state.ts'
import { requestResync, sessionForClone } from './sessions.ts'
import { isHeld, ownLease, releaseLease, sequencingRecipients } from './leases.ts'
import { pendingFor } from './notices.ts'
import { sessionsOnContract, sessionsTouchingPaths, toDashboard, toRoom, toSession } from './routing.ts'
import { findingRelay, helpWanted, noteRelay, sequencingFreed } from './messages.ts'
import { emitSequencingNotices } from './sync/engine.ts'
import { claimTask, validateClaim } from './tasks.ts'
import { legacyTokenRecord } from './upgrade.ts'
import { factLine, statement } from './sanitize.ts'
import { proposeContract, respondContract } from './contracts/lifecycle.ts'
import {
  claimRefusedBySync,
  contractFacts,
  contractNameShared,
  contractNotFound,
  findingQueuedLine,
  helpRoutedToRoom,
  helpRoutedToSession,
  leaseReleased,
  leaseRetained,
  noHeldLease,
  resyncPullQueued,
  revertErrorLine,
  revertHeldLine,
  revertNotThisSessionsTask,
  syncConflictLine,
  syncErrorLine,
  syncGreenLine,
  syncNoopLine,
  syncRedLine,
  noLiveSessionForToken,
  noTokenPresented,
  noteQueuedLine,
  noteToGoneSession,
  noUndeliveredNotices,
  revertReasonRequired,
  releasedActivity,
  sequencingQueuedLine,
  SESSION_ID_ARGUMENT,
  SESSION_KEY_ARGUMENT,
  sessionArgumentMissing,
  sessionIsGone,
  sessionKeyUnmatched,
  sessionNotRegistered,
  taskClaimedLine,
  tokenNotBoundToSession,
  unknownMachineToken,
} from './mcp-strings.ts'
import { constantTimeEquals, type SessionIdentity } from './identity.ts'
import { bearerFrom } from './http/clone-gate.ts'

export type McpDeps = {
  store: Store
  newId: () => string
  now: () => number
  /** Verifier for the token-less path's sessionKey. Required: an unverified fallback
   *  is an open door, so every construction site has to state how it checks. */
  sessionIdentity: SessionIdentity
  /**
   * Enrolment lookup for `?t=` (clones.ts): clone token → the checkout it was minted
   * for. Absent in fixtures with no enrolment registry; the legacy machineTokens map is
   * then the only source, which is the pre-enrolment behaviour.
   */
  cloneOfToken?: (token: string) => { cloneId: string; machine: string } | null
  performSync: (args: {
    sessionId: string
    taskId: string | null
    trigger: string
  }) => Promise<import('./sync/engine.ts').SyncResult>
  performRevert: (args: {
    taskId: string
    invoker: string
    reason: string
  }) => Promise<{ result: string; reason?: string }>
  resyncSummary: (sessionId: string) => Promise<string>
  boardSnapshot: () => unknown
  /** Contract drift check on lease grants made through MCP (claim pre-leasing, §12). */
  onLeaseActivity?: (args: { lease: import('./types.ts').ScopeLease; now: number }) => void
  /** Contract-subsystem options (config.autoAgreeAdditive), threaded per call. */
  contractOptions?: import('./contracts/lifecycle.ts').ContractOptions
}

type TextResult = {
  content: { type: 'text'; text: string }[]
  structuredContent?: Record<string, unknown>
  isError?: boolean
}

/**
 * A tool result as statements, one line each. The lines quote peers (notes, titles, paths,
 * names), so each is made a single line before they are joined: sanitize.ts factLine.
 */
function ok(lines: string | string[], structured: Record<string, unknown>): TextResult {
  const text = [lines].flat().map(factLine).join('\n')
  return { content: [{ type: 'text', text }], structuredContent: structured }
}

/**
 * The board as JSON on one line, for the same reason: indented, a name or a path in it would
 * have a line to itself. JSON escapes the ordinary breaks and leaves these as they are.
 */
function oneLineJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u007f-\u009f\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}

/** isError results skip output-schema validation; used only for identity loss mid-request. */
function fail(text: string): TextResult {
  return { content: [{ type: 'text', text: factLine(text) }], isError: true }
}

function liveSessionIdsExcept(state: HubState, excludeId: string): string[] {
  return Object.values(state.sessions)
    .filter((s) => s.status !== 'gone' && s.id !== excludeId)
    .map((s) => s.id)
}

/** Contracts are keyed kind:name, so one name can be shared across kinds — all matches, insertion order. */
function contractsByName(state: HubState, name: string): Contract[] {
  return Object.values(state.contracts).filter((c) => c.name === name)
}

/** First registered match; callers that must disambiguate use contractsByName. */
function contractByName(state: HubState, name: string): Contract | null {
  return contractsByName(state, name)[0] ?? null
}

/** Area owner per the context pack (§26): a profile whose `owns` entries prefix-match the paths or name the task area. */
function areaOwnerHumanId(
  state: HubState,
  paths: string[],
  area: string | undefined,
  excludeHumanId: string,
): string | null {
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

/** How this connection identifies its caller (see the identity note in the header). */
type Identity = { bound: true; sessionId: string } | { bound: false; tokenReason: string }

/**
 * `?t=` resolution. The enrolment registry (clones.ts) is the authority: a clone token
 * names an enrolled checkout, hashed at rest, revocable by the operator. HubState's
 * legacy `machineTokens` is consulted only after that misses, for a checkout that has
 * not yet been through the docs/AUTH.md §Compatibility exchange.
 */
function resolveCloneOf(deps: McpDeps, token: string): { cloneId: string; machine: string } | null {
  const enrolled = deps.cloneOfToken?.(token) ?? null
  if (enrolled) return enrolled
  const legacy = legacyTokenRecord(deps.store.state, token)
  return legacy ? { cloneId: legacy.cloneId, machine: legacy.machine } : null
}

function resolveIdentity(deps: McpDeps, token: string | null): Identity {
  const state = deps.store.state
  if (!token) return { bound: false, tokenReason: noTokenPresented() }
  const record = resolveCloneOf(deps, token)
  if (!record) return { bound: false, tokenReason: unknownMachineToken() }
  const session = sessionForClone(state, record.cloneId)
  if (!session) return { bound: false, tokenReason: noLiveSessionForToken(record.machine) }
  // A session's clone id now comes from the credential its SessionStart authenticated
  // with rather than from the request body, so "registered under the same clone id" is
  // no longer a bare claim — but the binding check stays: it is what makes the token
  // path resolve to the session that actually holds THIS token, and it is the check
  // that survives a legacy record whose clone id was self-declared. A session with no
  // binding still resolves by clone, which is the pre-binding behaviour for old clones.
  const binding = session.keyBinding
  if (binding && !constantTimeEquals(binding.tokenFp, deps.sessionIdentity.fingerprint(token))) {
    return { bound: false, tokenReason: tokenNotBoundToSession(record.machine) }
  }
  return { bound: true, sessionId: session.id }
}

/** The optional per-tool identity arguments; ignored whenever a valid token is bound. */
const sessionIdArg = z.string().optional().describe(SESSION_ID_ARGUMENT)
const sessionKeyArg = z.string().optional().describe(SESSION_KEY_ARGUMENT)
/** Spread into every tool's inputSchema: the token-less identity pair, in one place. */
const identityArgs = { sessionId: sessionIdArg, sessionKey: sessionKeyArg }

/** What a tool hands `caller`: whatever the client claimed about who it is. */
type ClaimedIdentity = { sessionId?: string | undefined; sessionKey?: string | undefined }

function buildServer(deps: McpDeps, identity: Identity): McpServer {
  const server = new McpServer({ name: 'switchboard-hub', version: pkg.version })

  /**
   * Per-call identity. State is re-read on every call (a bound session can go
   * gone mid-connection), and the token binding always outranks the arguments.
   *
   * On the token-less path BOTH arguments are checked: the id names a session, the
   * key proves the caller is it. The key check runs BEFORE the liveness check, so a
   * caller holding the wrong key learns nothing about the named session — not
   * whether it is live, not whether it has gone — and the same line covers an absent
   * key, a wrong key and a peer's key rather than acting as an oracle for which.
   */
  const caller = (claimed: ClaimedIdentity): { ok: true; session: Session } | { ok: false; text: string } => {
    const state = deps.store.state
    if (identity.bound) {
      const bound = state.sessions[identity.sessionId]
      return bound ? { ok: true, session: bound } : { ok: false, text: sessionNotRegistered(identity.sessionId) }
    }
    const arg = claimed.sessionId
    if (!arg) return { ok: false, text: sessionArgumentMissing(identity.tokenReason) }
    const named = state.sessions[arg]
    if (!named) return { ok: false, text: sessionNotRegistered(arg) }
    if (!deps.sessionIdentity.matches(arg, claimed.sessionKey)) {
      return { ok: false, text: sessionKeyUnmatched(arg) }
    }
    if (named.status === 'gone') return { ok: false, text: sessionIsGone(named.humanName) }
    return { ok: true, session: named }
  }

  server.registerTool(
    'hub_get_notices',
    {
      title: 'Undelivered notices',
      description:
        'Returns every undelivered notice queued for this session, in full, and marks them delivered. The push channel is budget-capped; this channel is not.',
      inputSchema: { ...identityArgs },
      outputSchema: {
        count: z.number(),
        notices: z.array(z.object({ kind: z.string(), severity: z.string(), message: z.string(), at: z.number() })),
      },
    },
    async ({ sessionId: from, sessionKey }) => {
      const now = deps.now()
      const who = caller({ sessionId: from, sessionKey })
      if (!who.ok) return fail(who.text)
      const sessionId = who.session.id
      const pending = pendingFor(deps.store.state, sessionId).sort((a, b) => a.at - b.at)
      if (pending.length === 0) return ok(noUndeliveredNotices(), { count: 0, notices: [] })
      deps.store.mutate('notice.delivered', { ids: pending.map((n) => n.id) }, now)
      return ok(
        pending.map((n) => n.message),
        {
          count: pending.length,
          notices: pending.map((n) => ({
            kind: n.kind,
            severity: n.severity,
            message: statement(n.message),
            at: n.at,
          })),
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
      inputSchema: { ...identityArgs },
      outputSchema: z.object({}).passthrough(),
      annotations: { readOnlyHint: true },
    },
    async ({ sessionId: from, sessionKey }) => {
      const who = caller({ sessionId: from, sessionKey })
      if (!who.ok) return fail(who.text)
      const snapshot = deps.boardSnapshot() as Record<string, unknown>
      return { content: [{ type: 'text', text: oneLineJson(snapshot) }], structuredContent: snapshot }
    },
  )

  server.registerTool(
    'hub_get_contract',
    {
      title: 'Contract detail',
      description: 'Returns a registered contract: shape, lifecycle state, version, definer, and consumers.',
      inputSchema: {
        name: z.string().describe('Registered contract name.'),
        ...identityArgs,
      },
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
        matches: z
          .array(
            z.object({
              name: z.string(),
              kind: z.string(),
              lifecycle: z.string(),
              version: z.number(),
              shape: z.string().optional(),
              definedIn: z.string(),
              consumers: z.array(z.string()),
            }),
          )
          .optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ name, sessionId: from, sessionKey }) => {
      const who = caller({ sessionId: from, sessionKey })
      if (!who.ok) return fail(who.text)
      const state = deps.store.state
      const definerOf = (contract: Contract): string | null => {
        const definerSession = contract.lastChangedBy ? state.sessions[contract.lastChangedBy] : undefined
        return definerSession ? `${definerSession.humanName}'s session` : (contract.lastChangedBy ?? null)
      }
      const matches = contractsByName(state, name)
      if (matches.length === 0) return ok(contractNotFound(name), { found: false, name })
      if (matches.length > 1) {
        // One name across kinds (e.g. a type and an env_var): answering with an
        // arbitrary match hides the others — every match's facts ship, kind-qualified.
        const text = [
          contractNameShared(
            name,
            matches.map((c) => c.kind),
          ),
          ...matches.map((c) => contractFacts(c, definerOf(c))),
        ]
        return ok(text, {
          found: true,
          name,
          matches: matches.map((c) => ({
            name: c.name,
            kind: c.kind,
            lifecycle: c.lifecycle,
            version: c.version,
            ...(c.proposedShape !== undefined ? { shape: c.proposedShape } : {}),
            definedIn: c.definedIn,
            consumers: [...c.consumedBy],
          })),
        })
      }
      const contract = matches[0] as Contract
      const definer = definerOf(contract)
      return ok(contractFacts(contract, definer), {
        found: true,
        name: contract.name,
        kind: contract.kind,
        lifecycle: contract.lifecycle,
        version: contract.version,
        ...(contract.proposedShape !== undefined ? { shape: contract.proposedShape } : {}),
        definedIn: contract.definedIn,
        ...(definer !== null ? { definer } : {}),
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
      inputSchema: {
        taskId: z.string().describe('Open task id such as T-01.'),
        ...identityArgs,
      },
      outputSchema: {
        claimed: z.boolean(),
        detail: z.string().optional(),
        taskId: z.string().optional(),
        title: z.string().optional(),
        suggestedPaths: z.array(z.string()).optional(),
        handoffPacket: z.string().optional(),
      },
    },
    async ({ taskId, sessionId: from, sessionKey }) => {
      const now = deps.now()
      const who = caller({ sessionId: from, sessionKey })
      if (!who.ok) return fail(who.text)
      const sess = who.session
      const sessionId = sess.id

      // Claiming a new task IS a task boundary (spec §5 step 1): a previous task
      // still in progress syncs first, so its micro-commits land under its own id
      // and its lease never has the next task's paths glued onto it.
      const prevTaskId = ownLease(deps.store.state, sessionId, now)?.taskId ?? sess.currentTaskId
      const prevTask = prevTaskId ? deps.store.state.tasks[prevTaskId] : undefined
      const boundaryWillRun =
        prevTaskId !== null &&
        prevTaskId !== taskId &&
        prevTask?.status === 'in_progress' &&
        prevTask.claimedBy === sessionId

      // Cheap validation BEFORE the boundary sync: a refused claim claims nothing
      // (§5), so it must not force-complete and publish the previous task. The
      // caller's own in-progress task counts as satisfiable here — the boundary
      // completes it — and claimTask re-validates after the boundary lands.
      const refusal = validateClaim(
        deps.store,
        sessionId,
        taskId,
        now,
        boundaryWillRun ? { assumeDone: prevTaskId } : undefined,
      )
      if (refusal) return ok(refusal.detail, { claimed: false, detail: refusal.detail })

      if (boundaryWillRun) {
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
              {
                entry: {
                  at: now,
                  text: releasedActivity(sess.humanName, prevLease.paths),
                  sessionId,
                  severity: 'info',
                },
              },
              now,
            )
          }
          deps.store.mutate('task.update', { taskId: prevTaskId, patch: { status: 'done' } }, now)
          deps.store.mutate('session.task', { sessionId, taskId: null }, now)
        } else if (sync.result !== 'green') {
          // Red or error: everything stays held with this session (§6).
          const line =
            sync.result === 'red' ? syncRedLine() : syncErrorLine((sync as { reason?: string }).reason ?? sync.result)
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
      if (result.handoffPacket) parts.push(...result.handoffPacket.split('\n'))
      return ok(parts, {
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
      inputSchema: {
        taskDone: z.boolean().optional().describe('Marks the current task complete and runs the boundary sync.'),
        summary: z.string().optional().describe('Short summary of the completed task; only used with taskDone.'),
        ...identityArgs,
      },
      outputSchema: {
        released: z.boolean(),
        freedPaths: z.array(z.string()),
        // Scoped to the release this call performed itself. On a green taskDone the
        // sync engine owns the release and queues the notices, and this field reads 0
        // — it counts what this call queued, not what the whole board is holding.
        sequencingNoticesQueued: z
          .number()
          .describe(
            'Sequencing notices this call queued: one per session whose edits the released lease deferred or denied.',
          ),
        syncResult: z.string().optional(),
      },
    },
    async ({ taskDone, summary, sessionId: from, sessionKey }) => {
      const now = deps.now()
      const who = caller({ sessionId: from, sessionKey })
      if (!who.ok) return fail(who.text)
      const sess = who.session
      const sessionId = sess.id
      const state = deps.store.state
      const lease = ownLease(state, sessionId, now)
      const freedPaths = lease ? [...lease.paths] : []
      const leaseTask = lease?.taskId ? (state.tasks[lease.taskId] ?? null) : null
      const taskId = lease?.taskId ?? sess.currentTaskId ?? null

      let sequencingNoticesQueued = 0
      const releaseHere = () => {
        if (!lease) return
        const { deferredEdits, freedSessionIds } = releaseLease(deps.store, lease.id, now)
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
        }
        // Both populations, counted once each: releaseLease has already queued a
        // freed-path notice for every session this lease DENIED on a path it just
        // freed, and sequencingQueuedLine names both. Counting only the loop above
        // reported "0 sequencing notices are queued" while N sat in N queues.
        sequencingNoticesQueued = sequencingRecipients({
          holderSessionId: sessionId,
          deferredEdits,
          freedSessionIds,
        })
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
        } else if (sync.result === 'conflict') {
          parts.push(syncConflictLine(deps.store.state.repo.liveBranch, sync.files), leaseRetained(freedPaths))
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
      return ok(parts, {
        released,
        // The paths freed by THIS call. A red, conflicted or errored boundary sync retains
        // the lease, and reporting the lease's paths under `freedPaths` anyway told an
        // agent both "released: false" and "these paths freed" in one reply — a
        // contradiction it burned a run trying to reconcile.
        freedPaths: released ? freedPaths : [],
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
        text: z.string().describe('Non-empty note text relayed to recipients.'),
        toSessionId: z.string().optional().describe('Target session id for a direct note.'),
        path: z.string().optional().describe('File path relative to the repo root; targets sessions touching it.'),
        contractName: z.string().optional().describe('Registered contract name; targets all parties on it.'),
        ...identityArgs,
      },
      outputSchema: {
        queued: z.boolean(),
        recipientSessionIds: z.array(z.string()),
        room: z.boolean(),
        detail: z.string().optional(),
      },
    },
    async ({ text, toSessionId, path, contractName, sessionId: from, sessionKey }) => {
      const now = deps.now()
      const who = caller({ sessionId: from, sessionKey })
      if (!who.ok) return fail(who.text)
      if (text.trim().length === 0) {
        const detail = 'Note text cannot be empty.'
        return ok(detail, { queued: false, recipientSessionIds: [], room: false, detail })
      }
      const sess = who.session
      const sessionId = sess.id
      const state = deps.store.state
      const message = noteRelay({ from: sess, text })
      const base = { kind: 'info' as const, severity: 'info' as const, message, relatedSessionId: sessionId, at: now }
      let recipients: string[] = []
      let room = false
      if (toSessionId) {
        const target = state.sessions[toSessionId]
        if (!target) {
          const detail = sessionNotRegistered(toSessionId)
          return ok(detail, { queued: false, recipientSessionIds: [], room: false, detail })
        }
        if (target.status === 'gone') {
          // A gone session never drains notices (no hook traffic, no MCP binding):
          // 'queued for 1 session' would report an undeliverable note as delivered.
          toDashboard(deps.store, { ...base, id: deps.newId() }, now)
          deps.store.mutate('activity.add', { entry: { at: now, text: message, sessionId, severity: 'info' } }, now)
          const detail = noteToGoneSession(target.humanName)
          return ok(detail, { queued: true, recipientSessionIds: [], room: false, detail })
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
        kind: z
          .enum(['http_route', 'type', 'component_prop', 'env_var'])
          .describe('Contract category: http_route, type, component_prop, or env_var.'),
        name: z.string().describe('Non-empty contract name.'),
        shape: z.string().describe('Non-empty declared contract shape or signature.'),
        ...identityArgs,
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
    async ({ kind, name, shape, sessionId: from, sessionKey }) => {
      const now = deps.now()
      const who = caller({ sessionId: from, sessionKey })
      if (!who.ok) return fail(who.text)
      const trimmedName = name.trim()
      const trimmedShape = shape.trim()
      if (trimmedName.length === 0) {
        const detail = 'Contract name cannot be empty.'
        return ok(detail, { ok: false, detail })
      }
      if (trimmedShape.length === 0) {
        const detail = 'Contract shape cannot be empty.'
        return ok(detail, { ok: false, detail })
      }
      const sess = who.session
      const contract = proposeContract(deps.store, {
        sessionId: sess.id,
        kind,
        name: trimmedName,
        shape: trimmedShape,
        now,
        newId: deps.newId,
        options: deps.contractOptions,
      })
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
        contractName: z.string().describe('Name of the contract with an open proposal.'),
        response: z.enum(['accept', 'amend']).describe('Either accept the proposal or amend it with pushback.'),
        detail: z.string().optional().describe('Amendment or comment details sent to all parties.'),
        ...identityArgs,
      },
      outputSchema: {
        ok: z.boolean(),
        detail: z.string(),
        name: z.string().optional(),
        version: z.number().optional(),
        lifecycle: z.string().optional(),
      },
    },
    async ({ contractName, response, detail, sessionId: from, sessionKey }) => {
      const now = deps.now()
      const who = caller({ sessionId: from, sessionKey })
      if (!who.ok) return fail(who.text)
      const result = respondContract(deps.store, {
        sessionId: who.session.id,
        contractName,
        response,
        detail,
        now,
        newId: deps.newId,
      })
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
        'Queues a structured finding: a bug in shared code, a build gotcha, or a needed env var. Routed to sessions touching the related path or contract, else the room.',
      inputSchema: {
        text: z.string().describe('Non-empty finding description.'),
        relatedPath: z
          .string()
          .optional()
          .describe('File path relative to the repo root; targets sessions touching it.'),
        contractName: z.string().optional().describe('Registered contract name; targets all parties on it.'),
        ...identityArgs,
      },
      outputSchema: {
        queued: z.boolean(),
        recipientSessionIds: z.array(z.string()),
        room: z.boolean(),
        detail: z.string().optional(),
      },
    },
    async ({ text, relatedPath, contractName, sessionId: from, sessionKey }) => {
      const now = deps.now()
      const who = caller({ sessionId: from, sessionKey })
      if (!who.ok) return fail(who.text)
      if (text.trim().length === 0) {
        const detail = 'Finding text cannot be empty.'
        return ok(detail, { queued: false, recipientSessionIds: [], room: false, detail })
      }
      const sess = who.session
      const sessionId = sess.id
      const state = deps.store.state
      const message = findingRelay({ from: sess, text, relatedPath, contractName })
      const base = {
        kind: 'finding' as const,
        severity: 'info' as const,
        message,
        relatedSessionId: sessionId,
        at: now,
      }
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
      inputSchema: {
        text: z.string().describe('Non-empty description of what is blocked and what help is needed.'),
        ...identityArgs,
      },
      outputSchema: { queued: z.boolean(), routedTo: z.string(), detail: z.string() },
    },
    async ({ text, sessionId: from, sessionKey }) => {
      const now = deps.now()
      const who = caller({ sessionId: from, sessionKey })
      if (!who.ok) return fail(who.text)
      if (text.trim().length === 0) {
        const detail = 'Help request text cannot be empty.'
        return ok(detail, { queued: false, routedTo: 'none', detail })
      }
      const sess = who.session
      const sessionId = sess.id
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
      inputSchema: { ...identityArgs },
      outputSchema: { summary: z.string() },
    },
    async ({ sessionId: from, sessionKey }) => {
      const now = deps.now()
      const who = caller({ sessionId: from, sessionKey })
      if (!who.ok) return fail(who.text)
      const sessionId = who.session.id
      // One-shot pull advisory: the next hook response carries pullAdvised even if
      // the divergence meter reads zero, so the clone actually pulls (§9 steps 1–2).
      requestResync(deps.store, sessionId, now)
      const summary = [
        ...(await deps.resyncSummary(sessionId)).split('\n'),
        resyncPullQueued(deps.store.state.repo.liveBranch),
      ]
      return ok(summary, { summary: summary.map(factLine).join('\n') })
    },
  )

  server.registerTool(
    'hub_revert_session_task',
    {
      title: 'Revert a session task',
      description:
        'Reverts every micro-commit for a (session, task) through the same build gate as any sync. The task returns to open, its lease frees, and a finding notice reports the revert and reason.',
      inputSchema: {
        taskId: z.string().describe('Task id such as T-01 whose commits are reverted.'),
        reason: z.string().min(1).describe('Non-empty audit reason recorded in the revert finding.'),
        ...identityArgs,
      },
      outputSchema: { result: z.string() },
    },
    async ({ taskId, reason, sessionId: from, sessionKey }) => {
      const who = caller({ sessionId: from, sessionKey })
      if (!who.ok) return fail(who.text)
      const sess = who.session
      // Spec §7: the reason is a mandatory audit field — whitespace would land an
      // empty 'Reason given:' in the room-wide finding. The schema refuses '';
      // this refuses whitespace, factually.
      const trimmedReason = reason.trim()
      if (trimmedReason.length === 0) {
        const text = revertReasonRequired()
        return ok(text, { result: text })
      }
      // §7 revert is the sharpest thing on the agent surface: it rewrites the live
      // branch, pushes it to origin, and returns a task to the pool. Taking a PEER's
      // completed task that way is a superset of force-release and cancel-task, which
      // ops.ts deliberately keeps off the agent surface and /v1/ops gates behind the
      // board key — so an agent reverts what its own session completed, and the board
      // control (board-key gated) is where anything else runs. An unknown task id is
      // left to the engine, which states that fact without needing an owner.
      const target = deps.store.state.tasks[taskId] ?? null
      if (target && target.claimedBy !== sess.id) {
        const claimant = target.claimedBy ? (deps.store.state.sessions[target.claimedBy] ?? null) : null
        const text = revertNotThisSessionsTask(target.id, claimant?.humanName ?? null)
        return ok(text, { result: text })
      }
      const result = await deps.performRevert({ taskId, invoker: sess.humanName, reason: trimmedReason })
      // §16: outcome tokens carry no facts on their own. The error branch surfaces
      // the engine's runtime reason (fetch/push failure, no synced commits); red
      // states the held revert — its failure output ships separately as a notice.
      const text =
        result.result === 'error'
          ? revertErrorLine(result.reason ?? result.result)
          : result.result === 'red'
            ? revertHeldLine()
            : result.result
      return ok(text, { result: text })
    },
  )

  return server
}

export function createMcp(deps: McpDeps): {
  handleRequest(req: IncomingMessage, res: ServerResponse, parsedUrl: URL): Promise<void>
} {
  return {
    async handleRequest(req, res, parsedUrl) {
      // Identity is resolved per request, never rejected here: a token-less
      // connection (the committed project-scope .mcp.json on an unenrolled clone,
      // whose header template expands to an empty bearer) still lists and calls
      // tools, and each call names its session in the sessionId argument. A
      // connection-level 401 would hide the whole surface from the very sessions
      // this path exists for, and the refusal text has to reach the agent as a
      // tool result to be readable at all.
      //
      // The bearer header outranks the legacy `?t=` query; an empty or malformed
      // Authorization value reads as no token at all (bearerFrom), never as a
      // bearer named "".
      const identity = resolveIdentity(deps, bearerFrom(req.headers) ?? parsedUrl.searchParams.get('t'))

      // Stateless per-request server: no MCP session state survives the response.
      const server = buildServer(deps, identity)
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      })
      res.on('close', () => {
        transport.close().catch(() => {})
        server.close().catch(() => {})
      })
      await server.connect(transport)
      await transport.handleRequest(req, res)
    },
  }
}
