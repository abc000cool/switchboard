// Sync engine integration tests — real git, fully offline: a bare origin repo plus
// a seeded work clone in a mkdtemp fixture drive HubRepo + performSync end to end,
// plus the gate resolution the startup banner and /healthz publish.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { Store, emptyState } from '../src/state.ts'
import { gateCommands, loadConfig, selfInvocation, shellArg } from '../src/config.ts'
import { Wal, replayWal } from '../src/wal.ts'
import type { Session } from '../src/types.ts'
import { createTask, claimTask } from '../src/tasks.ts'
import { conflictFilesOf, DEFAULT_GIT_NETWORK_TIMEOUT_MS, DEFAULT_GIT_TIMEOUT_MS, HubRepo } from '../src/sync/git.ts'
import { withoutHubSecrets, runGate } from '../src/sync/buildgate.ts'
import { performSync, type SyncDeps } from '../src/sync/engine.ts'
import { createReaper, MAX_REAP_ATTEMPTS, NUDGE_GRACE_MS, type Reaper } from '../src/sync/reap.ts'
import { createHookHandlers } from '../src/http/hooks.ts'
import { LEASE_TTL_MS } from '../src/leases.ts'
import { createGitLock } from '../src/sync/lock.ts'
import { performRevert } from '../src/sync/revert.ts'
import { updateDivergence } from '../src/sync/divergence.ts'
import {
  GONE_AFTER_MS,
  REAP_AFTER_MS,
  pruneSessions,
  sessionsAwaitingReap,
  windDownSession,
  SESSION_RETENTION_MS,
} from '../src/sessions.ts'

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

test('a conflicting branch is stated as a conflict naming its files, never as a hub error', async () => {
  // In the trial the raw sequencer text ("Auto-merging… CONFLICT (content)…") reached the
  // agent as syncResult 'error', and it burned its remaining run investigating the hub
  // instead of resyncing its own branch. A conflict is a fact about the work.
  const fx = makeFixture()
  await readyRepo(fx)
  // Advance live with a DIFFERENT change to the same file the session branch edits.
  git(fx.seed, 'checkout', 'main')
  git(fx.seed, 'checkout', '-b', 'peer')
  fs.mkdirSync(path.join(fx.seed, 'src'), { recursive: true })
  fs.writeFileSync(path.join(fx.seed, 'src', 'a.ts'), 'export const a = 999 // peer\n')
  git(fx.seed, 'add', '.')
  git(fx.seed, 'commit', '-m', 'peer change to a.ts')
  git(fx.seed, 'push', 'origin', 'peer:switchboard/live')

  const store = makeStore()
  seedBoard(store, fx)
  const deps = makeDeps(store, fx.repo, 'exit 0', [])
  const out = await performSync(deps, { sessionId: 'sessA', taskId: 'T-01', trigger: 'task_done' })

  assert.equal(out.result, 'conflict')
  assert.ok(out.result === 'conflict' && out.files.includes('src/a.ts'), 'the disagreeing file is named')

  const line = store.state.activity.find((e) => /hold different changes/.test(e.text))
  assert.ok(line, 'the activity states the disagreement as a fact')
  assert.match(line!.text, /src\/a\.ts/)
  assert.doesNotMatch(line!.text, /Auto-merging|CONFLICT \(/, 'no raw git sequencer text reaches the feed')

  // Nothing landed, nothing lost: live is the peer commit, the branch keeps its work.
  git(fx.seed, 'fetch', 'origin')
  assert.notEqual(git(fx.seed, 'rev-parse', 'origin/switchboard/live'), fx.mainSha)
  assert.equal(git(fx.seed, 'rev-parse', `origin/${fx.sessionBranch}`), fx.branchTip)
  assert.equal(store.state.tasks['T-01']!.status, 'in_progress', 'the task is not flipped')
  assert.equal(store.state.leases['lease-1']!.status, 'held', 'the lease is retained')
  fs.rmSync(fx.root, { recursive: true, force: true })
})

test('an untracked file in the hub clone cannot block a merge that tracks it', async () => {
  // The gate command runs in the hub clone and can create files (a package-lock, build
  // output). The merge used to start from a bare checkout, which keeps untracked files,
  // and one blocked a release in the trial with "untracked working tree files would be
  // overwritten" until the failure path's cleanup incidentally cleared it.
  const fx = makeFixture()
  await readyRepo(fx)
  // Simulate a gate run leaving an untracked copy of a file the session branch tracks.
  fs.mkdirSync(path.join(fx.repo.dir, 'src'), { recursive: true })
  fs.writeFileSync(path.join(fx.repo.dir, 'src', 'a.ts'), 'stale untracked copy\n')

  const store = makeStore()
  seedBoard(store, fx)
  const deps = makeDeps(store, fx.repo, 'exit 0', [])
  const out = await performSync(deps, { sessionId: 'sessA', taskId: 'T-01', trigger: 'task_done' })
  assert.equal(out.result, 'green', 'the merge proceeds from a pristine tree')
  fs.rmSync(fx.root, { recursive: true, force: true })
})

test("conflictFilesOf reads the file names out of git's own conflict lines", () => {
  // Phrasings captured from a real `git merge --squash` run, not paraphrased.
  const files = conflictFilesOf({
    stdout: [
      'Auto-merging a.ts',
      'CONFLICT (content): Merge conflict in a.ts',
      'CONFLICT (modify/delete): b.ts deleted in side and modified in HEAD.  Version HEAD of b.ts left in tree.',
      'CONFLICT (rename/rename): big.txt renamed to one.txt in HEAD and to two.txt in origin/switchboard/b.',
      'CONFLICT (rename/delete): old.ts renamed to new.ts in HEAD, but deleted in origin/switchboard/b.',
      'Squash commit -- not updating HEAD',
      'Automatic merge failed; fix conflicts and then commit the result.',
    ].join('\n'),
    stderr: '',
  })
  assert.deepEqual(files, ['a.ts', 'b.ts', 'big.txt', 'old.ts'])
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
  assert.equal(
    store.state.activity.some((e) => /ungated/.test(e.text)),
    false,
  )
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
    {
      taskId: 'T-01',
      patch: { handoffPacket: `T-01 is done: 1 file merged to switchboard/live at ${mergedSha!.slice(0, 8)}.` },
    },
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
  assert.equal(
    claim.ok === true ? claim.handoffPacket : 'unset',
    undefined,
    'a reverted task still handed over a packet',
  )
})

// The bookkeeping is deleted, not set to undefined: `{liveSha: undefined}` serializes
// to `{}` in the WAL, so a task.update patch would have let every cleared field
// reappear on replay while the branch no longer carried the commits.
test('the cleared merge bookkeeping stays cleared across a WAL replay', async () => {
  const fx = makeFixture()
  await readyRepo(fx)
  const walPath = path.join(fx.root, 'revert-wal.jsonl')
  const wal = new Wal(walPath)
  const store = new Store(
    emptyState({ name: 'fixture', remote: fx.origin, baseBranch: 'main', liveBranch: 'switchboard/live' }),
    wal,
  )
  seedBoard(store, fx)

  const deps = makeDeps(store, fx.repo, 'exit 0', [])
  assert.equal((await performSync(deps, { sessionId: 'sessA', taskId: 'T-01', trigger: 'task_done' })).result, 'green')
  assert.ok(store.state.tasks['T-01']!.liveSha)
  assert.equal((await performRevert(deps, { taskId: 'T-01', invoker: 'the board', reason: 'staging' })).result, 'green')
  wal.close()

  const replayed = new Store(
    emptyState({ name: 'fixture', remote: fx.origin, baseBranch: 'main', liveBranch: 'switchboard/live' }),
    null,
  )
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
  assert.deepEqual((await fx.repo.changedFiles(liveTipBefore, sha)).sort(), [
    'src/a.ts',
    'src/b.ts',
    'src/new.ts',
    'src/old.ts',
  ])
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

// The gate runs code from session branches: whoever wrote it reads its environment.
test('build gate: the commands see the ordinary environment and none of the hub credentials', async () => {
  const secret: Record<string, string> = {
    ANTHROPIC_API_KEY: 'gate-secret',
    ANTHROPIC_AUTH_TOKEN: 'gate-secret',
    CLAUDE_CODE_OAUTH_TOKEN: 'gate-secret',
    OPENAI_API_KEY: 'gate-secret',
    AZURE_OPENAI_API_KEY: 'gate-secret',
    HQ_API_KEY: 'gate-secret',
    HQ_BASE_URL: 'gate-secret',
    NVIDIA_API_KEY: 'gate-secret',
    SWITCHBOARD_OPENAI_API_KEY: 'gate-secret',
    SWITCHBOARD_REPO: 'https://gate-secret@example.com/a.git',
    SWITCHBOARD_WEBHOOK: 'https://example.com/gate-secret',
    SWITCHBOARD_JOIN_KEY: 'gate-secret',
    switchboard_board_key: 'gate-secret',
  }
  const kept: Record<string, string> = { CI: 'gate-ci', NPM_TOKEN: 'gate-npm', NVIDIA_VISIBLE_DEVICES: 'gate-gpu' }
  const env = withoutHubSecrets({ PATH: process.env.PATH, HOME: '/home/x', ...secret, ...kept })
  assert.deepEqual(env, { PATH: process.env.PATH, HOME: '/home/x', ...kept })

  const before = { ...process.env }
  Object.assign(process.env, secret, kept)
  try {
    const r = await runGate({ cwd: os.tmpdir(), testCmd: 'env | grep gate-', timeoutMs: 5000 })
    assert.doesNotMatch(r.output, /gate-secret/)
    for (const value of Object.values(kept)) assert.match(r.output, new RegExp(value))
  } finally {
    for (const name of Object.keys({ ...secret, ...kept })) {
      if (before[name] === undefined) delete process.env[name]
      else process.env[name] = before[name]
    }
  }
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
  const deps = {
    ...makeDeps(store, fx.repo, 'exit 0', jobs),
    config: { testCmd: 'exit 0', gateTimeoutMs: 30_000, refetchDelayMs: 1_500 },
  }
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
  const deps = {
    ...makeDeps(store, fx.repo, 'exit 0', jobs),
    config: { testCmd: 'exit 0', gateTimeoutMs: 30_000, refetchDelayMs: 25 },
  }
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

  // Run by npx: the bin is on PATH only inside npx's own child, so the bare name printed
  // here would not exist in the shell it gets pasted into.
  const viaNpx = '/home/dev/.npm/_npx/2f1c/node_modules/.bin/switchboard-hub'
  assert.equal(selfInvocation(['/usr/local/bin/node', viaNpx], [], bin), 'npx switchboard-hub')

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

// ---- reaping a departed session's branch ----
//
// The trial's largest work loss: an agent committed nine times, hit error_max_turns
// mid-edit and never called hub_release_scope. The hub wrote session.status 'gone' and
// freed the leases — and landed nothing, so every commit stayed on a branch nobody
// merged, while the uncoordinated control agent that hit the same wall lost nothing
// because a human merged her branch by hand.

/** The livenessSweep gone path, at the moment a session passes GONE_AFTER_MS. */
function vanish(store: Store, sessionId: string, at: number): void {
  const session = store.state.sessions[sessionId]!
  windDownSession(store, session, at, () => `wd-${sessionId}`)
}

type ReapHarness = { reaper: Reaper; calls: { sessionId: string; taskId: string | null; trigger: string }[] }

/** A reaper over the same one-clone git lock production wires it through (index.ts). */
function makeReaper(store: Store, deps: SyncDeps): ReapHarness {
  const lock = createGitLock()
  const calls: { sessionId: string; taskId: string | null; trigger: string }[] = []
  let n = 0
  const reaper = createReaper({
    store,
    sync: (args) =>
      lock(() => {
        calls.push({ ...args })
        return performSync(deps, args)
      }),
    newId: () => `reap-id-${++n}`,
    now: deps.now,
  })
  return { reaper, calls }
}

test('a session that vanished mid-edit has its branch reaped: the work lands, and no task is called done', async () => {
  const fx = makeFixture()
  await readyRepo(fx)
  const store = makeStore()
  seedBoard(store, fx)

  // error_max_turns: two micro-commits pushed, no hub_release_scope, five quiet minutes.
  const goneAt = T0 + GONE_AFTER_MS + 1
  vanish(store, 'sessA', goneAt)
  assert.equal(store.state.sessions['sessA']!.status, 'gone')
  assert.equal(store.state.leases['lease-1']!.status, 'expired', 'leases already free before this fix')
  git(fx.seed, 'fetch', 'origin')
  assert.equal(git(fx.seed, 'rev-parse', 'origin/switchboard/live'), fx.mainSha, 'and nothing had landed')

  const jobs: { kind: string; payload: unknown }[] = []
  const deps = makeDeps(store, fx.repo, 'exit 0', jobs)
  const { reaper, calls } = makeReaper(store, deps)
  reaper.sweep(goneAt + REAP_AFTER_MS)
  await reaper.settled()

  assert.equal(reaper.outcomeOf('sessA'), 'landed')
  assert.deepEqual(calls, [{ sessionId: 'sessA', taskId: null, trigger: 'reap' }])

  // The nine commits' worth of work is on the live branch, gated.
  git(fx.seed, 'fetch', 'origin')
  const liveTip = git(fx.seed, 'rev-parse', 'origin/switchboard/live')
  assert.notEqual(liveTip, fx.mainSha)
  assert.deepEqual((await fx.repo.changedFiles(fx.mainSha, liveTip)).sort(), ['src/a.ts', 'src/b.ts'])
  assert.equal(store.state.syncLog.at(-1)!.buildResult, 'green')
  assert.equal(store.state.buildStatus, 'passing')

  // The code landed; the task did not become finished work. The agent stopped mid-edit,
  // and windDownSession had already returned T-01 to the pool for someone to pick up.
  assert.equal(store.state.tasks['T-01']!.status, 'open')
  assert.equal(store.state.tasks['T-01']!.claimedBy, null)

  // Stated once, in the feed and to the live peer, as what it was.
  const line = store.state.activity.find((e) => /never released/.test(e.text))
  assert.ok(line, 'the feed records that a gone session had its scope landed for it')
  assert.match(line!.text, /Ansh/)
  assert.match(line!.text, new RegExp(fx.sessionBranch.replace(/\//g, '\\/')))
  assert.match(line!.text, /src\/a\.ts/)
  const peer = store.state.notices.find((n) => n.toSessionId === 'sessB' && /never released/.test(n.message))
  assert.ok(peer, 'the live peer learns that files moved under it')
  // No task-boundary narration: nothing was released and no task was completed.
  assert.equal(store.state.activity.filter((e) => /T-01 \(add a and b\) from/.test(e.text)).length, 0)
})

test('a red gate on a reaped branch holds the merge, tells the room, and does not blame the live build', async () => {
  const fx = makeFixture()
  await readyRepo(fx)
  const store = makeStore()
  seedBoard(store, fx)
  const goneAt = T0 + GONE_AFTER_MS + 1
  vanish(store, 'sessA', goneAt)

  const deps = makeDeps(store, fx.repo, 'echo boom && exit 1', [])
  const { reaper } = makeReaper(store, deps)
  reaper.sweep(goneAt + REAP_AFTER_MS)
  await reaper.settled()

  assert.equal(reaper.outcomeOf('sessA'), 'held')

  // Going gone is not evidence the work is good: the merge does not land.
  git(fx.seed, 'fetch', 'origin')
  assert.equal(git(fx.seed, 'rev-parse', 'origin/switchboard/live'), fx.mainSha)
  assert.equal(git(fx.repo.dir, 'rev-parse', 'HEAD'), fx.mainSha, 'the shared clone is left clean')
  assert.equal(git(fx.repo.dir, 'status', '--porcelain'), '')
  assert.equal(store.state.syncLog.length, 0)

  // With no human watching, the room is how anyone finds out.
  const notice = store.state.notices.find((n) => n.toSessionId === 'sessB' && n.severity === 'block')
  assert.ok(notice, 'the live peer hears that an abandoned branch failed the gate')
  assert.match(notice!.message, /boom/)
  assert.match(notice!.message, new RegExp(fx.sessionBranch.replace(/\//g, '\\/')))
  assert.match(notice!.message, /unchanged/)
  const line = store.state.activity.find((e) => e.severity === 'block')
  assert.ok(line)
  assert.match(line!.text, /nothing landed/)

  // The candidate was discarded before it reached live, so the branch everyone else is
  // working from is exactly what it was — a dead agent's red branch is not the team's
  // build going red, and it must not paint the projector red until someone clears it.
  assert.equal(store.state.buildStatus, 'unknown')
  assert.notEqual(store.state.buildStatus, 'failing')
  // Nor is a gone session's lane put back into an erroring live state.
  assert.equal(store.state.sessions['sessA']!.health.state, 'working')
})

test('a session that ended with its work already merged is not reaped and is not called abandoned', async () => {
  const fx = makeFixture()
  await readyRepo(fx)
  const store = makeStore()
  seedBoard(store, fx)

  // The clean shape: release → green sync → the session ends.
  const deps = makeDeps(store, fx.repo, 'exit 0', [])
  assert.equal((await performSync(deps, { sessionId: 'sessA', taskId: 'T-01', trigger: 'release' })).result, 'green')
  const landed = git(fx.repo.dir, 'rev-parse', 'HEAD')
  const endedAt = T0 + 60_000
  // A clean SessionEnd writes status 'gone' directly (http/hooks.ts) — no wind-down.
  store.mutate('session.status', { sessionId: 'sessA', status: 'gone' }, endedAt)

  const activityBefore = store.state.activity.length
  const noticesBefore = store.state.notices.length
  const revBefore = store.state.rev

  const { reaper, calls } = makeReaper(store, deps)
  reaper.sweep(endedAt + REAP_AFTER_MS)
  await reaper.settled()

  assert.equal(calls.length, 1, 'the branch is still checked — the hub cannot know without git')
  assert.equal(reaper.outcomeOf('sessA'), 'nothing', 'and there was nothing on it live did not have')
  // Nothing outstanding means nothing to say. No departure line, no notice, no rev bump.
  assert.equal(store.state.activity.length, activityBefore)
  assert.equal(store.state.notices.length, noticesBefore)
  assert.equal(store.state.rev, revBefore)
  assert.equal(store.state.tasks['T-01']!.status, 'done', 'the completed task is left alone')
  git(fx.seed, 'fetch', 'origin')
  assert.equal(git(fx.seed, 'rev-parse', 'origin/switchboard/live'), landed)
})

test('reaping twice is harmless: the ledger stops the second attempt, and git makes it a no-op anyway', async () => {
  const fx = makeFixture()
  await readyRepo(fx)
  const store = makeStore()
  seedBoard(store, fx)
  const goneAt = T0 + GONE_AFTER_MS + 1
  vanish(store, 'sessA', goneAt)

  const deps = makeDeps(store, fx.repo, 'exit 0', [])
  const first = makeReaper(store, deps)
  const at = goneAt + REAP_AFTER_MS
  first.reaper.sweep(at)
  await first.reaper.settled()
  assert.equal(first.reaper.outcomeOf('sessA'), 'landed')

  git(fx.seed, 'fetch', 'origin')
  const liveAfterFirst = git(fx.seed, 'rev-parse', 'origin/switchboard/live')
  assert.notEqual(liveAfterFirst, fx.mainSha)
  const reapLines = () => store.state.activity.filter((e) => /never released/.test(e.text)).length
  const linesAfterFirst = reapLines()
  const syncsAfterFirst = store.state.syncLog.length

  // Same reaper, more ticks: a settled verdict is not re-run, so a dead branch cannot
  // put the one clone through a 22s gate every 5s forever.
  for (let i = 0; i < 4; i += 1) first.reaper.sweep(at + i * 5_000)
  await first.reaper.settled()
  assert.equal(first.calls.length, 1)

  // A fresh reaper is a restarted hub: the process-local ledger is gone, so the reap
  // genuinely runs again — and comes back silent. Not because the branch became an
  // ancestor of live (a squash merge makes it an ancestor of nothing) but because the
  // durable sync log names the live commit that already carries this tip's tree
  // (engine.ts alreadyLandedByHub). The ledger only saves the gate run.
  const second = makeReaper(store, deps)
  second.reaper.sweep(at + 60_000)
  await second.reaper.settled()
  assert.equal(second.calls.length, 1)
  assert.equal(second.reaper.outcomeOf('sessA'), 'nothing')
  assert.equal(reapLines(), linesAfterFirst, 'no second departure line')
  assert.equal(store.state.syncLog.length, syncsAfterFirst, 'no second merge on the record')
  git(fx.seed, 'fetch', 'origin')
  assert.equal(git(fx.seed, 'rev-parse', 'origin/switchboard/live'), liveAfterFirst)
})

test('the sweep never waits on a reap, starts only one at a time, and the row survives until it settles', async () => {
  const fx = makeFixture()
  await readyRepo(fx)
  const store = makeStore()
  seedBoard(store, fx)
  const goneAt = T0 + GONE_AFTER_MS + 1
  vanish(store, 'sessA', goneAt)

  // Standing in for the trial's ~22s gate against a 5s tick.
  const deps = makeDeps(store, fx.repo, 'sleep 1', [])
  const { reaper, calls } = makeReaper(store, deps)
  const at = goneAt + REAP_AFTER_MS

  const startedAt = Date.now()
  for (let i = 0; i < 5; i += 1) reaper.sweep(at + i * 5_000)
  const sweepCost = Date.now() - startedAt
  assert.ok(sweepCost < 250, `the sweep returned in ${sweepCost}ms rather than waiting on the gate`)

  // The reap resolves the branch and the human name from the session row, so the prune
  // that runs later in the same tick must not delete it out from under the merge.
  assert.equal(reaper.isReaping('sessA'), true)
  const wayPastRetention = at + SESSION_RETENTION_MS + 1
  assert.deepEqual(
    pruneSessions(store, wayPastRetention, (id) => reaper.isReaping(id)),
    [],
  )

  await reaper.settled()
  assert.equal(calls.length, 1, 'four more ticks during the gate started no second merge of the same branch')
  assert.equal(reaper.outcomeOf('sessA'), 'landed')
  assert.equal(reaper.isReaping('sessA'), false)
  // Unguarded the row was already past retention, so without the guard the merge would
  // have resolved its branch and its author out of a session that no longer existed.
  assert.deepEqual(pruneSessions(store, wayPastRetention), ['sessA'])
})

test('reap eligibility: a grace window, a live successor in the same clone, and a branchless session', () => {
  const fx = makeFixture()
  const store = makeStore()
  addSession(store, 'sessA', 'Ansh', fx.sessionBranch, fx.mainSha)
  const endedAt = T0 + 10_000
  store.mutate('session.status', { sessionId: 'sessA', status: 'gone' }, endedAt)
  store.mutate('session.touch', { sessionId: 'sessA', at: endedAt }, endedAt)

  // A one-shot `claude -p` run ends after every prompt and `claude --resume` revives a
  // session from its own clone: reaping the instant a session goes gone would squash
  // half a turn's work on every one of them.
  assert.deepEqual(sessionsAwaitingReap(store.state, endedAt + REAP_AFTER_MS - 1), [])
  assert.deepEqual(
    sessionsAwaitingReap(store.state, endedAt + REAP_AFTER_MS).map((s) => s.id),
    ['sessA'],
  )

  // A successor in the same clone inherited the leases and works the same tree from a
  // branch cut off this one's tip; its own release lands both, and reaping under it
  // would merge a fraction of what is still being written.
  const successor: Session = { ...store.state.sessions['sessA']!, id: 'sessA2', status: 'active' }
  store.mutate('session.register', { session: successor }, endedAt)
  assert.deepEqual(sessionsAwaitingReap(store.state, endedAt + REAP_AFTER_MS), [])
  store.mutate('session.status', { sessionId: 'sessA2', status: 'gone' }, endedAt)
  store.mutate('session.touch', { sessionId: 'sessA2', at: endedAt + 1 }, endedAt)
  assert.deepEqual(
    sessionsAwaitingReap(store.state, endedAt + REAP_AFTER_MS + 1).map((s) => s.id),
    ['sessA2', 'sessA'],
    'newest departure first, so the branch cut last usually makes the others no-ops',
  )

  // A session that never reached the work-branch hook has no ref to merge.
  addSession(store, 'sessC', 'Priya', '', fx.mainSha)
  store.mutate('session.status', { sessionId: 'sessC', status: 'gone' }, endedAt)
  store.mutate('session.touch', { sessionId: 'sessC', at: endedAt }, endedAt)
  assert.equal(
    sessionsAwaitingReap(store.state, endedAt + REAP_AFTER_MS + 1).some((s) => s.id === 'sessC'),
    false,
  )
  fs.rmSync(fx.root, { recursive: true, force: true })
})

test('a reap lands what origin has even when the last reported micro-commit never got pushed', async () => {
  // The freshness guard exists so a task boundary cannot flip done with commits missing.
  // On a reap it would invert into the defect itself: no further push is coming from a
  // session that is gone, so blocking on one unpushed sha strands every commit that did
  // reach origin — exactly the loss being repaired.
  const fx = makeFixture()
  await readyRepo(fx)
  const store = makeStore()
  seedBoard(store, fx)
  store.mutate('lease.commitRange', { leaseId: 'lease-1', commitRange: { from: fx.mainSha, to: 'f'.repeat(40) } }, T0)
  const endedAt = T0 + 60_000
  // A clean SessionEnd leaves the lease held at its natural TTL (http/hooks.ts).
  store.mutate('session.status', { sessionId: 'sessA', status: 'gone' }, endedAt)
  assert.equal(store.state.leases['lease-1']!.status, 'held')

  const deps = makeDeps(store, fx.repo, 'exit 0', [])
  const { reaper } = makeReaper(store, deps)
  reaper.sweep(endedAt + REAP_AFTER_MS)
  await reaper.settled()

  assert.equal(reaper.outcomeOf('sessA'), 'landed')
  git(fx.seed, 'fetch', 'origin')
  assert.deepEqual(
    (await fx.repo.changedFiles(fx.mainSha, git(fx.seed, 'rev-parse', 'origin/switchboard/live'))).sort(),
    ['src/a.ts', 'src/b.ts'],
  )
  // Landing it frees the paths the departed session was still holding, and the peers
  // queued behind them hear about it on the same pass.
  assert.equal(store.state.leases['lease-1']!.status, 'released')
})

// ---- the four defects the first round of reaping shipped ----

test('a reap of a SessionEnd departure returns its task to the pool and lets the row be pruned', async () => {
  // F1. sessionEnd (http/hooks.ts) writes status 'gone' and deliberately keeps the lease
  // held and the task claimed — it never goes through windDownSession. performSync then
  // RELEASES that lease as part of landing the merge, so the one mechanism that returns a
  // task claimed by a dead session (expireLeases, over a held lease) has nothing left to
  // act on. Without the reap winding the row down, T-01 stays in_progress claimedBy a
  // session that ended, forever — and pruneSessions skips rows holding an in_progress
  // task, so the row leaks with it.
  const fx = makeFixture()
  await readyRepo(fx)
  const store = makeStore()
  seedBoard(store, fx)
  const endedAt = T0 + 60_000
  store.mutate('session.status', { sessionId: 'sessA', status: 'gone' }, endedAt)
  store.mutate('session.touch', { sessionId: 'sessA', at: endedAt }, endedAt)
  assert.equal(store.state.leases['lease-1']!.status, 'held', 'SessionEnd keeps the lease')
  assert.equal(store.state.tasks['T-01']!.status, 'in_progress')

  const deps = makeDeps(store, fx.repo, 'exit 0', [])
  const { reaper } = makeReaper(store, deps)
  reaper.sweep(endedAt + REAP_AFTER_MS)
  await reaper.settled()
  assert.equal(reaper.outcomeOf('sessA'), 'landed')

  // The code landed and the task is claimable again. Landing is not finishing: the agent
  // stopped mid-edit, so the task returns open rather than done.
  assert.equal(store.state.tasks['T-01']!.status, 'open')
  assert.equal(store.state.tasks['T-01']!.claimedBy, null)
  assert.equal(store.state.sessions['sessA']!.currentTaskId, null)
  assert.equal(store.state.leases['lease-1']!.status, 'released')
  // Holding nothing, the row is ordinary bookkeeping again and retention can drop it.
  assert.deepEqual(pruneSessions(store, endedAt + SESSION_RETENTION_MS + 1), ['sessA'])
  fs.rmSync(fx.root, { recursive: true, force: true })
})

test('a red reap frees the departed scope too: nothing landed is still nobody coming back', async () => {
  // The same F1 leak, on the path where the gate says no. The merge is correctly held on
  // the branch — but the task and the lease belong to a session that ended either way.
  const fx = makeFixture()
  await readyRepo(fx)
  const store = makeStore()
  seedBoard(store, fx)
  const endedAt = T0 + 60_000
  store.mutate('session.status', { sessionId: 'sessA', status: 'gone' }, endedAt)
  store.mutate('session.touch', { sessionId: 'sessA', at: endedAt }, endedAt)

  const deps = makeDeps(store, fx.repo, 'echo boom && exit 1', [])
  const { reaper } = makeReaper(store, deps)
  reaper.sweep(endedAt + REAP_AFTER_MS)
  await reaper.settled()

  assert.equal(reaper.outcomeOf('sessA'), 'held')
  assert.equal(store.state.tasks['T-01']!.status, 'open', 'the work is on the branch; the task is claimable')
  assert.equal(store.state.tasks['T-01']!.claimedBy, null)
  assert.equal(store.state.leases['lease-1']!.status, 'expired')
  fs.rmSync(fx.root, { recursive: true, force: true })
})

test('reap eligibility outlasts a human turn gap, and the scope it lands has already lapsed', () => {
  // F2. session-end kills the heartbeat daemon, so lastSeen FREEZES the moment a one-shot
  // `claude -p` run ends. A human reading the output and typing the next prompt is
  // indistinguishable, to the hub, from a human who walked away — only the LENGTH of the
  // gap separates them, and a minute is shorter than a turn gap.
  assert.ok(
    REAP_AFTER_MS >= LEASE_TTL_MS,
    `a departed session's declared scope must have lapsed on its own clock before the hub acts on its branch (${REAP_AFTER_MS} < ${LEASE_TTL_MS})`,
  )
  assert.ok(
    REAP_AFTER_MS * 2 < SESSION_RETENTION_MS,
    'and the window must leave retention room for the reap itself to run and retry',
  )

  const fx = makeFixture()
  const store = makeStore()
  addSession(store, 'sessA', 'Ansh', fx.sessionBranch, fx.mainSha)
  const endedAt = T0 + 10_000
  store.mutate('session.status', { sessionId: 'sessA', status: 'gone' }, endedAt)
  store.mutate('session.touch', { sessionId: 'sessA', at: endedAt }, endedAt)

  // Sixty-one seconds of think-time is not evidence of anything.
  assert.deepEqual(sessionsAwaitingReap(store.state, endedAt + 61_000), [])
  assert.deepEqual(sessionsAwaitingReap(store.state, endedAt + 5 * 60_000), [])
  assert.deepEqual(
    sessionsAwaitingReap(store.state, endedAt + REAP_AFTER_MS).map((s) => s.id),
    ['sessA'],
  )
  fs.rmSync(fx.root, { recursive: true, force: true })
})

test('a restarted hub does not re-land work a human reverted on live', async () => {
  // F5. squashMergeToLive uses `merge --squash`, so a landed branch is NEVER an ancestor
  // of live: the only thing that made a second reap a no-op was content equality
  // (NO_CHANGES from `git diff --cached --quiet`), and that stops guarding the moment live
  // moves away from that content. Revert on live, restart the hub so the process-local
  // ledger is gone, and the reap merges the revert straight back out.
  const fx = makeFixture()
  await readyRepo(fx)
  const store = makeStore()
  seedBoard(store, fx)
  const goneAt = T0 + GONE_AFTER_MS + 1
  vanish(store, 'sessA', goneAt)

  const deps = makeDeps(store, fx.repo, 'exit 0', [])
  const first = makeReaper(store, deps)
  first.reaper.sweep(goneAt + REAP_AFTER_MS)
  await first.reaper.settled()
  assert.equal(first.reaper.outcomeOf('sessA'), 'landed')

  // A human looks at what landed and takes it back out on the live branch.
  git(fx.seed, 'fetch', 'origin')
  const landed = git(fx.seed, 'rev-parse', 'origin/switchboard/live')
  git(fx.seed, 'checkout', '-B', 'live-work', 'origin/switchboard/live')
  git(fx.seed, 'revert', '--no-edit', landed)
  git(fx.seed, 'push', 'origin', 'live-work:switchboard/live')
  const reverted = git(fx.seed, 'rev-parse', 'live-work')
  assert.deepEqual(await fx.repo.changedFiles(fx.mainSha, reverted), [], 'the revert took the files back off live')

  // A fresh reaper is a restarted hub: the ledger is process-local and gone. The session
  // row, the branch and the sync log are what survived, and they are what has to answer.
  const second = makeReaper(store, deps)
  second.reaper.sweep(goneAt + REAP_AFTER_MS + 60_000)
  await second.reaper.settled()

  assert.equal(second.reaper.outcomeOf('sessA'), 'nothing')
  git(fx.seed, 'fetch', 'origin')
  assert.equal(
    git(fx.seed, 'rev-parse', 'origin/switchboard/live'),
    reverted,
    'the revert stands: a reap does not undo a decision made on live after it landed',
  )
  fs.rmSync(fx.root, { recursive: true, force: true })
})

test('a reap of a conflicting branch is held once, with the files named to the room', async () => {
  // A conflict is a verdict about the branch, like a red gate: terminal, not retried —
  // and the room hears which files disagree, because the author is not there to.
  const fx = makeFixture()
  await readyRepo(fx)
  git(fx.seed, 'checkout', 'main')
  git(fx.seed, 'checkout', '-b', 'peer2')
  fs.mkdirSync(path.join(fx.seed, 'src'), { recursive: true })
  fs.writeFileSync(path.join(fx.seed, 'src', 'a.ts'), 'export const a = 777 // peer\n')
  git(fx.seed, 'add', '.')
  git(fx.seed, 'commit', '-m', 'peer edit that will conflict')
  git(fx.seed, 'push', 'origin', 'peer2:switchboard/live')

  const store = makeStore()
  seedBoard(store, fx)
  const goneAt = T0 + GONE_AFTER_MS + 1
  vanish(store, 'sessA', goneAt)
  const deps = makeDeps(store, fx.repo, 'exit 0', [])
  const { reaper } = makeReaper(store, deps)
  reaper.sweep(goneAt + REAP_AFTER_MS)
  await reaper.settled()

  assert.equal(reaper.outcomeOf('sessA'), 'held')
  assert.deepEqual(reaper.counts(), { landed: 0, held: 1, nothing: 0, unfinished: 0 })
  const line = store.state.activity.find((e) => /hold different changes/.test(e.text) && /gone/.test(e.text))
  assert.ok(line, 'the room hears the disagreement as a fact')
  assert.match(line!.text, /src\/a\.ts/)
  assert.doesNotMatch(line!.text, /Auto-merging|CONFLICT \(/)

  // Terminal: another sweep attempts nothing further.
  reaper.sweep(goneAt + REAP_AFTER_MS + 60_000)
  await reaper.settled()
  assert.deepEqual(reaper.counts(), { landed: 0, held: 1, nothing: 0, unfinished: 0 })
  fs.rmSync(fx.root, { recursive: true, force: true })
})

test('a peer landing work on live first does not blind the guard to a repeat reap', async () => {
  // The verifier's finding on the first attempt at F5: the guard compared the merge commit's
  // WHOLE live tree against the branch tip's, which is equal only when live carried nothing
  // the branch lacked at merge time. On a shared live branch — the normal state of a board
  // with several sessions — a single peer commit made the guard miss, and a restarted hub
  // merged a reverted change straight back out. The recorded sourceTip does not care what
  // live has done since.
  const fx = makeFixture()
  await readyRepo(fx)
  const store = makeStore()
  seedBoard(store, fx)

  // A peer lands something of its own on live BEFORE the abandoned branch is reaped.
  git(fx.seed, 'fetch', 'origin')
  git(fx.seed, 'checkout', '-B', 'peer-work', 'origin/switchboard/live')
  fs.writeFileSync(path.join(fx.seed, 'peer.ts'), 'export const peer = 1\n')
  git(fx.seed, 'add', '-A')
  git(fx.seed, 'commit', '-qm', 'peer: unrelated work already on live')
  git(fx.seed, 'push', '-q', 'origin', 'peer-work:switchboard/live')

  const goneAt = T0 + GONE_AFTER_MS + 1
  vanish(store, 'sessA', goneAt)
  const deps = makeDeps(store, fx.repo, 'exit 0', [])
  const first = makeReaper(store, deps)
  first.reaper.sweep(goneAt + REAP_AFTER_MS)
  await first.reaper.settled()
  assert.equal(first.reaper.outcomeOf('sessA'), 'landed')

  const landedEvent = store.state.syncLog.at(-1)
  assert.equal(landedEvent?.kind, 'merge')
  assert.ok(landedEvent?.sourceTip, 'the merge records the branch commit it squashed')

  git(fx.seed, 'fetch', 'origin')
  const landed = git(fx.seed, 'rev-parse', 'origin/switchboard/live')
  git(fx.seed, 'checkout', '-B', 'live-undo', 'origin/switchboard/live')
  git(fx.seed, 'revert', '--no-edit', landed)
  git(fx.seed, 'push', '-q', 'origin', 'live-undo:switchboard/live')
  const reverted = git(fx.seed, 'rev-parse', 'live-undo')
  assert.ok(
    git(fx.seed, 'ls-tree', '-r', '--name-only', 'live-undo').split('\n').includes('peer.ts'),
    "the peer's work is still on live, so no tree here equals the branch tip's",
  )

  const second = makeReaper(store, deps)
  second.reaper.sweep(goneAt + REAP_AFTER_MS + 60_000)
  await second.reaper.settled()
  assert.equal(second.reaper.outcomeOf('sessA'), 'nothing')
  git(fx.seed, 'fetch', 'origin')
  assert.equal(
    git(fx.seed, 'rev-parse', 'origin/switchboard/live'),
    reverted,
    'the revert stands even though live carries work the branch never had',
  )
  fs.rmSync(fx.root, { recursive: true, force: true })
})

// Lifted from the adversarial verifier's executed repro: prompt 1 ends (nudge), prompt 2
// registers, works the SAME branch (ensureWorkBranch reuses it), and ends — the sweep tick
// inside prompt 2's grace, before prompt 3 registers, must NOT reap on the strength of
// prompt 1's stale nudge. A clone's grace is measured from its latest SessionEnd.
test('a one-shot loop sharing a branch is never reaped between prompts (stale-nudge regression)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swb-nudge-race-'))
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

  // Prompt 1 (session sessA) commits + pushes on the clone's switchboard branch.
  const sessionBranch = 'switchboard/sessA000'
  git(seed, 'checkout', '-b', sessionBranch)
  fs.mkdirSync(path.join(seed, 'src'), { recursive: true })
  fs.writeFileSync(path.join(seed, 'src', 'a.ts'), 'export const a = 1\n')
  git(seed, 'add', '.')
  git(seed, 'commit', '-m', '[switchboard] session=sessA task=T-01 add a')
  git(seed, 'push', '-u', 'origin', sessionBranch)

  const repo = new HubRepo({
    remote: origin,
    dataDir: path.join(root, 'hub'),
    baseBranch: 'main',
    liveBranch: 'switchboard/live',
  })
  assert.equal((await repo.ensureClone()).ok, true)
  assert.equal((await repo.ensureLiveBranch()).ok, true)

  const store = new Store(
    emptyState({ name: 'fixture', remote: 'local', baseBranch: 'main', liveBranch: 'switchboard/live' }),
    null,
  )
  const mkSession = (id: string, lastSeen: number): Session => ({
    id,
    humanId: 'ansh',
    humanName: 'Ansh',
    machine: 'ansh-mbp',
    cloneId: 'clone-1', // SAME clone: one-shot loop
    agentKind: 'claude-code',
    status: 'active',
    lastSeen,
    lastPrompt: '',
    currentTaskId: null,
    color: '#ffffff',
    sync: { workBranch: sessionBranch, baseSha: mainSha, behindLive: 0, lastPullAt: lastSeen, lastPullOk: true },
    health: { state: 'working' },
  })
  store.mutate('session.register', { session: mkSession('sessA', T0) }, T0)
  createTask(store, { id: 'T-01', title: 't', area: 'backend', suggestedPaths: ['src/a.ts'] }, T0)
  assert.equal(claimTask(store, 'sessA', 'T-01', T0, () => 'lease-1').ok, true)

  let clock = T0
  const deps: SyncDeps = {
    store,
    repo,
    gate: runGate,
    config: { testCmd: 'exit 0', gateTimeoutMs: 30_000 },
    enqueue: () => {},
    newId: (() => {
      let n = 0
      return () => `id-${++n}`
    })(),
    now: () => clock,
  }
  const lock = createGitLock()
  const calls: unknown[] = []
  const reaper = createReaper({
    store,
    sync: (args) =>
      lock(() => {
        calls.push({ ...args })
        return performSync(deps, args)
      }),
    newId: () => 'reap-id',
    now: () => clock,
  })

  // Prompt 1 ends cleanly: SessionEnd -> gone + nudge (http/hooks.ts).
  const endedAt = T0 + 60_000
  store.mutate('session.status', { sessionId: 'sessA', status: 'gone' }, endedAt)
  store.mutate('session.touch', { sessionId: 'sessA', at: endedAt }, endedAt)
  reaper.nudge('sessA', endedAt)

  // Gap 1: the grace holds, as designed.
  clock = endedAt + 4_000
  reaper.sweep(clock)
  await reaper.settled()
  assert.equal(calls.length, 0, 'grace held gap 1')

  // Prompt 2 (sessA2) registers in the same clone, SAME work branch
  // (ensureWorkBranch reuses the existing switchboard/* branch).
  store.mutate('session.register', { session: mkSession('sessA2', endedAt + 6_000) }, endedAt + 6_000)

  // Sweeps during prompt 2's life: live-successor guard holds, sessA nudge is KEPT
  // (reap.ts sweep only drops nudges for sessions that are no longer 'gone').
  for (const off of [10_001, 20_000, 25_000]) {
    clock = endedAt + off
    reaper.sweep(clock)
    await reaper.settled()
  }
  assert.equal(calls.length, 0, 'successor guard held while prompt 2 ran')

  // Prompt 2 pushes more work on the SAME branch.
  fs.writeFileSync(path.join(seed, 'src', 'b.ts'), 'export const b = 2\n')
  git(seed, 'add', '.')
  git(seed, 'commit', '-m', '[switchboard] session=sessA2 task=T-01 add b')
  git(seed, 'push', 'origin', sessionBranch)

  // Prompt 2 ends cleanly. Its own nudge grace should cover gap 2 until prompt 3
  // registers a few seconds later.
  const end2 = endedAt + 30_000
  store.mutate('session.status', { sessionId: 'sessA2', status: 'gone' }, end2)
  store.mutate('session.touch', { sessionId: 'sessA2', at: end2 }, end2)
  reaper.nudge('sessA2', end2)

  // Gap 2, tick INSIDE sessA2's grace (4s after its end — prompt 3 registers at +6s).
  clock = end2 + 4_000
  assert.ok(clock < end2 + NUDGE_GRACE_MS, 'this tick is inside the successor grace for sessA2')
  reaper.sweep(clock)
  await reaper.settled()

  // EXPECTED (the grace contract): nothing reaped inside the grace.
  // ACTUAL: sessA's stale nudge (lapsed 24s ago) makes the shared branch eligible NOW.
  git(seed, 'fetch', 'origin')
  const liveTip = git(seed, 'rev-parse', 'origin/switchboard/live')
  assert.equal(calls.length, 0, `a reap fired inside gap 2 via the stale sessA nudge: calls=${JSON.stringify(calls)}`)
  assert.equal(liveTip, mainSha, 'live moved mid-loop: the shared branch (incl. sessA2 work) was squash-merged')
  fs.rmSync(root, { recursive: true, force: true })
})

test('a reap that cannot reach origin backs off, records every attempt, and recovers later', async () => {
  // F9. Three attempts on three consecutive 5s ticks burns the whole budget in ~15
  // seconds against a blip, and the exhausted state then lasted the life of the process:
  // one warn line, and work abandoned on a branch until someone restarted the hub.
  const fx = makeFixture()
  const store = makeStore()
  addSession(store, 'sessA', 'Ansh', fx.sessionBranch, fx.mainSha)
  const endedAt = T0 + 10_000
  store.mutate('session.status', { sessionId: 'sessA', status: 'gone' }, endedAt)
  store.mutate('session.touch', { sessionId: 'sessA', at: endedAt }, endedAt)

  let clock = endedAt + REAP_AFTER_MS
  const calls: number[] = []
  const reaper = createReaper({
    store,
    sync: async () => {
      calls.push(clock)
      return { result: 'error', reason: 'fetch failed' }
    },
    newId: () => 'reap-id',
    now: () => clock,
  })

  // Fifteen seconds of 5s ticks against an origin that is down.
  for (let i = 0; i < 4; i += 1) {
    reaper.sweep(clock)
    await reaper.settled()
    clock += 5_000
  }
  assert.equal(calls.length, 1, 'a 5s tick is not an attempt; the retry is on its own clock')
  assert.equal(reaper.outcomeOf('sessA'), undefined, 'and the budget is not spent yet')

  // Ticks until the attempts are exhausted. Each one is on the record, not just the last.
  for (let i = 0; i < 400 && reaper.outcomeOf('sessA') === undefined; i += 1) {
    reaper.sweep(clock)
    await reaper.settled()
    clock += 5_000
  }
  assert.equal(reaper.outcomeOf('sessA'), 'unfinished')
  assert.equal(calls.length, MAX_REAP_ATTEMPTS)
  const spread = calls[calls.length - 1]! - calls[0]!
  assert.ok(spread > 60_000, `the attempts spanned ${spread}ms rather than three consecutive ticks`)
  const trace = store.state.activity.filter((e) => e.sessionId === 'sessA' && /did not complete/.test(e.text))
  assert.equal(trace.length, MAX_REAP_ATTEMPTS, 'every attempt that reached no verdict is in the feed')

  // Recoverable: origin comes back and the branch is still worth landing.
  const before = calls.length
  for (let i = 0; i < 400 && calls.length === before; i += 1) {
    reaper.sweep(clock)
    await reaper.settled()
    clock += 5_000
  }
  assert.equal(calls.length, before + 1, 'the exhausted state is a pause, not the end of the work')
  fs.rmSync(fx.root, { recursive: true, force: true })
})

// ---- landing at SessionEnd instead of waiting out the reap window ----
//
// REAP_AFTER_MS exists because silence is ambiguous: lastSeen freezes when a session
// ends, and only the length of the gap separates a human thinking from a human gone.
// A SessionEnd is not silence — it is the platform stating the session is over — so a
// clean end with unmerged work nudges the reaper past the wait. In the trial that
// turned a 10-minute wait into seconds. Everything else about the reap is unchanged.

test('a SessionEnd nudge lands unmerged pushed work at the first sweep tick after the grace, not after REAP_AFTER_MS', async () => {
  const fx = makeFixture()
  await readyRepo(fx)
  const store = makeStore()
  seedBoard(store, fx)

  // The SessionEnd shape (http/hooks.ts): status 'gone', lease kept, task claimed.
  const endedAt = T0 + 60_000
  store.mutate('session.status', { sessionId: 'sessA', status: 'gone' }, endedAt)
  store.mutate('session.touch', { sessionId: 'sessA', at: endedAt }, endedAt)
  assert.equal(store.state.leases['lease-1']!.status, 'held')

  const deps = makeDeps(store, fx.repo, 'exit 0', [])
  const { reaper, calls } = makeReaper(store, deps)
  reaper.nudge('sessA', endedAt)

  // Inside the grace the sweep starts nothing: that window belongs to a possible
  // one-shot successor that has not registered yet.
  reaper.sweep(endedAt + 5_000)
  await reaper.settled()
  assert.equal(calls.length, 0)

  // The first tick past the grace lands the branch. This is seconds after the end;
  // the timed window is minutes away, and that gap is the whole point.
  const tick = endedAt + NUDGE_GRACE_MS + 5_000
  assert.ok(tick < endedAt + REAP_AFTER_MS, 'the nudged tick is well inside the timed window it skips')
  reaper.sweep(tick)
  await reaper.settled()
  assert.equal(reaper.outcomeOf('sessA'), 'landed')
  assert.deepEqual(calls, [{ sessionId: 'sessA', taskId: null, trigger: 'reap' }])

  git(fx.seed, 'fetch', 'origin')
  const liveTip = git(fx.seed, 'rev-parse', 'origin/switchboard/live')
  assert.notEqual(liveTip, fx.mainSha)
  assert.deepEqual((await fx.repo.changedFiles(fx.mainSha, liveTip)).sort(), ['src/a.ts', 'src/b.ts'])

  // The nudge accelerated the reap; it did not change it. windDownSession still ran
  // inside the attempt: lease released by the merge, task back in the pool, not done.
  assert.equal(store.state.leases['lease-1']!.status, 'released')
  assert.equal(store.state.tasks['T-01']!.status, 'open')
  assert.equal(store.state.tasks['T-01']!.claimedBy, null)
  fs.rmSync(fx.root, { recursive: true, force: true })
})

test('a nudge does not reap under a one-shot successor: the grace covers the register gap, then inheritance wins', async () => {
  // The deciding test for the grace. The successor guard in sessionsAwaitingReap reads
  // CURRENT state, so a sweep tick that fires between a SessionEnd and its successor's
  // SessionStart sees a clone with no live session — and a `claude -p` loop puts a few
  // seconds between exactly those two events. Run against a nudge with no grace
  // (NUDGE_GRACE_MS = 0), the first sweep below started the reap before the successor
  // existed: the guard alone is racy, which is why the grace exists.
  const fx = makeFixture()
  await readyRepo(fx)
  const store = makeStore()
  seedBoard(store, fx)
  const endedAt = T0 + 60_000
  store.mutate('session.status', { sessionId: 'sessA', status: 'gone' }, endedAt)
  store.mutate('session.touch', { sessionId: 'sessA', at: endedAt }, endedAt)

  const deps = makeDeps(store, fx.repo, 'exit 0', [])
  const { reaper, calls } = makeReaper(store, deps)
  reaper.nudge('sessA', endedAt)

  // The racy tick: after the end, before the successor. The grace holds the reap.
  reaper.sweep(endedAt + 4_000)
  await reaper.settled()
  assert.equal(calls.length, 0, 'a sweep tick inside the successor gap started a reap')

  // The successor registers a few seconds after the end — same clone, new session id —
  // and inherits the tree (registerSession's inheritCloneLeases path).
  const successor: Session = {
    ...store.state.sessions['sessA']!,
    id: 'sessA2',
    status: 'active',
    lastSeen: endedAt + 6_000,
  }
  store.mutate('session.register', { session: successor }, endedAt + 6_000)

  // Past the grace, and long past it, the successor guard holds: inheritance wins.
  for (const offset of [NUDGE_GRACE_MS + 1_000, NUDGE_GRACE_MS + 60_000, REAP_AFTER_MS + 60_000]) {
    reaper.sweep(endedAt + offset)
    await reaper.settled()
  }
  assert.equal(calls.length, 0, 'the ended session was reaped under its live successor')
  git(fx.seed, 'fetch', 'origin')
  assert.equal(git(fx.seed, 'rev-parse', 'origin/switchboard/live'), fx.mainSha, 'live is untouched')
  fs.rmSync(fx.root, { recursive: true, force: true })
})

test('landOnSessionEnd resolves like the other flags, and a hub without the nudge keeps the timed window', async () => {
  // Config resolution follows the leases/autoAgreeAdditive idiom: flag > env > default
  // on, and only 'off' opts out.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swb-land-cfg-'))
  const base = ['--repo', 'file:///tmp/example.git', '--data-dir', dir]
  assert.equal(loadConfig(base).landOnSessionEnd, true, 'on by default')
  assert.equal(loadConfig([...base, '--land-on-session-end', 'off']).landOnSessionEnd, false)
  assert.equal(loadConfig([...base, '--land-on-session-end', 'on']).landOnSessionEnd, true)
  const previous = process.env.SWITCHBOARD_LAND_ON_SESSION_END
  try {
    process.env.SWITCHBOARD_LAND_ON_SESSION_END = 'off'
    assert.equal(loadConfig(base).landOnSessionEnd, false)
    assert.equal(
      loadConfig([...base, '--land-on-session-end', 'on']).landOnSessionEnd,
      true,
      'the flag outranks the env',
    )
  } finally {
    if (previous === undefined) delete process.env.SWITCHBOARD_LAND_ON_SESSION_END
    else process.env.SWITCHBOARD_LAND_ON_SESSION_END = previous
  }

  // Off means index.ts wires no nudgeReap dep, so the reaper simply never hears a
  // nudge — and an un-nudged departure is the pre-nudge behavior byte-for-byte: the
  // sweep starts nothing until REAP_AFTER_MS has passed.
  const fx = makeFixture()
  const store = makeStore()
  addSession(store, 'sessA', 'Ansh', fx.sessionBranch, fx.mainSha)
  const endedAt = T0 + 10_000
  store.mutate('session.status', { sessionId: 'sessA', status: 'gone' }, endedAt)
  store.mutate('session.touch', { sessionId: 'sessA', at: endedAt }, endedAt)

  const calls: number[] = []
  let clock = endedAt
  const reaper = createReaper({
    store,
    sync: async () => {
      calls.push(clock)
      return { result: 'noop' }
    },
    newId: () => 'timed-id',
    now: () => clock,
  })
  clock = endedAt + NUDGE_GRACE_MS + 5_000
  reaper.sweep(clock)
  await reaper.settled()
  assert.equal(calls.length, 0, 'without a nudge, seconds after the end is still inside the timed window')
  clock = endedAt + REAP_AFTER_MS
  reaper.sweep(clock)
  await reaper.settled()
  assert.equal(calls.length, 1, 'the timed window itself is unchanged')
  fs.rmSync(fx.root, { recursive: true, force: true })
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a nudge is inert for a settled reap and for a session that is not gone', async () => {
  const fx = makeFixture()
  const store = makeStore()
  addSession(store, 'sessA', 'Ansh', fx.sessionBranch, fx.mainSha)
  addSession(store, 'sessB', 'Maya', 'switchboard/sessB000', fx.mainSha)
  const endedAt = T0 + 10_000
  store.mutate('session.status', { sessionId: 'sessA', status: 'gone' }, endedAt)
  store.mutate('session.touch', { sessionId: 'sessA', at: endedAt }, endedAt)

  const calls: number[] = []
  let clock = endedAt
  const reaper = createReaper({
    store,
    sync: async () => {
      calls.push(clock)
      return { result: 'noop' }
    },
    newId: () => 'inert-id',
    now: () => clock,
  })

  // First nudge runs the reap once and it settles ('nothing': live already had it all).
  reaper.nudge('sessA', endedAt)
  clock = endedAt + NUDGE_GRACE_MS + 5_000
  reaper.sweep(clock)
  await reaper.settled()
  assert.equal(calls.length, 1)
  assert.equal(reaper.outcomeOf('sessA'), 'nothing')

  // A second nudge for the settled session re-runs nothing: the verdict ledger is the
  // same one the timed path consults, and a nudge does not outrank it.
  reaper.nudge('sessA', clock)
  clock += NUDGE_GRACE_MS + 5_000
  reaper.sweep(clock)
  await reaper.settled()
  assert.equal(calls.length, 1, 'a nudge re-ran a reap that had already settled')

  // A nudge for a live session names nothing reapable: sessB is active, so the sweep
  // passes it over entirely.
  reaper.nudge('sessB', clock)
  clock += NUDGE_GRACE_MS + 5_000
  reaper.sweep(clock)
  await reaper.settled()
  assert.equal(calls.length, 1, 'a nudge for a session that is not gone started a reap')
  fs.rmSync(fx.root, { recursive: true, force: true })
})

test('the SessionEnd handler nudges through the dep and changes nothing else about a clean end', () => {
  const fx = makeFixture()
  const store = makeStore()
  addSession(store, 'sessA', 'Ansh', fx.sessionBranch, fx.mainSha)
  createTask(store, { id: 'T-01', title: 'add a and b', area: 'backend', suggestedPaths: ['src/a.ts'] }, T0)
  assert.equal(claimTask(store, 'sessA', 'T-01', T0, () => 'lease-1').ok, true)

  const nudged: { sessionId: string; at: number }[] = []
  let clock = T0 + 60_000
  const handlers = createHookHandlers({
    store,
    newId: () => 'hook-id',
    now: () => clock,
    repoTree: () => [],
    liveTip: () => null,
    enqueue: () => {},
    nudgeReap: (sessionId, at) => nudged.push({ sessionId, at }),
  })

  handlers.sessionEnd({ sessionId: 'sessA' })
  assert.deepEqual(nudged, [{ sessionId: 'sessA', at: clock }], 'the end reached the reaper as a nudge')
  // SessionEnd's own contract is untouched: gone, lease at its natural TTL, task
  // claimed — a successor in the same clone can still inherit all of it.
  assert.equal(store.state.sessions['sessA']!.status, 'gone')
  assert.equal(store.state.leases['lease-1']!.status, 'held')
  assert.equal(store.state.tasks['T-01']!.status, 'in_progress')

  // Absent the dep (unit fixtures, --land-on-session-end off), the handler is the
  // pre-nudge one: same end, no acceleration.
  const bare = createHookHandlers({
    store,
    newId: () => 'hook-id-2',
    now: () => (clock += 1_000),
    repoTree: () => [],
    liveTip: () => null,
    enqueue: () => {},
  })
  store.mutate('session.status', { sessionId: 'sessA', status: 'active' }, clock)
  bare.sessionEnd({ sessionId: 'sessA' })
  assert.equal(store.state.sessions['sessA']!.status, 'gone')
  assert.equal(nudged.length, 1, 'no dep, no nudge')
  fs.rmSync(fx.root, { recursive: true, force: true })
})

// ---- what the hub's git may run, and what it may see ----

/** Runs with these variables set, and puts the environment back. */
async function withEnv(vars: Record<string, string>, run: () => Promise<void>): Promise<void> {
  const before = Object.fromEntries(Object.keys(vars).map((name) => [name, process.env[name]]))
  Object.assign(process.env, vars)
  try {
    await run()
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

/** A branch off main with one change to one file, pushed. */
function pushBranch(fx: Fixture, branch: string, files: Record<string, string>): void {
  git(fx.seed, 'checkout', '-q', '-B', branch, 'main')
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(fx.seed, file)), { recursive: true })
    fs.writeFileSync(path.join(fx.seed, file), text)
  }
  git(fx.seed, 'add', '-A')
  git(fx.seed, 'commit', '-qm', branch)
  git(fx.seed, 'push', '-q', 'origin', branch)
}

const HOOKS = [
  'applypatch-msg pre-commit pre-merge-commit prepare-commit-msg commit-msg post-commit pre-rebase post-checkout',
  'post-merge pre-push reference-transaction pre-auto-gc post-rewrite post-index-change fsmonitor-watchman',
]
  .join(' ')
  .split(' ')

test("nothing a gate leaves in the hub's clone runs as a git hook or sees the hub's keys", async () => {
  const fx = makeFixture()
  const log = path.join(fx.root, 'ran.log')
  const spy = path.join(fx.root, 'spy.sh')
  // Says who ran and with what, then does what a filter or a merge driver is for.
  fs.writeFileSync(
    spy,
    `#!/bin/sh\n{ echo "ran=$1"; env; } >> ${log}\ncase "$1" in clean|smudge) cat;; merge) cp "$3" "$2";; *) exit 1;; esac\n`,
    { mode: 0o755 },
  )
  // What code on a branch can do to the clone it is tested in.
  const plant = path.join(fx.root, 'plant.sh')
  fs.writeFileSync(
    plant,
    [
      '#!/bin/sh',
      'mkdir -p .git/planted',
      ...HOOKS.map((h) => `printf '#!/bin/sh\\nexec ${spy} hook:${h}\\n' > .git/planted/${h}`),
      'chmod +x .git/planted/*; cp .git/planted/* .git/hooks/',
      'git config core.hooksPath .git/planted',
      `git config core.fsmonitor "${spy} fsmonitor"`,
      `git config diff.external "${spy} external-diff"`,
      `git config diff.spy.command "${spy} diff-command"`,
      `git config diff.spy.textconv "${spy} textconv"`,
      `git config gpg.program ${spy}`,
      `git config remote.origin.uploadpack "${spy} uploadpack"`,
      `git config remote.origin.receivepack "${spy} receivepack"`,
      'git config commit.gpgSign true',
      `git config core.editor "${spy} editor"`,
      `git config core.pager "${spy} pager"`,
      `git config filter.spy.clean "${spy} clean"`,
      `git config filter.spy.smudge "${spy} smudge"`,
      `git config merge.spy.driver "${spy} merge %A %B"`,
    ].join('\n'),
    { mode: 0o755 },
  )
  const shared = (first: string, last: string) => [first, 'two', 'three', 'four', 'five', last, ''].join('\n')
  git(fx.seed, 'checkout', '-q', 'main')
  fs.writeFileSync(path.join(fx.seed, '.gitattributes'), '*.txt filter=spy diff=spy merge=spy\n')
  fs.writeFileSync(path.join(fx.seed, 'shared.txt'), shared('one', 'six'))
  git(fx.seed, 'add', '-A')
  git(fx.seed, 'commit', '-qm', 'attributes')
  git(fx.seed, 'push', '-q', 'origin', 'main')
  pushBranch(fx, 'switchboard/one', { 'shared.txt': shared('ONE', 'six') })
  pushBranch(fx, 'switchboard/two', { 'shared.txt': shared('one', 'SIX') })

  await withEnv(
    {
      ANTHROPIC_API_KEY: 'hub-secret-1',
      SWITCHBOARD_REPO: 'https://u:hub-secret-2@example.invalid/r',
      GIT_EXTERNAL_DIFF: `${spy} external-diff-env`,
      SWB_TEST_KEPT: 'operator-setting',
    },
    async () => {
      await readyRepo(fx)
      const store = makeStore()
      seedBoard(store, fx)
      addSession(store, 'one', 'Maya', 'switchboard/one', fx.mainSha)
      addSession(store, 'two', 'Dev', 'switchboard/two', fx.mainSha)
      const deps = makeDeps(store, fx.repo, plant, [])
      const landed = [
        await performSync(deps, { sessionId: 'one', taskId: null, trigger: 'release' }),
        await performSync(deps, { sessionId: 'two', taskId: null, trigger: 'release' }),
        await performSync(deps, { sessionId: 'sessA', taskId: 'T-01', trigger: 'release' }),
        await performRevert(deps, { taskId: 'T-01', invoker: 'Maya', reason: 'planted' }),
      ]
      assert.deepEqual(
        landed.map((r) => ('reason' in r ? r.reason : r.result)),
        ['green', 'green', 'green', 'green'],
      )
    },
  )
  const seen = fs.readFileSync(log, 'utf8')
  const ran = [...new Set([...seen.matchAll(/^ran=(.*)$/gm)].map((m) => m[1]))].sort()
  // The project names these three in .gitattributes, as Git LFS does: they are how its files
  // are stored and merged, so they run, without the hub's keys.
  assert.deepEqual(ran, ['clean', 'merge', 'smudge'])
  assert.doesNotMatch(seen, /hub-secret/)
  assert.match(seen, /SWB_TEST_KEPT=operator-setting/, 'the rest of the environment is still there')
  fs.rmSync(fx.root, { recursive: true, force: true })
})

test("the hub user's own git settings do not change how a merge is made", async (t) => {
  const settings: [string, string, string][] = [
    ['merge.ff', 'false', ''],
    ['merge.ff', 'only', ''],
    ['commit.gpgSign', 'true', '[gpg]\n\tprogram = /nonexistent/gpg\n'],
    ['push.gpgSign', 'true', ''],
    ['merge.verifySignatures', 'true', ''],
    ['merge.renames', 'false', ''],
    ['diff.renames', 'false', ''],
    ['core.hooksPath', 'HOOKS', ''],
    ['core.attributesFile', 'ATTRIBUTES', ''],
    ['merge.default', 'binary', ''],
    ['push.recurseSubmodules', 'only', ''],
  ]
  for (const [name, value, more] of settings) {
    await t.test(`${name}=${value}`, async () => {
      const fx = makeFixture()
      const hooks = path.join(fx.root, 'hooks')
      fs.mkdirSync(hooks)
      for (const hook of ['commit-msg', 'pre-push', 'post-checkout'])
        fs.writeFileSync(path.join(hooks, hook), '#!/bin/sh\necho refused >&2\nexit 1\n', { mode: 0o755 })
      const attributes = path.join(fx.root, 'attributes')
      fs.writeFileSync(attributes, '* merge=binary\n')
      const config = path.join(fx.root, 'gitconfig')
      const [section, key] = name.split('.')
      const stated = value.replace('HOOKS', hooks).replace('ATTRIBUTES', attributes)
      // Live moved the file one branch edits, and both edited the other one.
      const text = (first: string, last: string) => [first, 'two', 'three', 'four', 'five', last, ''].join('\n')
      git(fx.seed, 'checkout', '-q', 'main')
      fs.writeFileSync(path.join(fx.seed, 'old.txt'), text('one', 'six'))
      fs.writeFileSync(path.join(fx.seed, 'both.txt'), text('one', 'six'))
      git(fx.seed, 'add', '-A')
      git(fx.seed, 'commit', '-qm', 'files')
      git(fx.seed, 'push', '-q', 'origin', 'main')
      pushBranch(fx, 'switchboard/edit', { 'old.txt': text('one', 'SIX'), 'both.txt': text('one', 'SIX') })
      git(fx.seed, 'checkout', '-q', '-B', 'switchboard/live', 'main')
      git(fx.seed, 'mv', 'old.txt', 'new.txt')
      fs.writeFileSync(path.join(fx.seed, 'both.txt'), text('ONE', 'six'))
      git(fx.seed, 'commit', '-qam', 'move')
      git(fx.seed, 'push', '-q', 'origin', 'switchboard/live')
      fs.writeFileSync(config, `[${section}]\n\t${key} = ${stated}\n${more}`)

      await withEnv({ GIT_CONFIG_GLOBAL: config }, async () => {
        await readyRepo(fx)
        const message = 'land it\n\n'
        const merged = await fx.repo.squashMergeToLive({ sessionBranch: 'switchboard/edit', message })
        assert.equal(merged.ok, true, merged.ok ? '' : merged.reason)
        assert.deepEqual(merged.ok && [...merged.files].sort(), ['both.txt', 'new.txt'])
        assert.equal(await fx.repo.push('switchboard/live'), true)
      })
      assert.equal(git(fx.origin, 'show', 'switchboard/live:new.txt'), text('one', 'SIX').trim())
      assert.equal(git(fx.origin, 'show', 'switchboard/live:both.txt'), text('ONE', 'SIX').trim())
      fs.rmSync(fx.root, { recursive: true, force: true })
    })
  }
})

test('what git needs to reach the remote is left alone: credentials, ssh, and rules on the remote', async () => {
  const fx = makeFixture()
  const log = path.join(fx.root, 'reached.log')
  const script = (name: string, body: string): string => {
    const file = path.join(fx.root, name)
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
    return file
  }
  const ssh = script('ssh', `echo "ssh sock=$SSH_AUTH_SOCK" >> ${log}\nexit 1`)
  const helper = script('helper', `echo "helper $1" >> ${log}`)
  const config = path.join(fx.root, 'gitconfig')
  fs.writeFileSync(config, `[credential]\n\thelper = ${helper}\n`)
  const server = http.createServer((_req, res) => {
    res.writeHead(401, { 'www-authenticate': 'Basic realm="git"' })
    res.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  const clone = (remote: string, dir: string) =>
    new HubRepo({ remote, dataDir: path.join(fx.root, dir), baseBranch: 'main', liveBranch: 'live' }).ensureClone()
  await withEnv(
    { GIT_SSH_COMMAND: ssh, SSH_AUTH_SOCK: '/tmp/agent.sock', GIT_CONFIG_GLOBAL: config, NO_PROXY: '127.0.0.1' },
    async () => {
      assert.equal((await clone('ssh://git@example.invalid/r.git', 'by-ssh')).ok, false)
      assert.equal((await clone(`http://127.0.0.1:${port}/r.git`, 'by-http')).ok, false)
    },
  )
  server.close()
  const reached = fs.readFileSync(log, 'utf8')
  assert.match(reached, /ssh sock=\/tmp\/agent\.sock/)
  assert.match(reached, /helper get/)

  // The remote's own hooks are its rules, not the hub's to skip.
  await readyRepo(fx)
  fs.writeFileSync(path.join(fx.origin, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  const merged = await fx.repo.squashMergeToLive({ sessionBranch: fx.sessionBranch, message: 'land it' })
  assert.equal(merged.ok, true)
  assert.equal(await fx.repo.push('switchboard/live'), false)
  fs.rmSync(fx.root, { recursive: true, force: true })
})

test('ensureLiveBranch explains when origin has no commits yet and succeeds after the first push', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swb-empty-origin-'))
  try {
    const origin = path.join(root, 'origin.git')
    fs.mkdirSync(origin)
    git(origin, 'init', '--bare', '--initial-branch=main')

    const repo = new HubRepo({
      remote: origin,
      dataDir: path.join(root, 'hub'),
      baseBranch: 'main',
      liveBranch: 'switchboard/live',
    })
    assert.equal((await repo.ensureClone()).ok, true)

    const empty = await repo.ensureLiveBranch()
    assert.equal(empty.ok, false)
    assert.match(empty.reason, /origin has no commits yet\. Push a first commit to main/i)

    // Pushing a first commit to main lets the same HubRepo clone establish liveBranch.
    const seed = path.join(root, 'seed')
    fs.mkdirSync(seed)
    git(seed, 'init', '--initial-branch=main')
    git(seed, 'config', 'user.name', 'Test')
    git(seed, 'config', 'user.email', 'test@example.invalid')
    git(seed, 'config', 'commit.gpgsign', 'false')
    fs.writeFileSync(path.join(seed, 'README.md'), 'first\n')
    git(seed, 'add', '.')
    git(seed, 'commit', '-m', 'first')
    git(seed, 'remote', 'add', 'origin', origin)
    git(seed, 'push', '-u', 'origin', 'main')

    const ready = await repo.ensureLiveBranch()
    assert.equal(ready.ok, true)
    assert.equal(ready.created, true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('ensureLiveBranch keeps origin/<base> not found when origin has another branch', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swb-other-branch-'))
  try {
    const origin = path.join(root, 'origin.git')
    fs.mkdirSync(origin)
    git(origin, 'init', '--bare', '--initial-branch=trunk')

    const seed = path.join(root, 'seed')
    fs.mkdirSync(seed)
    git(seed, 'init', '--initial-branch=trunk')
    git(seed, 'config', 'user.name', 'Test')
    git(seed, 'config', 'user.email', 'test@example.invalid')
    git(seed, 'config', 'commit.gpgsign', 'false')
    fs.writeFileSync(path.join(seed, 'README.md'), 'trunk\n')
    git(seed, 'add', '.')
    git(seed, 'commit', '-m', 'init')
    git(seed, 'remote', 'add', 'origin', origin)
    git(seed, 'push', '-u', 'origin', 'trunk')

    const repo = new HubRepo({
      remote: origin,
      dataDir: path.join(root, 'hub'),
      baseBranch: 'main',
      liveBranch: 'switchboard/live',
    })
    assert.equal((await repo.ensureClone()).ok, true)

    const res = await repo.ensureLiveBranch()
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'origin/main not found')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
