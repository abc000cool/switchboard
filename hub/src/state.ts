// HubState container. All writes go through Store.mutate(kind, payload): a named,
// deterministic mutator applies the payload, rev increments, the entry lands in the WAL,
// and subscribers (board SSE) are notified. Replay = re-applying mutators without
// re-appending — so mutators must never read clocks or generate ids; callers pass them in.

import type {
  ActivityEntry,
  AdjudicationVerdict,
  Contract,
  DeferredEdit,
  DenialRecord,
  FastPathLatency,
  HubState,
  MachineToken,
  Notice,
  OperatorPrompt,
  ResumeState,
  ScopeLease,
  Session,
  SyncEvent,
  Task,
  TeamMemberProfile,
  WalEntry,
} from './types.ts'
import { HEAT_TTL_MS } from './types.ts'
import { dict, stringsOf } from './maps.ts'
import { isPrivateBranch } from './sync/refs.ts'
import type { SessionKeyBinding } from './identity.ts'
import type { EventSink } from './wal.ts'

export const ACTIVITY_CAP = 500
export const NOTICE_CAP = 800
export const SYNC_LOG_CAP = 500
/** Prompt-queue cap: delivered prompts trim first; an undelivered one is never dropped. */
export const PROMPT_CAP = 200
/** Denial-log cap: the report script reads the WAL, so trimming state loses no measurement. */
export const DENIAL_CAP = 500

export const EMPTY_FAST_PATH_LATENCY: FastPathLatency = { count: 0, total: 0, p50: 0, p95: 0, max: 0 }

export function emptyState(repo: HubState['repo']): HubState {
  return {
    rev: 0,
    repo,
    sessions: dict(),
    leases: dict(),
    tasks: dict(),
    contracts: dict(),
    notices: [],
    syncLog: [],
    profiles: dict(),
    activity: [],
    prompts: [],
    buildStatus: 'unknown',
    hubHealth: { lastAdjudicationMs: 0, degradedSessions: [], fastPath: { ...EMPTY_FAST_PATH_LATENCY } },
    dropped: { notices: 0, prompts: 0 },
    denials: [],
    pathHeat: dict(),
    conductor: { configured: false, enabled: false },
    dispatches: dict(),
    machineTokens: dict(),
    caches: { adjudication: dict(), semantic: dict(), integration: dict() },
  }
}

/**
 * A task with its two lists actually lists of strings. Applied where a task enters state
 * (the mutators below, and storage.ts for a snapshot) because the fast path walks every
 * task's paths on every edit: one record holding anything else throws there, and an edit
 * decision that throws is an edit nobody checked.
 */
export function normalizeTask(task: Task): Task {
  task.suggestedPaths = stringsOf(task.suggestedPaths)
  task.dependsOn = stringsOf(task.dependsOn)
  return task
}

/** The clone a session's private branches belong to; null when that clone was revoked. */
export function branchOwner(session: Session): string | null {
  const owner = session.branchClaim?.owner
  return owner === undefined ? session.cloneId : owner
}

type Mutator = (s: HubState, p: never) => void

// Volatile kinds mutate state but skip the WAL: they are high-frequency liveness noise
// (heartbeats, divergence counters, the rolling latency window) that is rebuilt from
// reality after a restart anyway.
const VOLATILE_KINDS = new Set(['session.touch', 'session.divergence', 'hubHealth.fastPath'])

const mutators = {
  'session.register': (s: HubState, p: { session: Session }) => {
    s.sessions[p.session.id] = p.session
  },
  'session.touch': (s: HubState, p: { sessionId: string; at: number }) => {
    const sess = s.sessions[p.sessionId]
    if (sess) sess.lastSeen = p.at
  },
  'session.status': (s: HubState, p: { sessionId: string; status: Session['status'] }) => {
    const sess = s.sessions[p.sessionId]
    if (sess) sess.status = p.status
  },
  'session.health': (s: HubState, p: { sessionId: string; state: Session['health']['state']; lastError?: string }) => {
    const sess = s.sessions[p.sessionId]
    if (sess) sess.health = { state: p.state, lastError: p.lastError }
  },
  /**
   * Walk a session's key epoch forward (identity.ts): every key derived at an earlier
   * epoch stops matching. The absolute value rides the payload — a replay must land on
   * the same epoch without re-deriving it from anything the replay cannot see.
   */
  'session.keyEpoch': (s: HubState, p: { sessionId: string; epoch: number }) => {
    const binding = s.sessions[p.sessionId]?.keyBinding
    if (binding) binding.epoch = p.epoch
  },
  /**
   * Re-point a session's key binding at a new clone-token fingerprint — the
   * docs/AUTH.md §Compatibility exchange, which keeps the session and rotates the
   * credential under it. The whole binding rides the payload (epoch included) so a
   * replay lands on the same value without re-deriving anything it cannot see.
   */
  'session.keyBinding': (s: HubState, p: { sessionId: string; binding: SessionKeyBinding }) => {
    const sess = s.sessions[p.sessionId]
    if (sess) sess.keyBinding = { epoch: p.binding.epoch, tokenFp: p.binding.tokenFp }
  },
  'session.prompt': (s: HubState, p: { sessionId: string; prompt: string }) => {
    const sess = s.sessions[p.sessionId]
    if (sess) sess.lastPrompt = p.prompt
  },
  'session.branch': (s: HubState, p: { sessionId: string; workBranch: string }) => {
    const sess = s.sessions[p.sessionId]
    if (!sess) return
    // Leaving a private branch is not letting go of it: its work may still have to land.
    const left = sess.sync.workBranch
    const held = sess.branchClaim?.held ?? []
    if (left !== p.workBranch && isPrivateBranch(left) && !held.includes(left)) {
      sess.branchClaim = { ...sess.branchClaim, held: [...held, left] }
    }
    sess.sync.workBranch = p.workBranch
  },
  /** Hand every branch that belongs to one clone to another, or to nobody (null). */
  'clone.branches': (s: HubState, p: { cloneId: string; owner: string | null }) => {
    for (const sess of Object.values(s.sessions)) {
      if (branchOwner(sess) === p.cloneId) sess.branchClaim = { ...sess.branchClaim, owner: p.owner }
    }
  },
  'session.task': (s: HubState, p: { sessionId: string; taskId: string | null }) => {
    const sess = s.sessions[p.sessionId]
    if (sess) sess.currentTaskId = p.taskId
  },
  'session.divergence': (
    s: HubState,
    p: {
      sessionId: string
      baseSha?: string
      behindLive?: number
      lastPullAt?: number
      lastPullOk?: boolean
      /** Merged session-branch tip on a green sync; null clears it once the clone catches up. */
      syncedTip?: string | null
      /** hub_resync's one-shot pull advisory; false clears it when a hook response consumes it. */
      pullRequested?: boolean
    },
  ) => {
    const sess = s.sessions[p.sessionId]
    if (!sess) return
    if (p.baseSha !== undefined) sess.sync.baseSha = p.baseSha
    if (p.behindLive !== undefined) sess.sync.behindLive = p.behindLive
    if (p.lastPullAt !== undefined) sess.sync.lastPullAt = p.lastPullAt
    if (p.lastPullOk !== undefined) sess.sync.lastPullOk = p.lastPullOk
    if (p.syncedTip !== undefined) sess.sync.syncedTip = p.syncedTip === null ? undefined : p.syncedTip
    if (p.pullRequested !== undefined) sess.sync.pullRequested = p.pullRequested || undefined
  },

  // Pruning is the only shrinking path in the model. Payloads carry ids alone so a
  // WAL replay drops exactly the same records without re-deriving any cutoff from a
  // clock the replay does not have.
  'session.prune': (s: HubState, p: { sessionIds: string[] }) => {
    for (const id of p.sessionIds) delete s.sessions[id]
  },

  'lease.create': (s: HubState, p: { lease: ScopeLease }) => {
    s.leases[p.lease.id] = p.lease
  },
  'lease.refresh': (s: HubState, p: { leaseId: string; expiresAt: number; editCount?: number }) => {
    const l = s.leases[p.leaseId]
    if (!l) return
    l.expiresAt = p.expiresAt
    if (p.editCount !== undefined) l.editCount = p.editCount
  },
  'lease.addPaths': (s: HubState, p: { leaseId: string; paths: string[] }) => {
    const l = s.leases[p.leaseId]
    if (!l) return
    for (const path of p.paths) if (!l.paths.includes(path)) l.paths.push(path)
  },
  'lease.status': (s: HubState, p: { leaseId: string; status: ScopeLease['status'] }) => {
    const l = s.leases[p.leaseId]
    if (l) l.status = p.status
  },
  'lease.defer': (s: HubState, p: { leaseId: string; edit: DeferredEdit }) => {
    const l = s.leases[p.leaseId]
    if (l) l.deferredEdits.push(p.edit)
  },
  'lease.commitRange': (s: HubState, p: { leaseId: string; commitRange: { from: string; to: string } }) => {
    const l = s.leases[p.leaseId]
    if (l) l.commitRange = p.commitRange
  },
  // Same clone = same working tree: a successor session inherits its predecessor's
  // held leases at SessionStart (one-shot `claude -p` sessions end between prompts).
  'lease.reassign': (s: HubState, p: { leaseId: string; sessionId: string; humanId: string }) => {
    const l = s.leases[p.leaseId]
    if (!l) return
    l.sessionId = p.sessionId
    l.humanId = p.humanId
  },

  // Advisory-mode overlap bookkeeping (the escalation ladder). Record-or-refresh one
  // overlapper on a lease: the timestamp rides the payload, so replay lands on the
  // same firstAt/lastAt without a clock. An unknown lease is a silent no-op — the
  // lease may have been pruned by the time an old WAL replays this line.
  'lease.overlap': (s: HubState, p: { leaseId: string; sessionId: string; humanId: string; at: number }) => {
    const l = s.leases[p.leaseId]
    if (!l) return
    const overlaps = (l.overlaps ??= []) // leases written before the ladder carry no array
    const existing = overlaps.find((o) => o.sessionId === p.sessionId)
    if (existing) {
      existing.lastAt = p.at
      existing.editCount += 1
      return
    }
    overlaps.push({ sessionId: p.sessionId, humanId: p.humanId, firstAt: p.at, lastAt: p.at, editCount: 1 })
  },
  // The adjudicator's verdict, attached to the overlap entry for the judged session.
  // Unknown lease or session = silent no-op: the pair may have been judged after the
  // lease released, and replay must never throw.
  'lease.overlapVerdict': (s: HubState, p: { leaseId: string; sessionId: string; verdict: AdjudicationVerdict }) => {
    const entry = s.leases[p.leaseId]?.overlaps?.find((o) => o.sessionId === p.sessionId)
    if (entry) entry.verdict = p.verdict
  },

  'lease.prune': (s: HubState, p: { leaseIds: string[] }) => {
    for (const id of p.leaseIds) delete s.leases[id]
  },

  // Last merge-CONFLICT time per path (sync/engine.ts). Newest wins; the fast path
  // reads it against HEAT_TTL_MS, so a stale entry lapses by comparison, not by sweep.
  'path.heat': (s: HubState, p: { path: string; at: number }) => {
    // Each write sweeps entries the TTL has already lapsed, against the PAYLOAD's clock —
    // deterministic under replay, and it bounds the map at "paths conflicted within one
    // TTL of the last conflict" instead of one entry per conflicted path forever.
    for (const [path, at] of Object.entries(s.pathHeat)) {
      if (at + HEAT_TTL_MS <= p.at) delete s.pathHeat[path]
    }
    s.pathHeat[p.path] = p.at
  },

  'task.create': (s: HubState, p: { task: Task }) => {
    s.tasks[p.task.id] = normalizeTask(p.task)
  },
  'task.update': (s: HubState, p: { taskId: string; patch: Partial<Task> }) => {
    const t = s.tasks[p.taskId]
    if (t) normalizeTask(Object.assign(t, p.patch))
  },
  /**
   * Drop the merge bookkeeping a green sync wrote (revert, §7). A `task.update`
   * patch cannot do this: `{liveSha: undefined}` serializes to `{}` in the WAL, so
   * the fields would reappear on replay while the branch no longer carries them.
   * Deletion is the mutation, so it has to be its own kind.
   */
  'task.clearSyncRecord': (s: HubState, p: { taskId: string }) => {
    const t = s.tasks[p.taskId]
    if (!t) return
    delete t.liveSha
    delete t.commitRange
    delete t.handoffPacket
  },

  'contract.upsert': (s: HubState, p: { contract: Contract }) => {
    s.contracts[p.contract.id] = p.contract
  },
  'contract.update': (s: HubState, p: { contractId: string; patch: Partial<Contract> }) => {
    const c = s.contracts[p.contractId]
    if (c) Object.assign(c, p.patch)
  },
  'contract.replaceAll': (s: HubState, p: { contracts: Record<string, Contract> }) => {
    s.contracts = dict(p.contracts)
  },

  'notice.queue': (s: HubState, p: { notice: Notice }) => {
    s.notices.push(p.notice)
    if (s.notices.length > NOTICE_CAP) {
      // Never drop undelivered notices; trim oldest delivered first.
      const delivered = s.notices.filter((n) => n.delivered)
      const excess = s.notices.length - NOTICE_CAP
      const droppedEntries = delivered.slice(0, excess)
      const dropIds = new Set(droppedEntries.map((n) => n.id))
      s.notices = s.notices.filter((n) => !dropIds.has(n.id))
      // Record the newest moment this log has trimmed away (HubState.dropped): a
      // delivered-first trim removes from the MIDDLE, so the surviving log alone
      // cannot say what a windowed count is missing. Deterministic — computed from
      // the entries being dropped, no clock — so replay lands on the same value.
      // The ??= covers state restored from a snapshot written before the field.
      s.dropped ??= { notices: 0, prompts: 0 }
      for (const n of droppedEntries) if (n.at > s.dropped.notices) s.dropped.notices = n.at
    }
  },
  'notice.delivered': (s: HubState, p: { ids: string[] }) => {
    const ids = new Set(p.ids)
    for (const n of s.notices) if (ids.has(n.id)) n.delivered = true
  },
  'notice.replace': (s: HubState, p: { removeIds: string[]; notice: Notice }) => {
    const ids = new Set(p.removeIds)
    s.notices = s.notices.filter((n) => !ids.has(n.id))
    s.notices.push(p.notice)
  },

  'sync.record': (s: HubState, p: { event: SyncEvent }) => {
    s.syncLog.push(p.event)
    if (s.syncLog.length > SYNC_LOG_CAP) s.syncLog = s.syncLog.slice(-SYNC_LOG_CAP)
  },
  // `source` rides the payload for the WAL's readers (webhook.ts, report.ts): the sync
  // gate's verdict and a session's local `npm test` exit code both set the room's build
  // status, and only the first is "the gate held a merge".
  'build.status': (s: HubState, p: { status: HubState['buildStatus']; source?: 'gate' | 'session' }) => {
    s.buildStatus = p.status
  },

  'profile.upsert': (s: HubState, p: { profile: TeamMemberProfile }) => {
    s.profiles[p.profile.humanId] = p.profile
  },

  'activity.add': (s: HubState, p: { entry: ActivityEntry }) => {
    s.activity.push(p.entry)
    if (s.activity.length > ACTIVITY_CAP) s.activity = s.activity.slice(-ACTIVITY_CAP)
  },

  // Operator prompt queue (docs/MULTIPLAYER.md §3). Same trimming posture as notices:
  // an undelivered prompt is a human's pending instruction and is never dropped.
  'prompt.queue': (s: HubState, p: { prompt: OperatorPrompt }) => {
    s.prompts.push(p.prompt)
    if (s.prompts.length > PROMPT_CAP) {
      const excess = s.prompts.length - PROMPT_CAP
      const droppedEntries = s.prompts.filter((x) => x.delivered).slice(0, excess)
      const dropIds = new Set(droppedEntries.map((x) => x.id))
      s.prompts = s.prompts.filter((x) => !dropIds.has(x.id))
      // Same watermark as notice.queue, same reasons (HubState.dropped).
      s.dropped ??= { notices: 0, prompts: 0 }
      for (const x of droppedEntries) if (x.at > s.dropped.prompts) s.dropped.prompts = x.at
    }
  },
  'prompt.delivered': (
    s: HubState,
    p: { ids: string[]; deliveredAt: number; via: 'stop_block' | 'context' | 'resume' },
  ) => {
    const ids = new Set(p.ids)
    for (const prompt of s.prompts) {
      if (!ids.has(prompt.id) || prompt.delivered) continue
      prompt.delivered = true
      prompt.deliveredAt = p.deliveredAt
      prompt.deliveredVia = p.via
    }
  },
  /**
   * What the clone's resident resumer reported about a prompt it was handed
   * (docs/MULTIPLAYER.md §7). Separate from `prompt.delivered` because delivery and
   * outcome are separate facts here: the hand-off is what marks it delivered, and the
   * run's result arrives one or more polls later — 'started' first, then 'finished',
   * 'failed' or 'cancelled'. The latest report wins; a prompt with no report is one whose
   * daemon has not answered yet.
   *
   * It also carries the one state the hub authors itself, `cancelling` (§8): the kind is
   * unchanged rather than renamed because a rename would make every WAL line an older hub
   * wrote replay into nothing.
   *
   * `cancelledBy` is sticky. It is set once, by the cancel request, and a later report
   * that omits it keeps the existing value — so the outcome entry can still name who
   * stopped the run. Reading the prior value is deterministic (it is state, not a clock),
   * so replay lands on the same record.
   */
  'prompt.resumeOutcome': (
    s: HubState,
    p: { promptIds: string[]; state: ResumeState; detail?: string; at: number; cancelledBy?: string },
  ) => {
    const ids = new Set(p.promptIds)
    for (const prompt of s.prompts) {
      if (!ids.has(prompt.id)) continue
      const cancelledBy = p.cancelledBy ?? prompt.resume?.cancelledBy
      prompt.resume = {
        state: p.state,
        at: p.at,
        ...(p.detail !== undefined ? { detail: p.detail } : {}),
        ...(cancelledBy !== undefined ? { cancelledBy } : {}),
      }
    }
  },

  // The conductor's durable state (conductor.ts). `by`/`at` are read by nothing here —
  // they ride the payload so the WAL records who flipped the switch and when, the same
  // audit posture as every attributed action. The ??= covers state restored from a
  // snapshot written before the field, like `dropped` above.
  'conductor.set': (s: HubState, p: { configured?: boolean; enabled: boolean; by: string; at: number }) => {
    s.conductor ??= { configured: false, enabled: false }
    if (p.configured !== undefined) s.conductor.configured = p.configured
    s.conductor.enabled = p.enabled
  },
  // One standing dispatch per task, newest wins: the conductor only re-dispatches after
  // the previous target session ended, so a single record is the whole suppression story.
  'conductor.dispatch': (s: HubState, p: { taskId: string; sessionId: string; at: number }) => {
    s.dispatches ??= dict()
    s.dispatches[p.taskId] = { sessionId: p.sessionId, at: p.at }
  },

  // LEGACY (docs/AUTH.md §Compatibility). `machineToken.add` is NOT here — it is
  // replay-only (see replayOnlyMutators below), because the record it writes is a RAW
  // token. Removal stays a live mutation: it is how upgrade.ts retires each surviving
  // value, and retiring one is the only thing left that should ever touch this map.
  'machineToken.remove': (s: HubState, p: { token: string }) => {
    delete s.machineTokens[p.token]
  },

  'cache.set': (s: HubState, p: { cache: keyof HubState['caches']; key: string; value: string }) => {
    s.caches[p.cache][p.key] = p.value
  },

  'hubHealth.adjudicationMs': (s: HubState, p: { ms: number }) => {
    s.hubHealth.lastAdjudicationMs = p.ms
  },
  'hubHealth.degraded': (s: HubState, p: { sessionIds: string[] }) => {
    s.hubHealth.degradedSessions = p.sessionIds
  },
  'hubHealth.fastPath': (s: HubState, p: { stats: FastPathLatency }) => {
    s.hubHealth.fastPath = p.stats
  },

  // Tier-1 denial log (spec Part VIII open problem 3). Recorded on the fast path,
  // amended once the slow-path adjudicator answers for the same pair — a
  // 'co_located' verdict is the evidence that the denial refused safe work.
  'denial.record': (s: HubState, p: { record: DenialRecord }) => {
    s.denials.push(p.record)
    if (s.denials.length > DENIAL_CAP) s.denials = s.denials.slice(-DENIAL_CAP)
  },
  'denial.verdict': (s: HubState, p: { id: string; verdict: AdjudicationVerdict; at: number }) => {
    const record = s.denials.find((d) => d.id === p.id)
    if (!record) return
    record.adjudicationVerdict = p.verdict
    record.adjudicatedAt = p.at
  },
} satisfies Record<string, (s: HubState, p: any) => void>

/**
 * Mutators that exist for REPLAY ALONE: kinds that appear in WAL logs older hubs wrote,
 * applied so those logs still rebuild the same state, and writable by nothing.
 *
 * They live outside `mutators` on purpose, because that is what enforces it: `MutationKind`
 * is `keyof typeof mutators`, so `store.mutate('machineToken.add', …)` is a type error
 * rather than a convention. The one member is the pre-auth machine-token record, which
 * held a RAW secret in HubState and therefore in every WAL line (types.ts MachineToken
 * carries the note on when the whole family can be deleted).
 */
const replayOnlyMutators = {
  'machineToken.add': (s: HubState, p: { token: MachineToken }) => {
    s.machineTokens[p.token.token] = p.token
  },
} satisfies Record<string, (s: HubState, p: any) => void>

export type MutationKind = keyof typeof mutators
export type MutationPayload<K extends MutationKind> = Parameters<(typeof mutators)[K]>[1]

/** Every kind a live mutation may use. Exported so a test can assert what is NOT in it. */
export const MUTATION_KINDS: readonly string[] = Object.keys(mutators)
/** Kinds a WAL may still carry that nothing may write again. */
export const REPLAY_ONLY_KINDS: readonly string[] = Object.keys(replayOnlyMutators)

export class Store {
  state: HubState
  private wal: EventSink | null
  private subscribers = new Set<(rev: number) => void>()

  constructor(initial: HubState, wal: EventSink | null) {
    this.state = initial
    this.wal = wal
  }

  mutate<K extends MutationKind>(kind: K, payload: MutationPayload<K>, at: number): void {
    const fn = mutators[kind] as (s: HubState, p: MutationPayload<K>) => void
    fn(this.state, payload)
    this.state.rev += 1
    if (this.wal && !VOLATILE_KINDS.has(kind)) {
      this.wal.append({ rev: this.state.rev, at, kind, payload })
    }
    for (const sub of this.subscribers) sub(this.state.rev)
  }

  /**
   * Replay path: apply a WAL entry without re-appending or notifying. Replay-only kinds
   * are resolved here and nowhere else, which is what keeps a pre-auth log replaying to
   * the state it built while leaving no way to write one of those lines again.
   */
  applyReplay(entry: WalEntry): void {
    const fn = Object.hasOwn(mutators, entry.kind)
      ? (mutators as Record<string, Mutator>)[entry.kind]
      : Object.hasOwn(replayOnlyMutators, entry.kind)
        ? (replayOnlyMutators as Record<string, Mutator>)[entry.kind]
        : undefined
    // rev advances even for a kind this binary does not know: an older hub replaying a
    // newer WAL must resume appending AFTER the rows it skipped, or its next mutation
    // overwrites the tail it could not read (the (tenant, rev) primary key makes that an
    // INSERT OR REPLACE, not an error).
    this.state.rev = entry.rev
    if (!fn) return // unknown kind from a future/older version: payload skipped, state stays consistent
    ;(fn as (s: HubState, p: unknown) => void)(this.state, entry.payload)
  }

  subscribe(fn: (rev: number) => void): () => void {
    this.subscribers.add(fn)
    return () => this.subscribers.delete(fn)
  }
}
