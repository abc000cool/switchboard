// Flagship offline integration suite: the full Switchboard loop over one booted hub —
// real git (local bare origin + two agent clones), real HTTP on an ephemeral port,
// real MCP clients, real build gate, provider 'none', no claude CLI, no network.
//
//   cd hub && node_modules/.bin/tsx --test test/integration/full-loop.test.ts
//
// The nine scenarios run in order and share one hub: the state each scenario leaves
// behind is the state the next one needs (session → lease → defer → sync → red gate →
// revert → drift → board control → WAL replay). Scenario 9 tears the hub down and
// replays its WAL.

import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'

import { emptyState, Store } from '../../src/state.ts'
import { replayWal } from '../../src/wal.ts'
import type { Notice, ScopeLease, Session } from '../../src/types.ts'
import * as H from './harness.ts'

const SESSION_A = 'aaaaaaaa-1111-4222-8333-000000000001'
const SESSION_B = 'bbbbbbbb-1111-4222-8333-000000000002'

let fx: H.Fixture
let hub: H.HubHandle
let agentA: H.AgentSim
let agentB: H.AgentSim

const mcpClients = new Map<string, Client>()
async function mcpFor(agent: H.AgentSim): Promise<Client> {
  let client = mcpClients.get(agent.token)
  if (!client) {
    client = await H.connectMcp(hub.baseUrl, agent.token)
    mcpClients.set(agent.token, client)
  }
  return client
}

function heldLease(agent: H.AgentSim): ScopeLease | undefined {
  return Object.values(hub.store.state.leases).find((l) => l.sessionId === agent.sessionId && l.status === 'held')
}

function pendingOf(agent: H.AgentSim, kind?: Notice['kind']): Notice[] {
  return hub.store.state.notices.filter(
    (n) => n.toSessionId === agent.sessionId && !n.delivered && (kind === undefined || n.kind === kind),
  )
}

function lsRemoteLive(): string {
  const line = H.git(fx.root, 'ls-remote', fx.origin, `refs/heads/${H.LIVE_BRANCH}`)
  return line.split('\t')[0] ?? ''
}

before(async () => {
  fx = H.makeFixture()
  hub = await bootAndSeed()
})

async function bootAndSeed(): Promise<H.HubHandle> {
  const handle = await H.bootHub(fx)
  agentA = H.makeAgent(fx, {
    sessionId: SESSION_A,
    humanName: 'Ansh',
    machine: 'ansh-mbp',
    cloneId: 'clone-ansh',
    token: 'tok-ansh-x1',
  })
  agentB = H.makeAgent(fx, {
    sessionId: SESSION_B,
    humanName: 'Maya',
    machine: 'maya-mbp',
    cloneId: 'clone-maya',
    token: 'tok-maya-x2',
  })
  // What `switchboard join` does for each checkout (docs/AUTH.md): every /v1/hooks/*
  // request below carries the clone token this mints.
  handle.enrolAgent(agentA)
  handle.enrolAgent(agentB)
  return handle
}

after(async () => {
  for (const client of mcpClients.values()) {
    try {
      await client.close()
    } catch {
      // hub already torn down in scenario 8; a dead socket here is expected
    }
  }
  await hub.close()
})

// ---- 1. Session lifecycle ----

test('1. session-start registers A and B; the seed context carries board state; /healthz answers', async () => {
  const resA = await H.post(
    hub.baseUrl,
    '/v1/hooks/session-start',
    H.wireSessionStart(agentA, fx.mainSha),
    agentA.token,
  )
  assert.equal(resA.status, 200)
  assert.match(String(resA.json.context), /^Switchboard: Board state at session start:/)
  // The boot-time contract parse is already in the seed (settled contracts line).
  assert.match(String(resA.json.context), /GET \/api\/cart/)
  assert.match(String(resA.json.context), /CartItem/)

  // Intent capture (native http hook shape) so B's seed reports what A is doing.
  const prompt = await H.post(
    hub.baseUrl,
    '/v1/hooks/user-prompt-submit',
    H.platformPrompt(agentA, 'Building the cart API GET route'),
    agentA.token,
  )
  assert.equal(prompt.status, 200)

  const resB = await H.post(
    hub.baseUrl,
    '/v1/hooks/session-start',
    H.wireSessionStart(agentB, fx.mainSha),
    agentB.token,
  )
  assert.equal(resB.status, 200)
  assert.match(String(resB.json.context), /Ansh's session on ansh-mbp is active/)
  assert.match(String(resB.json.context), /Building the cart API GET route/)

  const sessions = hub.store.state.sessions
  assert.equal(sessions[SESSION_A]?.status, 'active')
  assert.equal(sessions[SESSION_B]?.status, 'active')
  assert.equal(sessions[SESSION_A]?.sync.workBranch, agentA.branch)

  // /healthz reports real readiness, not a constant: clone + live branch established,
  // the two live counters, the fast-path latency window (nothing decided yet), and
  // whether this hub verifies anything before merging — the harness gates on one test
  // command, and /healthz is where a reader learns that without inspecting the flags.
  const health = await fetch(`${hub.baseUrl}/healthz`)
  assert.equal(health.status, 200)
  assert.deepEqual(await health.json(), {
    ok: true,
    instance: 'test',
    clone: true,
    liveBranch: H.LIVE_BRANCH,
    sessions: 2,
    rev: hub.store.state.rev,
    fastPath: { count: 0, total: 0, p50: 0, p95: 0, max: 0 },
    buildGate: { configured: true, commands: 1 },
    model: { provider: 'none', keyOk: null },
    reap: { landed: 0, held: 0, nothing: 0, unfinished: 0 },
    // The lease mode is stated for the same reason the gate is: whether overlaps are
    // denied pre-emptively or on evidence is invisible until the first collision.
    leases: 'advisory',
    conductor: 'off',
    replay: false,
    webhook: { configured: false, delivered: 0, failed: 0 },
  })
})

// ---- 2. Lease + the escalation ladder ----

test('2. first edit silently grants a lease; an overlap denies under strict, and under advisory is allowed until evidence escalates it', async () => {
  // An open unassigned task exists so the strict denial can offer it (§3 Tier 1 facts).
  // The clone token: /v1/tasks is a HubState writer and now takes the same credential
  // every other thing a checkout does takes (docs/AUTH.md).
  const created = await H.post(
    hub.baseUrl,
    '/v1/tasks',
    { title: 'Checkout flow polish', area: 'frontend' },
    agentA.token,
  )
  assert.equal(created.status, 200)
  assert.equal(created.json.taskId, 'T-01')

  // A edits api/routes.ts: 200 with NO permissionDecision — the silent grant.
  const grantA = await H.post(
    hub.baseUrl,
    '/v1/hooks/pre-tool-use',
    H.platformPreToolUse(agentA, 'api/routes.ts'),
    agentA.token,
  )
  assert.equal(grantA.status, 200)
  assert.equal(grantA.json.hookSpecificOutput?.permissionDecision, undefined)
  const leaseA = heldLease(agentA)
  assert.ok(leaseA, 'A holds a lease after the silent grant')
  assert.deepEqual(leaseA.paths, ['api/routes.ts'])

  // THE STRICT RUNG, on the same booted hub: the pre-ladder deny, carrying holder
  // name, machine, the lease clock, intent, free siblings, and the open-task facts.
  hub.leaseMode.value = 'strict'
  const denyB = await H.post(
    hub.baseUrl,
    '/v1/hooks/pre-tool-use',
    H.platformPreToolUse(agentB, 'api/routes.ts'),
    agentB.token,
  )
  assert.equal(denyB.status, 200)
  const out = denyB.json.hookSpecificOutput
  assert.equal(out.permissionDecision, 'deny')
  const reason = String(out.permissionDecisionReason)
  assert.match(reason, /^Switchboard: api\/routes\.ts is leased by Ansh's session on ansh-mbp\./)
  assert.match(reason, /Recorded intent for that lease: Building the cart API GET route/)
  assert.match(reason, /api\/types\.ts/) // unleased sibling in the same directory
  assert.match(reason, /T-01 \(Checkout flow polish\)/) // open and unassigned
  // The clock facts, and only the ones the hub can stand behind. "until HH:MM" read as a
  // deadline for the holder's WORK and armed timers against it; the lapse is a lapse, and
  // the sentence that says so is the only place a clock sits next to the holder's name.
  assert.doesNotMatch(reason, /until \d{2}:\d{2}/)
  assert.match(reason, /The lease was granted at \d{2}:\d{2} and 1 gated edit is recorded under it\./)
  assert.match(
    reason,
    /It states no end time for the work: it lapses at \d{2}:\d{2} if no further edit refreshes it, and a release can free api\/routes\.ts before then\./,
  )
  assert.equal(heldLease(agentA)?.deferredEdits.length, 0, 'a plain deny records no deferred edit')
  const strictDenials = hub.store.state.denials.length
  assert.ok(strictDenials >= 1, 'the strict deny is recorded for the false-denial measurement')

  // THE ADVISORY RUNG — the mode this hub booted with: the same edit proceeds, and the
  // overlap is recorded on the holder's lease instead of refused.
  hub.leaseMode.value = 'advisory'
  const allowB = await H.post(
    hub.baseUrl,
    '/v1/hooks/pre-tool-use',
    H.platformPreToolUse(agentB, 'api/routes.ts'),
    agentB.token,
  )
  assert.equal(allowB.status, 200)
  assert.equal(allowB.json.hookSpecificOutput?.permissionDecision, undefined, 'no evidence, no deny')
  const overlap = heldLease(agentA)?.overlaps?.find((o) => o.sessionId === SESSION_B)
  assert.ok(overlap, "the overlap landed on the holder's lease")
  assert.equal(overlap.editCount, 1)
  assert.equal(hub.store.state.denials.length, strictDenials, 'an allowed overlap writes no denial record')
  // Both parties hear the facts once: B's copy rides this very response, A's queues.
  assert.match(
    String(allowB.json.hookSpecificOutput?.additionalContext),
    /Maya's and Ansh's sessions are both editing api\/routes\.ts/,
  )
  assert.equal(pendingOf(agentA).filter((n) => /both editing/.test(n.message)).length, 1)

  // A repeat edit refreshes the entry without re-notifying either side.
  const repeatB = await H.post(
    hub.baseUrl,
    '/v1/hooks/pre-tool-use',
    H.platformPreToolUse(agentB, 'api/routes.ts'),
    agentB.token,
  )
  assert.equal(repeatB.json.hookSpecificOutput?.permissionDecision, undefined)
  assert.doesNotMatch(String(repeatB.json.hookSpecificOutput?.additionalContext ?? ''), /both editing/)
  assert.equal(heldLease(agentA)?.overlaps?.find((o) => o.sessionId === SESSION_B)?.editCount, 2)
  assert.equal(pendingOf(agentA).filter((n) => /both editing/.test(n.message)).length, 1)

  // The first overlap enqueued adjudication; this harness runs provider 'none', so the
  // model call deterministically resolves to null and no verdict lands on its own.
  await hub.slowpath.idle()
  assert.equal(heldLease(agentA)?.overlaps?.find((o) => o.sessionId === SESSION_B)?.verdict, undefined)

  // Inject the verdict through the SAME WAL-logged mutation the live adjudicator uses
  // (slowpath/adjudicate.ts 'lease.overlapVerdict'). With provider 'none' a verdict can
  // enter this suite no other way, and injecting at the mutation exercises exactly the
  // state transition production takes — faking the model would test the mock instead.
  hub.store.mutate(
    'lease.overlapVerdict',
    { leaseId: leaseA.id, sessionId: SESSION_B, verdict: 'incompatible' },
    Date.now(),
  )

  // The same edit now denies, citing its evidence, and the real denial bookkeeping
  // fires: a record for the measurement and the §24 flash for the board.
  const escalated = await H.post(
    hub.baseUrl,
    '/v1/hooks/pre-tool-use',
    H.platformPreToolUse(agentB, 'api/routes.ts'),
    agentB.token,
  )
  const escalatedOut = escalated.json.hookSpecificOutput
  assert.equal(escalatedOut.permissionDecision, 'deny')
  const escalatedReason = String(escalatedOut.permissionDecisionReason)
  assert.match(escalatedReason, /^Switchboard: api\/routes\.ts is held by Ansh's session on ansh-mbp\./)
  assert.match(escalatedReason, /adjudicated incompatible/)
  assert.match(escalatedReason, /stays with the holder's session until that lease releases/)
  assert.equal(hub.store.state.denials.length, strictDenials + 1)
  const record = hub.store.state.denials.at(-1)
  assert.equal(record?.deniedSessionId, SESSION_B)
  assert.equal(record?.holderSessionId, SESSION_A)
  assert.equal(record?.path, 'api/routes.ts')
  const flash = hub.store.state.notices.filter((n) => n.toSessionId === 'dashboard' && n.kind === 'overlap_denied')
  assert.ok(flash.some((n) => /adjudicated incompatible/.test(n.message)))

  // B on a different file: silent grant.
  const grantB = await H.post(
    hub.baseUrl,
    '/v1/hooks/pre-tool-use',
    H.platformPreToolUse(agentB, 'ui/consumer.ts'),
    agentB.token,
  )
  assert.equal(grantB.status, 200)
  assert.equal(grantB.json.hookSpecificOutput?.permissionDecision, undefined)
  assert.deepEqual(heldLease(agentB)?.paths, ['ui/consumer.ts'])
})

// ---- 3. Defer on coupled work ----

test('3. coupled tasks turn the deny into a defer: queued-behind facts plus a recorded deferred edit', async () => {
  // A releases its exploratory lease so the claim below creates the lease that carries
  // the taskId — the coupling key the fast path reads.
  const release = await H.callTool(await mcpFor(agentA), 'hub_release_scope', {})
  assert.equal(release.structured.released, true)
  assert.deepEqual(release.structured.freedPaths, ['api/routes.ts'])

  const t2 = await H.post(
    hub.baseUrl,
    '/v1/tasks',
    { title: 'Cart API route', area: 'backend', suggestedPaths: ['api/routes.ts'] },
    agentA.token,
  )
  assert.equal(t2.json.taskId, 'T-02')
  const t3 = await H.post(
    hub.baseUrl,
    '/v1/tasks',
    { title: 'Cart UI wiring', area: 'frontend', suggestedPaths: ['ui/consumer.ts'], dependsOn: ['T-02'] },
    agentA.token,
  )
  assert.equal(t3.json.taskId, 'T-03')

  // A claims T-02: suggested paths are pre-leased and the lease carries the task.
  const claimA = await H.callTool(await mcpFor(agentA), 'hub_claim_task', { taskId: 'T-02' })
  assert.equal(claimA.structured.claimed, true)
  assert.deepEqual(claimA.structured.suggestedPaths, ['api/routes.ts'])
  assert.equal(heldLease(agentA)?.taskId, 'T-02')
  assert.equal(hub.store.state.tasks['T-02']?.status, 'in_progress')

  // B's claim of the dependent task is refused with the dependency facts.
  const claimB = await H.callTool(await mcpFor(agentB), 'hub_claim_task', { taskId: 'T-03' })
  assert.equal(claimB.structured.claimed, false)
  assert.match(String(claimB.structured.detail), /T-03 depends on T-02, which is not done/)

  // In-harness stand-in for the refused claim still being B's current work: the CLI
  // records the intent-to-work; here the store mutation sets it directly (sanctioned
  // by the suite brief — the coupling input is session.currentTaskId).
  hub.store.mutate('session.task', { sessionId: agentB.sessionId, taskId: 'T-03' }, Date.now())

  const deferB = await H.post(
    hub.baseUrl,
    '/v1/hooks/pre-tool-use',
    H.platformPreToolUse(agentB, 'api/routes.ts'),
    agentB.token,
  )
  assert.equal(deferB.status, 200)
  const out = deferB.json.hookSpecificOutput
  assert.equal(out.permissionDecision, 'deny') // spec-defer ships as deny (ARCHITECTURE §3b)
  const reason = String(out.permissionDecisionReason)
  assert.match(reason, /^Switchboard: api\/routes\.ts is leased by Ansh's session on ansh-mbp\./)
  assert.match(reason, /T-03 depends on T-02, which is in progress\./)
  assert.match(reason, /queued behind that lease; a sequencing notice reports when the paths free/)
  assert.doesNotMatch(reason, /until \d{2}:\d{2}/)
  // A's lease here came from the CLAIM, which pre-leases suggestedPaths before any edit.
  // The count says zero and nothing states an edit time, because there was no edit: this
  // reason previously read "0 gated edits are recorded under that lease, the most recent
  // at 20:32", a clock for an event the same sentence denies happened.
  assert.equal(heldLease(agentA)?.editCount, 0)
  assert.match(reason, /The lease was granted at \d{2}:\d{2} and 0 gated edits are recorded under it\./)
  assert.doesNotMatch(reason, /most recent at/)
  assert.match(reason, /it lapses at \d{2}:\d{2} if no further edit refreshes it/)

  const leaseA = heldLease(agentA)
  assert.ok(leaseA)
  assert.ok(
    leaseA.deferredEdits.some((e) => e.sessionId === agentB.sessionId && e.path === 'api/routes.ts'),
    "the lease's deferredEdits recorded B",
  )
  assert.equal(hub.store.state.sessions[SESSION_B]?.health.state, 'blocked')
})

// ---- 4. Full green sync loop ----

test('4. green sync: live advances on origin, task done, sequencing + sync_event reach B, board snapshot is sanitized', async () => {
  // Real edit + real micro-commit on A's session branch, pushed to origin (bg-sync).
  const sha = H.commitAndPush(
    agentA,
    'api/routes.ts',
    '\n// cart totals stay server-side (T-02)\n',
    `[switchboard] session=${SESSION_A} task=T-02 extend cart route`,
  )
  const postA = await H.post(
    hub.baseUrl,
    '/v1/hooks/post-tool-use',
    {
      ...H.wireCommon(agentA),
      toolName: 'Edit',
      paths: ['api/routes.ts'],
      commit: { sha, files: ['api/routes.ts'], branch: agentA.branch },
    },
    agentA.token,
  )
  assert.equal(postA.status, 200)
  assert.deepEqual(heldLease(agentA)?.commitRange, { from: sha, to: sha })
  // Advisory mode: the snapshot the offline L1/L2 tiers deny from ships only
  // ENFORCEABLE paths, and this claim lease carries no incompatible verdict and no
  // heat — so nothing ships, while the lease itself stays fully live hub-side.
  assert.deepEqual(postA.json.leaseSnapshot, {})
  assert.equal(heldLease(agentA)?.paths.includes('api/routes.ts'), true)

  const release = await H.callTool(await mcpFor(agentA), 'hub_release_scope', {
    taskDone: true,
    summary: 'cart route extended',
  })
  assert.equal(release.structured.released, true)
  // On green the ENGINE releases the lease and emits the sequencing notices (§5);
  // the tool's own counter stays 0 and the notice is asserted from state below.
  assert.equal(release.structured.sequencingNoticesQueued, 0)
  assert.equal(release.structured.syncResult, 'green')

  const t02 = hub.store.state.tasks['T-02']
  assert.ok(t02)
  assert.equal(t02.status, 'done')
  assert.ok(t02.liveSha, 'the squash commit sha is recorded on the task')
  assert.deepEqual(t02.commitRange, { from: fx.mainSha, to: sha })

  // Origin's switchboard/live advanced to the squash commit (bare-repo truth).
  assert.equal(lsRemoteLive(), t02.liveSha)
  assert.equal(hub.liveTip(), t02.liveSha)

  // A's lease is released by the engine, which also emitted B's release-facts
  // sequencing notice. Let the slow path finish before reading B's queue: the green
  // sync also enqueues a handoff job whose packet ships as a 'sequencing' notice with
  // the SAME §17 dedup key (kind, relatedSessionId), so newest-wins dedup
  // deterministically collapses the release notice into the packet.
  assert.equal(heldLease(agentA), undefined)
  await hub.slowpath.idle()
  const seq = pendingOf(agentB, 'sequencing')[0]
  assert.ok(seq, 'sequencing notice queued for B')
  assert.equal(seq.relatedSessionId, SESSION_A)
  assert.deepEqual(seq.relatedPaths, ['api/routes.ts'])
  assert.match(seq.message, /T-02 \(Cart API route\) is done/)
  assert.match(seq.message, /T-03 has no remaining unmet dependencies/)
  const ev = pendingOf(agentB, 'sync_event')[0]
  assert.ok(ev, 'sync_event broadcast queued for B')
  assert.match(ev.message, /synced to switchboard\/live/)

  // The notices drain on B's next stop hook, which also advises the safe-point pull.
  const stopB = await H.post(hub.baseUrl, '/v1/hooks/stop', { ...H.wireCommon(agentB) }, agentB.token)
  assert.equal(stopB.status, 200)
  assert.match(String(stopB.json.context), /T-02 \(Cart API route\) is done/)
  assert.match(String(stopB.json.context), /synced to switchboard\/live/)
  assert.equal(stopB.json.pullAdvised, true)
  assert.equal(stopB.json.liveTip, t02.liveSha)

  // Board SSE: first frame shows the done task; machine tokens never leave the process.
  const frame = await H.readFirstSseFrame(`${hub.baseUrl}/v1/board/stream?k=${hub.boardKey}`)
  assert.equal(frame.status, 200)
  const dataLine = frame.raw.split('\n').find((l) => l.startsWith('data: '))
  assert.ok(dataLine, 'the SSE frame carries a data line')
  const parsed = JSON.parse(dataLine.slice('data: '.length)) as {
    snapshot: { tasks: Record<string, { status: string }> }
  }
  assert.equal(parsed.snapshot.tasks['T-02']?.status, 'done')
  assert.ok(!frame.raw.includes('machineTokens'), 'the machineTokens key is absent from the board payload')
  assert.ok(!frame.raw.includes(agentA.token) && !frame.raw.includes(agentB.token), 'token values are absent')
  // The git remote is a push credential in the documented deployment (§6): it is
  // redacted out of the snapshot, not merely unrendered by the SPA.
  assert.ok(!frame.raw.includes(fx.origin), 'the git remote rode the board stream')
  const boardRepo = (JSON.parse(dataLine.slice('data: '.length)) as { snapshot: { repo: Record<string, unknown> } })
    .snapshot.repo
  assert.deepEqual(Object.keys(boardRepo).sort(), ['baseBranch', 'liveBranch', 'name'])

  // The same redaction on the agent side: hub_get_board is stringified whole into
  // every agent's context, so a credential there is a credential in a transcript.
  const agentBoard = await H.callTool(await mcpFor(agentA), 'hub_get_board')
  assert.ok(!agentBoard.text.includes(fx.origin), 'the git remote reached an agent context')
  assert.deepEqual(Object.keys((agentBoard.structured as { repo: Record<string, unknown> }).repo).sort(), [
    'baseBranch',
    'liveBranch',
    'name',
  ])

  const badKey = await H.readFirstSseFrame(`${hub.baseUrl}/v1/board/stream?k=wrong-key`)
  assert.equal(badKey.status, 401)

  await hub.slowpath.idle()
})

// ---- 5. Red gate holds ----

test('5. red build gate: merge held, origin live unchanged, task in progress, verbatim failure notice for B', async () => {
  hub.gateConfig.testCmd = 'echo boom >&2; exit 1'

  // T-02 is done, so T-03 is claimable now.
  const claimB = await H.callTool(await mcpFor(agentB), 'hub_claim_task', { taskId: 'T-03' })
  assert.equal(claimB.structured.claimed, true)

  const sha = H.commitAndPush(
    agentB,
    'ui/consumer.ts',
    '\n// render the cart count (T-03)\n',
    `[switchboard] session=${SESSION_B} task=T-03 wire cart ui`,
  )
  await H.post(
    hub.baseUrl,
    '/v1/hooks/post-tool-use',
    {
      ...H.wireCommon(agentB),
      toolName: 'Edit',
      paths: ['ui/consumer.ts'],
      commit: { sha, files: ['ui/consumer.ts'], branch: agentB.branch },
    },
    agentB.token,
  )

  const liveBefore = lsRemoteLive()
  const release = await H.callTool(await mcpFor(agentB), 'hub_release_scope', { taskDone: true, summary: 'ui wired' })
  assert.equal(release.structured.syncResult, 'red')

  assert.equal(lsRemoteLive(), liveBefore, 'origin live tip is unchanged after a red gate')
  assert.equal(hub.store.state.tasks['T-03']?.status, 'in_progress')
  assert.equal(hub.store.state.buildStatus, 'failing')
  assert.equal(hub.store.state.sessions[SESSION_B]?.health.state, 'erroring')

  // §6: the author receives the verbatim failure output.
  const blockNotice = pendingOf(agentB).find((n) => n.kind === 'sync_event' && n.severity === 'block')
  assert.ok(blockNotice, 'block-severity sync_event queued for B')
  assert.match(blockNotice.message, /Build failed at sync point for T-03/)
  assert.match(blockNotice.message, /boom/)

  // Spec §6: red work stays with its author — the gate verdict comes first and a
  // red merge RETAINS the lease (hub_release_scope defers release until the verdict).
  const leaseB = Object.values(hub.store.state.leases).find(
    (l) => l.sessionId === agentB.sessionId && l.paths.includes('ui/consumer.ts'),
  )
  assert.ok(leaseB)
  assert.equal(leaseB.status, 'held')
})

// ---- 6. Revert ----

test('6. revert of a green-synced task: live gains a revert commit, task reopens, room-wide finding', async () => {
  hub.gateConfig.testCmd = 'exit 0'
  const liveBefore = lsRemoteLive()

  const revert = await H.callTool(await mcpFor(agentA), 'hub_revert_session_task', {
    taskId: 'T-02',
    reason: 'wrong data model',
  })
  assert.equal(revert.structured.result, 'green')

  const liveAfter = lsRemoteLive()
  assert.notEqual(liveAfter, liveBefore, 'origin live gained the revert commit')
  const event = hub.store.state.syncLog.at(-1)
  assert.ok(event)
  assert.equal(event.kind, 'revert')
  assert.equal(event.sha, liveAfter)
  assert.deepEqual(event.files, ['api/routes.ts'])

  const t02 = hub.store.state.tasks['T-02']
  assert.equal(t02?.status, 'open')
  assert.equal(t02?.claimedBy, null)
  // §16: what the card, the seed and the next claimant's handoff read must be true of
  // the branch. The revert rolled this work off live, so the merge bookkeeping goes
  // with it rather than sitting next to `status: open` claiming otherwise.
  assert.equal(t02?.liveSha, undefined, 'the reverted task still states a live sha')
  assert.equal(t02?.commitRange, undefined, 'the reverted task still states a commit range')
  assert.equal(t02?.handoffPacket, undefined, 'the reverted task still hands over a merge packet')
  assert.match(String(t02?.summary), /reverted out of switchboard\/live/)
  const agentView = await H.callTool(await mcpFor(agentB), 'hub_get_board')
  assert.ok(!/merged to switchboard\/live/.test(agentView.text), 'agents still read the reverted work as merged')

  // Room-wide finding: both live sessions hear the revert and the reason.
  for (const agent of [agentA, agentB]) {
    const finding = pendingOf(agent, 'finding')[0]
    assert.ok(finding, `finding queued for ${agent.humanName}`)
    assert.match(finding.message, /T-02 \(Cart API route\) was reverted by Ansh/)
    assert.match(finding.message, /wrong data model/)
  }

  await hub.slowpath.idle()

  // §13: B builds on the reverted contract, so the stale check flags it — and a flag
  // is only real once the one-shot pull advisory is set for B's next hook.
  const flaggedB = hub.store.state.sessions[SESSION_B]
  assert.equal(flaggedB?.health.state, 'waiting_sync')
  assert.equal(flaggedB?.sync.pullRequested, true, 'the auto-resync path advises the clone to pull')
})

// ---- 7. Contract drift ----

test('7. definer lease under a consuming task: drift notice for B and an implicit proposal opens', async () => {
  // The boot-time parse found the express route and the exported type.
  const route = hub.store.state.contracts['http_route:GET /api/cart']
  assert.ok(route, 'express-style route contract derived')
  assert.equal(route.definedIn, 'api/routes.ts')
  assert.deepEqual(route.consumedBy, ['ui/consumer.ts'])
  const cartItem = hub.store.state.contracts['type:CartItem']
  assert.ok(cartItem, 'exported type contract derived')
  assert.equal(cartItem.definedIn, 'api/types.ts')
  assert.deepEqual(cartItem.consumedBy, ['api/routes.ts', 'ui/consumer.ts'])

  // The T-02 green sync settled the route contract back to implemented (§10.5).
  assert.equal(route.lifecycle, 'implemented')
  const versionBefore = route.version

  // B's claimed task T-03 consumes ui/consumer.ts; A takes a fresh lease on the
  // route-defining file → drift fires before any breaking edit lands (§12).
  assert.equal(hub.store.state.sessions[SESSION_B]?.currentTaskId, 'T-03')
  const grant = await H.post(
    hub.baseUrl,
    '/v1/hooks/pre-tool-use',
    H.platformPreToolUse(agentA, 'api/routes.ts'),
    agentA.token,
  )
  assert.equal(grant.status, 200)
  assert.equal(grant.json.hookSpecificOutput?.permissionDecision, undefined)

  const drift = pendingOf(agentB, 'contract_changed')[0]
  assert.ok(drift, 'contract_changed drift notice queued for B')
  assert.equal(drift.contractName, 'GET /api/cart')
  assert.match(drift.message, /api\/routes\.ts was modified by Ansh's session/)
  assert.match(drift.message, /It defines GET \/api\/cart, which ui\/consumer\.ts consumes\./)

  // §12 fold-back: the rogue definer edit re-enters the negotiation machinery.
  const after7 = hub.store.state.contracts['http_route:GET /api/cart']
  assert.ok(after7)
  assert.equal(after7.lifecycle, 'proposed')
  assert.equal(after7.version, versionBefore + 1)
  assert.ok(after7.parties.includes(SESSION_A) && after7.parties.includes(SESSION_B))
  assert.ok(pendingOf(agentB, 'contract_proposed')[0], 'the implicit proposal was broadcast to B')

  await hub.slowpath.idle()
})

// ---- 8. Board resync control ----

test('8. the board resync control sets the one-shot pull advisory; the next hook response carries it', async () => {
  const before = hub.store.state.sessions[SESSION_A]
  assert.equal(before?.sync.pullRequested, undefined, 'A starts without a pending advisory')

  const res = await fetch(`${hub.baseUrl}/v1/board/actions?op=${hub.operatorToken}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'resync', sessionId: SESSION_A }),
  })
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { ok: true })

  const flagged = hub.store.state.sessions[SESSION_A]
  assert.equal(flagged?.health.state, 'waiting_sync')
  assert.equal(flagged?.sync.pullRequested, true, 'the board control does something real, not just a notice')

  // The very next hook response advises the pull and consumes the one-shot flag.
  const stopA = await H.post(hub.baseUrl, '/v1/hooks/stop', { ...H.wireCommon(agentA) }, agentA.token)
  assert.equal(stopA.json.pullAdvised, true)
  assert.equal(stopA.json.liveTip, hub.liveTip())
  assert.match(String(stopA.json.context), /Operator .+ requested a pause-and-resync for this session from the board/)
  assert.equal(hub.store.state.sessions[SESSION_A]?.sync.pullRequested, undefined, 'one-shot: consumed')

  await hub.slowpath.idle()
})

// ---- 8b. Token-less MCP identity ----

// REGRESSION (the escalation, end to end on the real surface): presenting `?t=` is
// the client's choice, so when the sessionId argument authorised by itself, the same
// client could simply drop the token and become any session whose id it could read —
// and hub_get_board hands out every peer's id in heldScopes. From there
// hub_release_scope{taskDone} ran the PEER's task-boundary sync: its branch
// squash-merged onto switchboard/live and pushed to origin, its task flipped done,
// its lease freed. /v1/ops gates exactly that behind the board key and ops.ts keeps
// it off the agent surface entirely, and no /v1/hooks/* endpoint can do any of it.
test('8b. a token-less MCP client cannot act as a peer: a readable session id is not a credential', async () => {
  const tokenless = await H.connectMcpTokenless(hub.baseUrl)
  try {
    // B holds a lease on ui/consumer.ts with T-03 in progress (scenario 5's red gate).
    const leaseB = heldLease(agentB)
    assert.ok(leaseB, 'B holds a lease to be taken')
    assert.equal(hub.store.state.tasks['T-03']?.status, 'in_progress')
    const liveBefore = lsRemoteLive()

    // A legitimate token-less caller: A's own id and A's own key, as its seed states.
    const board = await H.callTool(tokenless, 'hub_get_board', {
      sessionId: agentA.sessionId,
      sessionKey: H.sessionKeyOf(agentA),
    })
    assert.equal(board.isError, false, 'the §5b first-session path still works')
    // The peer's id is still reported — reading it was never the vulnerability.
    const heldScopes = board.structured.heldScopes as { sessionId: string }[]
    assert.ok(heldScopes.some((h) => h.sessionId === agentB.sessionId))

    // The escalation itself, verbatim: name the peer, ask for its task-boundary sync.
    for (const args of [
      { sessionId: agentB.sessionId, taskDone: true },
      { sessionId: agentB.sessionId, sessionKey: 'guessed', taskDone: true },
      { sessionId: agentB.sessionId, sessionKey: H.sessionKeyOf(agentA), taskDone: true },
    ]) {
      const taken = await H.callTool(tokenless, 'hub_release_scope', args)
      assert.equal(taken.isError, true, 'a peer session id took the peer scope')
      assert.match(taken.text, /does not match the key that session holds/)
    }

    // Nothing moved on the repo or the board.
    assert.equal(lsRemoteLive(), liveBefore, 'origin live moved on a forged identity')
    assert.equal(heldLease(agentB)?.id, leaseB.id, "the peer's lease was released")
    assert.equal(hub.store.state.tasks['T-03']?.status, 'in_progress')
    assert.equal(hub.store.state.tasks['T-03']?.claimedBy, agentB.sessionId)

    // The other state-changing tools refuse the same way, so this is a property of
    // identity resolution rather than of one tool.
    const claimed = await H.callTool(tokenless, 'hub_claim_task', { sessionId: agentB.sessionId, taskId: 'T-02' })
    assert.equal(claimed.isError, true)
    const reverted = await H.callTool(tokenless, 'hub_revert_session_task', {
      sessionId: agentB.sessionId,
      taskId: 'T-02',
      reason: 'forged',
    })
    assert.equal(reverted.isError, true)
    assert.equal(lsRemoteLive(), liveBefore)
  } finally {
    await tokenless.close()
  }
})

// ---- 9. WAL survival ----

test('9. teardown + WAL replay rebuilds rev, tasks, leases, contracts, notices, and sessions (minus volatile noise)', async () => {
  await hub.slowpath.idle()
  const live = hub.store.state
  const snapshot = structuredClone({
    rev: live.rev,
    tasks: live.tasks,
    leases: live.leases,
    contracts: live.contracts,
    machineTokens: live.machineTokens,
    notices: live.notices,
    sessions: live.sessions,
    pathHeat: live.pathHeat,
  })

  await hub.close()

  const lines = fs.readFileSync(hub.walPath, 'utf8').split('\n').filter(Boolean)
  assert.ok(lines.length > 0, 'the WAL has entries')
  const lastRev = (JSON.parse(lines.at(-1) as string) as { rev: number }).rev

  const fresh = new Store(
    emptyState({ name: 'fixture', remote: fx.origin, baseBranch: H.BASE_BRANCH, liveBranch: H.LIVE_BRANCH }),
    null,
  )
  const replayed = await replayWal(hub.walPath, (e) => fresh.applyReplay(e))
  assert.ok(replayed > 0)

  // Volatile kinds (session.touch, session.divergence) bump the live rev but never land
  // in the WAL; replay lands exactly on the last logged rev.
  assert.equal(fresh.state.rev, lastRev)
  assert.ok(lastRev <= snapshot.rev)

  // The WAL is JSONL, so equality is modulo JSON encoding: live state holds a few
  // explicit `undefined` properties (e.g. Contract.proposedShape) that a JSON round
  // trip drops. Normalizing both sides through JSON is the honest comparison.
  const j = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T
  assert.deepEqual(j(fresh.state.tasks), j(snapshot.tasks))
  // The leases carry the ladder's overlap ledger (scenario 2's entries and the
  // injected verdict), so this equality is also the WAL-replay proof for
  // 'lease.overlap' and 'lease.overlapVerdict'.
  assert.deepEqual(j(fresh.state.leases), j(snapshot.leases))
  assert.deepEqual(j(fresh.state.pathHeat), j(snapshot.pathHeat))
  assert.deepEqual(j(fresh.state.contracts), j(snapshot.contracts))
  assert.deepEqual(j(fresh.state.machineTokens), j(snapshot.machineTokens))
  assert.deepEqual(j(fresh.state.notices), j(snapshot.notices))

  const stripVolatile = (s: Session) => {
    const { lastSeen: _lastSeen, sync: _sync, ...rest } = s
    return rest
  }
  assert.deepEqual(
    j(Object.fromEntries(Object.entries(fresh.state.sessions).map(([id, s]) => [id, stripVolatile(s)]))),
    j(Object.fromEntries(Object.entries(snapshot.sessions).map(([id, s]) => [id, stripVolatile(s)]))),
  )
})
