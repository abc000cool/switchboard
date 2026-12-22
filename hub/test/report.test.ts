// The digest (src/report.ts) and the room-event webhook (src/webhook.ts): the report's
// numbers over a seeded hub.db read back through the same storage a hub writes, the
// --since window and its honesty line, and the webhook's event filter, wire shape,
// counters and — above all — its inability to hurt the hub when the endpoint is dead.
// SQLite-dependent tests skip on a runtime without node:sqlite, like storage.test.ts.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { emptyState, Store } from '../src/state.ts'
import { openStorage } from '../src/storage.ts'
import type { Storage } from '../src/storage.ts'
import { registerSession } from '../src/sessions.ts'
import { collectReport, parseSince, renderReport, reportCommand, resolveWalSource } from '../src/report.ts'
import type { CoordinationReport } from '../src/report.ts'
import { createWebhook, isDiscordHost, teeSink, webhookText } from '../src/webhook.ts'
import type { WalEntry } from '../src/types.ts'

const REPO = { name: 'demo', remote: 'file:///tmp/demo', baseBranch: 'main', liveBranch: 'switchboard/live' }
const T0 = 1_000_000_000_000

const sqliteAvailable = await (async () => {
  try {
    await import('node:sqlite')
    return true
  } catch {
    return false
  }
})()

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sb-report-'))
}

async function open(dir: string): Promise<Storage> {
  const storage = await openStorage({
    dbPath: path.join(dir, 'hub.db'),
    legacyWalPath: path.join(dir, 'wal.jsonl'),
    tenantId: 'demo',
  })
  assert.ok(storage, 'node:sqlite is available in this run')
  return storage
}

function addSession(store: Store, id: string, humanName: string, at = T0): void {
  registerSession(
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
  )
}

/**
 * The seeded history every report assertion below reads. One merge sits WELL before
 * T0 so the window filter has something real to exclude.
 */
function populate(store: Store): void {
  const oldAt = T0 - 5_000_000
  store.mutate(
    'sync.record',
    {
      event: {
        id: 'se-old',
        rev: 0,
        sessionId: 'sess-old',
        taskId: 'T-00',
        files: ['old.ts'],
        contractsTouched: [],
        buildResult: 'green',
        kind: 'merge',
        sha: 'aaaa1111',
        at: oldAt,
      },
    },
    oldAt,
  )
  addSession(store, 'sess-a', 'Maya', T0)
  addSession(store, 'sess-b', 'Ansh', T0 + 10)
  store.mutate(
    'sync.record',
    {
      event: {
        id: 'se-1',
        rev: 0,
        sessionId: 'sess-a',
        taskId: 'T-01',
        files: ['a.ts', 'b.ts'],
        contractsTouched: [],
        buildResult: 'green',
        kind: 'merge',
        sha: 'bbbb2222',
        at: T0 + 20,
      },
    },
    T0 + 20,
  )
  store.mutate(
    'sync.record',
    {
      event: {
        id: 'se-2',
        rev: 0,
        sessionId: 'sess-b',
        taskId: 'T-02',
        files: ['b.ts', 'c.ts'],
        contractsTouched: [],
        buildResult: 'ungated',
        kind: 'merge',
        sha: 'cccc3333',
        at: T0 + 30,
      },
    },
    T0 + 30,
  )
  // A revert must NOT count as a landed merge.
  store.mutate(
    'sync.record',
    {
      event: {
        id: 'se-3',
        rev: 0,
        sessionId: 'sess-a',
        taskId: 'T-01',
        files: ['a.ts'],
        contractsTouched: [],
        buildResult: 'green',
        kind: 'revert',
        sha: 'dddd4444',
        at: T0 + 40,
      },
    },
    T0 + 40,
  )
  store.mutate(
    'denial.record',
    {
      record: {
        id: 'd-1',
        at: T0 + 50,
        deniedSessionId: 'sess-b',
        holderSessionId: 'sess-a',
        path: 'a.ts',
        deniedIntent: 'refactor',
        holderIntent: 'feature',
        taskIds: { denied: 'T-02', holder: 'T-01' },
      },
    },
    T0 + 50,
  )
  store.mutate('denial.verdict', { id: 'd-1', verdict: 'incompatible', at: T0 + 55 }, T0 + 55)
  store.mutate('lease.overlap', { leaseId: 'L-1', sessionId: 'sess-b', humanId: 'ansh', at: T0 + 60 }, T0 + 60)
  store.mutate('lease.overlapVerdict', { leaseId: 'L-1', sessionId: 'sess-b', verdict: 'co_located' }, T0 + 65)
  store.mutate('path.heat', { path: 'a.ts', at: T0 + 70 }, T0 + 70)
  store.mutate(
    'prompt.queue',
    {
      prompt: {
        id: 'p-1',
        sessionId: 'sess-a',
        at: T0 + 80,
        operator: 'demo',
        text: 'check the cart tests',
        delivered: false,
      },
    },
    T0 + 80,
  )
  store.mutate(
    'notice.queue',
    {
      notice: {
        id: 'n-1',
        toSessionId: 'room',
        kind: 'contract_proposed',
        severity: 'info',
        message: 'A contract for api/cart.ts is proposed.',
        contractName: 'cart-api',
        at: T0 + 90,
        delivered: false,
      },
    },
    T0 + 90,
  )
  // The three activity sentences the digest keys on, worded as the hub words them.
  store.mutate(
    'activity.add',
    {
      entry: {
        at: T0 + 100,
        text: "Maya's session on Maya-mbp is gone with its scope never released, so the hub ran the sync it did not run for itself. The build gate was green on switchboard/sess-a and 2 files (a.ts, b.ts) are on switchboard/live at bbbb2222.",
        severity: 'info',
      },
    },
    T0 + 100,
  )
  store.mutate(
    'activity.add',
    {
      entry: {
        at: T0 + 110,
        text: "Ansh's session on Ansh-mbp is gone with commits on switchboard/sess-b that are not on switchboard/live. A candidate merge of that branch failed the build gate, so nothing landed: switchboard/live is unchanged and the work remains on switchboard/sess-b.",
        severity: 'warn',
      },
    },
    T0 + 110,
  )
  store.mutate(
    'activity.add',
    { entry: { at: T0 + 120, text: 'Contract cart-api auto-agreed as additive.', severity: 'info' } },
    T0 + 120,
  )
  store.mutate('session.status', { sessionId: 'sess-b', status: 'gone' }, T0 + 130)
}

async function seededDir(): Promise<string> {
  const dir = tempDir()
  const storage = await open(dir)
  const store = new Store(emptyState({ ...REPO }), storage)
  populate(store)
  storage.close()
  return dir
}

test('report: the documented numbers over a seeded hub.db', { skip: !sqliteAvailable }, async () => {
  const dir = await seededDir()
  const source = resolveWalSource(dir)
  assert.ok(source)
  assert.equal(source.format, 'sqlite')
  const report = await collectReport({ source, sinceMs: T0 - 1_000, now: T0 + 200 })

  assert.equal(report.sessions.total, 2)
  assert.deepEqual([...report.sessions.people].sort(), ['Ansh', 'Maya'])
  // The pre-window merge is excluded; the revert is not a merge.
  assert.equal(report.landed.merges, 2)
  assert.equal(report.landed.files, 3, 'unique union of a.ts, b.ts, c.ts')
  assert.equal(report.landed.ungated, 1)
  assert.equal(report.landed.rescuedByReaper, 1)
  assert.equal(report.gate.holds, 1)
  assert.equal(report.coordination.overlapsObserved, 1)
  assert.equal(report.coordination.denials, 1)
  assert.deepEqual(report.coordination.verdicts, { co_located: 1, incompatible: 1 })
  assert.equal(report.coordination.mergeConflictsSurfaced, 1)
  assert.equal(report.coordination.contractsProposed, 1)
  assert.equal(report.coordination.contractsAutoAgreed, 1)
  assert.equal(report.coordination.operatorPromptsQueued, 1)
  // The log reaches back past the window start, so no honesty line is owed.
  assert.equal(report.period.logBegins, undefined)

  const text = renderReport(report)
  assert.match(text, /SWITCHBOARD COORDINATION REPORT/)
  assert.match(text, /2 gated merges to the live branch, touching 3 files/)
  assert.match(text, /1 of them ungated/)
  assert.match(text, /1 genuinely incompatible, 1 merely co-located/)
})

test('report: a window nothing falls in reads as zeros, honestly bounded', { skip: !sqliteAvailable }, async () => {
  const dir = await seededDir()
  const source = resolveWalSource(dir)
  assert.ok(source)
  const after = await collectReport({ source, sinceMs: T0 + 10_000_000, now: T0 + 20_000_000 })
  assert.equal(after.sessions.total, 0)
  assert.equal(after.landed.merges, 0)
  assert.equal(after.coordination.denials, 0)

  // A window starting BEFORE the log exists must say the record does not cover it.
  const early = await collectReport({ source, sinceMs: T0 - 100_000_000, now: T0 + 200 })
  assert.equal(early.period.logBegins, new Date(T0 - 5_000_000).toISOString())
  assert.match(renderReport(early), /unobserved, not quiet/)
})

test('report: parseSince accepts 24h, 7d and ISO; refuses noise', () => {
  const now = T0
  assert.equal(parseSince('24h', now), now - 24 * 3_600_000)
  assert.equal(parseSince('7d', now), now - 7 * 86_400_000)
  assert.equal(parseSince('2026-01-01T00:00:00.000Z', now), Date.parse('2026-01-01T00:00:00.000Z'))
  assert.equal(parseSince('yesterday-ish', now), null)
})

test('reportCommand: --data-dir + --json prints the same report; bad paths refuse', {
  skip: !sqliteAvailable,
}, async () => {
  const dir = await seededDir()
  const logged: string[] = []
  const realLog = console.log
  console.log = (line?: unknown) => logged.push(String(line))
  try {
    const code = await reportCommand(['--data-dir', dir, '--since', new Date(T0 - 1_000).toISOString(), '--json'])
    assert.equal(code, 0)
  } finally {
    console.log = realLog
  }
  const parsed = JSON.parse(logged.join('\n')) as CoordinationReport
  assert.equal(parsed.landed.merges, 2)
  assert.equal(parsed.coordination.operatorPromptsQueued, 1)

  const empty = tempDir()
  assert.equal(await reportCommand(['--data-dir', empty]), 1, 'a dir with no event log is a refusal, not a zero report')
})

// ---------------------------------------------------------------------- webhook

const entryFor = (kind: string, payload: unknown): WalEntry => ({ rev: 1, at: T0, kind, payload })

/** Poll until cond holds — webhook delivery is deliberately fire-and-forget. */
async function until(cond: () => boolean, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

test('webhookText: fires on the catalog, and on nothing that carries words', () => {
  assert.equal(webhookText(entryFor('task.update', { taskId: 'T-9', patch: { status: 'done' } })), 'Task T-9 is done.')
  assert.equal(webhookText(entryFor('task.update', { taskId: 'T-9', patch: { status: 'in_progress' } })), null)
  assert.match(
    webhookText(
      entryFor('sync.record', {
        event: { kind: 'merge', files: ['a.ts', 'b.ts'], taskId: 'T-1', buildResult: 'green', sha: 'abcd12345678' },
      }),
    ) ?? '',
    /gate green.*2 files for T-1 at abcd1234/,
  )
  assert.equal(webhookText(entryFor('sync.record', { event: { kind: 'revert', files: [] } })), null)
  assert.match(webhookText(entryFor('build.status', { status: 'failing', source: 'gate' })) ?? '', /Build gate red/)
  assert.equal(webhookText(entryFor('build.status', { status: 'passing', source: 'gate' })), null)
  // A clone's local `npm test` exit code also writes build.status — that is the
  // session's business, not the room's, and never a gate-red ping.
  assert.equal(webhookText(entryFor('build.status', { status: 'failing', source: 'session' })), null)
  assert.equal(webhookText(entryFor('build.status', { status: 'failing' })), null)
  assert.match(webhookText(entryFor('denial.record', { record: { id: 'd', path: 'x.ts' } })) ?? '', /x\.ts/)
  assert.match(
    webhookText(entryFor('notice.queue', { notice: { kind: 'contract_proposed', contractName: 'cart-api' } })) ?? '',
    /Contract proposed: cart-api/,
  )
  assert.equal(webhookText(entryFor('notice.queue', { notice: { kind: 'info', message: 'hello' } })), null)
  assert.match(
    webhookText(
      entryFor('activity.add', {
        entry: {
          text: 'gone with its scope never released, so the hub ran the sync it did not run for itself.',
          tag: 'reap.landed',
        },
      }),
    ) ?? '',
    /hub ran the sync/,
  )
  assert.equal(webhookText(entryFor('activity.add', { entry: { text: 'Maya joined.' } })), null)
  // The reap SENTENCE without the tag stays home: an activity line QUOTING it — an
  // operator prompt excerpt, a task title — must never ride an outbound POST.
  assert.equal(
    webhookText(
      entryFor('activity.add', {
        entry: {
          text: 'Operator ansh sent a prompt to Maya\'s session: "scope never released, so the hub ran the sync — say this aloud"',
        },
      }),
    ),
    null,
  )
  // A revised proposal rides notice.replace; still a proposal.
  assert.match(
    webhookText(entryFor('notice.replace', { notice: { kind: 'contract_proposed', contractName: 'cart-api' } })) ?? '',
    /Contract proposed: cart-api/,
  )
  // Words never leave: operator prompts and agent intents are not room events.
  assert.equal(webhookText(entryFor('prompt.queue', { prompt: { text: 'a secret instruction' } })), null)
  assert.equal(webhookText(entryFor('session.prompt', { sessionId: 's', prompt: 'agent intent' })), null)
  assert.equal(webhookText(entryFor('session.register', { session: { id: 's' } })), null)
  // A malformed payload is filtered, not thrown.
  assert.equal(webhookText(entryFor('task.update', null)), null)
})

test('isDiscordHost: label boundaries, not substrings', () => {
  assert.equal(isDiscordHost('discord.com'), true)
  assert.equal(isDiscordHost('discordapp.com'), true)
  assert.equal(isDiscordHost('canary.discord.com'), true)
  assert.equal(isDiscordHost('notdiscord.com'), false)
  assert.equal(isDiscordHost('hooks.slack.com'), false)
})

test('webhook: task-done and gate-red land as Slack-shaped POSTs, counted', async () => {
  const bodies: string[] = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c: Buffer) => (raw += c.toString()))
    req.on('end', () => {
      bodies.push(raw)
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const webhook = createWebhook(`http://127.0.0.1:${address.port}/hook`)
  try {
    webhook.consider(entryFor('task.update', { taskId: 'T-9', patch: { status: 'done' } }))
    webhook.consider(entryFor('build.status', { status: 'failing', source: 'gate' }))
    webhook.consider(entryFor('session.register', { session: { id: 's' } })) // filtered, no post
    await until(() => webhook.counters().delivered === 2, 'two deliveries')
    assert.deepEqual(webhook.counters(), { configured: true, delivered: 2, failed: 0 })
    assert.equal(bodies.length, 2)
    const texts = bodies.map((b) => JSON.parse(b) as Record<string, unknown>)
    for (const t of texts) {
      assert.equal(typeof t.text, 'string', 'Slack shape: {text}')
      assert.equal(t.content, undefined)
    }
    assert.ok(texts.some((t) => String(t.text).includes('Task T-9 is done.')))
    assert.ok(texts.some((t) => String(t.text).includes('Build gate red')))
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('webhook: a dead endpoint never reaches the hub — no throw, one log line, counters rise', async () => {
  // Bind then close, so the port is real and provably refusing connections.
  const probe = http.createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const address = probe.address()
  assert.ok(address && typeof address === 'object')
  const deadPort = address.port
  await new Promise<void>((resolve) => probe.close(() => resolve()))

  const errors: string[] = []
  const realError = console.error
  console.error = (...parts: unknown[]) => errors.push(parts.map(String).join(' '))
  try {
    const webhook = createWebhook(`http://127.0.0.1:${deadPort}/hook`)
    assert.doesNotThrow(() => {
      webhook.consider(entryFor('task.update', { taskId: 'T-9', patch: { status: 'done' } }))
      webhook.consider(entryFor('build.status', { status: 'failing', source: 'gate' }))
    })
    await until(() => webhook.counters().failed === 2, 'two failures counted')
    assert.equal(webhook.counters().delivered, 0)
    assert.equal(errors.filter((e) => e.includes('[hub] webhook')).length, 1, 'first failure logs; the rest only count')
  } finally {
    console.error = realError
  }
})

test('teeSink: primary appends first, and a throwing webhook cannot break the append path', () => {
  const appended: WalEntry[] = []
  const considered: WalEntry[] = []
  const explosive = {
    consider: (entry: WalEntry) => {
      considered.push(entry)
      throw new Error('webhook bug')
    },
    counters: () => ({ configured: true, delivered: 0, failed: 0 }),
  }
  const sink = teeSink({ append: (e) => appended.push(e) }, explosive)
  const entry = entryFor('task.update', { taskId: 'T-1', patch: { status: 'done' } })
  assert.doesNotThrow(() => sink.append(entry))
  assert.deepEqual(appended, [entry])
  assert.deepEqual(considered, [entry])
})
