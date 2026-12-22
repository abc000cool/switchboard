// Slow-path intelligence + model layer, offline: injected fake ask/askJson, provider
// 'none' for the degradation checks. No network, no model; no disk except the stale
// shape-book tests, which parse a tmp fixture exactly as contracts.test.ts does — the
// shape book is only fed by a real parse (registry.ts keeps no test seam, on purpose).

import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Store, emptyState } from '../src/state.ts'
import type { Contract, Notice, NoticeKind, ScopeLease, Session, SyncEvent, Task } from '../src/types.ts'
import { drainForSession, pendingFor } from '../src/notices.ts'
import { modelBanner, providerLabel, resolveProvider, verifyProvider } from '../src/model/provider.ts'
import {
  ask,
  askJson,
  extractJson,
  lastFailure,
  samplingFor,
  setProvider,
  type AskArgs,
  type AskFn,
  type AskJsonFn,
} from '../src/model/ask.ts'
import { refreshContracts } from '../src/contracts/registry.ts'
import { createSlowPath, type SlowPathDeps } from '../src/slowpath/queue.ts'
import { runAdjudication } from '../src/slowpath/adjudicate.ts'
import { runSemanticSweep } from '../src/slowpath/semantic.ts'
import { runStaleCheck } from '../src/slowpath/stale.ts'
import { runHandoff } from '../src/slowpath/handoff.ts'
import { runCompaction } from '../src/slowpath/compaction.ts'
import { runIntegrationCheck } from '../src/slowpath/integration.ts'
import { runContextPack } from '../src/slowpath/context-pack.ts'
import { createHookHandlers } from '../src/http/hooks.ts'
import type { StopBody } from '../src/types.ts'

const NOW = 1_800_000_000_000

// Spec §16 tone lint for slow-path-authored strings: factual state, never imperative.
const IMPERATIVE = /\byour?\b|\bplease\b|\bmust\b|do not|don't/i

let idCounter = 0
const newId = () => `id-${(idCounter += 1)}`

function newStore(): Store {
  return new Store(
    emptyState({
      name: 'demo',
      remote: 'git@example.com:demo.git',
      baseBranch: 'main',
      liveBranch: 'switchboard/live',
    }),
    null,
  )
}

function makeDeps(store: Store, overrides: Partial<Pick<SlowPathDeps, 'ask' | 'askJson'>> = {}): SlowPathDeps {
  let clock = NOW
  return {
    store,
    newId,
    now: () => (clock += 7),
    ask: overrides.ask ?? (async () => null),
    askJson: overrides.askJson ?? (async () => null),
    repoDir: '/tmp/unused',
  }
}

function addSession(
  store: Store,
  id: string,
  humanName: string,
  opts: { prompt?: string; taskId?: string | null } = {},
): Session {
  const session: Session = {
    id,
    humanId: humanName.toLowerCase(),
    humanName,
    machine: `machine-${id}`,
    cloneId: `clone-${id}`,
    agentKind: 'claude-code',
    status: 'active',
    lastSeen: NOW,
    lastPrompt: opts.prompt ?? '',
    currentTaskId: opts.taskId ?? null,
    color: '#7dd3fc',
    sync: { workBranch: `switchboard/${id}`, baseSha: 'sha0', behindLive: 0, lastPullAt: NOW, lastPullOk: true },
    health: { state: 'working' },
  }
  store.mutate('session.register', { session }, NOW)
  return session
}

function addTask(
  store: Store,
  id: string,
  title: string,
  opts: { suggestedPaths?: string[]; dependsOn?: string[]; status?: Task['status']; claimedBy?: string | null } = {},
): Task {
  const task: Task = {
    id,
    title,
    area: 'backend',
    suggestedPaths: opts.suggestedPaths ?? [],
    dependsOn: opts.dependsOn ?? [],
    status: opts.status ?? 'open',
    claimedBy: opts.claimedBy ?? null,
  }
  store.mutate('task.create', { task }, NOW)
  return task
}

function addContract(store: Store, id: string, name: string, definedIn: string, consumedBy: string[]): Contract {
  const contract: Contract = {
    id,
    kind: 'http_route',
    name,
    definedIn,
    consumedBy,
    version: 2,
    lastChangedBy: null,
    lifecycle: 'implemented',
    parties: [],
  }
  store.mutate('contract.upsert', { contract }, NOW)
  return contract
}

function addSyncEvent(store: Store, id: string, args: Partial<Omit<SyncEvent, 'id'>>): SyncEvent {
  const event: SyncEvent = {
    id,
    rev: 1,
    sessionId: 's0',
    taskId: 'T-00',
    files: [],
    contractsTouched: [],
    buildResult: 'green',
    kind: 'merge',
    at: NOW,
    ...args,
  }
  store.mutate('sync.record', { event }, NOW)
  return event
}

function addNotice(
  store: Store,
  sessionId: string,
  kind: NoticeKind,
  message: string,
  extra: Partial<Notice> = {},
): Notice {
  const notice: Notice = {
    id: newId(),
    toSessionId: sessionId,
    kind,
    severity: 'info',
    message,
    at: NOW,
    delivered: false,
    ...extra,
  }
  store.mutate('notice.queue', { notice }, NOW)
  return notice
}

// ---- model layer ----

test('provider resolution follows the locked order with the specced defaults', () => {
  assert.equal(resolveProvider({}).kind, 'none')

  const anthropic = resolveProvider({ ANTHROPIC_API_KEY: 'k' })
  assert.equal(anthropic.kind, 'anthropic')
  if (anthropic.kind === 'anthropic') {
    assert.equal(anthropic.model, 'claude-sonnet-5')
    assert.equal(anthropic.smallModel, 'claude-haiku-4-5-20251001')
    assert.equal(anthropic.timeoutMs, 20_000)
  }

  const overridden = resolveProvider({
    ANTHROPIC_API_KEY: 'k',
    SWITCHBOARD_MODEL: 'claude-opus-5',
    SWITCHBOARD_MODEL_SMALL: 'claude-haiku-4-5',
    SWITCHBOARD_MODEL_TIMEOUT_MS: '5000',
  })
  if (overridden.kind === 'anthropic') {
    assert.equal(overridden.model, 'claude-opus-5')
    assert.equal(overridden.smallModel, 'claude-haiku-4-5')
    assert.equal(overridden.timeoutMs, 5000)
  } else {
    assert.fail('expected anthropic provider')
  }

  const compat = resolveProvider({ NVIDIA_API_KEY: 'k' })
  assert.equal(compat.kind, 'openai_compat')
  if (compat.kind === 'openai_compat') {
    assert.equal(compat.model, 'meta/llama-3.3-70b-instruct')
  }
  assert.equal(resolveProvider({ HQ_API_KEY: 'k' }).kind, 'openai_compat')

  // Anthropic wins when both kinds of key are present.
  assert.equal(resolveProvider({ ANTHROPIC_API_KEY: 'a', HQ_API_KEY: 'h' }).kind, 'anthropic')
})

/** What an OpenAI-compatible provider would send, and where. */
const compatOf = (env: Record<string, string>) => {
  const p = resolveProvider(env)
  assert.ok(p.kind === 'openai_compat', p.kind)
  return [p.client.apiKey, p.client.baseURL, p.model]
}

test('the documented OpenAI-compatible names outrank the older ones, and each keeps its own defaults', () => {
  const documented = { SWITCHBOARD_OPENAI_API_KEY: 'new', SWITCHBOARD_OPENAI_MODEL: 'some-model' }
  const elsewhere = { ...documented, SWITCHBOARD_OPENAI_BASE_URL: 'https://models.example/v1' }
  const older = {
    HQ_API_KEY: 'old',
    HQ_BASE_URL: 'https://old.example/v1',
    HQ_MODEL: 'old-model',
    NVIDIA_API_KEY: 'nv',
  }
  assert.deepEqual(compatOf(documented), ['new', 'https://api.openai.com/v1', 'some-model'])
  assert.deepEqual(compatOf(elsewhere), ['new', 'https://models.example/v1', 'some-model'])
  assert.deepEqual(compatOf(older), ['old', 'https://old.example/v1', 'old-model'])
  assert.deepEqual(compatOf({ ...older, ...elsewhere }), ['new', 'https://models.example/v1', 'some-model'])
  // An address left over from the older names is not where the new key was meant to go.
  assert.deepEqual(compatOf({ ...older, ...documented }), ['new', 'https://api.openai.com/v1', 'some-model'])
  assert.deepEqual(compatOf({ NVIDIA_API_KEY: 'nv', SWITCHBOARD_OPENAI_API_KEY: '' }), [
    'nv',
    'https://integrate.api.nvidia.com/v1',
    'meta/llama-3.3-70b-instruct',
  ])
  assert.equal(resolveProvider({ ...documented, ANTHROPIC_API_KEY: 'a' }).kind, 'anthropic')
})

test('a documented key with no model is no provider, says why, and is sent nowhere', async () => {
  const env = { SWITCHBOARD_OPENAI_API_KEY: 'new', HQ_MODEL: 'old-model', NVIDIA_API_KEY: 'nv' }
  const p = resolveProvider(env)
  assert.equal(p.kind, 'none')
  assert.match(p.kind === 'none' ? (p.reason ?? '') : '', /SWITCHBOARD_OPENAI_MODEL/)
  assert.equal(providerLabel(env), 'none')
  assert.match(
    modelBanner(env, null),
    /^model: none: SWITCHBOARD_OPENAI_API_KEY is set but SWITCHBOARD_OPENAI_MODEL is not/,
  )
  assert.doesNotMatch(modelBanner({}, null), /SWITCHBOARD_OPENAI/)
  assert.match(modelBanner({ ANTHROPIC_API_KEY: 'k' }, '/x/.env'), /^model: Anthropic .*\(key from \/x\/\.env\)$/)
  const real = globalThis.fetch
  let asked = 0
  globalThis.fetch = (async () => {
    asked += 1
    return new Response('{}')
  }) as typeof fetch
  try {
    assert.equal(await verifyProvider(env), null)
    assert.equal(asked, 0)
  } finally {
    globalThis.fetch = real
  }
})

test("OpenAI's own endpoint is asked in the parameters its current models accept", () => {
  assert.deepEqual(samplingFor('https://api.openai.com/v1', 700), { max_completion_tokens: 700 })
  assert.deepEqual(samplingFor('https://models.example/v1', 700), { temperature: 0.2, top_p: 0.7, max_tokens: 700 })
})

test('ask/askJson degrade to null with provider none and record no_model', async () => {
  setProvider(resolveProvider({}))
  try {
    assert.equal(await ask({ prompt: 'ping' }), null)
    assert.equal(lastFailure, 'no_model')
    assert.equal(await askJson({ prompt: 'ping' }), null)
    assert.equal(lastFailure, 'no_model')
  } finally {
    setProvider(null)
  }
})

test('extractJson tolerates fences and surrounding prose', () => {
  assert.deepEqual(extractJson('```json\n{"a":1}\n```'), { a: 1 })
  assert.deepEqual(extractJson('The result is {"a":{"b":2}} as requested.'), { a: { b: 2 } })
  assert.equal(extractJson('no json here'), null)
})

// ---- queue ----

test('queue drains serially, survives a throwing handler, and logs unknown kinds', async () => {
  const store = newStore()
  addSession(store, 's1', 'Maya')
  for (let i = 0; i < 5; i += 1) {
    addNotice(
      store,
      's1',
      (['overlap_denied', 'sync_event', 'finding', 'info', 'progress'] as const)[i] as NoticeKind,
      `notice ${i}`,
    )
  }

  const events: string[] = []
  const throwingAsk: AskFn = async () => {
    throw new Error('model exploded')
  }
  const trackedAskJson: AskJsonFn = async <T>(_args: AskArgs): Promise<T | null> => {
    events.push('start')
    await new Promise((resolve) => setTimeout(resolve, 10))
    events.push('end')
    return { role: 'eng', strengths: ['x'], owns: [] } as T
  }

  const slowPath = createSlowPath(makeDeps(store, { ask: throwingAsk, askJson: trackedAskJson }))
  slowPath.enqueue({ kind: 'compact', payload: { sessionId: 's1' } }) // handler throws via ask
  slowPath.enqueue({ kind: 'context_pack', payload: { humanId: 'h1', name: 'A', raw: 'alpha' } })
  slowPath.enqueue({ kind: 'context_pack', payload: { humanId: 'h2', name: 'B', raw: 'beta' } })
  slowPath.enqueue({ kind: 'bogus_kind', payload: {} })
  await slowPath.idle()

  // The throw was contained: later jobs still ran, and ran one at a time.
  assert.equal(store.state.profiles['h1']?.role, 'eng')
  assert.equal(store.state.profiles['h2']?.role, 'eng')
  assert.deepEqual(events, ['start', 'end', 'start', 'end'])
  assert.ok(store.state.activity.some((e) => e.text.includes('Slow path job compact failed')))
  assert.ok(store.state.activity.some((e) => e.text.includes('bogus_kind')))

  // stop() drops further work.
  slowPath.stop()
  slowPath.enqueue({ kind: 'context_pack', payload: { humanId: 'h3', name: 'C', raw: 'gamma' } })
  await slowPath.idle()
  assert.equal(store.state.profiles['h3'], undefined)
})

// ---- adjudication ----

test('adjudication caches by intent-pair hash; the second collision skips the model call', async () => {
  const store = newStore()
  const a = addSession(store, 'sa', 'Maya', { prompt: 'refactor the cart api routes' })
  const b = addSession(store, 'sb', 'Dev', { prompt: 'add cart spinner states' })
  let calls = 0
  const fakeJson: AskJsonFn = async <T>(_args: AskArgs): Promise<T | null> => {
    calls += 1
    return { verdict: 'incompatible', splitProposal: 'api paths in one lease, spinner paths in the other' } as T
  }
  const deps = makeDeps(store, { askJson: fakeJson })

  await runAdjudication(deps, { sessionA: a.id, sessionB: b.id, path: 'src/cart.ts' })
  await runAdjudication(deps, { sessionA: a.id, sessionB: b.id, path: 'src/cart.ts' })

  assert.equal(calls, 1)
  assert.equal(Object.keys(store.state.caches.adjudication).length, 1)
  assert.ok(store.state.hubHealth.lastAdjudicationMs > 0)

  const forA = pendingFor(store.state, a.id)
  const forB = pendingFor(store.state, b.id)
  assert.equal(forA.length, 1)
  assert.equal(forB.length, 1)
  const message = forA[0]?.message ?? ''
  assert.ok(message.includes('incompatible'))
  assert.ok(message.includes('src/cart.ts'))
  assert.ok(!IMPERATIVE.test(message), `imperative tone in: ${message}`)
})

// The escalation ladder's arming step: the same verdict that answers the denial log
// also lands on the holder's LIVE lease, on the overlap entry for the judged session —
// 'incompatible' is what flips that session's next advisory edit to a deny (fastpath.ts).
test("the verdict lands on the holder's live lease overlap entry; a released lease is a silent no-op", async () => {
  const store = newStore()
  const editor = addSession(store, 'sa', 'Maya', { prompt: 'refactor the cart api routes' })
  const holder = addSession(store, 'sb', 'Dev', { prompt: 'add cart spinner states' })
  const lease: ScopeLease = {
    id: 'L-holder',
    sessionId: holder.id,
    humanId: 'dev',
    taskId: null,
    paths: ['src/cart.ts'],
    status: 'held',
    grantedAt: NOW,
    expiresAt: NOW + 600_000,
    intent: 'spinner states',
    editCount: 2,
    deferredEdits: [],
  }
  store.mutate('lease.create', { lease }, NOW)
  // What an advisory allow records before the job is enqueued (fastpath.ts), for the
  // judged session and for a bystander the verdict must not touch.
  store.mutate('lease.overlap', { leaseId: 'L-holder', sessionId: editor.id, humanId: 'maya', at: NOW }, NOW)
  store.mutate('lease.overlap', { leaseId: 'L-holder', sessionId: 'sc', humanId: 'eve', at: NOW }, NOW)

  const fakeJson: AskJsonFn = async <T>(_args: AskArgs): Promise<T | null> => ({ verdict: 'incompatible' }) as T
  const deps = makeDeps(store, { askJson: fakeJson })
  await runAdjudication(deps, { sessionA: editor.id, sessionB: holder.id, path: 'src/cart.ts' })

  const overlaps = store.state.leases['L-holder']?.overlaps ?? []
  assert.equal(overlaps.find((o) => o.sessionId === editor.id)?.verdict, 'incompatible')
  assert.equal(overlaps.find((o) => o.sessionId === 'sc')?.verdict, undefined, 'only the judged pair is marked')

  // A released lease has nothing left to escalate: a verdict landing after the
  // release is a silent no-op on the lease, never a throw.
  addSession(store, 'sc', 'Eve', { prompt: 'polish the empty-cart state' })
  store.mutate('lease.status', { leaseId: 'L-holder', status: 'released' }, NOW + 1)
  await runAdjudication(deps, { sessionA: 'sc', sessionB: holder.id, path: 'src/cart.ts' })
  assert.equal(
    (store.state.leases['L-holder']?.overlaps ?? []).find((o) => o.sessionId === 'sc')?.verdict,
    undefined,
    'a verdict for a pair judged after the release marks nothing',
  )
})

// ---- semantic sweep ----

test('semantic sweep dedupes by intent-set hash and notifies both sessions', async () => {
  const store = newStore()
  const a = addSession(store, 'sa', 'Maya', { prompt: 'add optimistic cart update' })
  const b = addSession(store, 'sb', 'Dev', { prompt: 'add loading spinner to add-to-cart' })
  let calls = 0
  const fakeJson: AskJsonFn = async <T>(_args: AskArgs): Promise<T | null> => {
    calls += 1
    return {
      conflicts: [{ sessionA: a.id, sessionB: b.id, reason: 'both mutate the same cart interaction state.' }],
    } as T
  }
  const deps = makeDeps(store, { askJson: fakeJson })

  await runSemanticSweep(deps)
  await runSemanticSweep(deps) // unchanged intent set: never re-asks
  assert.equal(calls, 1)

  const forA = pendingFor(store.state, a.id).filter((n) => n.kind === 'semantic_conflict')
  const forB = pendingFor(store.state, b.id).filter((n) => n.kind === 'semantic_conflict')
  assert.equal(forA.length, 1)
  assert.equal(forB.length, 1)
  const dashboard = pendingFor(store.state, 'dashboard').filter((n) => n.kind === 'semantic_conflict')
  assert.ok(dashboard.length >= 1)
})

// ---- stale context ----

// Contracts here are injected via addContract, never parsed: the shape book is
// unbaselined, which is exactly the fresh-hub fallback — the file-based set is used,
// so BOTH co-located contracts count. The shape-book filter itself is exercised by
// the fixture-parsed tests further down.
test('stale-context deterministic pass coalesces the hits into one notice and scales severity', async () => {
  const store = newStore()
  addContract(store, 'c1', 'POST /api/cart/items', 'api/routes/cart.ts', ['web/cart.tsx'])
  addContract(store, 'c2', 'CartItemInput', 'api/types.ts', ['web/cart.tsx'])
  addSession(store, 's0', 'Sam') // the syncing session
  addTask(store, 'T-10', 'Cart page UI', { suggestedPaths: ['web/cart.tsx'], status: 'in_progress', claimedBy: 's1' })
  addTask(store, 'T-11', 'Deploy pipeline', {
    suggestedPaths: ['infra/deploy.ts'],
    status: 'in_progress',
    claimedBy: 's2',
  })
  addSession(store, 's1', 'Maya', { prompt: 'building the cart page', taskId: 'T-10' })
  addSession(store, 's2', 'Dev', { prompt: 'deploy pipeline work', taskId: 'T-11' })
  const event = addSyncEvent(store, 'E1', {
    sessionId: 's0',
    taskId: 'T-01',
    files: ['api/routes/cart.ts', 'api/types.ts'],
    contractsTouched: ['POST /api/cart/items', 'CartItemInput'],
  })
  assert.equal(event.kind, 'merge')

  const deps = makeDeps(store) // askJson → null: deterministic pass only
  const result = await runStaleCheck(deps, { syncEventId: 'E1' })

  // Two hit contracts, ONE notice: both names in the message, contractName carries
  // the first hit (the dedup/board key), relatedPaths carries every changed definer.
  const staleForS1 = pendingFor(store.state, 's1').filter((n) => n.kind === 'stale_context')
  assert.equal(staleForS1.length, 1)
  const notice = staleForS1[0] as Notice
  assert.ok(notice.message.includes('POST /api/cart/items'))
  assert.ok(notice.message.includes('CartItemInput'))
  assert.equal(notice.contractName, 'POST /api/cart/items')
  assert.deepEqual(notice.relatedPaths?.slice().sort(), ['api/routes/cart.ts', 'api/types.ts'])
  assert.ok(!IMPERATIVE.test(notice.message), `imperative tone in: ${notice.message}`)
  assert.equal(pendingFor(store.state, 's2').filter((n) => n.kind === 'stale_context').length, 0)
  // The dashboard mirror coalesces with it: one line, not two.
  assert.equal(pendingFor(store.state, 'dashboard').filter((n) => n.kind === 'stale_context').length, 1)

  // 2 changed contracts → auto-resync advisory + flagged for pause-and-resync (§13
  // severity ladder, unchanged by the coalescing).
  assert.deepEqual(result.flaggedSessions, ['s1'])
  const advisory = pendingFor(store.state, 's1').filter((n) => n.kind === 'info')
  assert.equal(advisory.length, 1)
  assert.ok((advisory[0]?.message ?? '').includes('pause-and-resync'))
})

test('the queued stale check turns a flagged session into a real pull advisory (§13)', async () => {
  const store = newStore()
  addContract(store, 'c1', 'POST /api/cart/items', 'api/routes/cart.ts', ['web/cart.tsx'])
  addContract(store, 'c2', 'CartItemInput', 'api/types.ts', ['web/cart.tsx'])
  addSession(store, 's0', 'Sam')
  addTask(store, 'T-10', 'Cart page UI', { suggestedPaths: ['web/cart.tsx'], status: 'in_progress', claimedBy: 's1' })
  addSession(store, 's1', 'Maya', { taskId: 'T-10' })
  addSyncEvent(store, 'E1', {
    sessionId: 's0',
    files: ['api/routes/cart.ts', 'api/types.ts'],
    contractsTouched: ['POST /api/cart/items', 'CartItemInput'],
  })

  const deps = makeDeps(store)
  const slowpath = createSlowPath(deps)
  slowpath.enqueue({ kind: 'stale_context', payload: { syncEventId: 'E1' } })
  await slowpath.idle()

  const flagged = store.state.sessions['s1']
  assert.equal(flagged?.health.state, 'waiting_sync')
  assert.equal(
    flagged?.sync.pullRequested,
    true,
    'the advisory notice alone changes no hook response; the pull flag is what makes the clone pull',
  )
  // The syncing session is never advised to resync against its own merge.
  assert.equal(store.state.sessions['s0']?.sync.pullRequested, undefined)
})

test('stale-context: one touched contract warns without flagging; a revert flags', async () => {
  // Single contract, merge → warn only.
  const merge = newStore()
  addContract(merge, 'c1', 'POST /api/cart/items', 'api/routes/cart.ts', ['web/cart.tsx'])
  addSession(merge, 's0', 'Sam')
  addTask(merge, 'T-10', 'Cart page UI', { suggestedPaths: ['web/cart.tsx'], status: 'in_progress', claimedBy: 's1' })
  addSession(merge, 's1', 'Maya', { taskId: 'T-10' })
  addSyncEvent(merge, 'E1', { sessionId: 's0', files: ['api/routes/cart.ts'] })
  const mergeResult = await runStaleCheck(makeDeps(merge), { syncEventId: 'E1' })
  assert.deepEqual(mergeResult.flaggedSessions, [])
  assert.equal(pendingFor(merge.state, 's1').filter((n) => n.kind === 'stale_context').length, 1)

  // Same shape but a revert of built-on code → flagged.
  const revert = newStore()
  addContract(revert, 'c1', 'POST /api/cart/items', 'api/routes/cart.ts', ['web/cart.tsx'])
  addSession(revert, 's0', 'Sam')
  addTask(revert, 'T-10', 'Cart page UI', { suggestedPaths: ['web/cart.tsx'], status: 'in_progress', claimedBy: 's1' })
  addSession(revert, 's1', 'Maya', { taskId: 'T-10' })
  addSyncEvent(revert, 'E2', { sessionId: 's0', files: ['api/routes/cart.ts'], kind: 'revert' })
  const revertResult = await runStaleCheck(makeDeps(revert), { syncEventId: 'E2' })
  assert.deepEqual(revertResult.flaggedSessions, ['s1'])
})

test('stale-context: a held lease on a consumer path flags a session with no claimed task', async () => {
  const store = newStore()
  addContract(store, 'c1', 'POST /api/cart/items', 'api/routes/cart.ts', ['ui/consumer.ts'])
  addContract(store, 'c2', 'CartItemInput', 'api/types.ts', ['ui/consumer.ts'])
  addSession(store, 's0', 'Sam') // the syncing session
  addSession(store, 's1', 'Eve') // no task; the live lease is the only link to the contracts
  const lease: ScopeLease = {
    id: 'L-eve',
    sessionId: 's1',
    humanId: 'eve',
    taskId: null,
    paths: ['ui/consumer.ts'],
    status: 'held',
    grantedAt: NOW,
    expiresAt: NOW + 600_000,
    intent: 'polishing the consumer screen states',
    editCount: 3,
    deferredEdits: [],
  }
  store.mutate('lease.create', { lease }, NOW)
  addSyncEvent(store, 'E1', { sessionId: 's0', files: ['api/routes/cart.ts', 'api/types.ts'] })

  // Provider none: the deterministic pass alone covers the held-lease consumer (§13).
  const result = await runStaleCheck(makeDeps(store), { syncEventId: 'E1' })

  const stale = pendingFor(store.state, 's1').filter((n) => n.kind === 'stale_context')
  assert.equal(stale.length, 1, 'both hits coalesce into one notice')
  const notice = stale[0] as Notice
  assert.ok(notice.message.includes('POST /api/cart/items'))
  assert.ok(notice.message.includes('CartItemInput'))
  assert.ok(!IMPERATIVE.test(notice.message), `imperative tone in: ${notice.message}`)
  // Both changed contracts land on the held path → severity scales to flagged.
  assert.deepEqual(result.flaggedSessions, ['s1'])
})

test('stale-context: an expired lease on a consumer path does not flag', async () => {
  const store = newStore()
  addContract(store, 'c1', 'POST /api/cart/items', 'api/routes/cart.ts', ['ui/consumer.ts'])
  addSession(store, 's0', 'Sam')
  addSession(store, 's1', 'Eve')
  const lease: ScopeLease = {
    id: 'L-eve',
    sessionId: 's1',
    humanId: 'eve',
    taskId: null,
    paths: ['ui/consumer.ts'],
    status: 'held',
    grantedAt: NOW - 700_000,
    expiresAt: NOW - 100_000, // lapsed before the sync
    intent: '',
    editCount: 3,
    deferredEdits: [],
  }
  store.mutate('lease.create', { lease }, NOW - 700_000)
  addSyncEvent(store, 'E1', { sessionId: 's0', files: ['api/routes/cart.ts'] })

  await runStaleCheck(makeDeps(store), { syncEventId: 'E1' })
  assert.equal(pendingFor(store.state, 's1').filter((n) => n.kind === 'stale_context').length, 0)
})

// ---- stale context: shape-book filter (fixture-parsed) ----
//
// These stores parse a real tmp-dir fixture through refreshContracts, because the
// shape book (registry.ts) is only ever fed by a parse. Six types co-located in
// src/types.ts — the dogfood merge's exact shape, where adding one field to Item
// implicated Item, ItemId, Order, OrderId, OrderLine AND Page.

const STALE_TYPES = [
  'export type Item = { id: string; name: string }',
  'export type ItemId = { value: string }',
  'export type Order = { id: string; lines: string[] }',
  'export type OrderId = { value: string }',
  'export type OrderLine = { sku: string; qty: number }',
  'export type Page = { size: number; cursor: string }',
].join('\n')
const STALE_CONSUMER = [
  "import type { Item } from './types.ts'",
  'export function label(i: Item): string { return i.name }',
].join('\n')
const staleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-stale-'))
const staleTree = ['src/types.ts', 'src/consumer.ts']
after(() => fs.rmSync(staleDir, { recursive: true, force: true }))

function writeStaleFile(rel: string, body: string): void {
  const abs = path.join(staleDir, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, body)
}

/** Fresh store with the six-type fixture parsed once as the shape-book baseline. */
function staleShapeStore(): Store {
  writeStaleFile('src/types.ts', STALE_TYPES)
  writeStaleFile('src/consumer.ts', STALE_CONSUMER)
  const store = newStore()
  refreshContracts(store, staleDir, staleTree, NOW)
  return store
}

// MEASURED, trial-4 shape: 3 sessions, one merge touching src/types.ts in which ONE
// type changed shape. The recorded run produced 8 stale notices from this shape; the
// same shape below produces at most 1 session notice + 1 dashboard line per affected
// session — here exactly 1 + 1, because only Maya's intent references the moved type.
test('stale-context: only the contract whose own declaration moved notifies, once per session', async () => {
  const store = staleShapeStore()
  addSession(store, 's0', 'Sam')
  addSession(store, 's1', 'Maya', { prompt: 'wiring the Item editor form' })
  addSession(store, 's2', 'Dev', { prompt: 'building the checkout review screen' })
  addSession(store, 's3', 'Eve', { prompt: 'polishing the settings sidebar' })
  // The merge adds a 'sku' field to Item; the other five types in the file are
  // untouched. doSync order holds in production too: refreshContracts runs before
  // runStaleCheck on every green sync, so the book is post-merge when read here.
  writeStaleFile('src/types.ts', STALE_TYPES.replace('name: string }', 'name: string; sku: string }'))
  refreshContracts(store, staleDir, staleTree, NOW + 60_000)
  addSyncEvent(store, 'E1', { sessionId: 's0', files: ['src/types.ts'] })

  const result = await runStaleCheck(makeDeps(store), { syncEventId: 'E1' })

  const staleForS1 = pendingFor(store.state, 's1').filter((n) => n.kind === 'stale_context')
  assert.equal(staleForS1.length, 1)
  const notice = staleForS1[0] as Notice
  assert.ok(notice.message.includes('Item'))
  // None of the five same-file, unmoved contracts ride along.
  for (const untouched of ['ItemId', 'Order', 'OrderId', 'OrderLine', 'Page']) {
    assert.ok(
      !notice.message.includes(untouched),
      `${untouched} did not change shape yet appears in: ${notice.message}`,
    )
  }
  assert.ok(!IMPERATIVE.test(notice.message), `imperative tone in: ${notice.message}`)
  assert.equal(pendingFor(store.state, 's2').filter((n) => n.kind === 'stale_context').length, 0)
  assert.equal(pendingFor(store.state, 's3').filter((n) => n.kind === 'stale_context').length, 0)
  assert.equal(pendingFor(store.state, 'dashboard').filter((n) => n.kind === 'stale_context').length, 1)
  // One moved contract: warn only, below the §13 flag threshold.
  assert.deepEqual(result.flaggedSessions, [])
})

test('stale-context: three hits produce one notice naming all three; the severity ladder still flags', async () => {
  const store = staleShapeStore()
  addSession(store, 's0', 'Sam')
  addSession(store, 's1', 'Maya', { prompt: 'the Item and Order admin table with Page cursors' })
  // Item, Order and Page change shape; ItemId, OrderId, OrderLine do not.
  writeStaleFile(
    'src/types.ts',
    STALE_TYPES.replace('name: string }', 'name: string; sku: string }')
      .replace('lines: string[] }', 'lines: string[]; total: number }')
      .replace('cursor: string }', 'cursor: string; total: number }'),
  )
  refreshContracts(store, staleDir, staleTree, NOW + 60_000)
  addSyncEvent(store, 'E1', { sessionId: 's0', files: ['src/types.ts'] })

  const result = await runStaleCheck(makeDeps(store), { syncEventId: 'E1' })

  const stale = pendingFor(store.state, 's1').filter((n) => n.kind === 'stale_context')
  assert.equal(stale.length, 1, 'one notice per (session, sync event)')
  const notice = stale[0] as Notice
  for (const hit of ['Item', 'Order', 'Page']) assert.ok(notice.message.includes(hit))
  assert.ok(!notice.message.includes('OrderLine'))
  // First hit keys the notice (dedup/board compatibility); every definer rides in relatedPaths.
  assert.equal(notice.contractName, 'Item')
  assert.deepEqual(notice.relatedPaths, ['src/types.ts'])
  assert.ok(!IMPERATIVE.test(notice.message), `imperative tone in: ${notice.message}`)
  // The dashboard mirror carries one line, not three.
  assert.equal(pendingFor(store.state, 'dashboard').filter((n) => n.kind === 'stale_context').length, 1)
  // 3 hits ≥ 2: flagged, with the resync advisory (§13 ladder unchanged).
  assert.deepEqual(result.flaggedSessions, ['s1'])
  const advisory = pendingFor(store.state, 's1').filter((n) => n.kind === 'info')
  assert.equal(advisory.length, 1)
  assert.ok((advisory[0]?.message ?? '').includes('3 contracts'))
})

// The revert decision: a revert moves shapes BACK, so after its re-parse shapeMoved is
// false for exactly the contracts whose on-disk truth changed under every session that
// built on the reverted work. Reverts therefore keep the file-based set.
test('stale-context: a merge with no shape movement says nothing; the same files as a revert still notify and flag', async () => {
  const store = staleShapeStore()
  addSession(store, 's0', 'Sam')
  addSession(store, 's1', 'Maya', { prompt: 'wiring the Item editor form' })
  // A merge that touched the file without moving any declaration (formatting,
  // comments, code around the types): the book shows nothing moved → silence.
  addSyncEvent(store, 'E1', { sessionId: 's0', files: ['src/types.ts'] })
  const mergeResult = await runStaleCheck(makeDeps(store), { syncEventId: 'E1' })
  assert.deepEqual(mergeResult.flaggedSessions, [])
  assert.equal(pendingFor(store.state, 's1').filter((n) => n.kind === 'stale_context').length, 0)

  // The same book state as a revert: the shapes match what the room heard because the
  // revert restored them, yet the tree changed under the session → file-based set.
  addSyncEvent(store, 'E2', { sessionId: 's0', files: ['src/types.ts'], kind: 'revert' })
  const revertResult = await runStaleCheck(makeDeps(store), { syncEventId: 'E2' })
  const stale = pendingFor(store.state, 's1').filter((n) => n.kind === 'stale_context')
  assert.equal(stale.length, 1)
  assert.ok((stale[0]?.message ?? '').includes('Item'))
  assert.deepEqual(revertResult.flaggedSessions, ['s1'], 'a revert of built-on code flags at one hit')
})

test('stale-context: the fuzzy pass emits the coalesced shape — one notice for two matches', async () => {
  const store = newStore() // unbaselined book: file-based set feeds the fuzzy prompt
  addContract(store, 'c1', 'POST /api/cart/items', 'api/routes/cart.ts', ['web/cart.tsx'])
  addContract(store, 'c2', 'CartItemInput', 'api/types.ts', ['web/cart.tsx'])
  addSession(store, 's0', 'Sam')
  // No keyword/graph link: the session lands in the unresolved set for the model pass.
  addSession(store, 's1', 'Maya', { prompt: 'checkout affordances' })
  addSyncEvent(store, 'E1', { sessionId: 's0', files: ['api/routes/cart.ts', 'api/types.ts'] })

  const fakeJson: AskJsonFn = async <T>(_args: AskArgs): Promise<T | null> =>
    ({
      matches: [
        { sessionId: 's1', contractName: 'POST /api/cart/items' },
        { sessionId: 's1', contractName: 'CartItemInput' },
        { sessionId: 's1', contractName: 'POST /api/cart/items' }, // repeat: collapses
        { sessionId: 'ghost', contractName: 'CartItemInput' }, // not unresolved: dropped
      ],
    }) as T
  await runStaleCheck(makeDeps(store, { askJson: fakeJson }), { syncEventId: 'E1' })

  const stale = pendingFor(store.state, 's1').filter((n) => n.kind === 'stale_context')
  assert.equal(stale.length, 1)
  const notice = stale[0] as Notice
  assert.ok(notice.message.includes('POST /api/cart/items'))
  assert.ok(notice.message.includes('CartItemInput'))
  assert.equal(notice.contractName, 'POST /api/cart/items')
  assert.equal(pendingFor(store.state, 'ghost').length, 0)
  assert.equal(pendingFor(store.state, 'dashboard').filter((n) => n.kind === 'stale_context').length, 1)
})

// ---- handoff ----

test('handoff deterministic fallback produces a factual packet, stores it, and notifies dependents', async () => {
  const store = newStore()
  addTask(store, 'T-01', 'Cart API', { status: 'done' })
  addTask(store, 'T-02', 'Cart page', { dependsOn: ['T-01'], status: 'in_progress', claimedBy: 's2' })
  addSession(store, 's1', 'Maya')
  addSession(store, 's2', 'Dev', { taskId: 'T-02' })
  addSyncEvent(store, 'E1', {
    sessionId: 's1',
    taskId: 'T-01',
    files: ['api/routes/cart.ts', 'api/types.ts'],
    contractsTouched: ['POST /api/cart/items'],
  })

  const deps = makeDeps(store) // ask → null: deterministic template
  await runHandoff(deps, { taskId: 'T-01' })

  const packet = store.state.tasks['T-01']?.handoffPacket ?? ''
  assert.ok(packet.length > 0)
  assert.ok(packet.length < 600)
  assert.ok(packet.includes('T-01'))
  assert.ok(packet.includes('api/routes/cart.ts'))
  assert.ok(packet.includes('POST /api/cart/items'))
  assert.ok(packet.includes('T-02'))
  assert.ok(!IMPERATIVE.test(packet), `imperative tone in: ${packet}`)

  const sequencing = pendingFor(store.state, 's2').filter((n) => n.kind === 'sequencing')
  assert.equal(sequencing.length, 1)
  assert.equal(sequencing[0]?.message, packet)
  // s1's current task does not depend on T-01: no sequencing notice.
  assert.equal(pendingFor(store.state, 's1').filter((n) => n.kind === 'sequencing').length, 0)
})

test('handoff is a no-op for tasks without dependents', async () => {
  const store = newStore()
  addTask(store, 'T-01', 'Standalone task', { status: 'done' })
  await runHandoff(makeDeps(store), { taskId: 'T-01' })
  assert.equal(store.state.tasks['T-01']?.handoffPacket, undefined)
})

// ---- compaction ----

test('compaction replaces 5 notices with one audited paragraph', async () => {
  const store = newStore()
  addSession(store, 's1', 'Maya')
  const originals = [
    addNotice(store, 's1', 'overlap_denied', 'api/cart.ts is leased until 14:32.', { severity: 'block' }),
    addNotice(store, 's1', 'sync_event', 'T-01 synced 3 files.'),
    addNotice(store, 's1', 'finding', 'Finding: the cart fixture assumes an empty variant list.'),
    addNotice(store, 's1', 'info', 'T-07 is open and unassigned.'),
    addNotice(store, 's1', 'progress', 'Edit count is 12.'),
  ]
  const compactAsk: AskFn = async () =>
    'api/cart.ts is leased until 14:32; T-01 synced 3 files; the cart fixture assumes an empty variant list; T-07 is open and unassigned.'
  const deps = makeDeps(store, { ask: compactAsk })

  await runCompaction(deps, { sessionId: 's1' })

  const pending = pendingFor(store.state, 's1')
  assert.equal(pending.length, 1)
  const merged = pending[0] as Notice
  assert.equal(merged.kind, 'overlap_denied') // highest-priority original's kind
  assert.equal(merged.severity, 'block')
  assert.ok(merged.message.length < 800)
  assert.deepEqual(merged.compactedFrom?.slice().sort(), originals.map((n) => n.id).sort())
})

test('compaction is a no-op below the threshold and with no provider', async () => {
  const store = newStore()
  addSession(store, 's1', 'Maya')
  addNotice(store, 's1', 'info', 'T-07 is open and unassigned.')
  await runCompaction(makeDeps(store, { ask: async () => 'paragraph' }), { sessionId: 's1' })
  assert.equal(pendingFor(store.state, 's1').length, 1)

  // 5 pending but provider none (ask → null): the pile-up stays; drain's budget copes.
  for (let i = 0; i < 4; i += 1) addNotice(store, 's1', 'sync_event', `sync line ${i}`, { relatedSessionId: `r${i}` })
  await runCompaction(makeDeps(store), { sessionId: 's1' })
  assert.equal(pendingFor(store.state, 's1').length, 5)
})

test('compaction bails when the drain delivers its snapshot during the model call', async () => {
  const store = newStore()
  addSession(store, 's1', 'Maya')
  const originals = [
    addNotice(store, 's1', 'overlap_denied', 'api/cart.ts is leased until 14:32.', { severity: 'block' }),
    addNotice(store, 's1', 'sync_event', 'T-01 synced 3 files.'),
    addNotice(store, 's1', 'finding', 'Finding: the cart fixture assumes an empty variant list.'),
    addNotice(store, 's1', 'info', 'T-07 is open and unassigned.'),
    addNotice(store, 's1', 'progress', 'Edit count is 12.'),
  ]
  // runCompaction suspends at the model call; a hook drain (e.g. past the compact
  // grace window) delivers the whole snapshot to the agent before the paragraph
  // comes back. The job must then bail: replacing would erase the delivered
  // originals from the log and re-queue the same content as a fresh notice.
  const racingAsk: AskFn = async () => {
    const { deliveredIds } = drainForSession(store, 's1', NOW + 1)
    assert.equal(deliveredIds.length, originals.length)
    return 'One merged paragraph that would now be a duplicate delivery.'
  }
  await runCompaction(makeDeps(store, { ask: racingAsk }), { sessionId: 's1' })

  // The delivered originals stay in the log (the audit record survives) …
  for (const original of originals) {
    const kept = store.state.notices.find((n) => n.id === original.id)
    assert.ok(kept, `notice ${original.id} is still in the log`)
    assert.equal(kept.delivered, true)
  }
  // … and no duplicate undelivered notice waits for the next hook.
  assert.deepEqual(pendingFor(store.state, 's1'), [])
  assert.equal(
    store.state.notices.some((n) => n.compactedFrom !== undefined),
    false,
  )
})

test('compaction leaves contract-keyed notices intact: settle-by-all-heard keeps its key', async () => {
  const store = newStore()
  addSession(store, 's1', 'Maya')
  addNotice(store, 's1', 'contract_proposed', 'Contract POST /api/cart v1 proposed.', {
    contractName: 'POST /api/cart',
  })
  for (let i = 0; i < 5; i += 1) addNotice(store, 's1', 'sync_event', `sync line ${i}`, { relatedSessionId: `r${i}` })
  await runCompaction(makeDeps(store, { ask: async () => 'Five syncs landed on switchboard/live.' }), {
    sessionId: 's1',
  })

  const pending = pendingFor(store.state, 's1')
  const proposal = pending.find((n) => n.kind === 'contract_proposed')
  assert.ok(proposal, 'the contract_proposed notice survives compaction uncompacted')
  assert.equal(proposal?.contractName, 'POST /api/cart')
  const merged = pending.find((n) => n.compactedFrom)
  assert.ok(merged, 'the un-keyed pile compacted')
  assert.equal(merged?.compactedFrom?.length, 5)
  assert.equal(pending.length, 2)
})

test('wired flow: the hook that triggers compaction holds the pile; the next hook ships one paragraph', async () => {
  const store = newStore()
  addSession(store, 's1', 'Maya')
  for (let i = 0; i < 6; i += 1) {
    addNotice(store, 's1', 'sync_event', `T-0${i} synced ${i + 1} files to switchboard/live.`, {
      relatedSessionId: `r${i}`,
    })
  }
  let askCalls = 0
  const compactAsk: AskFn = async () => {
    askCalls += 1
    return 'Six syncs landed: T-00 through T-05 each merged files to switchboard/live.'
  }
  const slowpath = createSlowPath(makeDeps(store, { ask: compactAsk }))
  let clock = NOW
  const hooks = createHookHandlers({
    store,
    newId,
    now: () => (clock += 1),
    repoTree: () => [],
    liveTip: () => null,
    enqueue: slowpath.enqueue,
  })

  const first = hooks.stop({ sessionId: 's1' } as StopBody)
  assert.equal(first.context, undefined, 'the triggering hook holds the pile instead of delivering it verbatim')
  await slowpath.idle()
  assert.equal(askCalls, 1)

  const second = hooks.stop({ sessionId: 's1' } as StopBody)
  const context = String(second.context)
  assert.ok(context.length < 800)
  assert.match(context, /T-00 through T-05/)
  assert.doesNotMatch(context, /T-00 synced 1 files/, 'no verbatim original rides along')

  // Delivered exactly once, as exactly one notice; the originals were replaced.
  const delivered = store.state.notices.filter((n) => n.toSessionId === 's1' && n.delivered)
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0]?.compactedFrom?.length, 6)
  assert.equal(pendingFor(store.state, 's1').length, 0)
})

test('wired flow with no provider: the held pile falls through to the budget drain after the grace window', async () => {
  const store = newStore()
  addSession(store, 's1', 'Maya')
  for (let i = 0; i < 6; i += 1) {
    addNotice(store, 's1', 'sync_event', `sync line ${i}`, { relatedSessionId: `r${i}` })
  }
  const slowpath = createSlowPath(makeDeps(store)) // ask → null: compact no-ops
  let clock = NOW
  const hooks = createHookHandlers({
    store,
    newId,
    now: () => clock,
    repoTree: () => [],
    liveTip: () => null,
    enqueue: slowpath.enqueue,
  })

  assert.equal(hooks.stop({ sessionId: 's1' } as StopBody).context, undefined)
  await slowpath.idle()

  // Within the grace window the pile stays held for the in-flight job.
  clock = NOW + 2_000
  assert.equal(hooks.stop({ sessionId: 's1' } as StopBody).context, undefined)

  // Past it, the documented budget rules deliver: notices are never held forever.
  clock = NOW + 6_000
  const fallback = hooks.stop({ sessionId: 's1' } as StopBody)
  assert.match(String(fallback.context), /sync line 0/)
  assert.match(String(fallback.context), /sync line 5/)
  assert.equal(pendingFor(store.state, 's1').length, 0)
})

// ---- integration check ----

test('integration check caches by (rev, intent-set) and notifies affected in-flight sessions', async () => {
  const store = newStore()
  addSession(store, 's0', 'Sam')
  addTask(store, 'T-02', 'Optimistic cart updates', { status: 'in_progress', claimedBy: 's1' })
  addSession(store, 's1', 'Maya', { prompt: 'add optimistic updates to the cart interaction', taskId: 'T-02' })
  addSyncEvent(store, 'E1', {
    rev: 5,
    sessionId: 's0',
    taskId: 'T-01',
    files: ['web/cart-debounce.ts'],
    contractsTouched: [],
  })
  let calls = 0
  const fakeJson: AskJsonFn = async <T>(_args: AskArgs): Promise<T | null> => {
    calls += 1
    return {
      conflicts: [
        { sessionId: 's1', reason: 'the merged debounce and the optimistic update collide at the state layer.' },
      ],
    } as T
  }
  const deps = makeDeps(store, { askJson: fakeJson })

  await runIntegrationCheck(deps, { syncEventId: 'E1' })
  await runIntegrationCheck(deps, { syncEventId: 'E1' })
  assert.equal(calls, 1)

  const forS1 = pendingFor(store.state, 's1').filter((n) => n.kind === 'semantic_conflict')
  assert.equal(forS1.length, 1)
  assert.ok((forS1[0]?.message ?? '').includes('T-01'))
})

// ---- context pack ----

test('context-pack failure yields the default profile; success parses fields', async () => {
  const store = newStore()
  // askJson → null (provider none): default profile, still upserted.
  await runContextPack(makeDeps(store), { humanId: 'priya', name: 'Priya', raw: 'ux person, owns the design system' })
  assert.deepEqual(store.state.profiles['priya'], {
    humanId: 'priya',
    name: 'Priya',
    role: '',
    strengths: [],
    owns: [],
    raw: 'ux person, owns the design system',
  })

  // A throwing askJson is also non-critical.
  const throwing: AskJsonFn = async () => {
    throw new Error('parse blew up')
  }
  await runContextPack(makeDeps(store, { askJson: throwing }), { humanId: 'dev', name: 'Dev', raw: 'api person' })
  assert.equal(store.state.profiles['dev']?.role, '')

  // Malformed field shapes are filtered, not trusted.
  const partial: AskJsonFn = async <T>(_args: AskArgs): Promise<T | null> =>
    ({ role: 'designer', strengths: ['figma', 42], owns: 'not-an-array' }) as T
  await runContextPack(makeDeps(store, { askJson: partial }), { humanId: 'maya', name: 'Maya', raw: 'design person' })
  assert.deepEqual(store.state.profiles['maya'], {
    humanId: 'maya',
    name: 'Maya',
    role: 'designer',
    strengths: ['figma'],
    owns: [],
    raw: 'design person',
  })
})
