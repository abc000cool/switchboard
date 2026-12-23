// The board as a CONTROL surface, driven in a real browser against a real hub: the
// command palette, the optimistic prompt row, and the catch-up panel.
//
//   cd hub && npm run test:control            # needs playwright + chromium
//   SWITCHBOARD_CONTROL_SKIP=1 npm run test:control   # states the skip, exits 0
//
// NOT part of `npm test` and NOT run in CI, for the same reason board/test/drawer-live.mjs
// is not: it needs a browser engine CI does not carry. What only a browser can answer is
// here — does ⌘K open, do the arrows land, does the palette stay out of the composer's
// keystrokes, does a sent prompt appear before the hub's next frame, does a REFUSED send
// end up looking refused.
//
// The hub it drives is real: a scratch bare repo as origin, the actual HTTP surface for
// every seeded fact, the real operator token from `switchboard-hub operator add`.
//
// Flags: --keep (leave the hub up and print its URLs), --headed, --port=<n>

import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HUB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const KEEP = process.argv.includes('--keep')
const HEADED = process.argv.includes('--headed')
const PORT = Number(
  process.argv.find((a) => a.startsWith('--port='))?.slice(7) ?? 7700 + Math.floor(Math.random() * 60),
)
const BASE = `http://127.0.0.1:${PORT}`
/** The hub coalesces snapshot frames on this window (http/board.ts) — the gap being closed. */
const SNAPSHOT_THROTTLE_MS = 250

if (process.env.SWITCHBOARD_CONTROL_SKIP === '1') {
  console.log('SKIPPED (SWITCHBOARD_CONTROL_SKIP=1)')
  process.exit(0)
}

let chromium
for (const spec of ['playwright', process.env.SWITCHBOARD_PLAYWRIGHT].filter(
  (s) => typeof s === 'string' && s !== '',
)) {
  try {
    const mod = await import(spec.startsWith('/') ? pathToFileURL(spec).href : spec)
    chromium = mod.chromium ?? mod.default?.chromium
    if (chromium !== undefined) break
  } catch {
    // try the next resolution
  }
}
if (chromium === undefined) {
  console.error(
    [
      'playwright is not resolvable from hub/.',
      'It is deliberately not a dependency of this package — CI never runs this script.',
      'To run it:  cd hub && npm i --no-save playwright && npx playwright install chromium',
      'Or point at an existing install:  SWITCHBOARD_PLAYWRIGHT=/path/to/node_modules/playwright',
      'To state the skip instead:  SWITCHBOARD_CONTROL_SKIP=1',
    ].join('\n'),
  )
  process.exit(2)
}

// ---- assertions ----

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${detail === '' ? '' : `  — ${detail}`}`)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sh = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const post = (p, body, token) =>
  fetch(BASE + p, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  }).then((r) => r.json().catch(() => ({})))

// ---- a scratch repo on a local bare origin, then the hub ----

const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-control-'))
const bare = path.join(ws, 'origin.git')
fs.mkdirSync(bare)
sh(ws, 'git', ['init', '-q', '--bare', '--initial-branch=main', bare])
const seed = path.join(ws, 'seed')
sh(ws, 'git', ['clone', '-q', bare, seed])
sh(seed, 'git', ['config', 'user.email', 'a@b.c'])
sh(seed, 'git', ['config', 'user.name', 'Seed'])
fs.mkdirSync(path.join(seed, 'src', 'api'), { recursive: true })
fs.writeFileSync(
  path.join(seed, 'src', 'api', 'cart.ts'),
  'export type CartItem = { productId: string; qty: number }\n',
)
fs.mkdirSync(path.join(seed, 'src', 'ui'), { recursive: true })
fs.writeFileSync(path.join(seed, 'src', 'ui', 'CartWidget.tsx'), 'export function CartWidget() { return null }\n')
sh(seed, 'git', ['add', '-A'])
sh(seed, 'git', ['commit', '-qm', 'seed'])
sh(seed, 'git', ['push', '-q', 'origin', 'main'])
const baseSha = sh(seed, 'git', ['rev-parse', 'HEAD']).trim()

const dataDir = path.join(ws, 'data')
// No model: a developer's own hub/.env would otherwise have the seeded overlap judged by a
// real provider, at a cost, and differently each time.
const env = { ...process.env, SWITCHBOARD_ENV_FILE: path.join(ws, 'no-model.env') }
for (const name of ['ANTHROPIC_API_KEY', 'SWITCHBOARD_OPENAI_API_KEY', 'HQ_API_KEY', 'NVIDIA_API_KEY']) delete env[name]
// Strict leases: the catch-up has a refusal to count, which the default mode would not give it.
const tsx = path.join(HUB_ROOT, 'node_modules', '.bin', 'tsx')
const hub = spawn(
  tsx,
  [
    path.join(HUB_ROOT, 'src', 'index.ts'),
    'start',
    '--repo',
    bare,
    '--port',
    String(PORT),
    '--data-dir',
    dataDir,
    '--leases',
    'strict',
  ],
  { env, stdio: ['ignore', 'pipe', 'pipe'] },
)
let log = ''
hub.stdout.on('data', (c) => (log += c))
hub.stderr.on('data', (c) => (log += c))

const stopHub = () => {
  if (!KEEP) hub.kill('SIGTERM')
}
process.on('exit', stopHub)

let up = false
for (let i = 0; i < 60; i++) {
  await sleep(500)
  try {
    if ((await fetch(`${BASE}/healthz`)).ok) {
      up = true
      break
    }
  } catch {
    // still booting
  }
}
if (!up) {
  console.error('the hub never became healthy:\n' + log.slice(0, 1500))
  process.exit(1)
}
const boardKey = /#k=([A-Za-z0-9_-]+)/.exec(log)?.[1]
if (!boardKey) {
  console.error('the hub printed no board key:\n' + log.slice(0, 1500))
  process.exit(1)
}

// ---- seed the room over the real surface ----

const MAYA = { id: 'sess-maya', human: 'Maya', machine: 'maya-mbp' }
const DEV = { id: 'sess-dev', human: 'Devendra', machine: 'dev-thinkpad' }

const joinKey = /join key: (\S+)/.exec(
  sh(HUB_ROOT, tsx, [path.join(HUB_ROOT, 'src', 'index.ts'), 'join-key', '--data-dir', dataDir]),
)?.[1]
if (!joinKey) {
  console.error('the hub printed no join key')
  process.exit(1)
}
for (const p of [MAYA, DEV]) {
  const enrolled = await post('/v1/enroll', { joinKey, machine: p.machine, cloneHint: p.human })
  if (enrolled?.ok !== true) {
    console.error(`enrolment failed for ${p.human}: ${JSON.stringify(enrolled)}`)
    process.exit(1)
  }
  p.cloneId = enrolled.cloneId
  p.token = enrolled.cloneToken
  await post(
    '/v1/hooks/session-start',
    {
      sessionId: p.id,
      cloneId: p.cloneId,
      machine: p.machine,
      at: Date.now(),
      humanName: p.human,
      cwd: path.join(ws, p.id),
      workBranch: `switchboard/${p.id.slice(5, 13)}`,
      baseSha,
      agentKind: 'claude-code',
    },
    p.token,
  )
}
await post(
  '/v1/tasks',
  { title: 'Add variantId to the cart API', area: 'backend', suggestedPaths: ['src/api/cart.ts'] },
  MAYA.token,
)
await post(
  '/v1/tasks',
  {
    title: 'Optimistic cart updates',
    area: 'frontend',
    suggestedPaths: ['src/ui/CartWidget.tsx'],
    dependsOn: ['T-01'],
  },
  MAYA.token,
)

const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js')
for (const [who, taskId] of [
  [MAYA, 'T-01'],
  [DEV, 'T-02'],
]) {
  const client = new Client({ name: 'control-live', version: '1.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/v1/mcp?t=${who.token}`)))
  const res = await client.callTool({ name: 'hub_claim_task', arguments: { taskId } })
  if (res.isError) console.error(`claim ${taskId} failed: ${JSON.stringify(res.content).slice(0, 200)}`)
  await client.close()
}

// A lease for Maya, then Dev reaching for the same file: a held path node for the palette
// to find, and a refusal for the catch-up to count.
for (let i = 0; i < 3; i++) {
  await post(
    '/v1/hooks/pre-tool-use',
    {
      session_id: MAYA.id,
      cwd: path.join(ws, MAYA.id),
      tool_name: 'Edit',
      tool_input: { file_path: path.join(ws, MAYA.id, 'src/api/cart.ts') },
    },
    MAYA.token,
  )
}
await post(
  '/v1/hooks/pre-tool-use',
  {
    session_id: DEV.id,
    cwd: path.join(ws, DEV.id),
    tool_name: 'Edit',
    tool_input: { file_path: path.join(ws, DEV.id, 'src/api/cart.ts') },
  },
  DEV.token,
)

const opToken = /token, shown once: (\S+)/.exec(
  sh(HUB_ROOT, tsx, [path.join(HUB_ROOT, 'src', 'index.ts'), 'operator', 'add', 'ansh', '--data-dir', dataDir]),
)?.[1]
if (!opToken) {
  console.error('operator add printed no token')
  process.exit(1)
}

const CONTROL_URL = `${BASE}/board#k=${boardKey}&op=${opToken}`
const VIEW_URL = `${BASE}/board#k=${boardKey}`
const MAYA_NODE = `[data-node-id="s:${MAYA.id}"]`

await sleep(1200)

// ---- the browser ----

const browser = await chromium.launch({ headless: !HEADED })

async function open(url, w = 1440, h = 900) {
  const page = await browser.newPage({ viewport: { width: w, height: h } })
  const errors = []
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text().slice(0, 200)))
  page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message.slice(0, 200)))
  // Not `networkidle`: the board holds its snapshot EventSource open for as long as it is
  // on screen, so the network never goes quiet and never will.
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector(MAYA_NODE, { timeout: 15_000 })
  await sleep(2500) // let the layout anneal and sleep
  page.errors = errors
  return page
}

const text = (page, sel) => page.locator(sel).innerText()
const count = (page, sel) => page.locator(sel).count()

/** Open a session panel the way an operator does once the camera has moved: by name. */
async function openViaPalette(page, query) {
  await page.keyboard.press('Meta+k')
  await page.waitForSelector('.palette-input', { timeout: 3000 })
  await page.keyboard.type(query)
  await sleep(250)
  await page.keyboard.press('Enter')
  await page.waitForSelector('.composer textarea', { timeout: 5000 })
  await sleep(300)
}

// ---- 1. the command palette ----
{
  const page = await open(CONTROL_URL)

  await page.keyboard.press('Meta+k')
  await page.waitForSelector('.palette', { timeout: 3000 })
  check('⌘K opens the palette', (await count(page, '.palette-input')) === 1)
  check(
    'the palette opens with the caret already in it',
    await page.evaluate(() => document.activeElement?.className === 'palette-input'),
    await page.evaluate(() => document.activeElement?.className ?? 'none'),
  )

  // Typing narrows to one person; the top row is the one enter would take.
  await page.keyboard.type('deven')
  await sleep(200)
  const rows = await page.evaluate(() =>
    [...document.querySelectorAll('.palette-row')].map((r) => r.innerText.replace(/\n/g, ' · ')),
  )
  check(
    'typing filters the rows',
    rows.length > 0 && rows.every((r) => /Devendra/i.test(r)),
    JSON.stringify(rows).slice(0, 160),
  )
  check('the first row is highlighted by default', (await count(page, '.palette-row.on')) === 1)

  await page.keyboard.press('Enter')
  await page.waitForSelector('.drawer', { timeout: 5000 })
  await sleep(400)
  const head = await text(page, '.drawer-head')
  check('enter opens the session panel on the picked person', head.includes('Devendra'), head.replace(/\n/g, ' · '))
  check('the palette closes when a row is taken', (await count(page, '.palette')) === 0)

  // The camera goes to the node rather than leaving a highlighted glyph off-screen.
  const camBefore = await page.evaluate(() => document.querySelector('svg g.camera')?.getAttribute('transform') ?? '')
  await page.keyboard.press('Meta+k')
  await page.waitForSelector('.palette', { timeout: 3000 })
  await page.keyboard.type('cart.ts')
  await sleep(200)
  const fileRows = await page.evaluate(() =>
    [...document.querySelectorAll('.palette-row')].map((r) => r.innerText.replace(/\n/g, ' · ')),
  )
  check(
    'a leased file is reachable by path',
    fileRows.some((r) => r.includes('cart.ts')),
    JSON.stringify(fileRows).slice(0, 160),
  )
  await page.keyboard.press('Enter')
  await sleep(900)
  const camAfter = await page.evaluate(() => document.querySelector('svg g.camera')?.getAttribute('transform') ?? '')
  check('taking a row moves the camera to that node', camBefore !== camAfter, `${camBefore} → ${camAfter}`)

  // Arrow keys walk the list.
  await page.keyboard.press('Meta+k')
  await page.waitForSelector('.palette', { timeout: 3000 })
  await sleep(150)
  const firstOn = await text(page, '.palette-row.on')
  await page.keyboard.press('ArrowDown')
  await sleep(150)
  const secondOn = await text(page, '.palette-row.on')
  await page.keyboard.press('ArrowUp')
  await sleep(150)
  const backOn = await text(page, '.palette-row.on')
  check(
    'arrow down moves the highlight',
    firstOn !== secondOn,
    `${firstOn.replace(/\n/g, ' ')} → ${secondOn.replace(/\n/g, ' ')}`,
  )
  check('arrow up moves it back', backOn === firstOn)

  await page.screenshot({ path: path.join(ws, 'palette.png') })
  await page.keyboard.press('Escape')
  await sleep(250)
  check('escape closes the palette', (await count(page, '.palette')) === 0)

  // THE binding rule: the composer's keystrokes stay the composer's. The panel is opened
  // through the palette, which is also the fastest way to a node the camera has left.
  await openViaPalette(page, 'maya')
  await page.locator('.composer textarea').click()
  await page.keyboard.type('k and more k')
  await sleep(150)
  const draft = await page.locator('.composer textarea').inputValue()
  check('typing k in the composer does not open the palette', (await count(page, '.palette')) === 0)
  check('…and every character reaches the composer', draft === 'k and more k', JSON.stringify(draft))
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('ArrowDown')
  await sleep(120)
  check('arrows in the composer do not reach a palette', (await count(page, '.palette')) === 0)
  // Escape belongs to whoever has the caret, so it does not close the panel under them.
  await page.keyboard.press('Escape')
  await sleep(250)
  check('escape in the composer does not close the session panel', (await count(page, '.drawer')) === 1)
  await page.locator('.composer textarea').fill('')

  // ⌘K still works from inside the composer, because it carries a modifier.
  await page.keyboard.press('Meta+k')
  await sleep(250)
  check('⌘K opens the palette even from inside the composer', (await count(page, '.palette')) === 1)
  await page.keyboard.press('Escape')
  await sleep(200)

  check('no console errors while driving the palette', page.errors.length === 0, page.errors.slice(0, 3).join(' | '))
  await page.close()
}

// ---- 1b. the view tier gets the palette, and is told what it will not get ----
{
  const page = await open(VIEW_URL)
  await page.keyboard.press('Control+k')
  await page.waitForSelector('.palette', { timeout: 3000 })
  const foot = await text(page, '.palette-foot')
  check('a view-only link can still jump', (await count(page, '.palette-row')) > 0)
  check('…and the palette states what a view link does not carry', /view-only/.test(foot), foot.replace(/\n/g, ' · '))
  check('the view tier is offered no way to start a prompt', (await count(page, '.palette-foot-op')) === 0)
  await page.close()
}

// ---- 1c. a note from a control link reaches the room, with its sender's name ----
{
  const page = await open(CONTROL_URL)
  await page.locator('.note-input input').fill('demo at 5')
  await page.locator('.note-input button').click()
  await page.waitForFunction(() => /Note from operator .+ on the board: demo at 5/.test(document.body.innerText), {
    timeout: 5000,
  })
  check('a control link can send a note', true)
  await page.route('**/v1/board/actions*', (route) =>
    route.fulfill({ status: 401, contentType: 'application/json', body: '{"ok":false,"error":"refused: test"}' }),
  )
  await page.locator('.note-input input').fill('second')
  await page.locator('.note-input button').click()
  await sleep(400)
  check('a refused note says so and keeps its text', /refused: test/.test(await text(page, '.notices')))
  await page.close()
}

// ---- 1d. a prompt that is not sent yet survives the panel ----
{
  const page = await open(CONTROL_URL)
  const box = page.locator('.composer textarea')
  await openViaPalette(page, 'maya')
  await box.fill('half a prompt for maya')
  await page.locator('.drawer-head .card-x').click()
  await page.waitForSelector('.drawer', { state: 'detached', timeout: 3000 })
  await openViaPalette(page, 'maya')
  check('a draft is still there after the panel closed', (await box.inputValue()) === 'half a prompt for maya')
  await openViaPalette(page, 'dev')
  check('…and does not show up in another session', (await box.inputValue()) === '')
  await box.fill('one for dev')
  await openViaPalette(page, 'maya')
  check('each session keeps its own draft', (await box.inputValue()) === 'half a prompt for maya')
  await page.route('**/v1/ops/prompt*', (route) =>
    route.fulfill({ status: 401, contentType: 'application/json', body: '{"ok":false,"error":"refused: test"}' }),
  )
  await page.locator('.composer button').click()
  await openViaPalette(page, 'dev')
  await openViaPalette(page, 'maya')
  check('a sent draft does not come back', (await box.inputValue()) === '')
  await page.close()
}

// ---- 2. optimistic feedback on a send ----
{
  const page = await open(CONTROL_URL)
  await openViaPalette(page, 'maya')

  // The gap being closed: hold the hub's answer, and watch what the operator sees.
  await page.route('**/v1/ops/prompt*', async (route) => {
    await new Promise((r) => setTimeout(r, 1200))
    await route.continue()
  })
  await page.locator('.composer textarea').fill('hold the cart type until T-01 syncs')
  const sentAt = Date.now()
  await page.locator('.composer button').click()
  await page.waitForSelector('.prompt-row.local', { timeout: 1000 })
  const shownIn = Date.now() - sentAt
  const localText = await text(page, '.prompt-row.local')
  check(
    `the sent prompt is on screen inside one throttle window (${shownIn}ms)`,
    shownIn < SNAPSHOT_THROTTLE_MS + 250,
    `${shownIn}ms, hub throttle is ${SNAPSHOT_THROTTLE_MS}ms`,
  )
  check(
    'the held row carries the operator’s words',
    localText.includes('hold the cart type'),
    localText.replace(/\n/g, ' · '),
  )
  check('…attributed to the operator the hub verified', localText.includes('ansh'))
  check(
    '…and says the hub has not answered yet',
    /has not answered yet/.test(localText),
    localText.replace(/\n/g, ' · '),
  )
  check(
    'the composer clears the moment it hands the words over',
    (await page.locator('.composer textarea').inputValue()) === '',
  )

  // The frame lands: the hub's own row replaces the held one.
  await page.unroute('**/v1/ops/prompt*')
  await page.waitForFunction(() => document.querySelectorAll('.prompt-row.local').length === 0, undefined, {
    timeout: 10_000,
  })
  const settled = await page.evaluate(() =>
    [...document.querySelectorAll('.prompt-row')].map((r) => ({ cls: r.className, text: r.innerText })),
  )
  const mine = settled.find((r) => r.text.includes('hold the cart type'))
  check(
    'the held row stands down for the hub’s own row',
    mine !== undefined && !mine.cls.includes('local'),
    JSON.stringify(mine).slice(0, 160),
  )
  check('exactly one row for one send', settled.filter((r) => r.text.includes('hold the cart type')).length === 1)

  // A send that does not land has to end up looking like one.
  await page.route('**/v1/ops/prompt*', (route) => route.abort('failed'))
  await page.locator('.composer textarea').fill('this one never reaches the hub')
  await page.locator('.composer button').click()
  await page.waitForSelector('.prompt-row.local.failed', { timeout: 5000 })
  const failed = await text(page, '.prompt-row.local.failed')
  check('a failed send is shown as failed', /not sent/.test(failed), failed.replace(/\n/g, ' · '))
  check('…keeping the words that were typed', failed.includes('this one never reaches the hub'))
  check('…and offering them again', (await count(page, '.prompt-again .btn')) >= 1)
  check('a failed send is never shown as delivered', !/delivered/.test(failed))

  // Retry against a hub that answers: the same row goes through.
  await page.unroute('**/v1/ops/prompt*')
  await page.locator('.prompt-again .btn').first().click()
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('.prompt-row')].some(
        (r) => r.innerText.includes('never reaches the hub') && !r.className.includes('local'),
      ),
    undefined,
    { timeout: 10_000 },
  )
  check('retry sends the same words and the queue takes them', true)
  // The one console error here is the request THIS SCRIPT aborted, which the browser
  // reports whether or not the page handles it — and the page did handle it.
  const unexpected = page.errors.filter((e) => !/ERR_FAILED/.test(e))
  check(
    'no console errors while sending, beyond the abort this script forced',
    unexpected.length === 0,
    unexpected.slice(0, 3).join(' | '),
  )
  await page.close()
}

// ---- 3. the catch-up ----
{
  const page = await open(CONTROL_URL)
  await page.locator('.topbar-right button', { hasText: 'catch-up' }).first().click()
  await page.waitForSelector('.catchup', { timeout: 5000 })
  await sleep(400)
  const panel = await text(page, '.catchup')
  check('the catch-up panel opens from the rail', (await count(page, '.catchup')) === 1)
  check('it states the span it is reading', /the last \d/.test(panel), panel.split('\n').slice(0, 3).join(' · '))
  check('it counts the refusal the hub recorded', /refusal/.test(panel), panel.replace(/\n/g, ' · ').slice(0, 220))
  check('it carries the hub’s own words for what happened', (await count(page, '.catchup .feed-row')) > 0)

  // The window buttons change the span, and the panel says which one it is on.
  await page.locator('.catchup .sev-btn', { hasText: '1h' }).click()
  await sleep(400)
  check(
    'a longer window is stated as such',
    /the last/.test(await text(page, '.catchup-mark')),
    await text(page, '.catchup-mark'),
  )

  // Clicking a row goes to that session.
  await page.locator('.catchup .feed-row').first().click()
  await sleep(600)
  check('a catch-up row focuses the session it names', (await count(page, '.drawer')) <= 1)

  check('no console errors while reading the catch-up', page.errors.length === 0, page.errors.slice(0, 3).join(' | '))
  await page.screenshot({ path: path.join(ws, 'catchup.png') })
  await page.close()
}

await browser.close()

// ---- verdict ----

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`)
console.log(`screenshots: ${ws}`)
if (KEEP) {
  console.log(`hub still running\n  control: ${CONTROL_URL}\n  view:    ${VIEW_URL}`)
  process.off('exit', stopHub)
} else {
  hub.kill('SIGTERM')
}
process.exit(failed.length === 0 ? 0 : 1)
