// A DOM-free render probe for the session drawer (docs/MULTIPLAYER.md §§1–3).
//
// Why this is a script and not part of hub/test/board.test.ts: the hub's root tsconfig
// compiles with `lib: ["ES2023"]` and no DOM, on purpose — nothing under hub/src may
// reach for `window`. Importing a board .tsx into a hub test would drag DOM-typed code
// into that program and turn a deliberate boundary into a typecheck failure. So the
// component tree is rendered here, where only tsx (esbuild, no typechecking) sees it,
// and board.test.ts spawns this file and does the asserting on the JSON it prints.
//
// react-dom/server needs no DOM, so this runs in CI on every `npm test`. Effects do not
// run under renderToStaticMarkup, which is exactly right: the conversation's fetch and
// EventSource are effects, so the probe sees the panel's structure without any network.
//
// Usage: node_modules/.bin/tsx board/test/drawer-render.mjs   → one JSON object on stdout

import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { SessionDrawer, TurnRow } from '../src/components/drawer.tsx'
import { sanitizeForBoard, withholdWords } from '../../src/http/board.ts'
import { emptyState } from '../../src/state.ts'

// useLayoutEffect on the server is a known no-op React warns about once per component.
// The warning is the only thing it would print, and it is not a failure of this probe.
const realError = console.error
console.error = (...args) => {
  if (typeof args[0] === 'string' && args[0].includes('useLayoutEffect')) return
  realError(...args)
}

const NOW = 1_700_000_000_000
// The panel reads the hub clock itself now, through its own one-second tick, and is handed
// only the offset between the two clocks. So the probe pins this machine's clock and hands
// over the offset that puts the hub at NOW — the ages and TTLs it renders are then the same
// fixed strings they were when the timestamp arrived as a prop.
const WALL = 1_700_000_500_000
Date.now = () => WALL
const CLOCK_OFFSET = NOW - WALL

const session = (extra = {}) => ({
  id: 's-maya',
  humanId: 'h-maya',
  humanName: 'Maya',
  machine: 'maya-mbp',
  cloneId: 'clone-maya',
  agentKind: 'claude-code',
  status: 'active',
  lastSeen: NOW,
  lastPrompt: 'Add variantId to the cart API',
  currentTaskId: 'T-01',
  color: '#a78bfa',
  sync: { workBranch: 'switchboard/s-maya', baseSha: 'aaa', behindLive: 3, lastPullAt: NOW - 90_000, lastPullOk: true },
  health: { state: 'working' },
  ...extra,
})

function snapshot(extra = {}) {
  const state = emptyState({
    name: 'demo',
    remote: 'file:///origin',
    baseBranch: 'main',
    liveBranch: 'switchboard/live',
  })
  state.sessions = { 's-maya': session(extra.session ?? {}) }
  state.tasks = {
    'T-01': {
      id: 'T-01',
      title: 'Add variantId to the cart API',
      area: 'backend',
      suggestedPaths: ['src/api/cart.ts'],
      dependsOn: [],
      status: 'in_progress',
      claimedBy: 's-maya',
    },
  }
  state.leases = {
    'L-1': {
      id: 'L-1',
      sessionId: 's-maya',
      humanId: 'h-maya',
      taskId: 'T-01',
      paths: ['src/api/cart.ts'],
      status: 'held',
      grantedAt: NOW - 60_000,
      expiresAt: NOW + 420_000,
      intent: 'threading variantId through the cart payload',
      editCount: 6,
      deferredEdits: [],
    },
  }
  state.denials = [
    {
      id: 'd-1',
      at: NOW - 30_000,
      path: 'src/api/cart.ts',
      deniedSessionId: 's-dev',
      holderSessionId: 's-maya',
      deniedIntent: 'optimistic cart updates',
      holderIntent: 'threading variantId through the cart payload',
      deniedTaskId: 'T-02',
      holderTaskId: 'T-01',
      adjudicationVerdict: 'co_located',
    },
  ]
  state.prompts = extra.prompts ?? [
    {
      id: 'p-1',
      sessionId: 's-maya',
      at: NOW - 10_000,
      operator: 'ansh',
      text: 'note the new shape in the summary',
      delivered: false,
    },
  ]
  return sanitizeForBoard(state)
}

/** A prompt the hub handed to the clone's resumer (MULTIPLAYER §7), in one of its states. */
const resumed = (resume) => [
  {
    id: 'p-r',
    sessionId: 's-maya',
    at: NOW - 20_000,
    operator: 'ansh',
    text: 'pick the cart type back up and finish the widget',
    delivered: true,
    deliveredAt: NOW - 19_000,
    deliveredVia: 'resume',
    ...(resume === null ? {} : { resume }),
  },
]

const drawer = (tier, extra = {}, sessionId = 's-maya') =>
  renderToStaticMarkup(
    h(SessionDrawer, {
      // What the hub would send this link: only an operator's stream carries the words.
      snapshot: tier.kind === 'control' ? snapshot(extra) : withholdWords(snapshot(extra)),
      sessionId,
      clockOffset: CLOCK_OFFSET,
      tier,
      onClose: () => {},
    }),
  )

const turn = (tools) =>
  renderToStaticMarkup(
    h(TurnRow, {
      turn: { seq: 4, at: NOW, role: 'assistant', text: 'Running the typecheck.', tools },
      humanName: 'Maya',
      color: '#a78bfa',
    }),
  )

const EXCERPT = 'src/api/cart.ts(12,7): error TS2322: Type string is not assignable to type number.\nFound 1 error.'
// An excerpt is bytes a command printed on somebody else's machine, so the panel has to
// survive a command that printed markup on purpose.
const HOSTILE = '<img src=x onerror="alert(1)"> & <script>fetch("/v1/ops")</script>'

const report = {
  control: drawer({ kind: 'control', operator: 'ansh' }),
  view: drawer({ kind: 'view' }),
  checking: drawer({ kind: 'checking' }),
  invalid: drawer({ kind: 'invalid' }),
  ended: drawer({ kind: 'control', operator: 'ansh' }, { session: { status: 'gone' } }),
  missing: drawer({ kind: 'control', operator: 'ansh' }, {}, 's-nobody'),
  // MULTIPLAYER §8: the four states a resume passes through, as the panel renders them.
  resumeHandedOff: drawer({ kind: 'control', operator: 'ansh' }, { prompts: resumed(null) }),
  resumeStarted: drawer(
    { kind: 'control', operator: 'ansh' },
    { prompts: resumed({ state: 'started', at: NOW - 18_000 }) },
  ),
  resumeCancelling: drawer(
    { kind: 'control', operator: 'ansh' },
    { prompts: resumed({ state: 'cancelling', at: NOW - 2_000, cancelledBy: 'ansh' }) },
  ),
  resumeCancelled: drawer(
    { kind: 'control', operator: 'ansh' },
    {
      prompts: resumed({
        state: 'cancelled',
        at: NOW - 1_000,
        cancelledBy: 'ansh',
        detail: 'Stopped by operator ansh after 41s; the run was killed with SIGTERM.',
      }),
    },
  ),
  resumeFinished: drawer(
    { kind: 'control', operator: 'ansh' },
    { prompts: resumed({ state: 'finished', at: NOW - 1_000, detail: 'Exit 0 after 62s.' }) },
  ),
  // A resume in flight is still control-tier only: the view link must not offer the stop.
  resumeView: drawer({ kind: 'view' }, { prompts: resumed({ state: 'started', at: NOW - 18_000 }) }),
  turnVerbose: turn([{ name: 'Bash', target: 'npx tsc --noEmit', excerpt: EXCERPT }]),
  turnSummary: turn([{ name: 'Bash', target: 'npx tsc --noEmit' }]),
  turnHostile: turn([{ name: 'Bash', target: 'cat evil.txt', excerpt: HOSTILE }]),
  excerpt: EXCERPT,
  hostile: HOSTILE,
}

process.stdout.write(JSON.stringify(report))
