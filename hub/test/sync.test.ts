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
