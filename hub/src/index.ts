// switchboard-hub entrypoint: assemble state, WAL replay, git clone, contracts,
// slow path, MCP, board, hook endpoints, and the timers — then listen.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gateCommands, lanAddresses, loadConfig, loadEnvFile, loadOrCreateSecret, selfInvocation, shellArg } from './config.ts'
import { emptyState, Store } from './state.ts'
import { Wal, replayWal } from './wal.ts'
import type { EventSink } from './wal.ts'
import { openStorage, restoreSnapshotState, SNAPSHOT_EVERY } from './storage.ts'
import { createHookHandlers } from './http/hooks.ts'
import { createConductor } from './conductor.ts'
import { createWebhook, teeSink } from './webhook.ts'
import { createReplay } from './http/replay.ts'
import { upCommand } from './up.ts'
import { reportCommand } from './report.ts'
import { createServer } from './http/server.ts'
import { expireLeases, pruneLeases } from './leases.ts'
import { clampLivenessToBoot, livenessSweep, pruneSessions, requestResync, windDownSession } from './sessions.ts'
import { leaseExpired, resyncRequestedFromBoard, syncEventLine } from './messages.ts'
import { queueNotice } from './notices.ts'
import { factLine } from './sanitize.ts'
import { createGuard } from './timers.ts'
import { cancelTask, forceReleaseSession } from './ops.ts'
import { createOperatorRegistry, resolveOperatorDataDir } from './operators.ts'
import { queuePrompt, requestResumeCancel, sweepResumeCancels } from './prompts.ts'
import {
  createTranscriptBudget,
  createTranscriptStore,
  handleTranscriptWrite,
  streamTranscript,
} from './transcripts.ts'
import { toRoom, toSession } from './routing.ts'
import { HubRepo } from './sync/git.ts'
import { runGate } from './sync/buildgate.ts'
import { performSync } from './sync/engine.ts'
import { createReaper } from './sync/reap.ts'
import { performRevert } from './sync/revert.ts'
import { createGitLock } from './sync/lock.ts'
import { updateDivergence } from './sync/divergence.ts'
import { refreshContracts, contractsTouchedBy } from './contracts/registry.ts'
import { onDefinerLeaseGranted, settleSweep, markImplemented } from './contracts/lifecycle.ts'
import { createSlowPath } from './slowpath/queue.ts'
import { runStaleCheck } from './slowpath/stale.ts'
import { ask, askJson } from './model/ask.ts'
import { providerLabel, verifyProvider } from './model/provider.ts'
import { createMcp } from './mcp.ts'
import { createSessionIdentity } from './identity.ts'
import { createBoardRoutes, sanitizeRepo } from './http/board.ts'
import { demoCommand } from './demo.ts'
import { createCloneGate } from './http/clone-gate.ts'
import { createCloneRegistry, createEnrolLimiter, handleEnrol, JOIN_KEY_FILE } from './clones.ts'
import { upgradeLegacyClone } from './upgrade.ts'

async function start(): Promise<void> {
  // Before anything reads process.env: model keys live in a gitignored .env so a
  // public checkout can never carry them. Exported variables still win.
  //
  // Two places, in order: the working directory, then the hub package itself. The
  // documentation says "the key goes in hub/.env", and a hub launched from anywhere
  // else — the demo script, a service manager, a trial harness — used to miss that
  // file silently and come up with provider 'none' while the operator believed the
  // key was configured. The package dir is where the docs point, so it is looked at.
  const packageDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
  const envFile = loadEnvFile() ?? loadEnvFile(process.env, packageDir)
  const config = loadConfig(process.argv.slice(2))
  const newId = () => crypto.randomUUID()
  const now = () => Date.now()

  const repoConfig = {
    name: config.repoKey,
    remote: config.remote,
    baseBranch: config.baseBranch,
    liveBranch: config.liveBranch,
  }
  // SQLite event log + snapshots (storage.ts, SAAS_UPGRADE §1). A runtime without
  // node:sqlite falls back to the JSONL Wal so an ignored engines floor degrades
  // the durability story instead of refusing to start.
  const storage = await openStorage({ dbPath: config.dbPath, legacyWalPath: config.walPath, tenantId: config.repoKey })
  // The webhook observes the persisted event stream through a tee on the Store's
  // sink (webhook.ts) — same events, zero new write paths, and a no-URL webhook is
  // an inert passthrough.
  const webhook = createWebhook(config.webhookUrl)
  let wal: EventSink & { close(): void }
  let store: Store
  if (storage) {
    wal = storage
    const restored = storage.snapshot ? restoreSnapshotState(storage.snapshot.state, repoConfig) : null
    store = new Store(restored ?? emptyState(repoConfig), teeSink(storage, webhook))
    if (restored && storage.snapshot) store.state.rev = storage.snapshot.rev
    const sinceRev = restored && storage.snapshot ? storage.snapshot.rev : 0
    const replayed = storage.replay((e) => store.applyReplay(e), sinceRev)
    if (storage.imported > 0) {
      console.log(`[hub] imported ${storage.imported} wal.jsonl entries into ${config.dbPath} (wal.jsonl.imported keeps the original)`)
    }
    if (storage.legacyIgnored) {
      console.log(`[hub] a wal.jsonl sits next to a non-empty ${config.dbPath} and was ignored — its entries are already rows`)
    }
    if (replayed > 0 || sinceRev > 0) {
      console.log(`[hub] restored rev ${store.state.rev} (snapshot ${sinceRev > 0 ? `at rev ${sinceRev}` : 'none'} + ${replayed} events)`)
    }
    // Snapshot cadence: one per SNAPSHOT_EVERY revs, written synchronously inside
    // the mutation that crossed the line (~100KB of JSON — noise next to a git
    // fork). Replay never triggers this: applyReplay does not notify subscribers.
    let lastSnapshotRev = store.state.rev
    store.subscribe((rev) => {
      if (rev - lastSnapshotRev < SNAPSHOT_EVERY) return
      storage.writeSnapshot(rev, now(), store.state)
      lastSnapshotRev = rev
    })
  } else {
    console.log('[hub] node:sqlite is unavailable in this runtime (engines say >=22.13) — falling back to the JSONL WAL; snapshots and the queryable audit log are off')
    const jsonlWal = new Wal(config.walPath)
    wal = jsonlWal
    store = new Store(emptyState(repoConfig), teeSink(jsonlWal, webhook))
    const replayed = await replayWal(config.walPath, (e) => store.applyReplay(e))
    if (replayed > 0) console.log(`[hub] replayed ${replayed} WAL entries (rev ${store.state.rev})`)
  }
  // session.touch is volatile (never WAL-logged), so replay leaves lastSeen at
  // registration time. Clamp liveness to boot BEFORE any timer fires, or the first
  // sweep tick would walk every live session straight to gone (leases freed, tasks
  // returned) while its owner is mid-edit.
  clampLivenessToBoot(store, now())

  // The conductor exists only when asked for (config.ts `conductor`): an off hub has
  // no subsystem, not a paused one. Its only write path is the operator-prompt queue.
  const conductor = config.conductor ? createConductor({ store, now, newId }) : null

  const repo = new HubRepo({
    // HubRepo appends 'repo' itself, so it takes the DATA dir — handing it
    // config.clonePath nested the clone at <data>/repo/repo while the contract
    // parser read <data>/repo, silently deriving zero contracts in production.
    remote: config.remote,
    dataDir: config.dataDir,
    baseBranch: config.baseBranch,
    liveBranch: config.liveBranch,
    // The ceilings are config, not constants (see git.ts): a clone or a push that
    // takes longer than local plumbing does is normal, and an untunable 20s over
    // both made a slow uplink a fatal startup and every sync an error.
    gitTimeoutMs: config.gitTimeoutMs,
    gitNetworkTimeoutMs: config.gitNetworkTimeoutMs,
    gitMergeTimeoutMs: config.gitMergeTimeoutMs,
  })
  // One HMAC secret; each session's key derives from its id, its registration epoch
  // and the fingerprint of its clone's machine token — the token-less MCP path's
  // credential (identity.ts). The binding is read from state on every check, so an
  // ended session's key stops matching immediately. No key is ever in HubState, so
  // none can ride a board frame.
  const sessionIdentity = createSessionIdentity(
    config.sessionSecret,
    (sessionId) => store.state.sessions[sessionId]?.keyBinding ?? null,
  )
  // Control-tier identity (docs/MULTIPLAYER.md §1): per-human operator tokens, minted
  // by `switchboard-hub operator add`, stored hashed in the data dir, never in HubState.
  const operators = createOperatorRegistry(config.dataDir)
  // Agent-tier identity (docs/AUTH.md): one clone token per checkout, minted by
  // /v1/enroll against the join key, stored hashed in the data dir, never in HubState.
  // Every /v1/hooks/* request presents one — without this the lease registry has an
  // unauthenticated writer, which is the whole ball game.
  const clones = createCloneRegistry(config.dataDir)
  const enrolLimiter = createEnrolLimiter()
  const cloneGate = createCloneGate({
    registry: clones,
    fingerprint: (token) => sessionIdentity.fingerprint(token),
    session: (sessionId) => store.state.sessions[sessionId],
    now,
    // §Compatibility, and only when the operator has not turned it off.
    ...(config.legacyCloneUpgrade
      ? {
          upgradeLegacy: (token: string, at: number) =>
            upgradeLegacyClone(
              { store, registry: clones, fingerprint: (t) => sessionIdentity.fingerprint(t) },
              token,
              at,
            ),
        }
      : {}),
  })
  // Per-session transcript rings (docs/MULTIPLAYER.md §2). Deliberately OUTSIDE
  // HubState: the board-snapshot builders here and in http/board.ts read HubState
  // alone, so ring contents can never enter a snapshot, an SSE snapshot frame, a WAL
  // line or a hub_get_board result. They are served only on the control-tier routes.
  const transcripts = createTranscriptStore()
  // What one clone may cost the hub in ring memory (transcripts.ts). Outside HubState for
  // the same reason the rings are: it is accounting for live memory, and after a restart
  // there is no memory to account for.
  const transcriptBudget = createTranscriptBudget()
  // What /healthz reports. Set once here, read on every request: the health path
  // never shells out to git.
  const readiness: { clone: boolean; liveBranch: string | null } = { clone: false, liveBranch: null }
  // The resolved gate, computed once. With none configured every merge lands on the
  // live branch with nothing having checked it, which is a legitimate configuration and
  // a fact the banner, /healthz and the board's build status all have to carry — the
  // README's "green by construction" is a claim about a hub that has a gate.
  const gate = gateCommands(config)
  // The banner's subcommand lines named the `switchboard-hub` bin, whose target
  // hub/dist/ is gitignored — in a fresh clone that name is a dead end at the exact
  // step that adds the second teammate. This spells out how THIS process can be
  // re-entered, and pins the data dir: the subcommands otherwise re-derive it by
  // scanning ~/.switchboard-hub, which lands on another hub's keys when a --data-dir
  // was given or when more than one hub has run on this machine.
  const hubCommand = (sub: string) => `${selfInvocation()} ${sub} --data-dir ${shellArg(config.dataDir)}`

  // A misconfigured --repo used to print a healthy banner over a hub that could
  // neither merge nor gate anything. Startup states the failure and stops.
  const cloned = await repo.ensureClone()
  if (!cloned.ok) {
    console.error(`[hub] fatal: the clone of ${config.remote} at ${config.clonePath} could not be established: ${cloned.reason}`)
    process.exit(1)
  }
  readiness.clone = true
  const live = await repo.ensureLiveBranch()
  if (!live.ok) {
    console.error(`[hub] fatal: ${config.liveBranch} could not be established from ${config.baseBranch} in ${config.clonePath}: ${live.reason}`)
    process.exit(1)
  }
  readiness.liveBranch = config.liveBranch
  let repoTree = await repo.listTree()
  let liveTip = await repo.tipOf(config.liveBranch)
  refreshContracts(store, config.clonePath, repoTree, now())
  console.log(`[hub] clone ready at ${config.clonePath}; ${repoTree.length} files; ${Object.keys(store.state.contracts).length} contracts derived`)

  const slowDeps = { store, newId, now, ask, askJson, repoDir: config.clonePath }
  const slowpath = createSlowPath(slowDeps)

  const syncDeps = {
    store,
    repo,
    gate: runGate,
    config: { buildCmd: config.buildCmd, testCmd: config.testCmd, gateTimeoutMs: config.gateTimeoutMs },
    enqueue: slowpath.enqueue,
    newId,
    now,
  }

  // One clone, one lock: sync and revert (checkout/merge/gate/push AND the
  // post-green listTree/tipOf/refreshContracts refresh) never interleave, so the
  // gate always tests the tree it will push. Read-only timers stay outside.
  const withGitLock = createGitLock()

  async function doSync(args: { sessionId: string; taskId: string | null; trigger: string }) {
    return withGitLock(async () => {
      const result = await performSync(syncDeps, args as never)
      if (result.result === 'green') {
        repoTree = await repo.listTree()
        liveTip = await repo.tipOf(config.liveBranch)
        refreshContracts(store, config.clonePath, repoTree, now())
        const latest = store.state.syncLog[store.state.syncLog.length - 1]
        if (latest) {
          // §10.5: only landing the DEFINING code implements a contract. A sync
          // touching just consumers must not flip lifecycles or close someone
          // else's settling window; SyncEvent.contractsTouched stays broad for
          // notices and the stale check.
          const defined = contractsTouchedBy(store.state, latest.files).map((c) => c.name)
          if (defined.length > 0) markImplemented(store, defined, now(), newId)
        }
        // §13 severity scaling: a heavily-invalidated session gets pause-and-resync advised,
        // not just a warning — runStaleCheck queues the notices and reports who scored high.
        if (latest) {
          const { flaggedSessions } = await runStaleCheck(slowDeps, { syncEventId: latest.id })
          // requestResync sets the one-shot pull advisory too: without it the lane
          // reads waiting_sync while the clone is never told to pull.
          for (const sid of flaggedSessions) requestResync(store, sid, now())
        }
      }
      return result
    })
  }

  // Work stranded by a session that never released is landed here, through doSync — so
  // a reap holds the same git lock, runs the same gate and takes the same post-green
  // contract refresh as a normal boundary. It is driven from the 5s sweep below and
  // never awaited there: the gate ran ~22s in the trial, and a sweep that waited on it
  // would stop expiring leases and walking liveness for the whole team meanwhile.
  const reaper = createReaper({ store, sync: (args) => doSync(args), newId, now })

  async function doRevert(args: { taskId: string; invoker: string; reason: string }) {
    return withGitLock(async () => {
      const result = await performRevert({ ...syncDeps }, args as never)
      if (result.result === 'green') {
        repoTree = await repo.listTree()
        liveTip = await repo.tipOf(config.liveBranch)
        refreshContracts(store, config.clonePath, repoTree, now())
      }
      return result
    })
  }

  /** Compacted change summary for hub_resync (§9): deterministic, model-free. */
  async function resyncSummary(sessionId: string): Promise<string> {
    const session = store.state.sessions[sessionId]
    const tip = liveTip
    if (!session || !tip) return 'The live branch has no recorded tip yet; nothing to summarize.'
    const files = session.sync.baseSha ? await repo.changedFiles(session.sync.baseSha, tip) : []
    const recent = store.state.syncLog.slice(-8)
    const lines: string[] = []
    lines.push(
      files.length > 0
        ? `Since this session's base, ${files.length} file(s) changed on ${config.liveBranch}: ${files.slice(0, 20).join(', ')}${files.length > 20 ? ', …' : ''}.`
        : `No files have changed on ${config.liveBranch} since this session's base.`,
    )
    for (const ev of recent) {
      const t = store.state.tasks[ev.taskId] ?? null
      lines.push(syncEventLine({ event: ev, bySession: store.state.sessions[ev.sessionId] ?? null, task: t }))
    }
    const touched = contractsTouchedBy(store.state, files)
    if (touched.length > 0) {
      lines.push(
        `Contracts among the changed files: ${touched.map((c) => `${c.name} v${c.version} (${c.lifecycle})`).join('; ')}.`,
      )
    }
    return lines.slice(0, 12).map(factLine).join('\n')
  }

  const hooks = createHookHandlers({
    store,
    newId,
    now,
    repoTree: () => repoTree,
    liveTip: () => liveTip,
    enqueue: slowpath.enqueue,
    onLeaseActivity: ({ lease, now: at }) =>
      onDefinerLeaseGranted(store, { lease, now: at, newId, options: { autoAgreeAdditive: config.autoAgreeAdditive } }),
    identity: sessionIdentity,
    leases: () => config.leases,
    ...(conductor ? { conductor: { onStop: (sessionId: string, at: number) => conductor.onStop(sessionId, at) } } : {}),
    // A clean SessionEnd accelerates the reap of that session's unmerged branch — the
    // same gated, git-locked, ledgered reap the timed window drives from the sweep
    // below, minus the REAP_AFTER_MS wait (sync/reap.ts). Off, the timed window is the
    // only trigger, which is also what a crash-shaped departure gets in both settings.
    ...(config.landOnSessionEnd
      ? { nudgeReap: (sessionId: string, at: number) => reaper.nudge(sessionId, at) }
      : {}),
  })

  const mcp = createMcp({
    store,
    newId,
    now,
    sessionIdentity,
    // `?t=` resolves against the enrolment registry first; the legacy machineTokens map
    // inside mcp.ts covers a checkout that has not been exchanged yet.
    cloneOfToken: (token) => {
      const verified = clones.verify(token)
      if (!verified || verified.revoked) return null
      return { cloneId: verified.record.cloneId, machine: verified.record.machine }
    },
    performSync: doSync,
    performRevert: doRevert,
    resyncSummary,
    contractOptions: { autoAgreeAdditive: config.autoAgreeAdditive },
    onLeaseActivity: ({ lease, now: at }) =>
      onDefinerLeaseGranted(store, { lease, now: at, newId, options: { autoAgreeAdditive: config.autoAgreeAdditive } }),
    boardSnapshot: () => ({
      rev: store.state.rev,
      // Same redaction as the SSE stream: `repo.remote` is a push credential in the
      // documented deployment (§6), and this snapshot is JSON-stringified whole into
      // every agent's context — and from there into model-provider transcripts.
      repo: sanitizeRepo(store.state.repo),
      buildStatus: store.state.buildStatus,
      tasks: Object.values(store.state.tasks),
      sessions: Object.values(store.state.sessions).map((s) => ({
        humanName: s.humanName,
        machine: s.machine,
        status: s.status,
        intent: s.lastPrompt,
        currentTaskId: s.currentTaskId,
        behindLive: s.sync.behindLive,
      })),
      heldScopes: Object.values(store.state.leases)
        .filter((l) => l.status === 'held')
        .map((l) => ({ paths: l.paths, sessionId: l.sessionId, expiresAt: l.expiresAt })),
      contracts: Object.values(store.state.contracts).map((c) => ({
        name: c.name,
        kind: c.kind,
        lifecycle: c.lifecycle,
        version: c.version,
      })),
      // The spec's sub-50ms fast-path claim, measured: hub-side decision milliseconds.
      fastPath: hooks.latency(),
    }),
  })

  const board = createBoardRoutes({
    store,
    boardKey: config.boardKey,
    actions: {
      resync: async (sessionId: string) => {
        const at = now()
        requestResync(store, sessionId, at)
        toSession(
          store,
          sessionId,
          {
            id: newId(),
            kind: 'sync_event',
            severity: 'info',
            message: resyncRequestedFromBoard(config.liveBranch),
            at,
          },
          at,
        )
      },
      revert: (taskId: string, reason: string) => doRevert({ taskId, invoker: 'the board', reason }),
      note: (text: string, toSessionId?: string) => {
        const at = now()
        const draft = { id: newId(), kind: 'info' as const, severity: 'info' as const, message: `Note from the board: ${text}`, at }
        if (toSessionId) toSession(store, toSessionId, draft, at)
        else toRoom(store, draft, at)
      },
    },
  })

  // Replay exists only with SQLite storage (history is the event table) and only when
  // --replay is on. A JSONL-fallback hub states replay: off on /healthz like the flag.
  const replayProvider = config.replayEnabled && storage ? createReplay({ storage, repoConfig }) : null

  // null until verification answers (or when there is no key to verify); healthz carries
  // it so "the model is configured" and "the model is working" stay distinguishable.
  let modelKeyOk: boolean | null = null

  const server = createServer({
    hooks,
    health: () => ({
      ok: readiness.clone && readiness.liveBranch !== null,
      clone: readiness.clone,
      liveBranch: readiness.liveBranch,
      sessions: Object.values(store.state.sessions).filter((s) => s.status !== 'gone').length,
      rev: store.state.rev,
      fastPath: hooks.latency(),
      // Only the count, never the command strings: /healthz is the one unauthenticated
      // route, and an operator's --build/--test line is arbitrary shell that can carry a
      // token. Whether the guarantee is on is the fact a reader needs.
      buildGate: { configured: gate.length > 0, commands: gate.length },
      model: { provider: providerLabel() === 'none' ? 'none' : providerLabel().startsWith('Anthropic') ? 'anthropic' : 'openai_compat', keyOk: modelKeyOk },
      leases: config.leases,
      conductor: conductor ? conductor.status() : 'off',
      replay: replayProvider !== null,
      webhook: webhook.counters(),
      // Outcome counts, not session ids: 'nothing' is silent on the board by design, so
      // without a counter "the reaper checked and found nothing stranded" and "the reaper
      // never ran" read identically from outside — which is exactly how a correct reap
      // was misdiagnosed as the reaper failing.
      reap: reaper.counts(),
    }),
    mcpHandle: (req, res, url) => mcp.handleRequest(req, res, url),
    boardHandle: (req, res, url) => board.handle(req, res, url),
    ...(replayProvider
      ? {
          replay: async (at: number | null) => {
            const slice = await replayProvider.slice(at)
            return slice === null
              ? { status: 404, payload: { ok: false, error: 'No history is recorded yet.' } }
              : { status: 200, payload: slice }
          },
        }
      : {}),
    // The two-tier gate (docs/MULTIPLAYER.md §5): the board key stays the view tier;
    // everything that drives an agent verifies an operator token and is attributed.
    control: { boardKey: config.boardKey, verifyOperator: (token) => operators.verify(token) },
    cloneGate,
    enrolments: {
      enrol: (body, ctx) =>
        handleEnrol(
          {
            registry: clones,
            // Read per attempt, so a rotation on the hub machine needs no restart.
            joinKey: () => loadOrCreateSecret(config.dataDir, JOIN_KEY_FILE),
            limiter: enrolLimiter,
          },
          body as Record<string, unknown>,
          { address: ctx.address, at: now() },
        ),
      list: () => clones.list(),
      revoke: (cloneId, operator) => {
        const at = now()
        if (!clones.revoke(cloneId, at)) {
          return {
            status: 409,
            payload: {
              ok: false,
              error: `No live enrolment has clone id ${cloneId}. GET /v1/enrolments lists the enrolled checkouts.`,
            },
          }
        }
        // Cutting a checkout off means its sessions stop holding the team's files, not
        // merely that its next hook is refused: leases free, in-progress tasks return to
        // the pool, and the board says so. Without this a revoked clone's leases would
        // block peers for their full TTL with no one able to refresh or release them.
        let wound = 0
        for (const session of Object.values(store.state.sessions)) {
          if (session.cloneId !== cloneId || session.status === 'gone') continue
          windDownSession(store, session, at, newId)
          wound += 1
        }
        store.mutate(
          'activity.add',
          {
            entry: {
              at,
              text: `Operator ${operator} revoked the enrolment of clone ${cloneId.slice(0, 8)}; ${wound} of its sessions were wound down and its clone token no longer authenticates.`,
              severity: 'warn',
            },
          },
          at,
        )
        return { status: 200, payload: { ok: true, cloneId, sessionsWoundDown: wound } }
      },
    },
    // Control actions exist on no agent surface: force-release, cancel and prompts
    // move scope between sessions or steer one, so they take the per-human credential.
    ops: {
      forceRelease: ({ sessionId, reason, operator }) =>
        forceReleaseSession(store, { sessionId, reason, operator, at: now(), newId }),
      cancelTask: ({ taskId, reason, operator }) =>
        cancelTask(store, { taskId, reason, operator, at: now(), newId }),
      // A prompt for an ENDED session is accepted when that session's clone has a
      // resident `switchboard serve` to resume it, and refused with the reason when it
      // has none (docs/MULTIPLAYER.md §7). The registry is the hooks' own — one instance,
      // fed by the same polls that hand the work back out.
      queuePrompt: ({ sessionId, text, operator }) => {
        const at = now()
        const result = queuePrompt(store, {
          sessionId,
          text,
          operator,
          at,
          newId,
          resumable: (cloneId) => hooks.resumers.resumable(cloneId, at),
        })
        return result.ok ? { ok: true, promptId: result.prompt.id } : result
      },
      // Stopping a running resume (docs/MULTIPLAYER.md §8). The registry is the same one
      // the polls feed, so "is that clone running that session" is answered by what the
      // daemon itself last stated, and the cancel rides its next poll.
      ...(conductor
        ? {
            conductorSet: ({ enabled, operator }: { enabled: boolean; operator: string }) =>
              conductor.setEnabled(enabled, operator),
          }
        : {}),
      cancelResume: ({ sessionId, operator }) => {
        const at = now()
        return requestResumeCancel(store, {
          sessionId,
          operator,
          at,
          newId,
          resumer: (cloneId) => hooks.resumers.view(cloneId, at),
        })
      },
    },
    // The panel's control-tier read of a session learns whether that session's clone can
    // be woken; the board snapshot stays HubState alone.
    sessionResumable: (sessionId) => {
      const session = store.state.sessions[sessionId]
      return session !== undefined && hooks.resumers.resumable(session.cloneId, now())
    },
    transcripts: {
      write: (body, writer) =>
        handleTranscriptWrite(
          { transcripts, sessions: () => store.state.sessions, budget: transcriptBudget, now },
          body,
          writer,
        ),
      ring: (sessionId) => transcripts.ring(sessionId),
      stream: (sessionId, res, after) => streamTranscript(transcripts, sessionId, res, after),
    },
    // The board panel's revert is control-gated in http/server.ts; the operator's name
    // rides into the sync engine so the revert lands attributed like every control action.
    boardRevert: (taskId, reason, operator) => doRevert({ taskId, invoker: `operator ${operator}`, reason }),
  })

  // The latency window is read on the hot path and published on a timer: measuring costs
  // one clock read and one ring slot, and the board learns the numbers at sweep cadence
  // instead of on every decision. Publishing only on change keeps an idle hub's rev still.
  let publishedDecisions = -1
  const publishFastPathStats = (at: number): void => {
    const stats = hooks.latency()
    if (stats.total === publishedDecisions) return
    publishedDecisions = stats.total
    store.mutate('hubHealth.fastPath', { stats }, at)
  }

  const guard = createGuard()
  const timers = [
    // Each step under its own guard: a session record one step chokes on must not stop
    // the others from expiring leases or landing work.
    setInterval(() => {
      const at = now()
      guard('fast-path stats', () => publishFastPathStats(at))
      // expireLeases drains each expired lease's deferredEdits into sequencing
      // notices itself (the defer promise survives a TTL lapse); this loop adds
      // the dashboard bookkeeping line.
      guard('lease expiry', () => {
        for (const lease of expireLeases(store, at, newId)) {
          const holder = store.state.sessions[lease.sessionId] ?? null
          const task = lease.taskId ? (store.state.tasks[lease.taskId] ?? null) : null
          queueNotice(
            store,
            {
              id: newId(),
              toSessionId: 'dashboard',
              kind: 'info',
              severity: 'info',
              message: leaseExpired({ lease, holder, task }),
              relatedSessionId: lease.sessionId,
              relatedPaths: lease.paths,
              at,
              delivered: false,
            },
            at,
          )
        }
      })
      guard('liveness sweep', () => livenessSweep(store, at, newId))
      // A session's work is not landed by its leases being freed. Without this call the
      // 'gone' transition above is wired to nothing, and a session that ends mid-edit
      // takes every commit it made with it (sync/reap.ts).
      guard('reap sweep', () => reaper.sweep(at))
      // A cancel whose clone stopped polling is resolved rather than left as an
      // intention: the daemon that owed the answer is gone, and §8's `cancelling` is not
      // a state a prompt may rest in (prompts.ts states what is and is not observed).
      guard('resume-cancel sweep', () =>
        sweepResumeCancels(store, { at, resident: (cloneId) => hooks.resumers.resident(cloneId, at) }),
      )
      // Nothing else in the model shrinks: without this, every departed session and
      // every ended lease rides the board payload, the SSE frames and the WAL replay
      // forever. Tasks are kept on purpose — they are the board's memory.
      // A pruned session takes its transcript ring with it: the ring is keyed by a
      // session the hub no longer knows, so nothing else would ever free it.
      guard('prune', () => {
        for (const sessionId of pruneSessions(store, at, (id) => reaper.isReaping(id))) {
          transcripts.drop(sessionId)
          transcriptBudget.release(sessionId)
        }
        pruneLeases(store, at)
      })
    }, 5_000),
    setInterval(() => guard('settle sweep', () => settleSweep(store, now(), newId)), 1_000),
    setInterval(() => guard('divergence', () => updateDivergence(store, repo, now())), 30_000),
  ]
  for (const t of timers) t.unref()

  server.listen(config.port, () => {
    console.log(`[hub] switchboard-hub listening on :${config.port}`)
    console.log(`[hub] repo: ${config.remote} (base ${config.baseBranch} → ${config.liveBranch})`)
    // Teammates on other machines cannot reach localhost, and the hub URL is baked
    // into files `switchboard init` commits — so the reachable address is printed
    // here rather than left for someone to work out mid-demo. When the operator
    // stated where this hub is actually reachable (--public-url: a Tailscale name,
    // a reverse proxy), that address IS the answer and the LAN guesses would only
    // compete with it — a remote teammate is on none of these interfaces.
    if (config.publicUrl !== undefined) {
      console.log(`[hub] board: ${config.publicUrl}/board#k=${config.boardKey}`)
      console.log(`[hub]   on this machine: http://localhost:${config.port}/board#k=${config.boardKey}`)
    } else {
      console.log(`[hub] board: http://localhost:${config.port}/board#k=${config.boardKey}`)
      for (const addr of lanAddresses()) {
        console.log(`[hub]   from another machine: http://${addr}:${config.port}/board#k=${config.boardKey}`)
      }
    }
    // Stated at every start, in both shapes: a hub with no gate merges exactly as
    // readily as a gated one, and the only place that difference is visible before the
    // first merge lands is here.
    console.log(
      gate.length > 0
        ? `[hub] build gate: ${gate.join(' && ')} — run in the hub clone at every sync point; a merge that fails it is held with its author`
        : `[hub] build gate: none — neither --build nor --test was given, so every merge lands on ${config.liveBranch} unverified and the build status reads unknown rather than passing`,
    )
    // Same honesty discipline as the gate line: a guarantee that can silently evaporate
    // must be stated, so the active lease mode is one factual line at every start.
    console.log(
      config.leases === 'strict'
        ? '[hub] leases: strict — a cross-clone edit to a leased path is denied pre-emptively while the lease is held'
        : '[hub] leases: advisory — a cross-clone overlap is allowed and adjudicated; an edit is denied only on recorded evidence (an incompatible verdict, or a merge conflict on the path within the last 30 minutes)',
    )
    const joinBase = config.publicUrl ?? `http://${lanAddresses()[0] ?? '<this-host>'}:${config.port}`
    console.log(`[hub] agents join with: switchboard init --hub ${joinBase}`)
    if (conductor) {
      console.log(
        conductor.status() === 'paused'
          ? '[hub] conductor: PAUSED — open tasks are not being dispatched; POST /v1/control/conductor {enabled:true} resumes'
          : '[hub] conductor: on — open, unblocked tasks are dispatched to idle sessions at turn boundaries (control tier can pause)',
      )
    }
    if (config.webhookUrl) {
      console.log(`[hub] webhook: room events post to ${new URL(config.webhookUrl).host}`)
    }
    if (!replayProvider) {
      console.log(`[hub] replay: off${config.replayEnabled ? ' (needs the SQLite event log; this runtime fell back to JSONL)' : ''}`)
    }
    // The join key is not printed with the board URL on purpose: the board key is meant
    // to be shown on a wall, and this one buys write access to the lease registry.
    console.log(
      `[hub] enrolment: ${clones.list().filter((c) => c.revokedAt === undefined).length} clone(s) enrolled; \`${hubCommand('join-key')}\` prints the key a new checkout joins with${config.legacyCloneUpgrade ? '' : '; legacy machineToken upgrades are refused (--no-legacy-upgrade)'}`,
    )
    const operatorCount = operators.list().length
    console.log(
      operatorCount === 0
        ? `[hub] operators: none registered — \`${hubCommand('operator add <name>')}\` mints a control token (drives sessions from the board)`
        : `[hub] operators: ${operators.list().map((o) => o.name).join(', ')} — control links add \`&op=<token>\` to the board URL`,
    )
    console.log(
      providerLabel() === 'none'
        ? '[hub] model: none — adjudication, semantic conflicts and packets use their deterministic fallbacks'
        : `[hub] model: ${providerLabel()}${envFile ? ` (key from ${envFile})` : ''}`,
    )
    // The line above is what the CONFIG says; this asks the API whether the key works. In
    // a trial the two disagreed — a dead key behind a confident banner — and every
    // adjudication silently fell back while the operator believed a model was on. The
    // verification never blocks startup, and an unreachable API is reported as
    // unverified rather than as a refusal.
    guard('model check', async () => {
      const v = await verifyProvider()
      modelKeyOk = v === null ? null : v.ok
      if (v !== null && !v.ok) {
        console.log(`[hub] model: ${v.detail} — adjudication, semantic conflicts and packets are running their deterministic fallbacks`)
      }
    })
  })

  const shutdown = () => {
    console.log('[hub] shutting down')
    server.close()
    slowpath.stop()
    // A parting snapshot makes the next cold start a ~zero-event replay. Crash
    // shutdowns skip it and replay the tail since the last cadence snapshot —
    // that is the whole design.
    if (storage) storage.writeSnapshot(store.state.rev, now(), store.state)
    wal.close()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

/**
 * `switchboard-hub operator add <name> | list | revoke <name>` — operator tokens are
 * minted here, on the hub machine, never over HTTP (docs/MULTIPLAYER.md §1). The
 * registry re-reads its file on every verify, so these commands take effect on a
 * running hub without a restart.
 *
 * Every usage line below re-derives the invocation rather than naming the bin: whoever
 * is reading it got here somehow, and that is the way that works on this machine.
 */
function operatorCommand(argv: string[]): number {
  const resolved = resolveOperatorDataDir(argv.slice(1))
  if (!resolved.ok) {
    console.error(`[hub] ${resolved.error}`)
    return 1
  }
  const registry = createOperatorRegistry(resolved.dir)
  const sub = argv[0]
  const name = argv[1] && !argv[1].startsWith('--') ? argv[1] : undefined
  switch (sub) {
    case 'add': {
      if (!name) {
        console.error(`[hub] Usage: ${selfInvocation()} operator add <name> [--repo <url> | --data-dir <dir>]`)
        return 1
      }
      const result = registry.add(name, { at: Date.now() })
      if (!result.ok) {
        console.error(`[hub] ${result.error}`)
        return 1
      }
      console.log(`[hub] operator ${name} added (${resolved.dir}/operators.json holds the sha256 hash, never the token).`)
      console.log(`[hub] token, shown once: ${result.token}`)
      console.log(`[hub] a control link is the board URL with \`&op=${result.token}\` appended to the #k= hash; HTTP callers may send it as an Authorization bearer header instead.`)
      return 0
    }
    case 'list': {
      const all = registry.list()
      if (all.length === 0) {
        console.log(`[hub] no operators are registered. \`${selfInvocation()} operator add <name>\` mints a token.`)
        return 0
      }
      for (const op of all) console.log(`[hub] ${op.name}  (added ${new Date(op.createdAt).toISOString()})`)
      return 0
    }
    case 'revoke': {
      if (!name) {
        console.error(`[hub] Usage: ${selfInvocation()} operator revoke <name> [--repo <url> | --data-dir <dir>]`)
        return 1
      }
      if (!registry.revoke(name)) {
        console.error(`[hub] no operator named ${name} exists in ${resolved.dir}/operators.json.`)
        return 1
      }
      console.log(`[hub] operator ${name} revoked; the token stops verifying immediately.`)
      return 0
    }
    default:
      console.error(`[hub] Usage: ${selfInvocation()} operator add <name>|list|revoke <name> [--repo <url> | --data-dir <dir>]`)
      return 1
  }
}

/**
 * `switchboard-hub join-key [--rotate]` — the enrolment secret a teammate's checkout
 * exchanges for its own clone token (docs/AUTH.md). It lives beside board.key at mode
 * 0600 and is read from disk on every enrolment attempt, so a rotation takes effect on a
 * running hub: the old key stops enrolling immediately, and every clone token already
 * minted keeps working, because a clone token is not derived from it.
 */
export function joinKeyCommand(argv: string[]): number {
  const resolved = resolveOperatorDataDir(argv)
  if (!resolved.ok) {
    console.error(`[hub] ${resolved.error}`)
    return 1
  }
  const file = path.join(resolved.dir, JOIN_KEY_FILE)
  if (argv.includes('--rotate')) {
    try {
      fs.rmSync(file, { force: true })
    } catch (err) {
      console.error(`[hub] ${file} could not be removed: ${String(err)}`)
      return 1
    }
  }
  const key = loadOrCreateSecret(resolved.dir, JOIN_KEY_FILE)
  console.log(`[hub] join key: ${key}`)
  console.log(`[hub] a checkout joins with: switchboard join --hub <hub-url> --key ${key}`)
  console.log(
    `[hub] the key is at ${file} (mode 0600) and is read on every enrolment; \`join-key --rotate\` replaces it without a hub restart, and already-minted clone tokens are unaffected.`,
  )
  return 0
}

const cmd = process.argv[2]
if (cmd === 'start') {
  start().catch((err) => {
    console.error('[hub] fatal:', err)
    process.exit(1)
  })
} else if (cmd === 'operator') {
  process.exit(operatorCommand(process.argv.slice(3)))
} else if (cmd === 'join-key') {
  process.exit(joinKeyCommand(process.argv.slice(3)))
} else if (cmd === 'demo') {
  demoCommand(process.argv.slice(3), selfInvocation())
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error('[hub] demo failed:', err)
      process.exit(1)
    })
} else if (cmd === 'up') {
  upCommand(process.argv.slice(3), selfInvocation())
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error('[hub] up failed:', err)
      process.exit(1)
    })
} else if (cmd === 'report') {
  reportCommand(process.argv.slice(3))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error('[hub] report failed:', err)
      process.exit(1)
    })
} else {
  // Asked for, the usage is the answer: stdout, exit 0. Printed because the command was
  // not one, it is an error: stderr, exit 1.
  const asked = cmd === undefined || ['help', '--help', '-h'].includes(cmd)
  const self = selfInvocation()
  const usage = [
    `Usage: ${self} start --repo <git-url-or-path> [--base main] [--port 7420] [--build "<cmd>"] [--test "<cmd>"] [--leases advisory|strict] [--data-dir <dir>] [--no-legacy-upgrade]`,
    `       ${self} operator add <name>|list|revoke <name> [--repo <url> | --data-dir <dir>]`,
    `       ${self} join-key [--rotate] [--repo <url> | --data-dir <dir>]`,
    `       ${self} demo [--clones 2] [--dir <dir>] [--port 7420] [--leases advisory|strict] [--stop]`,
    `       ${self} up [--port 7420] [--public-url <url>] [--build "<cmd>"] [--test "<cmd>"] [--leases advisory|strict] [--stop]   (run at your repo root)`,
    `       ${self} report [--repo <url> | --data-dir <dir>] [--since 24h|7d|<ISO>] [--json]`,
  ].join('\n')
  if (asked) console.log(usage)
  else console.error(`[hub] Unknown command: ${cmd}\n${usage}`)
  process.exit(asked ? 0 : 1)
}
