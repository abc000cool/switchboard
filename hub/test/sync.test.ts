// Sync engine integration tests — real git, fully offline: a bare origin repo plus
// a seeded work clone in a mkdtemp fixture drive HubRepo + performSync end to end.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { Store, emptyState } from '../src/state.ts'
import type { Session } from '../src/types.ts'
import { createTask, claimTask } from '../src/tasks.ts'
import { HubRepo } from '../src/sync/git.ts'
import { runGate } from '../src/sync/buildgate.ts'
import { performSync, type SyncDeps } from '../src/sync/engine.ts'
import { performRevert } from '../src/sync/revert.ts'
import { updateDivergence } from '../src/sync/divergence.ts'

const T0 = 1_700_000_000_000

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

type Fixture = {
  root: string
  origin: string
  seed: string
  repo: HubRepo
  sessionBranch: string
  mainSha: string
  branchTip: string
}

function makeFixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swb-sync-'))
  const origin = path.join(root, 'origin.git')
  fs.mkdirSync(origin)
  git(origin, 'init', '--bare', '--initial-branch=main')

  const seed = path.join(root, 'seed')
  fs.mkdirSync(seed)
  git(seed, 'init', '--initial-branch=main')
  git(seed, 'config', 'user.name', 'Test')
  git(seed, 'config', 'user.email', 'test@example.invalid')
  git(seed, 'config', 'commit.gpgsign', 'false')
  fs.writeFileSync(path.join(seed, 'README.md'), 'hello\n')
  git(seed, 'add', '.')
  git(seed, 'commit', '-m', 'init')
  git(seed, 'remote', 'add', 'origin', origin)
  git(seed, 'push', '-u', 'origin', 'main')
  const mainSha = git(seed, 'rev-parse', 'HEAD')

  const sessionBranch = 'switchboard/sessA000'
  git(seed, 'checkout', '-b', sessionBranch)
  fs.mkdirSync(path.join(seed, 'src'), { recursive: true })
  fs.writeFileSync(path.join(seed, 'src', 'a.ts'), 'export const a = 1\n')
  git(seed, 'add', '.')
  git(seed, 'commit', '-m', '[switchboard] session=sessA task=T-01 add a')
  fs.writeFileSync(path.join(seed, 'src', 'b.ts'), 'export const b = 2\n')
  git(seed, 'add', '.')
  git(seed, 'commit', '-m', '[switchboard] session=sessA task=T-01 add b')
  git(seed, 'push', '-u', 'origin', sessionBranch)
  const branchTip = git(seed, 'rev-parse', 'HEAD')

  const repo = new HubRepo({
    remote: origin,
    dataDir: path.join(root, 'hub'),
    baseBranch: 'main',
    liveBranch: 'switchboard/live',
  })
  return { root, origin, seed, repo, sessionBranch, mainSha, branchTip }
}

async function readyRepo(fx: Fixture): Promise<void> {
  const cloned = await fx.repo.ensureClone()
  assert.equal(cloned.ok, true)
  const live = await fx.repo.ensureLiveBranch()
  assert.equal(live.ok, true)
}

function makeStore(): Store {
  return new Store(
    emptyState({ name: 'fixture', remote: 'local', baseBranch: 'main', liveBranch: 'switchboard/live' }),
    null,
  )
}

function addSession(store: Store, id: string, human: string, workBranch: string, baseSha: string): void {
  const session: Session = {
    id,
    humanId: human.toLowerCase(),
    humanName: human,
    machine: `${human.toLowerCase()}-mbp`,
    cloneId: `clone-${id}`,
    agentKind: 'claude-code',
    status: 'active',
    lastSeen: T0,
    lastPrompt: '',
    currentTaskId: null,
    color: '#ffffff',
    sync: { workBranch, baseSha, behindLive: 0, lastPullAt: T0, lastPullOk: true },
    health: { state: 'working' },
  }
  store.mutate('session.register', { session }, T0)
}

function makeDeps(
  store: Store,
  repo: HubRepo,
  testCmd: string | undefined,
  jobs: { kind: string; payload: unknown }[],
): SyncDeps {
  let n = 0
  let t = T0
  return {
    store,
    repo,
    gate: runGate,
    config: { testCmd, gateTimeoutMs: 30_000 },
    enqueue: (job) => jobs.push(job),
    newId: () => `id-${++n}`,
    now: () => (t += 1000),
  }
}

/** Standard board: Ansh (sessA) on the session branch with T-01 claimed, Maya (sessB) watching. */
function seedBoard(store: Store, fx: Fixture): void {
  addSession(store, 'sessA', 'Ansh', fx.sessionBranch, fx.mainSha)
  addSession(store, 'sessB', 'Maya', 'switchboard/sessB000', fx.mainSha)
  createTask(store, { id: 'T-01', title: 'add a and b', area: 'backend', suggestedPaths: ['src/a.ts', 'src/b.ts'] }, T0)
  const claim = claimTask(store, 'sessA', 'T-01', T0, () => 'lease-1')
  assert.equal(claim.ok, true)
}

test('green path: squash-merge to live, task done, deferred edit drains to a sequencing notice', async () => {
  const fx = makeFixture()
  await readyRepo(fx)
  assert.equal(await fx.repo.tipOf('switchboard/live'), fx.mainSha)

  const store = makeStore()
  seedBoard(store, fx)
  // A registered contract defined in a synced file — must show up in contractsTouched.
  store.mutate(
    'contract.upsert',
    {
      contract: {
        id: 'c1',
        kind: 'type',
        name: 'AExport',
        definedIn: 'src/a.ts',
        consumedBy: ['src/ui.tsx'],
        version: 1,
        lastChangedBy: null,
        lifecycle: 'implemented',
        parties: [],
      },
    },
    T0,
  )
  // Maya's edit is queued behind Ansh's lease (defer-over-deny).
  store.mutate(
    'lease.defer',
    { leaseId: 'lease-1', edit: { sessionId: 'sessB', path: 'src/a.ts', toolName: 'Edit', at: T0 } },
    T0,
  )

  const jobs: { kind: string; payload: unknown }[] = []
  const deps = makeDeps(store, fx.repo, 'exit 0', jobs)
  const out = await performSync(deps, { sessionId: 'sessA', taskId: 'T-01', trigger: 'task_done' })
  assert.equal(out.result, 'green')
  const sha = out.result === 'green' ? out.sha : ''

  // Origin's live branch advanced to the squash commit.
  git(fx.seed, 'fetch', 'origin')
  assert.equal(git(fx.seed, 'rev-parse', 'origin/switchboard/live'), sha)

  const t01 = store.state.tasks['T-01']!
  assert.equal(t01.status, 'done')
  assert.equal(t01.liveSha, sha)
  assert.deepEqual(t01.commitRange, { from: fx.mainSha, to: fx.branchTip })
  assert.ok(t01.summary?.includes('2 files'))
  assert.equal(store.state.sessions['sessA']!.currentTaskId, null)

  // Lease released; deferred edit became a sequencing notice for Maya.
  assert.equal(store.state.leases['lease-1']!.status, 'released')
  const seqNotice = store.state.notices.find((n) => n.toSessionId === 'sessB' && n.kind === 'sequencing')
  assert.ok(seqNotice)
  assert.match(seqNotice!.message, /released/)
  assert.match(seqNotice!.message, /T-01/)

  // One-line sync_event broadcast reached the other live session.
  const broadcast = store.state.notices.find((n) => n.toSessionId === 'sessB' && n.kind === 'sync_event')
  assert.ok(broadcast)
  assert.match(broadcast!.message, /src\/a\.ts/)

  const event = store.state.syncLog.at(-1)!
  assert.equal(event.kind, 'merge')
  assert.equal(event.buildResult, 'green')
  assert.equal(event.sha, sha)
  assert.deepEqual([...event.files].sort(), ['src/a.ts', 'src/b.ts'])
  assert.deepEqual(event.contractsTouched, ['AExport'])

  assert.equal(store.state.buildStatus, 'passing')
  assert.deepEqual(
    jobs.map((j) => j.kind),
    ['handoff', 'integration_check', 'stale_context'],
  )

  // Repo helpers over the new live tip.
  const tree = await fx.repo.listTree()
  assert.ok(tree.includes('src/a.ts') && tree.includes('src/b.ts'))
  assert.deepEqual((await fx.repo.changedFiles(fx.mainSha, sha)).sort(), ['src/a.ts', 'src/b.ts'])

  // Nothing new on the branch → second sync is a no-op (empty squash detected).
  const again = await performSync(deps, { sessionId: 'sessA', taskId: null, trigger: 'resync' })
  assert.equal(again.result, 'noop')
})

test('red path: failing gate holds the merge, task stays in progress, lease retained', async () => {
  const fx = makeFixture()
  await readyRepo(fx)
  const store = makeStore()
  seedBoard(store, fx)

  const jobs: { kind: string; payload: unknown }[] = []
  const deps = makeDeps(store, fx.repo, 'echo boom && exit 1', jobs)
  const out = await performSync(deps, { sessionId: 'sessA', taskId: 'T-01', trigger: 'task_done' })
  assert.equal(out.result, 'red')

  assert.equal(store.state.tasks['T-01']!.status, 'in_progress')
  assert.equal(store.state.leases['lease-1']!.status, 'held')
  assert.equal(store.state.buildStatus, 'failing')
  assert.equal(jobs.length, 0)

  const notice = store.state.notices.find((n) => n.toSessionId === 'sessA' && n.severity === 'block')
  assert.ok(notice)
  assert.match(notice!.message, /Build failed at sync point for T-01/)
  assert.match(notice!.message, /boom/)

  // Origin live unchanged; hub clone reset clean back to origin's live tip.
  git(fx.seed, 'fetch', 'origin')
  assert.equal(git(fx.seed, 'rev-parse', 'origin/switchboard/live'), fx.mainSha)
  assert.equal(git(fx.repo.dir, 'rev-parse', 'HEAD'), fx.mainSha)
  assert.equal(git(fx.repo.dir, 'status', '--porcelain'), '')
})

test('revert path: green revert lands, task returns to open, room hears a finding', async () => {
  const fx = makeFixture()
  await readyRepo(fx)
  const store = makeStore()
  seedBoard(store, fx)

  const jobs: { kind: string; payload: unknown }[] = []
  const deps = makeDeps(store, fx.repo, 'exit 0', jobs)
  const synced = await performSync(deps, { sessionId: 'sessA', taskId: 'T-01', trigger: 'task_done' })
  assert.equal(synced.result, 'green')
  jobs.length = 0

  const out = await performRevert(deps, { taskId: 'T-01', invoker: 'Maya (board)', reason: 'wrong data model' })
  assert.equal(out.result, 'green')
  const revertSha = out.result === 'green' ? out.sha : ''

  git(fx.seed, 'fetch', 'origin')
  assert.equal(git(fx.seed, 'rev-parse', 'origin/switchboard/live'), revertSha)
  const tree = await fx.repo.listTree()
  assert.ok(!tree.includes('src/a.ts') && !tree.includes('src/b.ts'))

  const t01 = store.state.tasks['T-01']!
  assert.equal(t01.status, 'open')
  assert.equal(t01.claimedBy, null)

  const event = store.state.syncLog.at(-1)!
  assert.equal(event.kind, 'revert')
  assert.equal(event.buildResult, 'green')
  assert.deepEqual([...event.files].sort(), ['src/a.ts', 'src/b.ts'])

  const finding = store.state.notices.find((n) => n.toSessionId === 'sessB' && n.kind === 'finding')
  assert.ok(finding)
  assert.match(finding!.message, /reverted/)
  assert.match(finding!.message, /wrong data model/)

  assert.equal(store.state.buildStatus, 'passing')
  assert.deepEqual(
    jobs.map((j) => j.kind),
    ['stale_context'],
  )

  // A second revert of the now-open task is refused: nothing of it is on live anymore.
  const again = await performRevert(deps, { taskId: 'T-01', invoker: 'Maya (board)', reason: 'again' })
  assert.equal(again.result, 'error')
})

test('revert red path: failing gate holds the revert, live and task state unchanged', async () => {
  const fx = makeFixture()
  await readyRepo(fx)
  const store = makeStore()
  seedBoard(store, fx)

  const jobs: { kind: string; payload: unknown }[] = []
  const green = makeDeps(store, fx.repo, 'exit 0', jobs)
  const synced = await performSync(green, { sessionId: 'sessA', taskId: 'T-01', trigger: 'task_done' })
  assert.equal(synced.result, 'green')
  const mergeSha = synced.result === 'green' ? synced.sha : ''

  const red = makeDeps(store, fx.repo, 'exit 1', jobs)
  const out = await performRevert(red, { taskId: 'T-01', invoker: 'Maya (board)', reason: 'nope' })
  assert.equal(out.result, 'red')

  assert.equal(store.state.tasks['T-01']!.status, 'done')
  assert.equal(store.state.buildStatus, 'failing')
  git(fx.seed, 'fetch', 'origin')
  assert.equal(git(fx.seed, 'rev-parse', 'origin/switchboard/live'), mergeSha)
  assert.equal(git(fx.repo.dir, 'status', '--porcelain'), '')

  const notice = store.state.notices.find((n) => n.toSessionId === 'sessA' && n.severity === 'block')
  assert.ok(notice)
  assert.match(notice!.message, /revert of T-01/)
  assert.match(notice!.message, /held/)
})

test('divergence: behindLive counts against live tip; failed pulls collect as degraded', async () => {
  const fx = makeFixture()
  await readyRepo(fx)
  const store = makeStore()
  seedBoard(store, fx)

  const jobs: { kind: string; payload: unknown }[] = []
  const deps = makeDeps(store, fx.repo, 'exit 0', jobs)
  const synced = await performSync(deps, { sessionId: 'sessA', taskId: 'T-01', trigger: 'task_done' })
  assert.equal(synced.result, 'green')

  await updateDivergence(store, fx.repo, T0 + 60_000)
  assert.equal(store.state.sessions['sessA']!.sync.behindLive, 1)
  assert.equal(store.state.sessions['sessB']!.sync.behindLive, 1)
  assert.deepEqual(store.state.hubHealth.degradedSessions, [])

  store.mutate('session.divergence', { sessionId: 'sessB', lastPullOk: false }, T0 + 61_000)
  await updateDivergence(store, fx.repo, T0 + 62_000)
  assert.deepEqual(store.state.hubHealth.degradedSessions, ['sessB'])
})

test('build gate: skipped commands count green', async () => {
  const r = await runGate({ cwd: os.tmpdir(), timeoutMs: 5000 })
  assert.equal(r.result, 'green')
})

test('build gate: failing command is red with the output tail', async () => {
  const r = await runGate({ cwd: os.tmpdir(), testCmd: 'echo boom && exit 1', timeoutMs: 5000 })
  assert.equal(r.result, 'red')
  assert.match(r.output, /boom/)
})

test('build gate: timeout retries once, then reports timeout', async () => {
  const started = Date.now()
  const r = await runGate({ cwd: os.tmpdir(), testCmd: 'sleep 30', timeoutMs: 250 })
  assert.equal(r.result, 'timeout')
  assert.ok(Date.now() - started >= 450, 'both attempts must have run')
  assert.match(r.output, /retry/)
})
