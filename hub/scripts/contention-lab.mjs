#!/usr/bin/env node
// contention-lab.mjs — measure what file-level leases actually cost.
//
// Spec Part VIII, open problem 3: "File-level leases refuse some work that would have
// been safe. Instrumenting that rate is the first post-v2 measurement, because it
// decides whether granularity is the next priority." denials.ts records every Tier-1
// denial with both intents and the slow-path adjudicator's verdict; scripts/denial-
// report.mjs reads those back out of a WAL. What was missing was a way to GENERATE
// contention on purpose, at a known shape, so the rate means something.
//
// This is that generator. It boots a REAL hub against a scratch bare repo, registers N
// simulated sessions, and drives them through the real /v1/hooks/pre-tool-use surface
// with a configurable edit distribution. Nothing about the thing being measured is
// mocked: real fastpath.ts decisions, real leases, real 10-minute TTLs, real slow-path
// adjudication when a model key is present, real WAL.
//
//   node scripts/contention-lab.mjs --mode hot   --sessions 6 --duration 90
//   node scripts/contention-lab.mjs --mode wide  --sessions 6 --duration 90
//   node scripts/contention-lab.mjs --mode mixed --sessions 6 --duration 90 --model
//
// Modes (the edit distribution, i.e. how much the sessions' file sets overlap):
//   hot    dense coupling — most edits land in a handful of shared files. The
//          pathological case, a worst case BY CONSTRUCTION.
//   wide   a large tree, sessions separated by area, ~3% cross-area edits. The good case.
//   mixed  a quarter of edits in shared files, the rest area-local. The plausible case.
//
// What it reports per run: gated edits, denials, defers, denial rate, top contended
// paths, mean time-to-reacquire after a denial, and — only when a model provider is
// configured — the adjudicated co_located share, which IS the estimated false-denial
// rate. With no key the run still produces everything else and says the split is
// unavailable rather than guessing it.
//
// Deliberate limits, stated rather than implied:
//   * Simulated intents are drawn from a fixed corpus. They are plausible, not real:
//     a real agent's file choices come from reading the code, not from a distribution.
//   * The lab drives leases, not git. Sessions release scope with hub_release_scope
//     {taskDone: false} — a real agent call, no merge — so no sync, build gate or
//     micro-commit runs. The measurement is about the lease registry.
//   * Lease TTL is 10 minutes and is not configurable, so in a short run turnover comes
//     from explicit releases, never from expiry. That matches cooperative agents; it
//     does not model an abandoned session.
//   * A denied agent here re-plans by policy (deprioritise the path, keep working,
//     retry after a backoff). Time-to-reacquire is therefore quantised by that backoff.
//
// `--help` prints every flag. The measurement this produced is docs/DENIALS.md.

import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const HUB = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

// ---------------------------------------------------------------- arguments

const MODES = {
  // hotShare: probability an edit targets the shared/hot set rather than the
  // session's own area. hotFiles: how many files are in that shared set.
  hot: { hotShare: 0.7, hotFiles: 4, files: 60 },
  mixed: { hotShare: 0.25, hotFiles: 6, files: 120 },
  wide: { hotShare: 0.03, hotFiles: 6, files: 240 },
}

/** A flag mistake is a message plus the usage text, never a stack trace. */
function usageError(message) {
  const err = new Error(message)
  err.usage = true
  return err
}

function parseArgs(argv) {
  const args = {
    mode: 'mixed',
    sessions: 6,
    duration: 90,
    files: null,
    think: 200,
    batch: 16,
    plan: 4,
    backoff: 2000,
    seed: 1,
    port: 0,
    dir: null,
    model: false,
    envFile: null,
    joinKey: null,
    intents: 'distinct',
    keep: false,
    json: null,
    drainTimeout: 180,
    quiet: false,
  }
  const numeric = new Set(['sessions', 'duration', 'files', 'think', 'batch', 'plan', 'backoff', 'seed', 'port', 'drainTimeout'])
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') return { help: true }
    if (!arg.startsWith('--')) continue
    const name = arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
    if (name === 'model' || name === 'keep' || name === 'quiet') {
      args[name] = true
      continue
    }
    const value = argv[i + 1]
    i += 1
    if (value === undefined) throw usageError(`${arg} takes a value`)
    if (numeric.has(name)) {
      const n = Number(value)
      if (!Number.isFinite(n)) throw usageError(`${arg} takes a number, got ${value}`)
      args[name] = n
    } else if (name in args) args[name] = value
    else throw usageError(`unknown flag ${arg}`)
  }
  if (!(args.mode in MODES)) throw usageError(`--mode is one of ${Object.keys(MODES).join(', ')}`)
  if (args.intents !== 'distinct' && args.intents !== 'duplicate') throw usageError('--intents is distinct or duplicate')
  if (args.sessions < 2) throw usageError('--sessions is at least 2 (contention needs two parties)')
  return args
}

const USAGE = `contention-lab.mjs — generate contention against a real hub and measure the denial rate.

  node scripts/contention-lab.mjs [--mode hot|wide|mixed] [--sessions 6] [--duration 90]

  --mode <name>        edit distribution: hot (dense coupling) | mixed | wide (separated)
  --sessions <n>       simulated sessions, one clone each (default 6)
  --duration <s>       seconds of edit traffic (default 90)
  --files <n>          fixture tree size (default: per mode — hot 60, mixed 120, wide 240)
  --think <ms>         mean pause between a session's edits (default 200)
  --batch <n>          edits per work batch before a session releases its lease (default 16)
  --plan <n>           distinct files in a session's batch plan (default 4)
  --backoff <ms>       how long a denied path is deprioritised before a retry (default 2000)
  --intents <kind>     distinct (default: each session works its own area's corpus) or
                       duplicate (every session is asked for the same change — the
                       control that shows whether adjudication can say 'incompatible')
  --seed <n>           PRNG seed; the same seed replays the same workload (default 1)
  --port <n>           hub port (default: an ephemeral free port)
  --dir <path>         scratch dir (default: a fresh mkdtemp)
  --model              let the hub load an env file, so slow-path adjudication runs
  --env-file <path>    which env file --model loads (default <hub>/.env)
  --join-key <key>     enrol the lab's clones before driving hooks (docs/AUTH.md); with
                       no flag the lab asks the hub for one and proceeds without if the
                       hub has no enrolment surface
  --drain-timeout <s>  how long to wait for adjudication verdicts after the run (default 180)
  --json <file>        write the full report as JSON
  --keep               keep the scratch dir and print its path
  --quiet              suppress the per-phase progress lines`

// ------------------------------------------------------------------ helpers

/** Seeded PRNG: the same --seed replays the same workload against the same tree. */
function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sh = (cwd, cmd, cmdArgs) =>
  execFileSync(cmd, cmdArgs, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

function pick(rng, list) {
  return list[Math.floor(rng() * list.length) % list.length]
}

function quantiles(values) {
  if (values.length === 0) return { mean: null, p50: null, p95: null, max: null }
  const sorted = [...values].sort((a, b) => a - b)
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]
  return {
    mean: values.reduce((n, v) => n + v, 0) / values.length,
    p50: at(0.5),
    p95: at(0.95),
    max: sorted[sorted.length - 1],
  }
}

// ------------------------------------------------------------- fixture tree
//
// A real tree, because the fast path reads it: freeSiblings() walks the repo tree to
// name unleased neighbours in a denial reason, and the contract parser derives the
// definer/consumer graph that turns some collisions into DEFERS instead of denials.

const AREAS = ['backend', 'frontend', 'infra', 'tests']
const AREA_SHARE = { backend: 0.35, frontend: 0.35, infra: 0.15, tests: 0.15 }

const BACKEND_NAMES = ['cart', 'checkout', 'pricing', 'inventory', 'orders', 'payments', 'shipping', 'tax', 'coupons', 'refunds', 'catalog', 'search', 'accounts', 'sessions', 'webhooks', 'audit', 'invoices', 'reports', 'notifications', 'fulfilment']
const FRONTEND_NAMES = ['CartWidget', 'CheckoutForm', 'PriceTag', 'ItemList', 'OrderSummary', 'PaymentPanel', 'ShippingPicker', 'CouponField', 'SearchBar', 'AccountMenu', 'Toast', 'Modal', 'EmptyState', 'Breadcrumbs', 'Pagination', 'Filters', 'Skeleton', 'Banner', 'Stepper', 'Receipt']
const INFRA_NAMES = ['deploy', 'ci', 'staging', 'production', 'network', 'dns', 'secrets', 'monitoring', 'backups', 'runners', 'images', 'cache', 'queues', 'storage', 'alerts']

/** The files every area's work tends to pass through. Index 0..n is the "hot set". */
const SHARED_FILES = [
  'src/api/types.ts',
  'src/api/routes.ts',
  'src/config.ts',
  'src/api/cart.ts',
  'src/ui/CartWidget.tsx',
  'test/cart.test.ts',
  'package.json',
]

function buildTree(fileCount, rng) {
  const files = {}
  const areaFiles = { backend: [], frontend: [], infra: [], tests: [] }

  // --- shared spine: type exports consumed by the UI and by other api modules, an
  // express route table, and an env-var reader. All three are contract definers.
  files['src/api/types.ts'] = [
    'export type CartItem = { id: string; qty: number; price: number }',
    'export type Order = { id: string; items: CartItem[]; total: number }',
    'export type Customer = { id: string; email: string }',
    '',
  ].join('\n')
  files['src/config.ts'] = [
    'export const config = {',
    '  region: process.env.APP_REGION ?? "us-east-1",',
    '  currency: process.env.APP_CURRENCY ?? "USD",',
    '}',
    '',
  ].join('\n')
  files['package.json'] = JSON.stringify({ name: 'contention-fixture', version: '1.0.0', private: true }, null, 2) + '\n'
  files['README.md'] = '# contention fixture\n\nGenerated by hub/scripts/contention-lab.mjs.\n'

  const perArea = {}
  const budget = Math.max(24, fileCount) - Object.keys(files).length
  for (const area of AREAS) perArea[area] = Math.max(2, Math.round(budget * AREA_SHARE[area]))

  const backend = []
  for (let i = 0; i < perArea.backend; i += 1) {
    const name = BACKEND_NAMES[i % BACKEND_NAMES.length] + (i >= BACKEND_NAMES.length ? String(Math.floor(i / BACKEND_NAMES.length)) : '')
    const rel = `src/api/${name}.ts`
    backend.push(rel)
    files[rel] = [
      "import type { CartItem, Order } from './types.ts'",
      "import { config } from '../config.ts'",
      '',
      `export function ${name.replace(/[^a-z0-9]/gi, '')}Total(items: CartItem[]): number {`,
      '  return items.reduce((n, i) => n + i.price * i.qty, 0)',
      '}',
      '',
      `export function ${name.replace(/[^a-z0-9]/gi, '')}Label(order: Order): string {`,
      '  return `${order.id} (${config.currency})`',
      '}',
      '',
    ].join('\n')
  }

  const frontend = []
  for (let i = 0; i < perArea.frontend; i += 1) {
    const name = FRONTEND_NAMES[i % FRONTEND_NAMES.length] + (i >= FRONTEND_NAMES.length ? String(Math.floor(i / FRONTEND_NAMES.length)) : '')
    const rel = `src/ui/${name}.tsx`
    frontend.push(rel)
    files[rel] = [
      "import type { CartItem } from '../api/types.ts'",
      '',
      `export type ${name}Props = { items: CartItem[]; busy?: boolean }`,
      '',
      `export function ${name}(props: ${name}Props) {`,
      '  return props.items.length',
      '}',
      '',
    ].join('\n')
  }

  const infra = []
  for (let i = 0; i < perArea.infra; i += 1) {
    const name = INFRA_NAMES[i % INFRA_NAMES.length] + (i >= INFRA_NAMES.length ? String(Math.floor(i / INFRA_NAMES.length)) : '')
    const rel = `infra/${name}.yml`
    infra.push(rel)
    files[rel] = [`name: ${name}`, 'runs-on: ubuntu-latest', 'steps:', '  - uses: actions/checkout@v4', ''].join('\n')
  }

  const tests = []
  for (let i = 0; i < perArea.tests; i += 1) {
    const target = backend[i % Math.max(1, backend.length)] ?? 'src/api/types.ts'
    const stem = path.basename(target, '.ts')
    const rel = `test/${stem}.test.ts`
    if (files[rel]) continue
    tests.push(rel)
    files[rel] = [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      `import * as subject from '../${target}'`,
      '',
      `test('${stem}', () => {`,
      '  assert.ok(subject)',
      '})',
      '',
    ].join('\n')
  }

  // The route table imports every backend module, so it is both a definer
  // (http_route) and a consumer — exactly the shape a real API surface has.
  files['src/api/routes.ts'] = [
    "import type { CartItem } from './types.ts'",
    ...backend.slice(0, 6).map((rel) => `import './${path.basename(rel)}'`),
    '',
    'type Handler = (req: unknown, res: { json: (body: unknown) => void }) => void',
    'const routes = new Map<string, Handler>()',
    'const router = { get(route: string, handler: Handler): void { routes.set(route, handler) } }',
    '',
    "router.get('/api/cart', (_req, res) => { const items: CartItem[] = []; res.json(items) })",
    "router.get('/api/orders', (_req, res) => { res.json([]) })",
    '',
    'export { router, routes }',
    '',
  ].join('\n')

  areaFiles.backend = ['src/api/routes.ts', 'src/config.ts', ...backend]
  areaFiles.frontend = frontend
  areaFiles.infra = infra
  areaFiles.tests = tests

  const all = Object.keys(files)
  const shared = SHARED_FILES.filter((f) => all.includes(f))
  // Any leftover shared slots come from the largest area, so --files stays meaningful.
  while (shared.length < SHARED_FILES.length && backend.length > 0) shared.push(pick(rng, backend))
  return { files, areaFiles, shared }
}

// -------------------------------------------------------------- intent corpus
//
// One human's words per work batch. These reach the hub through the real
// /v1/hooks/user-prompt-submit endpoint and become the lease intent that the
// denial record stores and the adjudicator reads.

const INTENTS = {
  backend: [
    'add a variantId field to the cart API and thread it through checkout',
    'make the order total include tax and round to whole cents',
    'return a 409 from the cart endpoint when an item is out of stock',
    'pull the pricing helpers out of the cart module into their own file',
    'stop the orders endpoint from loading the full catalog on every call',
    'add an idempotency key to the payments path',
  ],
  frontend: [
    'show the variant name and unit price in the cart widget',
    'add a loading state to the checkout button',
    'make the item list keyboard navigable',
    'move the empty-cart copy into the shared strings module',
    'fix the price alignment in the order summary on narrow screens',
    'render a toast when a coupon is rejected',
  ],
  infra: [
    'pin the node version in the deploy workflow',
    'add a staging environment to the deploy config',
    'cut the CI cache key over to the lockfile hash',
    'give the release job its own runner label',
    'turn on retention limits for the build artifacts',
  ],
  tests: [
    'cover the out-of-stock path in the cart tests',
    'add a regression test for the tax rounding',
    'split the checkout tests into unit and integration files',
    'assert the 409 body shape in the cart endpoint tests',
    'add a fixture for an order with mixed currencies',
  ],
}

/**
 * The control corpus for `--intents duplicate`: every session is asked for the SAME
 * change. Adjudication should answer `incompatible` for these pairs, and a run where
 * it does not is a run whose co_located share measures the judge rather than the
 * leases. Reported in docs/DENIALS.md as exactly that check.
 */
const DUPLICATE_INTENT = 'add a variantId field to the cart API and thread it through checkout'

const HUMANS = ['maya', 'dev', 'ansh', 'sam', 'kai', 'rae', 'jo', 'ines', 'noor', 'pia']

// ------------------------------------------------------------------ hub boot

async function bootHub({ dir, bare, port, model, envFile, quiet }) {
  const dataDir = path.join(dir, 'hub-data')
  const logPath = path.join(dir, 'hub.log')
  const logFd = fs.openSync(logPath, 'a')
  const env = { ...process.env }
  if (model) {
    // The hub reads a gitignored env file; point at it explicitly so the lab does not
    // depend on the cwd it happens to be launched from, and so a lab run against a
    // pinned copy of the hub source can still reach the real key.
    env.SWITCHBOARD_ENV_FILE = envFile ?? path.join(HUB, '.env')
  } else {
    // Model-free by construction: no env file, and no inherited key can sneak in.
    env.SWITCHBOARD_ENV_FILE = path.join(dir, 'no-model.env')
    delete env.ANTHROPIC_API_KEY
    delete env.HQ_API_KEY
    delete env.NVIDIA_API_KEY
  }
  const child = spawn(
    path.join(HUB, 'node_modules/.bin/tsx'),
    [path.join(HUB, 'src/index.ts'), 'start', '--repo', bare, '--port', String(port), '--data-dir', dataDir],
    { cwd: HUB, env, stdio: ['ignore', logFd, logFd] },
  )

  let boardKey = null
  let provider = 'unknown'
  for (let i = 0; i < 120; i += 1) {
    await sleep(250)
    const log = fs.readFileSync(logPath, 'utf8')
    if (/^\[hub] fatal/m.test(log)) {
      child.kill('SIGKILL')
      throw new Error(`the hub failed to start:\n${log.slice(-1500)}`)
    }
    const key = /#k=([A-Za-z0-9_-]+)/.exec(log)
    const prov = /^\[hub] model: ([^\n]+)$/m.exec(log)
    if (prov) provider = prov[1].startsWith('none') ? 'none' : prov[1]
    if (key && prov) {
      boardKey = key[1]
      break
    }
  }
  if (!boardKey) {
    child.kill('SIGKILL')
    throw new Error(`the hub did not print a board key within 30s; see ${logPath}`)
  }
  if (!quiet) console.log(`  hub up on :${port} (model: ${provider})`)
  return {
    child,
    dataDir,
    logPath,
    provider,
    baseUrl: `http://127.0.0.1:${port}`,
    walPath: path.join(dataDir, 'wal.jsonl'),
    stop: () => {
      try {
        child.kill('SIGTERM')
      } catch {
        /* already gone */
      }
      try {
        fs.closeSync(logFd)
      } catch {
        /* already closed */
      }
    },
  }
}

/**
 * The hub's shared enrolment key (docs/AUTH.md), when the hub has one. A hub that
 * predates clone tokens answers the subcommand with its usage text and a non-zero
 * exit, which is the same "no enrolment surface" answer as an older binary — so the
 * lab keeps working on both sides of that change instead of assuming either.
 */
function resolveJoinKey(dataDir, explicit) {
  if (explicit) return explicit
  try {
    const out = execFileSync(
      path.join(HUB, 'node_modules/.bin/tsx'),
      [path.join(HUB, 'src/index.ts'), 'join-key', '--data-dir', dataDir],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000 },
    )
    const match = /\b([A-Za-z0-9_-]{16,})\b/.exec(out)
    return match ? match[1] : null
  } catch {
    return null
  }
}

/** A free ephemeral port, so parallel runs never collide. */
async function freePort() {
  const net = await import('node:net')
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

// ------------------------------------------------------------------ the wire

function makeClient(baseUrl) {
  /**
   * Every /v1/hooks/* POST. `token` is attached as a bearer when the clone holds
   * one: the hook surface is unauthenticated today (ARCHITECTURE §3b) and is being
   * closed behind clone tokens (docs/AUTH.md), so the lab sends the credential when
   * it has one and states the 401 plainly when it does not.
   */
  async function hookPost(pathName, body, token) {
    const res = await fetch(baseUrl + pathName, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    })
    if (res.status === 401) {
      throw new Error(
        `${pathName} answered 401: this hub enforces clone tokens. Enrol the lab's clones by passing --join-key <key> once docs/AUTH.md's enrolment surface is live.`,
      )
    }
    const text = await res.text()
    try {
      return { status: res.status, json: text ? JSON.parse(text) : {} }
    } catch {
      return { status: res.status, json: {} }
    }
  }
  async function jsonPost(pathName, body) {
    const res = await fetch(baseUrl + pathName, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: res.status, json: await res.json().catch(() => ({})) }
  }
  return { hookPost, jsonPost }
}

// ------------------------------------------------------------- the simulation

function makeSessions(count, rng, tree, dir, intentMode = 'distinct') {
  const out = []
  for (let i = 0; i < count; i += 1) {
    const human = HUMANS[i % HUMANS.length] + (i >= HUMANS.length ? String(Math.floor(i / HUMANS.length)) : '')
    const area = AREAS[i % AREAS.length]
    // The area pool excludes the shared set, so `hotShare` is exactly the share of
    // edits aimed at contended files rather than an approximation of it.
    const own = tree.areaFiles[area].filter((f) => !tree.shared.includes(f))
    const pool = own.length > 0 ? own : tree.areaFiles.backend.filter((f) => !tree.shared.includes(f))
    out.push({
      index: i,
      sessionId: crypto.randomUUID(),
      humanName: human,
      machine: `${human}-mbp`,
      cloneId: `clone-${human}-${i}`,
      token: crypto.randomBytes(16).toString('hex'),
      cwd: path.join(dir, 'clones', human),
      area,
      pool,
      intents: intentMode === 'duplicate' ? [DUPLICATE_INTENT] : INTENTS[area],
      intentIndex: i,
      taskId: null,
      // client-side tallies
      gated: 0,
      allowed: 0,
      blocked: 0,
      deferred: 0,
      batches: 0,
      releases: 0,
      claimFailures: [],
      mcp: null,
    })
  }
  return out
}

/**
 * One work batch's file plan: `plan` distinct paths drawn from the mode's
 * distribution, each with 1..4 edits queued against it — agents edit a file several
 * times in a row rather than round-robining one edit per file.
 */
function drawPlan(rng, session, tree, mode, planSize) {
  const hotSet = tree.shared.slice(0, mode.hotFiles)
  const chosen = []
  let guard = 0
  while (chosen.length < planSize && guard < planSize * 12) {
    guard += 1
    const fromHot = rng() < mode.hotShare
    const candidate = fromHot ? pick(rng, hotSet) : pick(rng, session.pool)
    if (!candidate || chosen.some((c) => c.path === candidate)) continue
    chosen.push({ path: candidate, remaining: 1 + Math.floor(rng() * 4), notBefore: 0 })
  }
  return chosen
}

async function runSession({ session, wire, rng, tree, mode, args, deadline, record }) {
  const think = () => sleep(Math.max(10, args.think * (0.5 + rng())))

  while (Date.now() < deadline) {
    // A new batch is new words from the human plus a fresh file plan.
    const intent = session.intents[session.intentIndex % session.intents.length]
    session.intentIndex += 1
    await wire.hookPost('/v1/hooks/user-prompt-submit', { session_id: session.sessionId, prompt: intent }, session.token)
    const plan = drawPlan(rng, session, tree, mode, args.plan)
    session.batches += 1

    let edits = 0
    while (edits < args.batch && Date.now() < deadline) {
      const now = Date.now()
      const item =
        plan.find((p) => p.remaining > 0 && p.notBefore <= now) ??
        plan.find((p) => p.remaining > 0) ??
        null
      if (!item) break
      if (item.notBefore > now) {
        // Everything left in the plan is under a post-denial backoff: the agent
        // waits rather than hammering the lease it was just refused.
        await sleep(Math.min(item.notBefore - now, 500))
        continue
      }

      const at = Date.now()
      const res = await wire.hookPost(
        '/v1/hooks/pre-tool-use',
        {
          session_id: session.sessionId,
          cwd: session.cwd,
          tool_name: 'Edit',
          tool_input: { file_path: path.join(session.cwd, item.path) },
        },
        session.token,
      )
      const finished = Date.now()
      // Non-2xx cannot block an edit (ARCHITECTURE §3b: fail-open is platform
      // behavior), so it is an ungated edit — counted separately, never as a decision.
      if (res.status !== 200) record.httpErrors.push(`${res.status} on pre-tool-use`)
      const decision = res.json?.hookSpecificOutput?.permissionDecision ?? 'allow'
      session.gated += 1
      edits += 1
      record.rtt.push(finished - at)

      if (decision === 'allow') {
        session.allowed += 1
        item.remaining -= 1
        record.allow.push({ sessionId: session.sessionId, path: item.path, at })
      } else {
        // Denied or deferred (both ship as a platform deny — ARCHITECTURE §3b). The
        // agent re-plans: this path goes to the back of the queue under a backoff and
        // the session keeps working on the rest of its plan.
        session.blocked += 1
        item.notBefore = finished + args.backoff
        const reason = res.json?.hookSpecificOutput?.permissionDecisionReason ?? ''
        // The two outcomes are distinguishable only by their §16 wording on this
        // surface; the WAL is authoritative and the two are cross-checked in the report.
        if (/queued behind that lease/.test(reason)) session.deferred += 1
        // Re-plan, which is what the denial reason exists to enable: it names unleased
        // siblings and open tasks. The agent picks up other work in its own area and
        // comes back to the refused path after the backoff, rather than idling on it.
        if (plan.length < args.plan * 2) {
          const alt = pick(rng, session.pool)
          if (alt && !plan.some((p) => p.path === alt)) plan.push({ path: alt, remaining: 1 + Math.floor(rng() * 3), notBefore: 0 })
        }
      }
      await think()
    }

    // Batch over: release the scope so the paths cycle. taskDone:false is the
    // no-git release — the sync engine, build gate and micro-commits are out of
    // scope for a lease measurement.
    if (session.mcp) {
      try {
        await session.mcp.callTool({ name: 'hub_release_scope', arguments: { taskDone: false } })
        session.releases += 1
      } catch (err) {
        record.errors.push(`release (${session.humanName}): ${String(err).slice(0, 160)}`)
      }
    }
    await think()
  }
}

// --------------------------------------------------------------- WAL analysis

async function readWal(walPath, since) {
  const readline = await import('node:readline')
  const denials = new Map()
  const defers = []
  const leases = { created: 0, released: 0, expired: 0 }
  // Adjudication is cached by intent-pair hash (slowpath/adjudicate.ts), so N denials
  // between the same two workstreams cost ONE model judgment and then replay it. The
  // cache writes are therefore the count of independent judgments behind the verdicts.
  const judgments = new Map()
  if (!fs.existsSync(walPath)) return { denials: [], defers, leases, judgments: [], lines: 0 }
  const rl = readline.createInterface({ input: fs.createReadStream(walPath, 'utf8'), crlfDelay: Infinity })
  let lines = 0
  for await (const line of rl) {
    if (!line.trim()) continue
    lines += 1
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue // a torn final line after a kill is expected
    }
    if (entry.at < since) continue
    switch (entry.kind) {
      case 'denial.record': {
        const record = entry.payload?.record
        if (record?.id) denials.set(record.id, { ...record })
        break
      }
      case 'denial.verdict': {
        const existing = denials.get(entry.payload?.id)
        if (existing) {
          existing.adjudicationVerdict = entry.payload.verdict
          existing.adjudicatedAt = entry.payload.at
        }
        break
      }
      case 'lease.defer': {
        const edit = entry.payload?.edit
        if (edit) defers.push({ sessionId: edit.sessionId, path: edit.path, at: edit.at })
        break
      }
      case 'lease.create':
        leases.created += 1
        break
      case 'lease.status':
        if (entry.payload?.status === 'released') leases.released += 1
        if (entry.payload?.status === 'expired') leases.expired += 1
        break
      case 'cache.set': {
        if (entry.payload?.cache !== 'adjudication') break
        try {
          const value = JSON.parse(entry.payload.value)
          if (value?.verdict) judgments.set(entry.payload.key, value.verdict)
        } catch {
          /* an unparsable cache value judges nothing */
        }
        break
      }
      default:
        break
    }
  }
  return { denials: [...denials.values()], defers, leases, judgments: [...judgments.values()], lines }
}

/**
 * Time from a Tier-1 denial to the same session's next ALLOW on the same path.
 * Quantised by --backoff (that is when the agent tries again), so it reads as
 * "how long the path stayed unavailable, rounded up to the retry interval".
 */
function reacquireTimes(denials, allows) {
  const index = new Map()
  for (const a of allows) {
    const key = `${a.sessionId}|${a.path}`
    const list = index.get(key) ?? []
    list.push(a.at)
    index.set(key, list)
  }
  for (const list of index.values()) list.sort((x, y) => x - y)
  const deltas = []
  let unresolved = 0
  for (const d of denials) {
    const list = index.get(`${d.deniedSessionId}|${d.path}`) ?? []
    const hit = list.find((t) => t > d.at)
    if (hit === undefined) unresolved += 1
    else deltas.push(hit - d.at)
  }
  return { deltas, unresolved }
}

/**
 * A blocking EPISODE is one uninterrupted stretch of denials for a (session, path)
 * with no successful edit in between. Reporting episodes alongside raw denials keeps
 * the headline rate honest: a retry policy can inflate denial counts without any new
 * work having been refused.
 */
function collisionEpisodes(denials, allows) {
  const events = []
  for (const d of denials) events.push({ key: `${d.deniedSessionId}|${d.path}`, at: d.at, kind: 'deny' })
  for (const a of allows) events.push({ key: `${a.sessionId}|${a.path}`, at: a.at, kind: 'allow' })
  events.sort((x, y) => x.at - y.at)
  const open = new Set()
  let episodes = 0
  for (const e of events) {
    if (e.kind === 'allow') open.delete(e.key)
    else if (!open.has(e.key)) {
      open.add(e.key)
      episodes += 1
    }
  }
  return episodes
}

function tally(list, keyOf) {
  const map = new Map()
  for (const item of list) map.set(keyOf(item), (map.get(keyOf(item)) ?? 0) + 1)
  return map
}

// ------------------------------------------------------------------- the run

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(USAGE)
    return 0
  }
  const mode = { ...MODES[args.mode] }
  const fileCount = args.files ?? mode.files
  const rng = mulberry32(args.seed)
  const say = (line) => {
    if (!args.quiet) console.log(line)
  }

  const dir = args.dir ? path.resolve(args.dir) : fs.mkdtempSync(path.join(os.tmpdir(), 'swb-contention-'))
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  say(`contention-lab: mode=${args.mode} sessions=${args.sessions} duration=${args.duration}s files=${fileCount} seed=${args.seed}`)

  // --- fixture repo on a local bare origin (nothing here touches a real remote)
  const bare = path.join(dir, 'origin.git')
  fs.mkdirSync(bare)
  sh(dir, 'git', ['init', '-q', '--bare', '--initial-branch=main', bare])
  const seedDir = path.join(dir, 'seed')
  sh(dir, 'git', ['clone', '-q', bare, seedDir])
  sh(seedDir, 'git', ['config', 'user.email', 'lab@switchboard.local'])
  sh(seedDir, 'git', ['config', 'user.name', 'Contention Lab'])
  sh(seedDir, 'git', ['config', 'commit.gpgsign', 'false'])
  const tree = buildTree(fileCount, rng)
  for (const [rel, content] of Object.entries(tree.files)) {
    const abs = path.join(seedDir, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content)
  }
  sh(seedDir, 'git', ['add', '-A'])
  sh(seedDir, 'git', ['commit', '-qm', 'contention fixture'])
  sh(seedDir, 'git', ['push', '-q', 'origin', 'main'])
  say(`  fixture: ${Object.keys(tree.files).length} files, hot set = ${tree.shared.slice(0, mode.hotFiles).join(', ')}`)

  const port = args.port || (await freePort())
  const hub = await bootHub({ dir, bare, port, model: args.model, envFile: args.envFile, quiet: args.quiet })
  const wire = makeClient(hub.baseUrl)
  const joinKey = resolveJoinKey(hub.dataDir, args.joinKey)
  say(joinKey ? '  enrolment: the hub issued a join key; the lab enrols each clone' : '  enrolment: this hub has no enrolment surface; hooks are posted without a clone token')
  const runStartedAt = Date.now()

  const report = { errors: [] }
  let sessions = []
  try {
    // --- tasks: one per session in its area, plus the definer/consumer pair that
    // makes contract coupling (and therefore DEFERS) reachable at all.
    sessions = makeSessions(args.sessions, rng, tree, dir, args.intents)
    const taskSpecs = []
    for (const s of sessions) {
      const own = [pick(rng, s.pool), pick(rng, s.pool)].filter((p, i, a) => p && a.indexOf(p) === i)
      taskSpecs.push({
        title: `${s.intents[0].slice(0, 60)} (${s.area})`,
        area: s.area === 'tests' ? 'tests' : s.area,
        suggestedPaths: own,
      })
    }
    // The definer task suggests the shared type file; the consumer task suggests a UI
    // file that imports it. fastpath.tasksCoupled() reads exactly that relationship.
    const consumer = tree.areaFiles.frontend[0]
    taskSpecs[0] = { title: 'widen the shared cart types for variants', area: 'backend', suggestedPaths: ['src/api/types.ts'] }
    if (consumer) {
      taskSpecs[1] = { title: 'render the new variant fields in the cart UI', area: 'frontend', suggestedPaths: [consumer] }
    }
    const taskIds = []
    for (const spec of taskSpecs) {
      const res = await wire.jsonPost('/v1/tasks', spec)
      if (res.json?.taskId) taskIds.push(res.json.taskId)
      else report.errors.push(`task create refused: ${JSON.stringify(res.json).slice(0, 160)}`)
    }

    // --- register every session through the real SessionStart endpoint
    for (const s of sessions) {
      fs.mkdirSync(s.cwd, { recursive: true })
      if (joinKey) {
        // docs/AUTH.md: one clone, one token. The lab's clones enrol like any other,
        // and the token is both the bearer on every hook call and the clone identity
        // SessionStart binds the session's MCP key to.
        const enrolled = await wire.jsonPost('/v1/enroll', { joinKey, machine: s.machine, cloneHint: s.humanName })
        if (enrolled.status === 200 && enrolled.json?.cloneToken) {
          s.token = enrolled.json.cloneToken
          if (enrolled.json.cloneId) s.cloneId = enrolled.json.cloneId
        } else {
          report.errors.push(`enrolment for ${s.humanName} answered ${enrolled.status}: ${JSON.stringify(enrolled.json).slice(0, 120)}`)
        }
      }
      await wire.hookPost(
        '/v1/hooks/session-start',
        {
          sessionId: s.sessionId,
          cloneId: s.cloneId,
          machine: s.machine,
          at: Date.now(),
          humanName: s.humanName,
          cwd: s.cwd,
          workBranch: `switchboard/${s.sessionId.slice(0, 8)}`,
          baseSha: 'lab',
          agentKind: 'claude-code',
          machineToken: s.token,
        },
        s.token,
      )
      const client = new Client({ name: 'contention-lab', version: '1.0.0' })
      await client.connect(new StreamableHTTPClientTransport(new URL(`${hub.baseUrl}/v1/mcp?t=${s.token}`)))
      s.mcp = client
    }

    // --- claim tasks: the dependency/contract edges the defer path needs live on
    // tasks, so a session with no task can only ever be denied, never deferred.
    for (let i = 0; i < sessions.length; i += 1) {
      const s = sessions[i]
      for (const taskId of [taskIds[i], ...taskIds]) {
        if (!taskId) continue
        const res = await s.mcp.callTool({ name: 'hub_claim_task', arguments: { taskId } })
        if (res.structuredContent?.claimed) {
          s.taskId = taskId
          break
        }
        // An isError result carries no structuredContent — the tool's own text is the
        // only diagnosis there, so it is what gets reported.
        const detail = res.structuredContent?.detail ?? (res.content ?? []).map((c) => c.text ?? '').join(' ')
        s.claimFailures.push(`${taskId}: ${String(detail).slice(0, 120)}`)
      }
    }
    const claimed = sessions.filter((s) => s.taskId).length
    say(`  ${sessions.length} sessions registered, ${claimed} holding a task`)

    // --- drive
    const record = { allow: [], rtt: [], httpErrors: [], errors: report.errors }
    const deadline = Date.now() + args.duration * 1000
    say(`  driving edits for ${args.duration}s …`)
    await Promise.all(
      sessions.map((s) =>
        runSession({
          session: s,
          wire,
          rng: mulberry32(args.seed * 1000 + s.index),
          tree,
          mode,
          args,
          deadline,
          record,
        }),
      ),
    )

    // --- close the sessions the way a real agent does
    for (const s of sessions) {
      await wire.hookPost('/v1/hooks/session-end', { sessionId: s.sessionId, cloneId: s.cloneId, machine: s.machine, at: Date.now() }, s.token)
    }

    // --- let the slow path finish. Adjudication is what turns a denial record into
    // a verdict; with no provider it never lands one, so there is nothing to wait for.
    const denialCount = () => readWal(hub.walPath, runStartedAt).then((w) => w.denials)
    if (hub.provider !== 'none') {
      say(`  waiting for adjudication verdicts (up to ${args.drainTimeout}s) …`)
      const until = Date.now() + args.drainTimeout * 1000
      let lastJudged = -1
      let quietSince = Date.now()
      while (Date.now() < until) {
        await sleep(2000)
        const records = await denialCount()
        const judged = records.filter((r) => r.adjudicationVerdict !== undefined).length
        if (judged !== lastJudged) {
          lastJudged = judged
          quietSince = Date.now()
          if (!args.quiet) process.stdout.write(`\r  adjudicated ${judged}/${records.length}   `)
        }
        if (records.length > 0 && judged >= records.length) break
        // The queue is serial and a semantic sweep can sit in front of an adjudication
        // for a whole model timeout, so "quiet" has to be longer than one model call.
        if (Date.now() - quietSince > 60_000) break
      }
      if (!args.quiet) process.stdout.write('\n')
    } else {
      await sleep(1500)
    }

    // --- read the hub's own record of what happened
    const wal = await readWal(hub.walPath, runStartedAt)
    const health = await fetch(`${hub.baseUrl}/healthz`).then((r) => r.json()).catch(() => null)

    const gated = sessions.reduce((n, s) => n + s.gated, 0)
    const blockedClient = sessions.reduce((n, s) => n + s.blocked, 0)
    const deferredClient = sessions.reduce((n, s) => n + s.deferred, 0)
    const denials = wal.denials.length
    const defers = wal.defers.length
    const adjudicated = wal.denials.filter((r) => r.adjudicationVerdict !== undefined)
    const coLocated = adjudicated.filter((r) => r.adjudicationVerdict === 'co_located').length
    const incompatible = adjudicated.filter((r) => r.adjudicationVerdict === 'incompatible').length
    const { deltas, unresolved } = reacquireTimes(wal.denials, record.allow)
    const reacq = quantiles(deltas)
    const byPath = tally(wal.denials, (d) => d.path)
    const deferByPath = tally(wal.defers, (d) => d.path)
    const byPair = tally(wal.denials, (d) => `${d.deniedIntent || '(no intent)'} ⟂ ${d.holderIntent || '(no intent)'}`)
    const rank = (map, n = 10) =>
      [...map.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count || a.key.localeCompare(b.key)).slice(0, n)

    Object.assign(report, {
      run: {
        mode: args.mode,
        sessions: args.sessions,
        durationSec: args.duration,
        files: Object.keys(tree.files).length,
        hotSet: tree.shared.slice(0, mode.hotFiles),
        hotShare: mode.hotShare,
        seed: args.seed,
        thinkMs: args.think,
        batch: args.batch,
        planSize: args.plan,
        backoffMs: args.backoff,
        intents: args.intents,
        provider: hub.provider,
        startedAt: new Date(runStartedAt).toISOString(),
        walLines: wal.lines,
      },
      edits: {
        gated,
        allowed: sessions.reduce((n, s) => n + s.allowed, 0),
        blocked: blockedClient,
        denials,
        defers,
        denialRate: gated === 0 ? null : denials / gated,
        deferRate: gated === 0 ? null : defers / gated,
        blockedRate: gated === 0 ? null : blockedClient / gated,
        // The client sees one platform 'deny' for both outcomes and can only tell them
        // apart by the §16 wording; the WAL is authoritative. A gap between the two is
        // reported, never smoothed.
        clientDefers: deferredClient,
        clientDenials: blockedClient - deferredClient,
        accounting:
          denials + defers === blockedClient && defers === deferredClient
            ? 'consistent'
            : `client saw ${blockedClient - deferredClient} denies + ${deferredClient} defers; the WAL recorded ${denials} + ${defers}`,
      },
      collisions: {
        episodes: collisionEpisodes(wal.denials, record.allow),
        denialsPerEpisode: null,
      },
      reacquire: {
        measured: deltas.length,
        unresolvedAtRunEnd: unresolved,
        meanMs: reacq.mean,
        p50Ms: reacq.p50,
        p95Ms: reacq.p95,
        maxMs: reacq.max,
      },
      adjudication: {
        denials,
        adjudicated: adjudicated.length,
        coverage: denials === 0 ? null : adjudicated.length / denials,
        coLocated,
        incompatible,
        falseDenialRate: adjudicated.length === 0 ? null : coLocated / adjudicated.length,
        // The unweighted view: how many INDEPENDENT model judgments produced those
        // verdicts. A run whose denials all fall between the same two workstreams has
        // one judgment behind a hundred verdicts, and saying so is the difference
        // between a measurement and a big number.
        modelJudgments: {
          distinctIntentPairs: wal.judgments.length,
          coLocated: wal.judgments.filter((v) => v === 'co_located').length,
          incompatible: wal.judgments.filter((v) => v === 'incompatible').length,
        },
        note:
          hub.provider === 'none'
            ? 'No model provider was configured, so no denial was adjudicated and the false-denial split is unavailable. Every other number in this run stands on its own.'
            : `Adjudicated by ${hub.provider}; co_located over adjudicated is the estimated false-denial rate.`,
      },
      leases: wal.leases,
      topDeniedPaths: rank(byPath).map(({ key, count }) => ({ path: key, denials: count, defers: deferByPath.get(key) ?? 0 })),
      topDeferredPaths: rank(deferByPath, 5).map(({ key, count }) => ({ path: key, defers: count })),
      topIntentPairs: rank(byPair, 5),
      fastPath: health?.fastPath ?? null,
      hookRttMs: quantiles(record.rtt),
      ungatedByHttpError: record.httpErrors.length,
      perSession: sessions.map((s) => ({
        human: s.humanName,
        area: s.area,
        task: s.taskId,
        gated: s.gated,
        blocked: s.blocked,
        deferred: s.deferred,
        batches: s.batches,
        releases: s.releases,
        ...(s.claimFailures.length > 0 && !s.taskId ? { claimFailures: s.claimFailures.slice(0, 3) } : {}),
      })),
    })
    report.collisions.denialsPerEpisode = report.collisions.episodes === 0 ? null : denials / report.collisions.episodes

    printReport(report)
    if (args.json) {
      fs.writeFileSync(path.resolve(args.json), JSON.stringify(report, null, 2) + '\n')
      say(`  json → ${path.resolve(args.json)}`)
    }
  } finally {
    for (const s of sessions) {
      try {
        await s.mcp?.close()
      } catch {
        /* the transport is already gone */
      }
    }
    hub.stop()
    if (args.keep) console.log(`  scratch kept at ${dir} (hub log: ${hub.logPath})`)
    else fs.rmSync(dir, { recursive: true, force: true })
  }
  return 0
}

// ---------------------------------------------------------------- the report

function pct(value) {
  return value === null || value === undefined ? 'n/a' : `${(value * 100).toFixed(1)}%`
}
function ms(value) {
  return value === null || value === undefined ? 'n/a' : `${Math.round(value)}ms`
}

function printReport(r) {
  const out = []
  const line = '─'.repeat(72)
  out.push('', line)
  out.push(`  CONTENTION LAB — mode ${r.run.mode}, ${r.run.sessions} sessions, ${r.run.durationSec}s, ${r.run.files} files`)
  out.push(line)
  out.push(`  hot set (${pct(r.run.hotShare)} of edits): ${r.run.hotSet.join(', ')}`)
  out.push(`  model provider: ${r.run.provider}   seed: ${r.run.seed}`)
  out.push('')
  out.push(`  Gated edits:            ${r.edits.gated}`)
  out.push(`  Allowed:                ${r.edits.allowed}`)
  out.push(`  Denied (Tier 1):        ${r.edits.denials}   (${pct(r.edits.denialRate)} of gated edits)`)
  out.push(`  Deferred (coupled):     ${r.edits.defers}   (${pct(r.edits.deferRate)} of gated edits)`)
  out.push(`  Accounting:             ${r.edits.accounting}`)
  out.push('')
  out.push(`  Blocking episodes:      ${r.collisions.episodes}   (${r.collisions.denialsPerEpisode === null ? 'n/a' : r.collisions.denialsPerEpisode.toFixed(2)} denials each)`)
  out.push(`  Time to reacquire:      mean ${ms(r.reacquire.meanMs)} · p50 ${ms(r.reacquire.p50Ms)} · p95 ${ms(r.reacquire.p95Ms)} · max ${ms(r.reacquire.maxMs)}`)
  out.push(`                          ${r.reacquire.measured} measured, ${r.reacquire.unresolvedAtRunEnd} never reacquired before the run ended`)
  out.push('')
  out.push(`  Adjudicated:            ${r.adjudication.adjudicated}/${r.adjudication.denials} (coverage ${pct(r.adjudication.coverage)})`)
  out.push(`    co_located:           ${r.adjudication.coLocated}`)
  out.push(`    incompatible:         ${r.adjudication.incompatible}`)
  out.push(
    `    behind them:          ${r.adjudication.modelJudgments.distinctIntentPairs} independent model judgments (${r.adjudication.modelJudgments.coLocated} co_located, ${r.adjudication.modelJudgments.incompatible} incompatible)`,
  )
  out.push(`  FALSE-DENIAL RATE:      ${pct(r.adjudication.falseDenialRate)} of adjudicated denials`)
  out.push(`  ${r.adjudication.note}`)
  out.push('')
  out.push('  Top denied paths:')
  if (r.topDeniedPaths.length === 0) out.push('    (none)')
  for (const p of r.topDeniedPaths) out.push(`    ${String(p.denials).padStart(5)} denials  ${String(p.defers).padStart(4)} defers  ${p.path}`)
  if (r.topDeferredPaths.length > 0) {
    out.push('')
    out.push('  Top deferred paths:')
    for (const p of r.topDeferredPaths) out.push(`    ${String(p.defers).padStart(5)} defers   ${p.path}`)
  }
  out.push('')
  out.push(`  Leases: ${r.leases.created} created, ${r.leases.released} released, ${r.leases.expired} expired by TTL`)
  if (r.fastPath) out.push(`  Hub fast path: p50 ${r.fastPath.p50.toFixed(2)}ms · p95 ${r.fastPath.p95.toFixed(2)}ms · max ${r.fastPath.max.toFixed(2)}ms over ${r.fastPath.total} decisions`)
  out.push(`  Hook round trip (client): mean ${ms(r.hookRttMs.mean)} · p95 ${ms(r.hookRttMs.p95)}`)
  if (r.ungatedByHttpError > 0) out.push(`  Ungated by a non-200 hook response: ${r.ungatedByHttpError} (fail-open, counted as edits, decided by nobody)`)
  out.push('')
  out.push('  Per session:')
  for (const s of r.perSession) {
    out.push(`    ${s.human.padEnd(6)} ${s.area.padEnd(9)} task ${String(s.task ?? '—').padEnd(5)} ${String(s.gated).padStart(5)} edits ${String(s.blocked - s.deferred).padStart(4)} denied ${String(s.deferred).padStart(3)} deferred ${String(s.batches).padStart(3)} batches ${String(s.releases).padStart(3)} releases`)
    if (s.claimFailures) for (const f of s.claimFailures) out.push(`             claim refused — ${f}`)
  }
  if (r.errors.length > 0) {
    out.push('')
    out.push('  Errors:')
    for (const e of r.errors.slice(0, 10)) out.push(`    ${e}`)
  }
  out.push(line, '')
  console.log(out.join('\n'))
}

// The analysis half is pure and importable, so a regression test can pin the metric
// definitions without booting a hub. Only a direct invocation runs the lab itself.
export { buildTree, collisionEpisodes, drawPlan, mulberry32, quantiles, reacquireTimes }

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      if (err?.usage) console.error(`contention-lab: ${err.message}\n\n${USAGE}`)
      else console.error(`contention-lab: ${err instanceof Error ? err.stack : String(err)}`)
      process.exit(1)
    },
  )
}
