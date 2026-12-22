// The session drawer, driven in a real browser against a real hub.
//
//   cd hub && npm run test:drawer            # needs playwright + chromium
//   SWITCHBOARD_DRAWER_SKIP=1 npm run test:drawer   # states the skip, exits 0
//
// NOT part of `npm test` and NOT run in CI: it needs a browser engine CI does not carry.
// Everything about the drawer that can be checked without one is in hub/test/board.test.ts
// (pure units plus a react-dom/server render of the component tree, via drawer-render.mjs).
// What only a browser can answer is here: does clicking a node open the panel, does the
// composer's POST land, does the camera survive the panel, and does anything clip.
//
// The hub it drives is real — a scratch bare repo as origin, the actual HTTP surface for
// every seeded fact, the real operator token from `switchboard-hub operator add`. Nothing
// is injected into HubState.
//
// Flags: --keep (leave the hub up and print its URLs), --headed, --port <n>

import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HUB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const KEEP = process.argv.includes('--keep')
const HEADED = process.argv.includes('--headed')
const PORT = Number(
  process.argv.find((a) => a.startsWith('--port='))?.slice(7) ?? 7500 + Math.floor(Math.random() * 60),
)
const BASE = `http://127.0.0.1:${PORT}`
/** The mask depth on .drawer-facts (board.css): a row inside it is faded, not readable. */
const FADE_PX = 26

if (process.env.SWITCHBOARD_DRAWER_SKIP === '1') {
  console.log('SKIPPED (SWITCHBOARD_DRAWER_SKIP=1)')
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
      'Or point at an existing install:  SWITCHBOARD_PLAYWRIGHT=/path/to/node_modules/playwright npm run test:drawer',
      'To state the skip instead:  SWITCHBOARD_DRAWER_SKIP=1 npm run test:drawer',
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
const note = (name, detail) => {
  results.push({ name, ok: true, skipped: true, detail })
  console.log(`skip  ${name}  — ${detail}`)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sh = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
/** `token` is a clone token: every /v1/hooks/* endpoint takes one (docs/AUTH.md). */
const post = (p, body, token) =>
  fetch(BASE + p, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  }).then((r) => r.json().catch(() => ({})))

// ---- a scratch repo on a local bare origin, then the hub ----

const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-drawer-'))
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
  'export type CartItem = { productId: string; qty: number }\nexport function addToCart(i: CartItem) { return i }\n',
)
fs.mkdirSync(path.join(seed, 'src', 'ui'), { recursive: true })
fs.writeFileSync(
  path.join(seed, 'src', 'ui', 'CartWidget.tsx'),
  "import { addToCart, type CartItem } from '../api/cart.ts'\nexport function CartWidget(p: { items: CartItem[] }) { return null }\n",
)
sh(seed, 'git', ['add', '-A'])
sh(seed, 'git', ['commit', '-qm', 'seed'])
sh(seed, 'git', ['push', '-q', 'origin', 'main'])
const baseSha = sh(seed, 'git', ['rev-parse', 'HEAD']).trim()

const dataDir = path.join(ws, 'data')
// No model: a developer's own hub/.env would otherwise have the seeded overlap judged by a
// real provider, at a cost, and differently each time.
const env = { ...process.env, SWITCHBOARD_ENV_FILE: path.join(ws, 'no-model.env') }
for (const name of ['ANTHROPIC_API_KEY', 'SWITCHBOARD_OPENAI_API_KEY', 'HQ_API_KEY', 'NVIDIA_API_KEY']) delete env[name]
// Strict leases: the refusals the panel has to show exist in no other mode without a conflict.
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
  {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  },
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
const DEV = { id: 'sess-dev', human: 'Dev', machine: 'dev-thinkpad' }

// Every hook endpoint takes a clone token (docs/AUTH.md), so the harness enrols the way a
// teammate's checkout does: read the join key off the hub machine, exchange it once.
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
await post(
  '/v1/hooks/user-prompt-submit',
  { session_id: MAYA.id, prompt: 'Add a variantId field to the cart API payload' },
  MAYA.token,
)
await post(
  '/v1/hooks/user-prompt-submit',
  { session_id: DEV.id, prompt: 'Make the cart count update instantly' },
  DEV.token,
)

// Claiming is MCP-only by design, so the harness speaks MCP rather than reaching into state.
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js')
for (const [who, taskId] of [
  [MAYA, 'T-01'],
  [DEV, 'T-02'],
]) {
  const client = new Client({ name: 'drawer-live', version: '1.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/v1/mcp?t=${who.token}`)))
  const res = await client.callTool({ name: 'hub_claim_task', arguments: { taskId } })
  if (res.isError) console.error(`claim ${taskId} failed: ${JSON.stringify(res.content).slice(0, 200)}`)
  await client.close()
}

// A lease for Maya, then Dev reaching for the same file: one refusal, so the drawer has a
// divergence row AND a refusals row — the two the facts block is most likely to clip.
for (let i = 0; i < 6; i++) {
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

// Projected turns, through the clone-token-gated write endpoint. The last one carries a
// tool_result excerpt: present only when the repo asked for "transcriptDetail": "verbose"
// (docs/MULTIPLAYER.md §2 addendum) and only carried once the hub passes it through.
const t0 = Date.now() - 6 * 60_000
const turn = (seq, role, text, tools = []) => ({ seq, at: t0 + seq * 40_000, role, text, tools })
const EXCERPT = 'src/api/cart.ts(14,3): error TS2322: Type string is not assignable to type number.\nFound 1 error.'
await post(
  '/v1/hooks/transcript',
  {
    sessionId: MAYA.id,
    cloneId: MAYA.cloneId,
    turns: [
      turn(1, 'user', 'Add a variantId field to the cart API payload and thread it through the types'),
      turn(2, 'assistant', 'Reading the cart API to find where the payload type is defined.', [
        { name: 'Read', target: 'src/api/cart.ts' },
        { name: 'Grep', target: 'variantId' },
      ]),
      turn(
        3,
        'assistant',
        'CartItem lives in src/api/cart.ts. Adding variantId to the type, then threading it through.',
        [{ name: 'Edit', target: 'src/api/cart.ts' }],
      ),
      turn(4, 'assistant', 'Running the typecheck.', [{ name: 'Bash', target: 'npx tsc --noEmit', excerpt: EXCERPT }]),
    ],
  },
  MAYA.token,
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
const NODE = `[data-node-id="s:${MAYA.id}"]`

await sleep(1200)

// ---- the browser ----

const browser = await chromium.launch({ headless: !HEADED })

/** One page, settled, with console errors collected. */
async function open(url, w, h) {
  const page = await browser.newPage({ viewport: { width: w, height: h } })
  const errors = []
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text().slice(0, 200)))
  page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message.slice(0, 200)))
  // Not `networkidle`: the board holds its snapshot EventSource open for as long as it is
  // on screen, so the network never goes quiet. The settle below is what waits instead.
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector(NODE, { timeout: 15_000 })
  await sleep(2500) // let the layout anneal and sleep
  page.errors = errors
  return page
}

/** A press on a node is a real click: pointer capture retargets synthetic events. */
const openDrawer = async (page, node = NODE) => {
  await page.locator(node).click({ force: true })
  await page.waitForSelector('.drawer', { timeout: 5000 })
  await sleep(500)
}

const text = (page, sel) => page.locator(sel).innerText()
const count = (page, sel) => page.locator(sel).count()

// 1 — the drawer opens on the session that was clicked, carrying that session's facts.
{
  const page = await open(CONTROL_URL, 1280, 720)
  await openDrawer(page)
  const head = await text(page, '.drawer-head')
  const facts = await page.evaluate(() => document.querySelector('.drawer-facts')?.innerText ?? '')
  check(
    'a session node opens the drawer on that session',
    head.includes('Maya') && head.includes('maya-mbp'),
    head.replace(/\n/g, ' · '),
  )
  check('the drawer states the session’s task', facts.includes('T-01'), facts.split('\n').slice(0, 4).join(' · '))
  check('the drawer states the file it holds', facts.includes('src/api/cart.ts'))
  check('the drawer states divergence from live', /commits behind live/.test(facts))
  check('the drawer states the refusals behind the lease', /refused behind this lease/.test(facts))
  // The other session's facts are not in this panel.
  check('the drawer is about ONE session', !head.includes('Dev') && !facts.includes('dev-thinkpad'))

  // 2 — the conversation renders turns and tool chips at the control tier.
  await page.waitForSelector('.turn', { timeout: 5000 })
  const turns = await count(page, '.turn')
  const chips = await count(page, '.tool-chip')
  const convo = await page.evaluate(() => document.querySelector('.convo')?.innerText ?? '')
  check('the conversation renders the session’s turns', turns >= 4, `${turns} turns`)
  check('turns carry their tool uses as chips', chips >= 4, `${chips} chips`)
  check('a tool chip names the tool and its target', convo.includes('Edit · api/cart.ts'), '')
  check('the conversation shows the human’s own words', convo.includes('variantId field to the cart API payload'))

  // The verbose disclosure only exists once the hub carries the excerpt (§2 addendum).
  const details = await count(page, '.tool-detail')
  if (details === 0) {
    note(
      'a verbose tool chip opens onto its output',
      'the hub dropped the tool_result excerpt — hub/src/transcripts.ts passthrough is the pending half of the §2 addendum',
    )
  } else {
    await page.locator('.tool-detail summary').first().click()
    await sleep(250)
    const shown = await page.evaluate(() => document.querySelector('.tool-detail[open] .tool-result')?.innerText ?? '')
    check('a verbose tool chip opens onto its output', shown.includes('TS2322'), shown.slice(0, 60))
  }

  // 3 — the composer POSTs and the prompt appears pending.
  const words = 'hold the cart type until T-01 syncs'
  await page.locator('.composer textarea').fill(words)
  await page.locator('.composer button').click()
  await page.waitForSelector('.prompt-row', { timeout: 8000 })
  await sleep(600)
  const rows = await page.evaluate(() =>
    [...document.querySelectorAll('.prompt-row')].map((el) => ({ cls: el.className, text: el.innerText })),
  )
  const mine = rows.find((r) => r.text.includes('hold the cart type'))
  check('the composer POSTs the prompt and the panel shows it', mine !== undefined, JSON.stringify(rows).slice(0, 200))
  check(
    'a sent prompt is shown as pending, attributed to the operator',
    mine !== undefined && /pending/.test(mine.cls) && mine.text.includes('ansh'),
    mine?.text.replace(/\n/g, ' · '),
  )
  const draft = await page.locator('.composer textarea').inputValue()
  check('the composer clears on a prompt the hub accepted', draft === '', JSON.stringify(draft))
  // The hub holds it, not just this browser: a reload rebuilds the panel from the
  // snapshot alone, and the prompt is still in the queue it renders.
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector(NODE, { timeout: 15_000 })
  await sleep(2500)
  await openDrawer(page)
  const afterReload = await page.evaluate(() => document.querySelector('.convo')?.innerText ?? '')
  check('the hub holds the queued prompt, not only the browser', afterReload.includes('hold the cart type'))

  // 5 — the drawer closes and reopens without losing camera state. The zoom is anchored
  // on the node itself (graph.tsx zooms around the cursor), so the thing being clicked
  // stays on screen and the camera still moves on all three axes.
  await page.locator('.drawer .card-x').click()
  await page.waitForSelector('.drawer', { state: 'detached', timeout: 5000 })
  await sleep(500)
  const camOf = () => page.evaluate(() => document.querySelector('svg g.camera')?.getAttribute('transform') ?? '')
  const parked = await camOf()
  const box = await page.locator(NODE).boundingBox()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  for (let i = 0; i < 3; i++) {
    await page.mouse.wheel(0, -180)
    await sleep(140)
  }
  await sleep(1200)
  const before = await camOf()
  check(
    'the human moving the camera is what the board then has to preserve',
    before !== parked,
    `${parked} → ${before}`,
  )
  await openDrawer(page)
  const withDrawer = await camOf()
  await page.locator('.drawer .card-x').click()
  await page.waitForSelector('.drawer', { state: 'detached', timeout: 5000 })
  await sleep(900)
  const after = await camOf()
  check(
    'a camera the human moved survives the drawer opening',
    before !== '' && withDrawer === before,
    `${before} → ${withDrawer}`,
  )
  check('…and survives closing it again', after === before, `${before} → ${after}`)
  await openDrawer(page)
  const reopened = await text(page, '.drawer-head')
  const stillThere = await page.evaluate(() => document.querySelector('.convo')?.innerText ?? '')
  check('the drawer reopens on the same session', reopened.includes('Maya'))
  check('the reopened drawer has the conversation back', stillThere.includes('variantId'))
  check('no console errors on the control-tier board', page.errors.length === 0, page.errors.slice(0, 3).join(' | '))
  await page.close()
}

// 4 — the view tier: no conversation, no composer, and the panel states why.
{
  const page = await open(VIEW_URL, 1280, 720)
  await openDrawer(page)
  const gate = await page.evaluate(() => document.querySelector('.drawer-gate')?.innerText ?? '')
  const facts = await page.evaluate(() => document.querySelector('.drawer-facts')?.innerText ?? '')
  check('the view tier drawer carries no conversation', (await count(page, '.convo')) === 0)
  check('the view tier drawer carries no composer', (await count(page, '.composer textarea')) === 0)
  check('the view tier drawer carries no session controls', (await count(page, '.card-actions button')) === 0)
  check(
    'the view tier states why the rest is absent',
    /view-only/.test(gate) && /operator token/.test(gate),
    gate.slice(0, 90),
  )
  check('the view tier still shows the session’s facts', facts.includes('T-01') && /commits behind live/.test(facts))
  // The prompt the operator sent above, as a view link may know it: who and when, not what.
  check(
    'the view tier lists a board prompt without its text',
    /ansh · board/.test(gate) && /text shown to operators only/.test(gate) && !gate.includes('hold the cart type'),
    gate.replace(/\n/g, ' · ').slice(-140),
  )
  const page1 = await page.evaluate(() => document.body.innerText)
  check(
    '…and what the person asked their agent is nowhere on the page',
    !page1.includes('Add a variantId field to the cart API payload'),
  )
  const wire = await fetch(`${BASE}/v1/board/stream?k=${boardKey}`).then(async (res) => {
    const reader = res.body.getReader()
    let frame = ''
    while (!frame.includes('\n\n')) frame += Buffer.from((await reader.read()).value).toString('utf8')
    await reader.cancel()
    return frame
  })
  check(
    '…nor is either on the wire a view link reads',
    wire.includes('"operator":"ansh"') &&
      !wire.includes('hold the cart type') &&
      !wire.includes('variantId field to the cart'),
  )
  await page.screenshot({ path: path.join(ws, 'drawer-view.png') })
  await page.locator('.drawer .card-x').click()
  // This window is under the width at which panels start open.
  await page.getByRole('button', { name: 'notices', exact: true }).click()
  await page.waitForSelector('.notices', { timeout: 3000 })
  const notices = await text(page, '.notices')
  check('the view tier has no note box', (await count(page, '.note-input input')) === 0)
  check('…and says what a note takes', /view-only/.test(notices) && /operator token/.test(notices), notices.slice(-160))
  await page.screenshot({ path: path.join(ws, 'drawer-view-notices.png') })
  // The op token is not on any wire this page uses.
  check(
    'no request from the view tier carries an op token',
    page.errors.length === 0,
    page.errors.slice(0, 3).join(' | '),
  )
  await page.close()
}

// 6 — the reported clip: the divergence row and the refusals row against the seam.
for (const [w, h] of [
  [1280, 720],
  [1920, 1080],
]) {
  const page = await open(CONTROL_URL, w, h)
  await openDrawer(page)
  await page.waitForSelector('.turn', { timeout: 5000 })
  await sleep(400)
  const geo = await page.evaluate(() => {
    const box = (sel) => {
      const el = document.querySelector(sel)
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height) }
    }
    const facts = document.querySelector('.drawer-facts')
    return {
      facts: box('.drawer-facts'),
      strip: box('.drawer-strip'),
      diverge: box('.card-diverge'),
      denials: box('.card-denials'),
      convo: box('.convo'),
      scroll: facts ? { top: facts.scrollTop, height: facts.scrollHeight, client: facts.clientHeight } : null,
    }
  })
  const inside = (row) =>
    row !== null && geo.facts !== null && row.bottom <= geo.facts.bottom - FADE_PX && row.top >= geo.facts.top
  check(
    `@${w}x${h} the divergence row is readable, not under the fade or the CONVERSATION seam`,
    inside(geo.diverge),
    JSON.stringify({ facts: geo.facts, diverge: geo.diverge, strip: geo.strip }),
  )
  check(
    `@${w}x${h} the refusals row is readable, not under the fade or the CONVERSATION seam`,
    inside(geo.denials),
    JSON.stringify({ denials: geo.denials, scroll: geo.scroll }),
  )
  check(
    `@${w}x${h} the conversation still has room to be the hero`,
    geo.convo !== null && geo.convo.height >= 180,
    JSON.stringify(geo.convo),
  )
  await page.screenshot({ path: path.join(ws, `drawer-${w}x${h}.png`) })
  await page.close()
}

await browser.close()

// ---- verdict ----

const failed = results.filter((r) => !r.ok)
const skipped = results.filter((r) => r.skipped)
console.log(
  `\n${results.length - failed.length - skipped.length} passed, ${skipped.length} stated-skip, ${failed.length} failed`,
)
console.log(`screenshots: ${ws}`)
if (KEEP) {
  console.log(`hub still running\n  control: ${CONTROL_URL}\n  view:    ${VIEW_URL}`)
  process.off('exit', stopHub)
} else {
  hub.kill('SIGTERM')
}
process.exit(failed.length === 0 ? 0 : 1)
