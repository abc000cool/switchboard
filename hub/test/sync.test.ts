// Sync engine integration tests — real git, fully offline: a bare origin repo plus
// a seeded work clone in a mkdtemp fixture drive HubRepo + performSync end to end,
// plus the gate resolution the startup banner and /healthz publish.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { Store, emptyState } from '../src/state.ts'
import { gateCommands, selfInvocation, shellArg } from '../src/config.ts'
import { Wal, replayWal } from '../src/wal.ts'
import type { Session } from '../src/types.ts'
import { createTask, claimTask } from '../src/tasks.ts'
import { DEFAULT_GIT_NETWORK_TIMEOUT_MS, DEFAULT_GIT_TIMEOUT_MS, HubRepo } from '../src/sync/git.ts'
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

// REGRESSION: a hub started with no --build and no --test filtered both commands away,
// got {result:'green'} from a gate that had executed nothing, and wrote 'passing' — so
// the projector claimed a verification for every merge on a hub that could not perform
// one, and README's "green by construction" evaporated silently.
test('ungated hub: the merge lands, the build status stays unknown, and the feed says why', async () => {
  const fx = makeFixture()
  await readyRepo(fx)
  const store = makeStore()
  seedBoard(store, fx)

  const jobs: { kind: string; payload: unknown }[] = []
  const deps = makeDeps(store, fx.repo, undefined, jobs)
  const out = await performSync(deps, { sessionId: 'sessA', taskId: 'T-01', trigger: 'task_done' })

  // The merge is not refused: a repo with no build command must still be able to finish
  // a task, and holding it would strand every task on such a hub forever.
  assert.equal(out.result, 'green')
  assert.equal(store.state.tasks['T-01']!.status, 'done')
  git(fx.seed, 'fetch', 'origin')
  assert.equal(git(fx.seed, 'rev-parse', 'origin/switchboard/live'), out.result === 'green' ? out.sha : '')

  assert.equal(store.state.buildStatus, 'unknown', 'nothing ran, so nothing passed')
  assert.notEqual(store.state.buildStatus, 'failing', 'not-verified is not a failed build')

  const line = store.state.activity.find((e) => /ungated/.test(e.text))
  assert.ok(line, 'the feed states that the merge was unverified')
  assert.equal(line!.severity, 'warn')
  assert.match(line!.text, /no --build and no --test/)

  // Nothing else about the green path changes.
  assert.equal(store.state.leases['lease-1']!.status, 'released')
  assert.deepEqual(
    jobs.map((j) => j.kind),
    ['handoff', 'integration_check', 'stale_context'],
  )
})

test('ungated hub: a revert is unverified too, and does not restore a passing status', async () => {
  // The revert path runs the same gate as a merge and used to write 'passing' flatly, so
  // an ungated hub could report a verified live branch by undoing work on it.
  const fx = makeFixture()
  await readyRepo(fx)
  const store = makeStore()
  seedBoard(store, fx)

  const deps = makeDeps(store, fx.repo, undefined, [])
  assert.equal((await performSync(deps, { sessionId: 'sessA', taskId: 'T-01', trigger: 'task_done' })).result, 'green')
  assert.equal(store.state.buildStatus, 'unknown')

  const out = await performRevert(deps, { taskId: 'T-01', invoker: 'Maya (board)', reason: 'wrong data model' })
  assert.equal(out.result, 'green', 'the revert still lands on a hub with no gate')
  assert.equal(store.state.buildStatus, 'unknown', 'no command ran, so the revert verified nothing')
  const event = store.state.syncLog.at(-1)
  assert.equal(event?.kind, 'revert')
  assert.equal(event?.buildResult, 'ungated', 'the sync log records what was checked, not a green nobody earned')
})

test('ungated hub: an unverified merge clears a stale failing status rather than keeping it', async () => {
  const fx = makeFixture()
  await readyRepo(fx)
  const store = makeStore()
  seedBoard(store, fx)
  // A Bash exit code from the hook surface can leave 'failing' behind; it describes a
  // tree this merge has just replaced.
  store.mutate('build.status', { status: 'failing' }, T0)

  const deps = makeDeps(store, fx.repo, undefined, [])
  assert.equal((await performSync(deps, { sessionId: 'sessA', taskId: 'T-01', trigger: 'task_done' })).result, 'green')
  assert.equal(store.state.buildStatus, 'unknown')
})

test('gated hub: a gate that actually ran is what earns passing', async () => {
  const fx = makeFixture()
  await readyRepo(fx)
  const store = makeStore()
  seedBoard(store, fx)

  const deps = makeDeps(store, fx.repo, 'exit 0', [])
  assert.equal((await performSync(deps, { sessionId: 'sessA', taskId: 'T-01', trigger: 'task_done' })).result, 'green')
  assert.equal(store.state.buildStatus, 'passing')
  assert.equal(store.state.activity.some((e) => /ungated/.test(e.text)), false)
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

// REGRESSION: the green revert path called returnTaskToPool, which patches only
// {status, claimedBy}. liveSha, commitRange, summary and handoffPacket were left
// exactly as the sync had written them, so the moment an operator confirmed a revert
// the pinned card read `status: open` next to `live sha: <sha>` and "1 file merged to
// switchboard/live at <sha>." — a false statement about the repository, on a board
// whose whole contract is §16 factual state, and in the handoff packet the NEXT
// claimant reads. hub_get_board carried the same stale fields to agents.
test('a reverted task carries no merge bookkeeping: no liveSha, no commitRange, no stale handoff', async () => {
  const fx = makeFixture()
  await readyRepo(fx)
  const store = makeStore()
  seedBoard(store, fx)

  const jobs: { kind: string; payload: unknown }[] = []
  const deps = makeDeps(store, fx.repo, 'exit 0', jobs)
  const synced = await performSync(deps, { sessionId: 'sessA', taskId: 'T-01', trigger: 'task_done' })
  assert.equal(synced.result, 'green')

  // What a green sync writes, and what the card renders unconditionally.
  const afterSync = store.state.tasks['T-01']!
  const mergedSha = afterSync.liveSha
  assert.ok(mergedSha, 'the sync recorded a live sha')
  assert.ok(afterSync.commitRange, 'the sync recorded a commit range')
  assert.match(String(afterSync.summary), /merged to switchboard\/live/)
  store.mutate(
    'task.update',
    { taskId: 'T-01', patch: { handoffPacket: `T-01 is done: 1 file merged to switchboard/live at ${mergedSha!.slice(0, 8)}.` } },
    T0,
  )

  const out = await performRevert(deps, { taskId: 'T-01', invoker: 'the board', reason: 'broke checkout on staging' })
  assert.equal(out.result, 'green')

  const reverted = store.state.tasks['T-01']!
  assert.equal(reverted.status, 'open')
  assert.equal(reverted.claimedBy, null)
  assert.equal(reverted.liveSha, undefined, 'the card still states a live sha for reverted work')
  assert.equal(reverted.commitRange, undefined, 'the card still states a commit range for reverted work')
  assert.equal(reverted.handoffPacket, undefined, 'the next claimant would read a packet about work that is gone')

  // The summary is replaced rather than merely dropped: an open task with no summary
  // says nothing, and what happened here is a fact worth stating.
  assert.ok(reverted.summary)
  assert.doesNotMatch(String(reverted.summary), /merged to/)
  assert.match(String(reverted.summary), /reverted out of switchboard\/live/)
  assert.match(String(reverted.summary), new RegExp(mergedSha!.slice(0, 8)))
  assert.match(String(reverted.summary), /none of this task's work is on the branch/)

  // And the claim is true of the repository, not just of the record: the reverted
  // files are gone from the live tree.
  const tree = await fx.repo.listTree()
  assert.ok(!tree.includes('src/a.ts') && !tree.includes('src/b.ts'))

  // A re-claim of the returned task inherits nothing stale: the packet a dependent
  // would have been handed came from exactly these fields.
  createTask(store, { id: 'T-DEP', title: 'Depends on the reverted work', area: 'backend', dependsOn: ['T-01'] }, T0)
  store.mutate('task.update', { taskId: 'T-01', patch: { status: 'done' } }, T0)
  const claim = claimTask(store, 'sessB', 'T-DEP', T0, () => 'lease-dep')
  assert.equal(claim.ok, true)
  assert.equal(claim.ok === true ? claim.handoffPacket : 'unset', undefined, 'a reverted task still handed over a packet')
})

// The bookkeeping is deleted, not set to undefined: `{liveSha: undefined}` serializes
// to `{}` in the WAL, so a task.update patch would have let every cleared field
// reappear on replay while the branch no longer carried the commits.
test('the cleared merge bookkeeping stays cleared across a WAL replay', async () => {
  const fx = makeFixture()
  await readyRepo(fx)
  const walPath = path.join(fx.root, 'revert-wal.jsonl')
  const wal = new Wal(walPath)
  const store = new Store(emptyState({ name: 'fixture', remote: fx.origin, baseBranch: 'main', liveBranch: 'switchboard/live' }), wal)
  seedBoard(store, fx)

  const deps = makeDeps(store, fx.repo, 'exit 0', [])
  assert.equal((await performSync(deps, { sessionId: 'sessA', taskId: 'T-01', trigger: 'task_done' })).result, 'green')
  assert.ok(store.state.tasks['T-01']!.liveSha)
  assert.equal((await performRevert(deps, { taskId: 'T-01', invoker: 'the board', reason: 'staging' })).result, 'green')
  wal.close()

  const replayed = new Store(emptyState({ name: 'fixture', remote: fx.origin, baseBranch: 'main', liveBranch: 'switchboard/live' }), null)
  await replayWal(walPath, (e) => replayed.applyReplay(e))
  const task = replayed.state.tasks['T-01']!
  assert.equal(task.status, 'open')
  assert.equal(task.liveSha, undefined, 'the live sha came back on replay')
  assert.equal(task.commitRange, undefined, 'the commit range came back on replay')
  assert.equal(task.handoffPacket, undefined, 'the handoff packet came back on replay')
  assert.match(String(task.summary), /reverted out of switchboard\/live/)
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

test('rename lands as delete+add: both paths in event.files, the old-path contract flagged', async () => {
  const fx = makeFixture()
  // A contract-defining file exists on main (and thus on live) before the sync.
  git(fx.seed, 'checkout', 'main')
  fs.mkdirSync(path.join(fx.seed, 'src'), { recursive: true })
  fs.writeFileSync(path.join(fx.seed, 'src', 'old.ts'), 'export type OldExport = { a: number }\n')
  git(fx.seed, 'add', '.')
  git(fx.seed, 'commit', '-m', 'add old.ts')
  git(fx.seed, 'push', 'origin', 'main')
  // The session branch renames it verbatim — R100 under git's default rename detection,
  // which used to collapse the pair to the destination path alone.
  git(fx.seed, 'checkout', fx.sessionBranch)
  git(fx.seed, 'merge', '--no-edit', 'main')
  git(fx.seed, 'mv', 'src/old.ts', 'src/new.ts')
  git(fx.seed, 'commit', '-m', '[switchboard] session=sessA task=T-01 rename old to new')
  git(fx.seed, 'push', 'origin', fx.sessionBranch)

  await readyRepo(fx)
  const store = makeStore()
  seedBoard(store, fx)
  store.mutate(
    'contract.upsert',
    {
      contract: {
        id: 'c-old',
        kind: 'type',
        name: 'OldExport',
        definedIn: 'src/old.ts',
        consumedBy: ['src/ui.tsx'],
        version: 1,
        lastChangedBy: null,
        lifecycle: 'implemented',
        parties: [],
      },
    },
    T0,
  )

  const jobs: { kind: string; payload: unknown }[] = []
  const deps = makeDeps(store, fx.repo, 'exit 0', jobs)
  const out = await performSync(deps, { sessionId: 'sessA', taskId: 'T-01', trigger: 'task_done' })
  assert.equal(out.result, 'green')
  const sha = out.result === 'green' ? out.sha : ''

  // Both sides of the rename are in the event, so consumers of the renamed-away
  // definer get their contract notices and stale flags.
  const event = store.state.syncLog.at(-1)!
  assert.deepEqual([...event.files].sort(), ['src/a.ts', 'src/b.ts', 'src/new.ts', 'src/old.ts'])
  assert.ok(event.contractsTouched.includes('OldExport'))

  // changedFiles (resync summaries, stale checks) reports both paths too.
  const liveTipBefore = git(fx.repo.dir, 'rev-parse', `${sha}^`)
  assert.deepEqual((await fx.repo.changedFiles(liveTipBefore, sha)).sort(), ['src/a.ts', 'src/b.ts', 'src/new.ts', 'src/old.ts'])
})

test('revert push failure: the error carries the reason and an activity entry records it', async () => {
  const fx = makeFixture()
  await readyRepo(fx)
  const store = makeStore()
  seedBoard(store, fx)

  const jobs: { kind: string; payload: unknown }[] = []
  const deps = makeDeps(store, fx.repo, 'exit 0', jobs)
  const synced = await performSync(deps, { sessionId: 'sessA', taskId: 'T-01', trigger: 'task_done' })
  assert.equal(synced.result, 'green')
  const activityBefore = store.state.activity.length

  // Origin goes read-only (deploy-token expiry, branch protection): the push fails.
  execFileSync('chmod', ['-R', 'a-w', fx.origin])
  let out
  try {
    out = await performRevert(deps, { taskId: 'T-01', invoker: 'Maya (board)', reason: 'wrong data model' })
  } finally {
    execFileSync('chmod', ['-R', 'u+w', fx.origin])
  }
  assert.equal(out.result, 'error')
  assert.equal(out.result === 'error' ? out.reason : '', 'push failed')

  // The failure left a trace: an activity entry states the push failed and live is unchanged.
  const added = store.state.activity.slice(activityBefore)
  assert.ok(
    added.some((e) => e.text.includes('Revert of T-01') && e.text.includes('push') && e.text.includes('failed')),
    `no push-failure activity entry in: ${JSON.stringify(added.map((e) => e.text))}`,
  )
  // Task stays done (retryable), the hub clone is reset clean.
  assert.equal(store.state.tasks['T-01']!.status, 'done')
  assert.equal(git(fx.repo.dir, 'status', '--porcelain'), '')
})

test('divergence: behindLive counts against live tip; degraded lists stale sessions, not failed pulls', async () => {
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

  // A failed pull is the sync-failed signal — it does NOT mark the hook tiers
  // degraded (before this the two board badges were the same bit).
  store.mutate('session.divergence', { sessionId: 'sessB', lastPullOk: false }, T0 + 61_000)
  await updateDivergence(store, fx.repo, T0 + 62_000)
  assert.deepEqual(store.state.hubHealth.degradedSessions, [])

  // L0/L1 degraded means the hook tiers: a stale session (no hook or heartbeat
  // traffic for 90s+) is ungated by the hub and past the L1 cache trust window.
  store.mutate('session.status', { sessionId: 'sessB', status: 'stale' }, T0 + 63_000)
  await updateDivergence(store, fx.repo, T0 + 64_000)
  assert.deepEqual(store.state.hubHealth.degradedSessions, ['sessB'])

  // Contact resumes: the badge clears; gone sessions never appear.
  store.mutate('session.status', { sessionId: 'sessB', status: 'active' }, T0 + 65_000)
  store.mutate('session.status', { sessionId: 'sessA', status: 'gone' }, T0 + 65_000)
  await updateDivergence(store, fx.repo, T0 + 66_000)
  assert.deepEqual(store.state.hubHealth.degradedSessions, [])
})

test('git that blocks is stopped by the timeout and reported as a plain failure, never a throw', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swb-githang-'))
  // A transport that never answers, without needing a network: git runs this as its
  // ssh program and it just sleeps. Without a timeout the single git lock would be
  // held for the whole sleep — a dead remote or a credential prompt looks the same.
  const blocker = path.join(root, 'block-ssh.sh')
  fs.writeFileSync(blocker, '#!/bin/sh\nsleep 10\n', { mode: 0o755 })

  const repo = new HubRepo({
    remote: 'ssh://git@switchboard.invalid/repo.git',
    dataDir: path.join(root, 'hub'),
    baseBranch: 'main',
    liveBranch: 'switchboard/live',
    gitTimeoutMs: 1_200,
    // A clone is a NETWORK verb, so it runs under the network ceiling — not the
    // plumbing one. Both are set here because a hang has to be stopped either way.
    gitNetworkTimeoutMs: 1_200,
  })

  const previous = process.env.GIT_SSH_COMMAND
  process.env.GIT_SSH_COMMAND = blocker
  const started = Date.now()
  let cloned: Awaited<ReturnType<HubRepo['ensureClone']>>
  try {
    cloned = await repo.ensureClone()
  } finally {
    if (previous === undefined) delete process.env.GIT_SSH_COMMAND
    else process.env.GIT_SSH_COMMAND = previous
  }
  const elapsed = Date.now() - started

  assert.equal(cloned.ok, false)
  assert.ok(elapsed < 8_000, `the blocked clone must be stopped by the timeout (took ${elapsed}ms)`)
  assert.match(cloned.ok === false ? cloned.reason : '', /exceeded its 1s hub timeout/)
})

// REGRESSION: the 20s ceiling used to cover the network verbs too, with no way to
// raise it — nothing in production ever set gitTimeoutMs. A repo that takes longer
// than 20s to clone made `[hub] fatal: the clone ... could not be established` and
// exit(1), so the hub never listened; a live-branch push past 20s turned every
// task-boundary sync into 'error', which retains the lease and leaves the task in
// progress on every retry. The ceilings are now three, and all three are config.
test('a network verb runs under its own ceiling, tunable and separate from local plumbing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swb-gitnet-'))
  // Local plumbing is fast and the network verb is slow: exactly the shape a large
  // monorepo or a cold uplink has, and the one a single ceiling cannot express.
  const slow = path.join(root, 'slow-ssh.sh')
  fs.writeFileSync(slow, '#!/bin/sh\nsleep 3\n', { mode: 0o755 })

  // Defaults first: the network ceiling is the higher one, out of the box.
  assert.ok(
    DEFAULT_GIT_NETWORK_TIMEOUT_MS > DEFAULT_GIT_TIMEOUT_MS,
    'a clone/fetch/push ceiling that equals the rev-parse ceiling is the bug',
  )

  const previous = process.env.GIT_SSH_COMMAND
  process.env.GIT_SSH_COMMAND = slow
  try {
    // A hub configured for a slow remote: plumbing stays tight, the clone gets room.
    const patient = new HubRepo({
      remote: 'ssh://git@switchboard.invalid/repo.git',
      dataDir: path.join(root, 'patient'),
      baseBranch: 'main',
      liveBranch: 'switchboard/live',
      gitTimeoutMs: 500,
      gitNetworkTimeoutMs: 20_000,
    })
    assert.equal(patient.networkTimeout, 20_000)
    const started = Date.now()
    const cloned = await patient.ensureClone()
    const elapsed = Date.now() - started
    // The 6s transport outlives the 500ms plumbing ceiling: under the old single
    // ceiling this clone was killed, and the hub exited before it ever listened.
    assert.ok(elapsed > 1_500, `the clone was cut short at ${elapsed}ms by the plumbing ceiling`)
    assert.equal(cloned.ok, false, 'the fixture remote does not exist, so the clone still fails')
    assert.doesNotMatch(cloned.ok === false ? cloned.reason : '', /hub timeout/)

    // And the ceiling is a ceiling: a low one still stops a hanging network verb.
    const impatient = new HubRepo({
      remote: 'ssh://git@switchboard.invalid/repo.git',
      dataDir: path.join(root, 'impatient'),
      baseBranch: 'main',
      liveBranch: 'switchboard/live',
      gitTimeoutMs: 800,
      gitNetworkTimeoutMs: 800,
    })
    const cutOff = await impatient.ensureClone()
    assert.equal(cutOff.ok, false)
    assert.match(cutOff.ok === false ? cutOff.reason : '', /exceeded its 1s hub timeout/)
  } finally {
    if (previous === undefined) delete process.env.GIT_SSH_COMMAND
    else process.env.GIT_SSH_COMMAND = previous
  }
})

test('every git call carries the non-interactive guards, so a credential prompt cannot happen', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swb-gitenv-'))
  const captured = path.join(root, 'captured-env.txt')
  // The probe stands in for git's transport program: it records the environment git
  // handed it, then fails. What reaches this child is exactly what a credential
  // helper or an ssh password prompt would run in.
  const probe = path.join(root, 'probe-ssh.sh')
  fs.writeFileSync(probe, `#!/bin/sh\nenv > "${captured}"\nexit 1\n`, { mode: 0o755 })

  const repo = new HubRepo({
    remote: 'ssh://git@switchboard.invalid/repo.git',
    dataDir: path.join(root, 'hub'),
    baseBranch: 'main',
    liveBranch: 'switchboard/live',
  })

  const previous = process.env.GIT_SSH_COMMAND
  process.env.GIT_SSH_COMMAND = probe
  try {
    const cloned = await repo.ensureClone()
    assert.equal(cloned.ok, false)
  } finally {
    if (previous === undefined) delete process.env.GIT_SSH_COMMAND
    else process.env.GIT_SSH_COMMAND = previous
  }

  const env = fs.readFileSync(captured, 'utf8').split('\n')
  assert.ok(env.includes('GIT_TERMINAL_PROMPT=0'), 'terminal prompts are not disabled')
  assert.ok(env.includes('GIT_ASKPASS='), 'the askpass program is not neutralized')
  assert.ok(env.includes('GCM_INTERACTIVE=never'), 'the credential manager can still go interactive')
})

// REGRESSION: this test asserted `result === 'green'` alone for a gate with no
// commands, which is what let the ungated hub publish "passing". A gate with nothing
// to run still merges — a repo with no build is a real configuration — but it reports
// that it ran nothing, and the verdict alone is no longer enough to claim a check.
test('build gate: no configured command runs nothing and says so', async () => {
  const r = await runGate({ cwd: os.tmpdir(), timeoutMs: 5000 })
  assert.equal(r.result, 'green', 'a hub with no build command still merges')
  assert.equal(r.commandsRun, 0, 'nothing ran, so nothing was verified')
  assert.equal(r.output, '')

  const blank = await runGate({ cwd: os.tmpdir(), buildCmd: '   ', testCmd: '', timeoutMs: 5000 })
  assert.equal(blank.commandsRun, 0, 'whitespace-only commands are not commands')
})

test('build gate: failing command is red with the output tail', async () => {
  const r = await runGate({ cwd: os.tmpdir(), testCmd: 'echo boom && exit 1', timeoutMs: 5000 })
  assert.equal(r.result, 'red')
  assert.equal(r.commandsRun, 1)
  assert.match(r.output, /boom/)
})

test('build gate: commandsRun counts what executed, not what was configured', async () => {
  const both = await runGate({ cwd: os.tmpdir(), buildCmd: 'exit 0', testCmd: 'exit 0', timeoutMs: 5000 })
  assert.equal(both.result, 'green')
  assert.equal(both.commandsRun, 2)

  // The build fails, so the test command never gets its turn.
  const short = await runGate({ cwd: os.tmpdir(), buildCmd: 'exit 1', testCmd: 'exit 0', timeoutMs: 5000 })
  assert.equal(short.result, 'red')
  assert.equal(short.commandsRun, 1)
})

test('build gate: timeout retries once, then reports timeout', async () => {
  const started = Date.now()
  const r = await runGate({ cwd: os.tmpdir(), testCmd: 'sleep 30', timeoutMs: 250 })
  assert.equal(r.result, 'timeout')
  assert.equal(r.commandsRun, 1)
  assert.ok(Date.now() - started >= 450, 'both attempts must have run')
  assert.match(r.output, /retry/)
})

test('revert of an already-reverted task: factual reason, no raw git sequencer noise, task stays done', async () => {
  const fx = makeFixture()
  await readyRepo(fx)
  const store = makeStore()
  seedBoard(store, fx)

  const jobs: { kind: string; payload: unknown }[] = []
  const deps = makeDeps(store, fx.repo, 'exit 0', jobs)
  const synced = await performSync(deps, { sessionId: 'sessA', taskId: 'T-01', trigger: 'task_done' })
  assert.equal(synced.result, 'green')
  const squashSha = synced.result === 'green' ? synced.sha : ''

  // A human reverts the squash commit directly on live and pushes.
  git(fx.seed, 'fetch', 'origin')
  git(fx.seed, 'checkout', '-B', 'live-work', 'origin/switchboard/live')
  git(fx.seed, 'revert', '--no-edit', squashSha)
  git(fx.seed, 'push', 'origin', 'live-work:switchboard/live')

  const out = await performRevert(deps, { taskId: 'T-01', invoker: 'Maya (board)', reason: 'dup work' })
  assert.equal(out.result, 'error')
  const reason = out.result === 'error' ? out.reason : ''
  assert.match(reason, /was already reverted on switchboard\/live/)
  assert.match(reason, /deliberately remains done/)
  // No imperative git plumbing leaks through (§16).
  assert.doesNotMatch(reason, /git revert --skip|--abort|hint:|use "git/)

  // Retry is identical, state consistent: task done, clone clean, live untouched.
  assert.equal(store.state.tasks['T-01']!.status, 'done')
  assert.equal(git(fx.repo.dir, 'status', '--porcelain'), '')
  const again = await performRevert(deps, { taskId: 'T-01', invoker: 'Maya (board)', reason: 'again' })
  assert.equal(again.result, 'error')
  assert.match(again.result === 'error' ? again.reason : '', /already reverted/)
})

test('revert conflicting with later work on live: factual reason names the dependency, no git hints', async () => {
  const fx = makeFixture()
  await readyRepo(fx)
  const store = makeStore()
  seedBoard(store, fx)

  const jobs: { kind: string; payload: unknown }[] = []
  const deps = makeDeps(store, fx.repo, 'exit 0', jobs)
  const synced = await performSync(deps, { sessionId: 'sessA', taskId: 'T-01', trigger: 'task_done' })
  assert.equal(synced.result, 'green')

  // A later task rewrites src/a.ts on top of T-01's landed work.
  git(fx.seed, 'fetch', 'origin')
  git(fx.seed, 'checkout', '-B', 'live-work', 'origin/switchboard/live')
  fs.writeFileSync(path.join(fx.seed, 'src', 'a.ts'), 'export const a = 42 // rewritten by T-02\n')
  git(fx.seed, 'add', '.')
  git(fx.seed, 'commit', '-m', 'T-02 builds on a.ts')
  git(fx.seed, 'push', 'origin', 'live-work:switchboard/live')

  const out = await performRevert(deps, { taskId: 'T-01', invoker: 'Maya (board)', reason: 'wrong model' })
  assert.equal(out.result, 'error')
  const reason = out.result === 'error' ? out.reason : ''
  assert.match(reason, /later commits on switchboard\/live build on/)
  assert.match(reason, /deliberately remains done/)
  assert.doesNotMatch(reason, /hint:|after resolving|git add/)

  assert.equal(store.state.tasks['T-01']!.status, 'done')
  assert.equal(git(fx.repo.dir, 'status', '--porcelain'), '')
  // The activity feed carries the same factual reason, not sequencer output.
  const entry = store.state.activity.find((e) => /Revert of T-01 did not complete/.test(e.text))
  assert.ok(entry)
  assert.doesNotMatch(entry!.text, /hint:/)
})

test('freshness guard: a force-pushed session branch skips the retry stall, states the rewrite, and clears at the next attempt', async () => {
  const fx = makeFixture()
  await readyRepo(fx) // the hub clone fetched fx.branchTip here — the object is in its store

  // The agent amends the tip micro-commit and force-pushes: origin's history rewrites.
  git(fx.seed, 'commit', '--amend', '-m', '[switchboard] session=sessA task=T-01 add b (amended)')
  git(fx.seed, 'push', '--force', 'origin', fx.sessionBranch)
  const amendedTip = git(fx.seed, 'rev-parse', 'HEAD')

  const store = makeStore()
  seedBoard(store, fx)
  // The lease still reports the pre-amend sha as the last micro-commit.
  const leaseId = Object.values(store.state.leases)[0]!.id
  store.mutate('lease.commitRange', { leaseId, commitRange: { from: fx.mainSha, to: fx.branchTip } }, T0)

  const jobs: { kind: string; payload: unknown }[] = []
  const deps = { ...makeDeps(store, fx.repo, 'exit 0', jobs), config: { testCmd: 'exit 0', gateTimeoutMs: 30_000, refetchDelayMs: 1_500 } }
  const started = Date.now()
  const out = await performSync(deps, { sessionId: 'sessA', taskId: 'T-01', trigger: 'task_done' })
  const elapsed = Date.now() - started
  assert.equal(out.result, 'error')
  const reason = out.result === 'error' ? out.reason : ''
  assert.match(reason, /history of origin\/switchboard\/sessA000 changed/)
  assert.match(reason, /next release attempt syncs from the fetched tip/)
  assert.doesNotMatch(reason, /push has not reached origin/, 'the push DID reach origin; the old remedy misled')
  assert.ok(elapsed < 1_500, `rewrite detection must skip the ${1_500}ms-per-attempt retry loop (took ${elapsed}ms)`)

  // Task and lease unchanged; the freshness floor moved to the fetched tip.
  assert.equal(store.state.tasks['T-01']!.status, 'in_progress')
  assert.equal(store.state.leases[leaseId]!.status, 'held')
  assert.equal(store.state.leases[leaseId]!.commitRange!.to, amendedTip)

  // The next release attempt proceeds with the fetched tip and goes green.
  const retry = await performSync(deps, { sessionId: 'sessA', taskId: 'T-01', trigger: 'task_done' })
  assert.equal(retry.result, 'green')
  assert.equal(store.state.tasks['T-01']!.status, 'done')
})

test('freshness guard: a reported sha absent from origin retries briefly, states both possibilities, and clears at the next attempt', async () => {
  const fx = makeFixture()
  await readyRepo(fx)
  const store = makeStore()
  seedBoard(store, fx)

  // A micro-commit that exists only on the agent clone — its bg push never lands.
  fs.writeFileSync(path.join(fx.seed, 'src', 'c.ts'), 'export const c = 3\n')
  git(fx.seed, 'add', '.')
  git(fx.seed, 'commit', '-m', '[switchboard] session=sessA task=T-01 add c (never pushed)')
  const unpushedSha = git(fx.seed, 'rev-parse', 'HEAD')
  git(fx.seed, 'reset', '--hard', 'HEAD~1')

  const leaseId = Object.values(store.state.leases)[0]!.id
  store.mutate('lease.commitRange', { leaseId, commitRange: { from: fx.mainSha, to: unpushedSha } }, T0)

  const jobs: { kind: string; payload: unknown }[] = []
  const deps = { ...makeDeps(store, fx.repo, 'exit 0', jobs), config: { testCmd: 'exit 0', gateTimeoutMs: 30_000, refetchDelayMs: 25 } }
  const out = await performSync(deps, { sessionId: 'sessA', taskId: 'T-01', trigger: 'task_done' })
  assert.equal(out.result, 'error')
  const reason = out.result === 'error' ? out.reason : ''
  assert.match(reason, /does not contain the last reported micro-commit/)
  assert.match(reason, /push has not reached origin, or the branch history changed/)
  assert.match(reason, /next release attempt syncs from the fetched tip/)

  // The floor moved to what origin actually has; the retry goes green from there.
  assert.equal(store.state.leases[leaseId]!.commitRange!.to, fx.branchTip)
  const activityLine = store.state.activity.find((e) => /was not attempted/.test(e.text))
  assert.ok(activityLine, 'the skipped sync is stated in the activity feed')
  const retry = await performSync(deps, { sessionId: 'sessA', taskId: 'T-01', trigger: 'task_done' })
  assert.equal(retry.result, 'green')
})

// ---- resolved gate + hub self-invocation (what the banner and /healthz publish) ----

test('gateCommands reports the resolved gate, and blank flags are no gate at all', () => {
  assert.deepEqual(gateCommands({ buildCmd: 'npm run build', testCmd: 'npm test' }), ['npm run build', 'npm test'])
  assert.deepEqual(gateCommands({ buildCmd: undefined, testCmd: 'npm test' }), ['npm test'])
  assert.deepEqual(gateCommands({ buildCmd: undefined, testCmd: undefined }), [])
  assert.deepEqual(gateCommands({ buildCmd: '  ', testCmd: '' }), [], 'a blank flag configures nothing')
})

// REGRESSION: the banner named the `switchboard-hub` bin for join-key and operator add,
// but the bin's target hub/dist/ is gitignored — in a fresh clone the name resolves to
// nothing, and it does so at the step that adds the second teammate.
test('selfInvocation derives a command that exists in the situation the hub is in', () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-bin-'))
  const hub = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-hub-'))
  const entry = path.join(hub, 'src', 'index.ts')
  const loader = `file://${hub}/node_modules/tsx/dist/loader.mjs`

  // Launched by `npx tsx src/index.ts`, nothing linked: the cd is what makes that npx
  // resolve the tsx already installed there instead of reaching for the registry.
  assert.equal(
    selfInvocation(['/usr/local/bin/node', entry], ['--import', loader], bin),
    `cd ${hub} && npx tsx src/index.ts`,
  )

  // Same launch, written `--import=<url>`: Node keeps the flag fused to the value in
  // execArgv, and a resolver that only stripped `file://` produced `cd --import=file:///…`
  // — a banner line whose whole purpose is to be runnable, and which is not.
  assert.equal(
    selfInvocation(['/usr/local/bin/node', entry], [`--import=${loader}`], bin),
    `cd ${hub} && npx tsx src/index.ts`,
  )

  // A tsx-shaped token that is not an absolute path resolves to nothing rather than to
  // a plausible-looking directory.
  assert.equal(
    selfInvocation(['/usr/local/bin/node', entry], ['--loader=tsx/node_modules/tsx/x.mjs'], bin),
    `/usr/local/bin/node --loader=tsx/node_modules/tsx/x.mjs ${entry}`,
  )

  // Built bundle run by path, nothing linked: node plus the script that is running.
  const bundle = path.join(hub, 'dist', 'switchboard-hub.mjs')
  assert.equal(selfInvocation(['/usr/local/bin/node', bundle], [], bin), `/usr/local/bin/node ${bundle}`)

  // Built AND linked: the bin is real, so the documented name is the right answer.
  fs.writeFileSync(path.join(bin, 'switchboard-hub'), '#!/bin/sh\n', { mode: 0o755 })
  assert.equal(selfInvocation(['/usr/local/bin/node', entry], ['--import', loader], bin), 'switchboard-hub')
  assert.equal(selfInvocation(['/usr/local/bin/node', bundle], [], bin), 'switchboard-hub')

  // A non-executable file of that name is not a command.
  const dud = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-dud-'))
  fs.writeFileSync(path.join(dud, 'switchboard-hub'), 'not executable\n', { mode: 0o644 })
  assert.notEqual(selfInvocation(['/usr/local/bin/node', bundle], [], dud), 'switchboard-hub')
})

test('shellArg quotes what a shell would otherwise split or interpret', () => {
  assert.equal(shellArg('/home/ansh/.switchboard-hub/repo-1a2b'), '/home/ansh/.switchboard-hub/repo-1a2b')
  assert.equal(shellArg('/Users/a b/data'), `'/Users/a b/data'`)
  assert.equal(shellArg("/tmp/it's"), `'/tmp/it'\\''s'`)
})
