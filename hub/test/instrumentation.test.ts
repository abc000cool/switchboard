// Instrumentation: the §18 `progress` notice kind (inferred, throttled, dashboard-only),
// the Tier-1 denial log that makes the false-denial rate measurable (Part VIII open
// problem 3) including its offline report, and the fast-path latency window behind the
// spec's sub-50ms claim. Offline: no model, no network, no git.

import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { verifyProvider } from '../src/model/provider.ts'
import { emptyState, Store } from '../src/state.ts'
import { Wal, replayWal } from '../src/wal.ts'
import { createHookHandlers } from '../src/http/hooks.ts'
import { createLatencyWindow, percentile } from '../src/latency.ts'
import { attachVerdict, summarizeDenials } from '../src/denials.ts'
import { createProgressTracker, PROGRESS_EDIT_STRIDE, PROGRESS_MIN_INTERVAL_MS } from '../src/progress.ts'
import { runAdjudication } from '../src/slowpath/adjudicate.ts'
import { registerSession, capturePrompt } from '../src/sessions.ts'
import { releaseLease } from '../src/leases.ts'
import { claimTask, createTask, returnTaskToPool } from '../src/tasks.ts'
import { DENIAL_CAP } from '../src/state.ts'
import type { AskArgs, AskJsonFn } from '../src/model/ask.ts'
import type { DenialRecord, PostToolUseBody, Session, WalEntry } from '../src/types.ts'
import type { SlowPathDeps } from '../src/slowpath/queue.ts'

const REPO = { name: 'demo', remote: 'file:///tmp/demo', baseBranch: 'main', liveBranch: 'switchboard/live' }
const T0 = 1_900_000_000_000

let idCounter = 0
const newId = () => `iid-${++idCounter}`

type Harness = {
  store: Store
  handlers: ReturnType<typeof createHookHandlers>
  jobs: { kind: string; payload: unknown }[]
  at: () => number
  advance: (ms: number) => void
}

function makeHarness(wal: Wal | null = null): Harness {
  const store = new Store(emptyState({ ...REPO }), wal)
  const jobs: { kind: string; payload: unknown }[] = []
  let clock = T0
  const handlers = createHookHandlers({
    store,
    newId,
    now: () => clock,
    repoTree: () => ['src/cart.ts', 'src/checkout.ts'],
    liveTip: () => null,
    enqueue: (job) => jobs.push(job),
  })
  return {
    store,
    handlers,
    jobs,
    at: () => clock,
    advance: (ms: number) => {
      clock += ms
    },
  }
}

function addSession(store: Store, id: string, humanName: string, at = T0): Session {
  return registerSession(
    store,
    {
      sessionId: id,
      cloneId: `clone-${id}`,
      machine: `${humanName}-mbp`,
      humanName,
      cwd: '/repo',
      workBranch: `switchboard/${id.slice(0, 8)}`,
      baseSha: 'base0',
      agentKind: 'claude-code',
      at,
    },
    at,
    // Registration returns how the POST identified itself too; these fixtures
    // exercise no MCP surface, so they take the session and drop the rest.
  ).session
}

function platformEdit(sessionId: string, repoRelPath: string): Record<string, unknown> {
  return {
    session_id: sessionId,
    cwd: '/repo',
    tool_name: 'Edit',
    tool_input: { file_path: `/repo/${repoRelPath}` },
  }
}

function postEdit(h: Harness, sessionId: string, repoRelPath: string): string | undefined {
  return h.handlers.postToolUse({
    sessionId,
    cloneId: `clone-${sessionId}`,
    machine: 'mbp',
    at: h.at(),
    toolName: 'Edit',
    paths: [repoRelPath],
  } as PostToolUseBody).context
}

/** One gated edit end to end: PreToolUse decision, then the PostToolUse report. */
function gatedEdit(h: Harness, sessionId: string, repoRelPath: string): string | undefined {
  h.handlers.preToolUse(platformEdit(sessionId, repoRelPath))
  return postEdit(h, sessionId, repoRelPath)
}

function progressNotices(store: Store) {
  return store.state.notices.filter((n) => n.kind === 'progress')
}

// ---- §18 progress: inferred, throttled, dashboard-only ----

test('progress is inferred every Nth edit, never per edit, and only for a claimed task', () => {
  const h = makeHarness()
  addSession(h.store, 'sess-a', 'Maya')
  createTask(h.store, { id: 'T-01', title: 'Cart API', area: 'backend', suggestedPaths: ['src/cart.ts'] }, T0)

  // No claimed task: edits alone infer nothing — progress is task status (§18).
  for (let i = 0; i < PROGRESS_EDIT_STRIDE + 2; i += 1) {
    h.advance(1_000)
    gatedEdit(h, 'sess-a', 'src/cart.ts')
  }
  assert.equal(progressNotices(h.store).length, 0, 'progress notices need a claimed task')

  claimTask(h.store, 'sess-a', 'T-01', h.at(), newId)

  // The lease already carries edits from above, so the very next edit crosses the stride.
  h.advance(1_000)
  gatedEdit(h, 'sess-a', 'src/cart.ts')
  const first = progressNotices(h.store)
  assert.equal(first.length, 1, 'one progress notice once the stride is crossed')
  assert.equal(first[0]?.toSessionId, 'dashboard')
  assert.match(first[0]?.message ?? '', /T-01 \(Cart API\) in Maya's session: \d+ gated edits/)
  const firstAt = first[0]?.at as number

  // Inside the interval floor, further edits add nothing — not one notice per edit.
  for (let i = 0; i < PROGRESS_EDIT_STRIDE * 3; i += 1) {
    h.advance(1_000)
    gatedEdit(h, 'sess-a', 'src/cart.ts')
  }
  const held = progressNotices(h.store)
  assert.equal(held.length, 1, 'the 30s floor holds the next notice back')
  assert.equal(held[0]?.at, firstAt, 'no new progress notice was queued inside the floor')

  // Past the floor AND past the stride: one fresh notice, and §17 newest-wins dedup
  // means the dashboard carries one live progress line per task rather than a pile.
  h.advance(PROGRESS_MIN_INTERVAL_MS)
  for (let i = 0; i < PROGRESS_EDIT_STRIDE; i += 1) {
    h.advance(100)
    gatedEdit(h, 'sess-a', 'src/cart.ts')
  }
  const after = progressNotices(h.store)
  assert.equal(after.length, 1, 'the newer progress notice replaces the older one for this task')
  assert.ok((after[0]?.at as number) > firstAt, 'the live progress line advanced')
  const edits = Number(/: (\d+) gated edits/.exec(after[0]?.message ?? '')?.[1])
  assert.ok(edits > PROGRESS_EDIT_STRIDE, 'the replacement states the newer edit count')
})

test('the throttle is per task and a changed build signal is its second trigger', () => {
  const store = new Store(emptyState({ ...REPO }), null)
  const tracker = createProgressTracker()
  const sessionA = addSession(store, 'sess-a', 'Maya')
  const sessionB = addSession(store, 'sess-b', 'Dev')
  createTask(store, { id: 'T-01', title: 'Cart API', area: 'backend', suggestedPaths: ['src/cart.ts'] }, T0)
  createTask(store, { id: 'T-02', title: 'Cart UI', area: 'frontend', suggestedPaths: ['src/ui.tsx'] }, T0)
  claimTask(store, sessionA.id, 'T-01', T0, newId)
  claimTask(store, sessionB.id, 'T-02', T0, newId)

  const leaseA = Object.values(store.state.leases).find((l) => l.sessionId === 'sess-a')!
  const leaseB = Object.values(store.state.leases).find((l) => l.sessionId === 'sess-b')!
  store.mutate(
    'lease.refresh',
    { leaseId: leaseA.id, expiresAt: leaseA.expiresAt, editCount: PROGRESS_EDIT_STRIDE },
    T0,
  )
  store.mutate(
    'lease.refresh',
    { leaseId: leaseB.id, expiresAt: leaseB.expiresAt, editCount: PROGRESS_EDIT_STRIDE },
    T0,
  )

  // Two tasks, two independent throttles: neither suppresses the other.
  assert.equal(tracker.observe(store, { sessionId: 'sess-a', now: T0, newId }), true)
  assert.equal(tracker.observe(store, { sessionId: 'sess-b', now: T0, newId }), true)
  assert.equal(progressNotices(store).length, 2)

  // Same task inside the floor: nothing, even with the stride crossed again.
  store.mutate(
    'lease.refresh',
    { leaseId: leaseA.id, expiresAt: leaseA.expiresAt, editCount: PROGRESS_EDIT_STRIDE * 4 },
    T0,
  )
  assert.equal(tracker.observe(store, { sessionId: 'sess-a', now: T0 + 1_000, newId }), false)

  // A build signal that flipped is news even without new edits, once past the floor.
  store.mutate('build.status', { status: 'failing' }, T0)
  const later = T0 + PROGRESS_MIN_INTERVAL_MS + 1
  assert.equal(tracker.observe(store, { sessionId: 'sess-a', now: later, newId }), true)
  const newest = progressNotices(store).at(-1)
  assert.match(newest?.message ?? '', /most recent build signal recorded on this board is failing/)
})

// REGRESSION: the throttle keyed on task.id alone and stored the previous holder's
// editCount — but editCount is per-LEASE. When a task changed hands (an operator
// force_release or cancel_task, a lease TTL lapse, the gone-session sweep, a revert:
// all of them call returnTaskToPool) the successor's lease restarted at 1 while the
// map still held the predecessor's total, so `current - previous >= stride` was
// negative forever and the successor's work was never reported at all.
test('a task that changes hands reports progress again: the throttle follows the lease, not the task', () => {
  const store = new Store(emptyState({ ...REPO }), null)
  const tracker = createProgressTracker()
  addSession(store, 'sess-maya', 'Maya')
  addSession(store, 'sess-dev', 'Dev')
  createTask(store, { id: 'T-01', title: 'Cart API', area: 'backend', suggestedPaths: ['src/cart.ts'] }, T0)

  // Maya runs the task well past the stride, so the recorded count is a big number.
  claimTask(store, 'sess-maya', 'T-01', T0, newId)
  const mayaLease = Object.values(store.state.leases).find((l) => l.sessionId === 'sess-maya')!
  store.mutate('lease.refresh', { leaseId: mayaLease.id, expiresAt: mayaLease.expiresAt, editCount: 30 }, T0)
  assert.equal(tracker.observe(store, { sessionId: 'sess-maya', now: T0, newId }), true)
  assert.equal(progressNotices(store).length, 1)

  // The task goes back to the pool — the exact path force_release, cancel_task,
  // lease expiry, the gone sweep and revert all take.
  releaseLease(store, mayaLease.id, T0 + 1_000)
  returnTaskToPool(store, 'T-01', T0 + 1_000, true)

  // Dev claims it and does its own work. Its lease counter starts from zero.
  const devAt = T0 + 2_000
  claimTask(store, 'sess-dev', 'T-01', devAt, newId)
  const devLease = Object.values(store.state.leases).find((l) => l.sessionId === 'sess-dev')!
  assert.notEqual(devLease.id, mayaLease.id)
  store.mutate(
    'lease.refresh',
    { leaseId: devLease.id, expiresAt: devLease.expiresAt, editCount: PROGRESS_EDIT_STRIDE },
    devAt,
  )

  // A stride of Dev's own edits is a stride, not a debt against Maya's 30.
  assert.equal(
    tracker.observe(store, { sessionId: 'sess-dev', now: devAt + PROGRESS_MIN_INTERVAL_MS + 1, newId }),
    true,
    "the successor's first stride reports, rather than paying off the predecessor's count",
  )
  const newest = progressNotices(store).at(-1)
  assert.match(newest?.message ?? '', /T-01 \(Cart API\) in Dev's session/)

  // The throttle still throttles WITHIN Dev's lease: a changed holder resets the
  // baseline, it does not disable the floor.
  store.mutate(
    'lease.refresh',
    { leaseId: devLease.id, expiresAt: devLease.expiresAt, editCount: PROGRESS_EDIT_STRIDE * 4 },
    devAt,
  )
  assert.equal(
    tracker.observe(store, { sessionId: 'sess-dev', now: devAt + PROGRESS_MIN_INTERVAL_MS + 2, newId }),
    false,
  )
})

// The map had no TTL and no removal path, so every task the hub ever ran stayed in it
// for the life of the process. Entries are bookkeeping for live work only.
test('throttle entries are dropped once a task leaves in_progress', () => {
  const store = new Store(emptyState({ ...REPO }), null)
  const tracker = createProgressTracker()
  addSession(store, 'sess-maya', 'Maya')
  createTask(store, { id: 'T-01', title: 'Cart API', area: 'backend', suggestedPaths: ['src/cart.ts'] }, T0)
  claimTask(store, 'sess-maya', 'T-01', T0, newId)
  const lease = Object.values(store.state.leases).find((l) => l.sessionId === 'sess-maya')!
  store.mutate('lease.refresh', { leaseId: lease.id, expiresAt: lease.expiresAt, editCount: 30 }, T0)
  assert.equal(tracker.observe(store, { sessionId: 'sess-maya', now: T0, newId }), true)

  // Task done, then re-opened and re-claimed by the SAME session on a new lease:
  // with a retained entry this is the same silent-successor bug, minus the handoff.
  store.mutate('task.update', { taskId: 'T-01', patch: { status: 'done' } }, T0 + 1_000)
  releaseLease(store, lease.id, T0 + 1_000)
  // An observe on unrelated traffic is what sweeps the stale entry.
  tracker.observe(store, { sessionId: 'sess-maya', now: T0 + 1_100, newId })
  returnTaskToPool(store, 'T-01', T0 + 2_000, true)

  const again = T0 + 3_000
  claimTask(store, 'sess-maya', 'T-01', again, newId)
  const second = Object.values(store.state.leases).find((l) => l.sessionId === 'sess-maya' && l.status === 'held')!
  store.mutate(
    'lease.refresh',
    { leaseId: second.id, expiresAt: second.expiresAt, editCount: PROGRESS_EDIT_STRIDE },
    again,
  )
  assert.equal(tracker.observe(store, { sessionId: 'sess-maya', now: again, newId }), true)
})

test('no progress notice is ever addressed to a session, and none reaches a hook response', () => {
  const h = makeHarness()
  addSession(h.store, 'sess-a', 'Maya')
  addSession(h.store, 'sess-b', 'Dev')
  createTask(h.store, { id: 'T-01', title: 'Cart API', area: 'backend', suggestedPaths: ['src/cart.ts'] }, T0)
  createTask(h.store, { id: 'T-02', title: 'Checkout', area: 'backend', suggestedPaths: ['src/checkout.ts'] }, T0)
  claimTask(h.store, 'sess-a', 'T-01', T0, newId)
  claimTask(h.store, 'sess-b', 'T-02', T0, newId)

  const contexts: string[] = []
  for (let i = 0; i < 40; i += 1) {
    h.advance(5_000)
    const a = gatedEdit(h, 'sess-a', 'src/cart.ts')
    const b = gatedEdit(h, 'sess-b', 'src/checkout.ts')
    if (a) contexts.push(a)
    if (b) contexts.push(b)
  }

  const progress = progressNotices(h.store)
  assert.ok(progress.length >= 2, 'the run produced progress notices to check')
  for (const notice of progress) {
    assert.equal(notice.toSessionId, 'dashboard', `progress notice addressed to ${notice.toSessionId}`)
  }
  for (const context of contexts) {
    assert.doesNotMatch(context, /gated edits across/, 'a progress line entered an agent push response')
  }
  // Push-budget proof: nothing dashboard-addressed is drainable by any session.
  for (const sessionId of ['sess-a', 'sess-b']) {
    const pending = h.store.state.notices.filter((n) => !n.delivered && n.toSessionId === sessionId)
    assert.equal(pending.filter((n) => n.kind === 'progress').length, 0)
  }
})

test("'progress' has exactly one production emitter and it routes to the dashboard", () => {
  const srcDir = path.join(import.meta.dirname, '..', 'src')
  const emitters: string[] = []
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.ts') && /kind: 'progress'/.test(fs.readFileSync(full, 'utf8'))) {
        emitters.push(path.basename(full))
      }
    }
  }
  walk(srcDir)
  assert.deepEqual(emitters, ['progress.ts'], 'progress notices are emitted from exactly one module')
  const source = fs.readFileSync(path.join(srcDir, 'progress.ts'), 'utf8')
  assert.match(source, /toDashboard\(/)
  assert.doesNotMatch(source, /toSession\(|toRoom\(|routeToDependents\(/)
})

// ---- Tier-1 denial log (Part VIII open problem 3) ----

test('every Tier-1 denial is recorded with both intents, tasks and the path, and lands in the WAL', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-denials-'))
  const walPath = path.join(dir, 'wal.jsonl')
  const wal = new Wal(walPath)
  const h = makeHarness(wal)

  addSession(h.store, 'sess-a', 'Maya')
  addSession(h.store, 'sess-b', 'Dev')
  capturePrompt(h.store, 'sess-a', 'refactor the cart api routes', T0)
  capturePrompt(h.store, 'sess-b', 'add cart spinner states', T0)
  createTask(h.store, { id: 'T-01', title: 'Cart API', area: 'backend', suggestedPaths: [] }, T0)
  createTask(h.store, { id: 'T-02', title: 'Cart UI', area: 'frontend', suggestedPaths: [] }, T0)
  claimTask(h.store, 'sess-a', 'T-01', T0, newId)
  claimTask(h.store, 'sess-b', 'T-02', T0, newId)

  h.handlers.preToolUse(platformEdit('sess-a', 'src/cart.ts'))
  const denied = h.handlers.preToolUse(platformEdit('sess-b', 'src/cart.ts')) as {
    hookSpecificOutput?: { permissionDecision?: string }
  }
  assert.equal(denied.hookSpecificOutput?.permissionDecision, 'deny')

  assert.equal(h.store.state.denials.length, 1)
  const record = h.store.state.denials[0] as DenialRecord
  assert.equal(record.deniedSessionId, 'sess-b')
  assert.equal(record.holderSessionId, 'sess-a')
  assert.equal(record.path, 'src/cart.ts')
  assert.equal(record.deniedIntent, 'add cart spinner states')
  assert.equal(record.holderIntent, 'refactor the cart api routes')
  assert.deepEqual(record.taskIds, { denied: 'T-02', holder: 'T-01' })
  assert.equal(record.adjudicationVerdict, undefined)
  wal.close()

  // The measurement outlives the process: the WAL carries it and replay restores it.
  const lines = fs
    .readFileSync(walPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as WalEntry)
  assert.equal(lines.filter((e) => e.kind === 'denial.record').length, 1)
  const replayed = new Store(emptyState({ ...REPO }), null)
  await replayWal(walPath, (e) => replayed.applyReplay(e))
  assert.equal(replayed.state.denials.length, 1)
  assert.equal((replayed.state.denials[0] as DenialRecord).path, 'src/cart.ts')
})

test('a defer records no denial: only Tier-1 refusals are counted', () => {
  const h = makeHarness()
  addSession(h.store, 'sess-a', 'Maya')
  addSession(h.store, 'sess-b', 'Dev')
  createTask(h.store, { id: 'T-01', title: 'Cart API', area: 'backend', suggestedPaths: [] }, T0)
  createTask(h.store, { id: 'T-02', title: 'Cart UI', area: 'frontend', suggestedPaths: [], dependsOn: ['T-01'] }, T0)
  claimTask(h.store, 'sess-a', 'T-01', T0, newId)
  h.store.mutate('task.update', { taskId: 'T-02', patch: { status: 'in_progress', claimedBy: 'sess-b' } }, T0)
  h.store.mutate('session.task', { sessionId: 'sess-b', taskId: 'T-02' }, T0)

  h.handlers.preToolUse(platformEdit('sess-a', 'src/cart.ts'))
  h.handlers.preToolUse(platformEdit('sess-b', 'src/cart.ts')) // coupled tasks: defer, not deny
  assert.equal(h.store.state.leases[Object.keys(h.store.state.leases)[0] as string]?.deferredEdits.length, 1)
  assert.equal(h.store.state.denials.length, 0)
})

test("the adjudicator's verdict attaches to the denial that triggered it", async () => {
  const h = makeHarness()
  addSession(h.store, 'sess-a', 'Maya')
  addSession(h.store, 'sess-b', 'Dev')
  capturePrompt(h.store, 'sess-a', 'refactor the cart api routes', T0)
  capturePrompt(h.store, 'sess-b', 'add cart spinner states', T0)

  h.handlers.preToolUse(platformEdit('sess-a', 'src/cart.ts'))
  h.handlers.preToolUse(platformEdit('sess-b', 'src/cart.ts'))
  const job = h.jobs.find((j) => j.kind === 'adjudicate')
  assert.ok(job, 'a denial enqueues the adjudication that judges it')

  const askJson: AskJsonFn = async <T>(_args: AskArgs): Promise<T | null> =>
    ({ verdict: 'co_located', splitProposal: 'routes in one lease, spinner markup in the other' }) as T
  const deps: SlowPathDeps = {
    store: h.store,
    newId,
    now: () => T0 + 5_000,
    ask: async () => null,
    askJson,
    repoDir: '/tmp/unused',
  }
  await runAdjudication(deps, job.payload as { sessionA: string; sessionB: string; path: string })

  const record = h.store.state.denials[0] as DenialRecord
  assert.equal(record.adjudicationVerdict, 'co_located')
  assert.equal(record.adjudicatedAt, T0 + 5_000)

  // A second verdict for the same pair does not overwrite the judged record.
  const before = h.store.state.denials.length
  assert.equal(
    attachVerdict(h.store, {
      deniedSessionId: 'sess-b',
      holderSessionId: 'sess-a',
      path: 'src/cart.ts',
      verdict: 'incompatible',
      at: T0 + 9_000,
    }),
    null,
  )
  assert.equal(h.store.state.denials.length, before)
  assert.equal((h.store.state.denials[0] as DenialRecord).adjudicationVerdict, 'co_located')

  // A verdict with no matching denial (the defer case) is a no-op, never a throw.
  assert.equal(
    attachVerdict(h.store, {
      deniedSessionId: 'sess-a',
      holderSessionId: 'sess-b',
      path: 'src/nowhere.ts',
      verdict: 'incompatible',
      at: T0 + 9_000,
    }),
    null,
  )
})

test('the denial log is capped and summarizes to a false-denial rate', () => {
  const store = new Store(emptyState({ ...REPO }), null)
  for (let i = 0; i < DENIAL_CAP + 25; i += 1) {
    store.mutate(
      'denial.record',
      {
        record: {
          id: `d-${i}`,
          at: T0 + i,
          deniedSessionId: 'sess-b',
          holderSessionId: 'sess-a',
          path: i % 3 === 0 ? 'src/cart.ts' : 'src/checkout.ts',
          deniedIntent: 'ui work',
          holderIntent: 'api work',
          taskIds: { denied: 'T-02', holder: 'T-01' },
          ...(i % 4 === 0 ? { adjudicationVerdict: 'co_located' as const } : {}),
          ...(i % 4 === 1 ? { adjudicationVerdict: 'incompatible' as const } : {}),
        },
      },
      T0 + i,
    )
  }
  assert.equal(store.state.denials.length, DENIAL_CAP)
  assert.equal((store.state.denials[0] as DenialRecord).id, 'd-25', 'the oldest records are trimmed first')

  const summary = summarizeDenials(store.state.denials)
  assert.equal(summary.total, DENIAL_CAP)
  assert.equal(summary.adjudicated, summary.coLocated + summary.incompatible)
  assert.ok(summary.falseDenialRate !== null && summary.falseDenialRate > 0 && summary.falseDenialRate < 1)
  assert.equal(summary.topPaths[0]?.path, 'src/checkout.ts', 'the most contended path ranks first')
  assert.equal(summarizeDenials([]).falseDenialRate, null)
})

test('scripts/denial-report.mjs reads a WAL and reports the rate, the totals and the top paths', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-report-'))
  const walPath = path.join(dir, 'wal.jsonl')
  const record = (i: number, p: string): WalEntry => ({
    rev: i,
    at: T0 + i,
    kind: 'denial.record',
    payload: {
      record: {
        id: `d-${i}`,
        at: T0 + i,
        deniedSessionId: 'sess-b',
        holderSessionId: 'sess-a',
        path: p,
        deniedIntent: 'cart spinner states',
        holderIntent: 'cart api routes',
        taskIds: { denied: 'T-02', holder: 'T-01' },
      },
    },
  })
  const verdict = (i: number, v: string): WalEntry => ({
    rev: 100 + i,
    at: T0 + 100 + i,
    kind: 'denial.verdict',
    payload: { id: `d-${i}`, verdict: v, at: T0 + 100 + i },
  })
  const entries: WalEntry[] = [
    record(1, 'src/cart.ts'),
    record(2, 'src/cart.ts'),
    record(3, 'src/cart.ts'),
    record(4, 'src/checkout.ts'),
    record(5, 'src/checkout.ts'),
    verdict(1, 'co_located'),
    verdict(2, 'co_located'),
    verdict(4, 'incompatible'),
    { rev: 200, at: T0, kind: 'session.register', payload: {} },
  ]
  fs.writeFileSync(walPath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n{"torn":')

  const script = path.join(import.meta.dirname, '..', 'scripts', 'denial-report.mjs')
  const run = spawnSync(process.execPath, [script, walPath, '--json'], { encoding: 'utf8', timeout: 30_000 })
  assert.equal(run.status, 0, run.stderr)
  const report = JSON.parse(run.stdout) as {
    total: number
    adjudicated: number
    coLocated: number
    incompatible: number
    falseDenialRate: number
    adjudicationCoverage: number
    topPaths: { key: string; count: number }[]
  }
  assert.equal(report.total, 5)
  assert.equal(report.adjudicated, 3)
  assert.equal(report.coLocated, 2)
  assert.equal(report.incompatible, 1)
  assert.equal(report.falseDenialRate, 2 / 3)
  assert.equal(report.adjudicationCoverage, 3 / 5)
  assert.deepEqual(report.topPaths, [
    { key: 'src/cart.ts', count: 3 },
    { key: 'src/checkout.ts', count: 2 },
  ])

  const text = spawnSync(process.execPath, [script, walPath], { encoding: 'utf8', timeout: 30_000 })
  assert.equal(text.status, 0, text.stderr)
  assert.match(text.stdout, /Tier-1 denials:\s+5/)
  assert.match(text.stdout, /co_located:\s+2/)
  assert.match(text.stdout, /False-denial rate:\s+66\.7%/)
  assert.match(text.stdout, /src\/cart\.ts/)
})

// ---- fast-path latency window ----

test('latency stats are nearest-rank percentiles over the window, with a lifetime count', () => {
  const window = createLatencyWindow(512)
  assert.deepEqual(window.stats(), { count: 0, total: 0, p50: 0, p95: 0, max: 0 })

  for (let i = 100; i >= 1; i -= 1) window.record(i) // recorded out of order on purpose
  const stats = window.stats()
  assert.equal(stats.count, 100)
  assert.equal(stats.total, 100)
  assert.equal(stats.p50, 50)
  assert.equal(stats.p95, 95)
  assert.equal(stats.max, 100)
})

test('the window is a fixed ring: old samples fall out, the lifetime total keeps counting', () => {
  const window = createLatencyWindow(8)
  for (let i = 1; i <= 8; i += 1) window.record(1000) // slow decisions, long past
  for (let i = 1; i <= 8; i += 1) window.record(i) // the newest 8: 1..8
  const stats = window.stats()
  assert.equal(stats.count, 8, 'the window never grows beyond its size')
  assert.equal(stats.total, 16, 'the lifetime count keeps every decision')
  assert.equal(stats.max, 8, 'the 1000ms samples aged out of the window')
  assert.equal(stats.p50, 4)
  assert.equal(stats.p95, 8)

  // A misbehaving clock is not a measurement.
  window.record(Number.NaN)
  window.record(-3)
  assert.equal(window.stats().total, 16)
  assert.equal(window.stats().max, 8)

  assert.equal(percentile([], 0.5), 0)
  assert.equal(percentile([7], 0.95), 7)
})

test('the fast path records one sample per decision and healthz-shaped stats stay sane', () => {
  const h = makeHarness()
  addSession(h.store, 'sess-a', 'Maya')
  assert.equal(h.handlers.latency().total, 0)

  for (let i = 0; i < 12; i += 1) {
    h.advance(50)
    h.handlers.preToolUse(platformEdit('sess-a', 'src/cart.ts'))
  }
  const stats = h.handlers.latency()
  assert.equal(stats.total, 12)
  assert.equal(stats.count, 12)
  assert.ok(stats.p50 >= 0 && stats.p95 >= stats.p50 && stats.max >= stats.p95)
  assert.ok(stats.max < 50, `an in-memory fast-path decision took ${stats.max}ms`)

  // The published copy is what the board and /healthz read.
  h.store.mutate('hubHealth.fastPath', { stats }, h.at())
  assert.deepEqual(h.store.state.hubHealth.fastPath, stats)
})

test('the published latency snapshot stays out of the WAL', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-latency-wal-'))
  const walPath = path.join(dir, 'wal.jsonl')
  const wal = new Wal(walPath)
  const store = new Store(emptyState({ ...REPO }), wal)
  store.mutate('hubHealth.fastPath', { stats: { count: 3, total: 3, p50: 1, p95: 2, max: 2 } }, T0)
  wal.close()
  assert.equal(fs.readFileSync(walPath, 'utf8').trim(), '')
  assert.equal(store.state.hubHealth.fastPath.total, 3)
})

describe('model-key verification (provider.ts)', () => {
  // The startup banner used to print "model: Anthropic (…)" from config alone while the
  // key behind it was dead, and a whole trial ran on silent deterministic fallbacks under
  // a line claiming a model. Verification asks the API itself; these drive it against a
  // local server standing in for an OpenAI-compatible endpoint.
  let server: http.Server
  let base = ''
  let answer: number = 200

  before(async () => {
    server = http.createServer((_req, res) => {
      res.writeHead(answer, { 'content-type': 'application/json' })
      res.end('{}')
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  })

  after(() => server.close())

  test('a working key verifies', async () => {
    answer = 200
    assert.deepEqual(await verifyProvider({ HQ_API_KEY: 'k', HQ_BASE_URL: base }), {
      ok: true,
      detail: 'key verified',
    })
  })

  test('a refused key is stated as refused, not as configured', async () => {
    answer = 401
    assert.deepEqual(await verifyProvider({ HQ_API_KEY: 'dead', HQ_BASE_URL: base }), {
      ok: false,
      detail: 'the key was refused (401)',
    })
  })

  test('an unreachable API is unverified, never called a refusal', async () => {
    const v = await verifyProvider({ HQ_API_KEY: 'k', HQ_BASE_URL: 'http://127.0.0.1:1' }, 500)
    assert.equal(v?.ok, false)
    assert.match(v!.detail, /could not reach/, 'a network failure says nothing about the key')
  })

  test('no key at all is null — there is nothing to verify', async () => {
    assert.equal(await verifyProvider({}), null)
  })
})
