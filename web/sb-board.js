/* sb-board.js · Switchboard board engine: canvas constellation + room simulation.
   Custom element <sb-board>. Attributes: mini. API: setScenario, setPosture, steer, focusNode, getSnapshot.
   Events (bubbling): sb-state (1Hz snapshot), sb-feed (entry), sb-denial, sb-open (node), sb-ready. */
(function () {
  if (customElements.get('sb-board')) return;
  const T = {
    bg: '#0A0A0A', hi: '#EDEDED', mid: '#A3A3A3', dim: '#5C5C5C',
    acc: '#35F096', amber: '#F5B83D', cyan: '#3DC8F5', file: '#8FA8B8', red: '#FF5C5C', ghost: '#4A4A4A',
  };
  const MONO = '"JetBrains Mono", ui-monospace, monospace';
  const now = () => Date.now();
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const fmtClock = (t) => { const d = new Date(t); return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':'); };
  const agoStr = (t) => { const s = Math.max(0, Math.round((now() - t) / 1000)); if (s < 60) return s + 's'; const m = Math.floor(s / 60); return m < 60 ? m + 'm' : Math.floor(m / 60) + 'h'; };
  function hexRGB(h) { return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)]; }
  function mix(hex, hex2, t) { const a = hexRGB(hex), b = hexRGB(hex2); return `rgb(${a.map((v, i) => Math.round(v + (b[i] - v) * t)).join(',')})`; }
  function rgba(hex, a) { const [r, g, b] = hexRGB(hex); return `rgba(${r},${g},${b},${a})`; }

  /* ---------------- room model ---------------- */
  function makeRoom() {
    const t0 = now();
    const S = (id, who, machine, taskId, x, y) => ({ id, who, machine, taskId, x, y, state: 'live', branch: 'sb/' + id.slice(3), lastEditAt: t0 - 9000, files: [] });
    const sessions = [
      S('sb_7f3a', 'maya', 'maya@studio', 't_pay', -300, -60),
      S('sb_9d21', 'dev', 'dev@laptop', 't_auth', 300, -140),
      S('sb_c44e', 'ansh', 'ansh@desk', 't_search', 150, 250),
    ];
    const ghost = { id: 'sb_e0b7', who: 'dev', machine: 'dev@laptop', taskId: 't_reap', x: -190, y: 260, state: 'reaped', reapedAt: t0 - 12 * 60000, branch: 'sb/e0b7', files: [] };
    const tasks = [
      { id: 't_pay', name: 'payments: idempotent refunds', short: 'refunds', state: 'running', session: 'sb_7f3a', x: -430, y: 30, startedAt: t0 - 22 * 60000 },
      { id: 't_auth', name: 'auth: key rotation', short: 'key rotation', state: 'running', session: 'sb_9d21', x: 440, y: -50, startedAt: t0 - 17 * 60000 },
      { id: 't_search', name: 'search: index rebuild', short: 'index rebuild', state: 'running', session: 'sb_c44e', x: 300, y: 340, startedAt: t0 - 8 * 60000 },
      { id: 't_badge', name: 'badge: consume settled contract', short: 'badge consumers', state: 'queued', session: null, x: -40, y: -330, startedAt: null },
      { id: 't_flaky', name: 'ledger: quarantine flaky test', short: 'flaky test', state: 'merged', session: null, x: -180, y: -280, mergedAt: t0 - 6 * 60000, sha: 'a41f0c2' },
      { id: 't_reap', name: 'reaper: sweep dead sessions', short: 'reaper sweep', state: 'landed · unattended', session: 'sb_e0b7', x: -330, y: 340, mergedAt: t0 - 12 * 60000, sha: '9c07b1e' },
    ];
    const F = (path, holder, x, y, overlap) => ({ path, holder, x, y, grantedAt: t0 - (5 + Math.random() * 20) * 60000, ttlMin: 22 + Math.round(Math.random() * 7), overlap: overlap || null });
    const files = [
      F('src/payments/refunds.ts', 'sb_7f3a', -190, 40),
      F('src/payments/ledger.ts', 'sb_7f3a', -230, 120),
      F('src/auth/session.ts', 'sb_9d21', 130, -90, { withS: 'sb_7f3a', verdict: 'co_located', note: 'different intents, both proceed' }),
      F('src/auth/rotate.ts', 'sb_9d21', 250, -260),
      F('src/search/indexer.ts', 'sb_c44e', 60, 340),
      F('src/search/tokenizer.ts', 'sb_c44e', 260, 160),
      F('src/api/contracts.ts', 'sb_9d21', 390, -220),
      F('src/ui/Badge.tsx', 'sb_7f3a', -350, -190),
    ];
    sessions.forEach(s => s.files = files.filter(f => f.holder === s.id).map(f => f.path));
    const contracts = [
      { id: 'c_badge', sig: 'getUserBadge(userId): Badge', state: 'settling', settleAt: t0 + 92000, proposer: 'sb_9d21', consumers: ['sb_7f3a', 'sb_c44e'], acks: 2, objections: 0, x: -20, y: -140, defines: 'src/ui/Badge.tsx' },
      { id: 'c_refund', sig: 'RefundEvent v2', state: 'settled', settledAt: t0 - 14 * 60000, proposer: 'sb_7f3a', consumers: ['sb_9d21'], x: -150, y: 185, defines: 'src/payments/refunds.ts' },
    ];
    return {
      repo: 'demo/checkout', hub: 'http://hub.example:7420',
      sessions, ghost, tasks, files, contracts,
      build: { state: 'green', sha: 'a41f0c2', checks: 96 },
      p95: 8.4, lastEventAt: t0 - 2000, denialAt: 0, feed: [], transcripts: {},
    };
  }

  const TRANSCRIPTS = {
    sb_7f3a: [
      ['you', 'make refund creation idempotent across client retries'],
      ['agent', 'Reading src/payments/refunds.ts and the retry middleware.'],
      ['tool', 'edit src/payments/refunds.ts (+41 −12)'],
      ['note', 'thinking (18s) · stays on maya@studio'],
      ['agent', 'Retries now key on payment_intent id. Adding a double-submit test.'],
      ['tool', 'run tests · payments (12 passed)'],
    ],
    sb_9d21: [
      ['you', 'rotate signing keys without invalidating live sessions'],
      ['agent', 'Two-phase: introduce k2 alongside k1, verify with either, then retire k1.'],
      ['tool', 'edit src/auth/rotate.ts (+66 −8)'],
      ['tool', 'edit src/auth/session.ts (+9 −2)'],
      ['note', 'thinking (24s) · stays on dev@laptop'],
      ['agent', 'Proposed getUserBadge() as a contract · payments and search both consume it.'],
    ],
    sb_c44e: [
      ['you', 'rebuild the search index with the new tokenizer'],
      ['agent', 'Backfilling in batches of 5k; tokenizer settled under SearchDoc v2.'],
      ['tool', 'edit src/search/indexer.ts (+120 −34)'],
      ['note', 'thinking (11s) · stays on ansh@desk'],
      ['tool', 'run backfill · 40k docs (dry run ok)'],
    ],
    sb_e0b7: [
      ['agent', 'session reaped 12m ago · transcript frozen'],
      ['tool', 'branch sb/e0b7 squash-merged through the gate · green'],
      ['note', 'no operator attended this landing'],
    ],
  };

  const DENIALS = [
    { file: 'src/payments/ledger.ts', by: 'sb_c44e', words: 'deny · write src/payments/ledger.ts\nevidence: conflicted merge m_4e12 touched this path 14m ago;\nlease sb_7f3a (maya@studio) active on 2 files in src/payments\nexpires: 30m · appeal: attach a passing merge preview' },
    { file: 'src/auth/rotate.ts', by: 'sb_7f3a', words: 'deny · write src/auth/rotate.ts\nevidence: adjudication v_88c1 ruled sb_9d21 ∥ sb_7f3a incompatible\non key-rotation paths (verdict cited, 2.1s async)\nexpires: 30m · appeal: attach a passing merge preview' },
  ];

  const EDITS = [
    ['src/search/tokenizer.ts', 'sb_c44e', 18, 4], ['src/payments/refunds.ts', 'sb_7f3a', 22, 9],
    ['src/auth/rotate.ts', 'sb_9d21', 31, 6], ['src/search/indexer.ts', 'sb_c44e', 54, 17],
    ['src/api/contracts.ts', 'sb_9d21', 12, 3], ['src/payments/ledger.ts', 'sb_7f3a', 8, 8],
    ['src/ui/Badge.tsx', 'sb_7f3a', 26, 0], ['src/auth/session.ts', 'sb_9d21', 6, 2],
  ];
  const SHAS = ['b7e21d9', 'c3aa480', 'd90177e', 'e51fa04', 'f2280cb'];
  const MERGES = [['sb_9d21', 'auth: rotate readiness probe'], ['sb_7f3a', 'payments: retry test'], ['sb_c44e', 'search: batch sizing']];

  /* ---------------- element ---------------- */
  class SBBoard extends HTMLElement {
    constructor() {
      super();
      this.room = makeRoom();
      this.scenario = 'inhabited'; this.posture = 'operator'; this.mini = false;
      this.denialPeriod = 45000;
      this.nodes = []; this.edges = []; this.transients = [];
      this.cam = { x: 0, y: 0, k: 0.9 };
      this.focusId = null; this.hoverId = null;
      this.desat = 0; this.dark = 0; this.retries = 0;
      this.asleep = false; this._raf = 0; this._timers = []; this._simTimers = [];
      this.reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
      this._shaI = 0; this._mergeI = 0; this._editI = 0; this._denialI = 0;
    }
    connectedCallback() {
      if (this._built) return; this._built = true;
      this.mini = this.hasAttribute('mini') || this.mini;
      const st = this.style; st.display = 'block'; st.position = 'absolute'; st.inset = '0'; st.width = '100%'; st.height = '100%'; st.overflow = 'hidden'; st.background = T.bg;
      this.canvas = document.createElement('canvas');
      this.canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;outline:none;';
      this.canvas.tabIndex = this.mini ? -1 : 0;
      this.appendChild(this.canvas);
      this.ctx = this.canvas.getContext('2d');
      this.card = document.createElement('div');
      this.card.style.cssText = `position:absolute;pointer-events:none;opacity:0;transition:opacity 120ms;z-index:4;max-width:280px;background:rgba(14,14,14,.96);border:1px solid #1F1F1F;border-radius:6px;padding:10px 12px;font:400 11px/1.55 ${MONO};color:${T.mid};box-shadow:0 12px 32px rgba(0,0,0,.5);`;
      this.appendChild(this.card);
      this.overlay = document.createElement('div');
      this.overlay.style.cssText = 'position:absolute;inset:0;z-index:40;display:none;align-items:center;justify-content:center;background:rgba(10,10,10,.78);opacity:0;transition:opacity 240ms;';
      this.appendChild(this.overlay);
      this._buildGraph();
      this._stars = Array.from({ length: this.mini ? 60 : 140 }, (_, i) => { const r = (s => () => (s = (s * 16807) % 2147483647) / 2147483647)(i * 2654435761 % 2147483647 + 7); return { x: (r() - .5) * 2200, y: (r() - .5) * 1400, a: .04 + r() * .1, s: r() < .12 ? 1.5 : 1 }; });
      this._ro = new ResizeObserver(() => { this._resize(); this._wake(); });
      this._ro.observe(this);
      this._resize();
      this._bindPointer(); this._bindKeys();
      this._backfill();
      this._startClock();
      if (this.scenario === 'inhabited' || this.scenario === 'build-unknown') this._startSim();
      this._wake();
      this.dispatchEvent(new CustomEvent('sb-ready', { bubbles: true, composed: true }));
      this._emitState();
    }
    disconnectedCallback() { this._stopSim(); this._timers.forEach(clearInterval); cancelAnimationFrame(this._raf); this._ro && this._ro.disconnect(); }

    /* ---- graph ---- */
    _buildGraph() {
      const r = this.room; this.nodes = []; this.edges = [];
      const add = (n) => { n.vx = 0; n.vy = 0; n.ax = n.x; n.ay = n.y; n.pinned = false; this.nodes.push(n); return n; };
      r.sessions.forEach(s => add({ id: s.id, kind: 'session', ref: s, x: s.x, y: s.y, r: 15 }));
      add({ id: r.ghost.id, kind: 'ghost', ref: r.ghost, x: r.ghost.x, y: r.ghost.y, r: 13 });
      r.tasks.forEach(t => add({ id: t.id, kind: 'task', ref: t, x: t.x, y: t.y, r: 11 }));
      r.files.forEach(f => add({ id: f.path, kind: 'file', ref: f, x: f.x, y: f.y, r: 4.5 }));
      r.contracts.forEach(c => add({ id: c.id, kind: 'contract', ref: c, x: c.x, y: c.y, r: 12 }));
      const E = (a, b, kind, rest) => this.edges.push({ a, b, kind, rest });
      r.files.forEach(f => E(f.holder, f.path, 'lease', 95));
      r.tasks.forEach(t => t.session && E(t.session, t.id, 'assign', 140));
      r.contracts.forEach(c => { c.consumers.forEach(cs => E(c.id, cs, 'contract', 170)); if (c.defines) E(c.id, c.defines, 'defines', 110); });
      this.byId = {}; this.nodes.forEach(n => this.byId[n.id] = n);
    }
    _neighbors(id) {
      const set = new Set([id]);
      this.edges.concat(this.transients).forEach(e => { if (e.a === id) set.add(e.b); if (e.b === id) set.add(e.a); });
      return set;
    }

    /* ---- lifecycle: clock (always on, 1Hz UI heartbeat) ---- */
    _startClock() {
      this._timers.push(setInterval(() => {
        if (this.scenario === 'unreachable') { this.retries++; if (this.retries % 10 === 0) this._feed('hub', `reconnect attempt ${this.retries / 10} failed · agents keep working`); }
        const target = this.scenario === 'unreachable' ? 0 : (this._staleness() > 60 ? 1 : 0);
        if (target !== this._desatTarget) { this._desatTarget = target; this._wake(); }
        this._emitState();
      }, 1000));
    }
    _staleness() { return this.room.lastEventAt ? (now() - this.room.lastEventAt) / 1000 : Infinity; }

    /* ---- sim ---- */
    _startSim() {
      this._stopSim();
      const st = (ms, fn) => { const h = setTimeout(() => { fn(); }, ms); this._simTimers.push(h); return h; };
      const loop = (ms, jit, fn) => { const go = () => { fn(); st(ms + Math.random() * jit, go); }; st(ms + Math.random() * jit, go); };
      loop(5500, 3500, () => this._editEvent());
      loop(24000, 8000, () => this._mergeEvent());
      st(12000, () => {
        this._feed('overlap', 'overlap recorded · src/auth/session.ts · sb_7f3a × sb_9d21 · both proceed');
        st(3200, () => this._feed('verdict', 'verdict · co_located · different intents, both branches keep speed (async · 2.1s)'));
      });
      const denialLoop = () => st(this.denialPeriod, () => { this._denialEvent(); denialLoop(); });
      st(20000, () => { this._denialEvent(); denialLoop(); });
      this._simTimers.push(setInterval(() => { this.room.p95 = +(6.8 + Math.random() * 5.4).toFixed(1); }, 3000));
      this._simTimers.push(setInterval(() => this._contractTick(), 1000));
    }
    _stopSim() { this._simTimers.forEach(h => { clearTimeout(h); clearInterval(h); }); this._simTimers = []; }
    _event(kind, text) { this.room.lastEventAt = now(); this._feed(kind, text); }
    _feed(kind, text) {
      const e = { at: now(), kind, text };
      this.room.feed.unshift(e); if (this.room.feed.length > 80) this.room.feed.pop();
      this.dispatchEvent(new CustomEvent('sb-feed', { detail: e, bubbles: true, composed: true }));
    }
    _editEvent() {
      const [path, sid, add, del] = EDITS[this._editI++ % EDITS.length];
      const s = this.room.sessions.find(s => s.id === sid); if (!s) return;
      s.lastEditAt = now();
      const f = this.room.files.find(f => f.path === path);
      const renew = Math.random() < .3 && f;
      this._event('edit', renew ? `lease renewed · ${path} → ${sid} · 30m` : `edit · ${path} · ${sid} (+${add} −${del}) · fast path ${(5 + Math.random() * 6).toFixed(0)}ms`);
    }
    _mergeEvent() {
      const [sid, what] = MERGES[this._mergeI++ % MERGES.length];
      const sha = SHAS[this._shaI++ % SHAS.length];
      if (this.scenario === 'build-unknown') { this._event('merge', `merge landed · ${what} · build: unknown · no gate configured`); return; }
      this.room.build = { state: 'green', sha, checks: 96 };
      this._event('merge', `merge gated · ${what} → switchboard/live @ ${sha} · green (96 checks)`);
    }
    _contractTick() {
      const r = this.room;
      const c = r.contracts.find(c => c.state === 'settling');
      if (c && now() >= c.settleAt) {
        c.state = 'settled'; c.settledAt = now();
        this._event('contract', `contract settled · ${c.sig.split('(')[0]}() · silence is consent`);
        this._wake();
        const h = setTimeout(() => {
          r.contracts.unshift({ id: 'c_srch' + (this._cI = (this._cI || 0) + 1), sig: 'SearchDoc v3 { id, tokens[], boost }', state: 'settling', settleAt: now() + 120000, proposer: 'sb_c44e', consumers: ['sb_9d21'], acks: 1, objections: 0, x: 230, y: 20, defines: 'src/search/indexer.ts' });
          r.contracts = r.contracts.slice(0, 3);
          this._buildGraph(); this._wake();
          this._event('contract', 'contract proposed · SearchDoc v3 · settling window 2m · consumers may object');
        }, 34000); this._simTimers.push(h);
      }
    }
    _denialEvent() {
      if (this.mini) return;
      const d = DENIALS[this._denialI++ % DENIALS.length];
      this.room.denialAt = now();
      this._event('deny', d.words.split('\n')[0] + ' · ' + d.words.split('\n')[1]);
      this.transients.push({ a: d.by, b: d.file, kind: 'deny', born: now(), ttl: 25000 });
      this._takeover(d.words);
      this.dispatchEvent(new CustomEvent('sb-denial', { detail: d, bubbles: true, composed: true }));
      this._wake();
    }
    _takeover(words) {
      const o = this.overlay;
      o.innerHTML = '';
      const card = document.createElement('div');
      card.style.cssText = `max-width:560px;margin:0 24px;background:#101010;border:1px solid ${rgba(T.red, .5)};border-top:2px solid ${T.red};border-radius:6px;padding:22px 26px;font:400 ${this.posture === 'projector' ? 15 : 13}px/1.7 ${MONO};color:${T.hi};white-space:pre-wrap;box-shadow:0 24px 80px rgba(0,0,0,.6);`;
      const lines = words.split('\n');
      card.innerHTML = `<div style="color:${T.red};font-weight:700;letter-spacing:.08em;margin-bottom:8px">${lines[0]}</div><div style="color:${T.mid}">${lines.slice(1).join('<br>')}</div>`;
      o.appendChild(card);
      o.style.display = 'flex';
      requestAnimationFrame(() => o.style.opacity = '1');
      clearTimeout(this._takeoverH);
      this._takeoverH = setTimeout(() => { o.style.opacity = '0'; setTimeout(() => o.style.display = 'none', 260); }, 3000);
    }

    /* ---- public API ---- */
    setScenario(s) {
      if (!s || s === this.scenario) return;
      this.scenario = s;
      this._stopSim();
      const r = this.room;
      if (s === 'empty') { this.focusId = null; this._emitState(); }
      else if (s === 'unreachable') { this.retries = 0; this._feed('hub', 'hub unreachable · failing open: local tiers hold, leases honored from cache'); }
      else if (s === 'stale') { r.lastEventAt = now() - 4 * 60000; }
      else { r.lastEventAt = now(); if (s === 'build-unknown') { r.build = { state: 'unknown', sha: null, checks: null }; this._feed('hub', 'gate removed · build: unknown · the board will not claim a check nobody ran'); } else { r.build = { state: 'green', sha: 'a41f0c2', checks: 96 }; } this._startSim(); }
      this._wake(); this._emitState();
    }
    setPosture(p) { this.posture = p; this._wake(); this._emitState(); }
    setDenialPeriod(sec) { this.denialPeriod = Math.max(15, sec) * 1000; }
    focusNode(id) { this.focusId = this.byId[id] ? id : null; this._wake(); this._emitState(); }
    clearFocus() { this.focusId = null; this._wake(); this._emitState(); }
    steer(sessionId, text) {
      const tr = this.room.transcripts[sessionId]; if (!tr || !text) return false;
      tr.push(['op', text]);
      this._event('steer', `steer → ${sessionId} · operator o_31ac`);
      const h = setTimeout(() => { tr.push(['agent', 'Acknowledged · folding that into the current step.']); this._emitState(); }, 1400);
      this._simTimers.push(h);
      this._emitState(); return true;
    }
    getSnapshot() { return this._snapshot(); }
    demoDenial() { this._denialEvent(); }
    _backfill() {
      const r = this.room; const t = now();
      r.transcripts = JSON.parse(JSON.stringify(TRANSCRIPTS));
      const past = [
        [16, 'hub', 'hub live on :7420 · 3 machines enrolled · fails open'],
        [15, 'lease', 'lease granted · src/payments/refunds.ts → sb_7f3a (first edit, silent)'],
        [14, 'contract', 'contract settled · RefundEvent v2 · late joiners inherit it as fact'],
        [12, 'reap', 'reaped sb_e0b7 · branch squash-merged through the gate · green · unattended'],
        [11, 'lease', 'lease granted · src/auth/session.ts → sb_9d21'],
        [9, 'merge', 'merge gated · ledger: quarantine flaky test → switchboard/live @ a41f0c2 · green (96 checks)'],
        [7, 'contract', 'contract proposed · getUserBadge(userId): Badge · settling window'],
        [5, 'verdict', 'verdict · co_located · src/auth/session.ts · sb_7f3a × sb_9d21'],
        [3, 'lease', 'lease granted · src/search/tokenizer.ts → sb_c44e'],
        [1, 'edit', 'edit · src/search/indexer.ts · sb_c44e (+54 −17) · fast path 7ms'],
      ];
      past.reverse().forEach(([m, kind, text]) => r.feed.unshift({ at: t - m * 60000, kind, text }));
    }
    _snapshot() {
      const r = this.room; const stale = this._staleness();
      const settling = r.contracts.find(c => c.state === 'settling');
      return {
        scenario: this.scenario, posture: this.posture, repo: r.repo, hub: r.hub,
        sessions: r.sessions.map(s => ({ ...s })), ghost: { ...r.ghost },
        tasks: r.tasks.map(t => ({ ...t })),
        contracts: r.contracts.map(c => ({ ...c, remaining: c.state === 'settling' ? Math.max(0, Math.round((c.settleAt - now()) / 1000)) : 0 })),
        files: r.files.map(f => ({ ...f })),
        build: { ...r.build }, p95: r.p95,
        lastEventAt: r.lastEventAt, staleness: stale, denialAt: r.denialAt,
        settlingRemaining: settling ? Math.max(0, Math.round((settling.settleAt - now()) / 1000)) : null,
        asleep: this.asleep, focusId: this.focusId,
        transcripts: r.transcripts, feed: r.feed.slice(0, 60),
      };
    }
    _emitState() { this.dispatchEvent(new CustomEvent('sb-state', { detail: this._snapshot(), bubbles: true, composed: true })); }

    /* ---- input ---- */
    _bindPointer() {
      const cv = this.canvas;
      const ptrs = new Map();
      let drag = null, panStart = null, pinch0 = 0, k0 = 1, moved = false;
      const toWorld = (px, py) => { const rc = cv.getBoundingClientRect(); const cx = rc.width / 2, cy = rc.height / 2; return [(px - rc.left - cx - this.cam.x) / this.cam.k, (py - rc.top - cy - this.cam.y) / this.cam.k]; };
      const hit = (px, py) => {
        const [wx, wy] = toWorld(px, py);
        let best = null, bd = 1e9;
        for (const n of this.nodes) { const d = Math.hypot(n.x - wx, n.y - wy); if (d < Math.max(16, n.r + 9) / Math.sqrt(this.cam.k) && d < bd) { bd = d; best = n; } }
        return best;
      };
      cv.addEventListener('pointerdown', (e) => {
        cv.setPointerCapture(e.pointerId);
        ptrs.set(e.pointerId, [e.clientX, e.clientY]);
        if (ptrs.size === 2) { const a = [...ptrs.values()]; pinch0 = Math.hypot(a[0][0] - a[1][0], a[0][1] - a[1][1]); k0 = this.cam.k; drag = null; panStart = null; return; }
        moved = false;
        const n = hit(e.clientX, e.clientY);
        if (n) { drag = n; n.pinned = true; }
        else panStart = { x: e.clientX - this.cam.x, y: e.clientY - this.cam.y };
        this._wake();
      });
      cv.addEventListener('pointermove', (e) => {
        if (ptrs.has(e.pointerId)) ptrs.set(e.pointerId, [e.clientX, e.clientY]);
        if (ptrs.size === 2) { const a = [...ptrs.values()]; const d = Math.hypot(a[0][0] - a[1][0], a[0][1] - a[1][1]); this.cam.k = clamp(k0 * d / (pinch0 || d), .35, 2.6); this._wake(); return; }
        if (drag) { const [wx, wy] = toWorld(e.clientX, e.clientY); drag.x = wx; drag.y = wy; drag.vx = drag.vy = 0; moved = true; this._wake(); return; }
        if (panStart) { this.cam.x = e.clientX - panStart.x; this.cam.y = e.clientY - panStart.y; moved = true; this._wake(); return; }
        const n = hit(e.clientX, e.clientY);
        cv.style.cursor = n ? 'pointer' : 'default';
        if ((n && n.id) !== this.hoverId) { this.hoverId = n ? n.id : null; this._hoverCard(n, e); this._wake(); }
        else if (n) this._placeCard(e);
      });
      const up = (e) => {
        ptrs.delete(e.pointerId);
        if (drag && !moved) { this.focusId = this.focusId === drag.id ? null : drag.id; drag.pinned = false; this._emitState(); }
        if (!drag && !moved && panStart === null) { }
        if (panStart && !moved) { this.focusId = null; this._emitState(); }
        drag = null; panStart = null; this._wake();
      };
      cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
      cv.addEventListener('dblclick', (e) => { const n = hit(e.clientX, e.clientY); if (n) { n.pinned = false; this._wake(); } });
      cv.addEventListener('wheel', (e) => {
        if (this.mini) return;
        e.preventDefault();
        const rc = cv.getBoundingClientRect(); const cx = rc.width / 2, cy = rc.height / 2;
        const px = e.clientX - rc.left - cx, py = e.clientY - rc.top - cy;
        const k1 = clamp(this.cam.k * Math.exp(-e.deltaY * 0.0012), .35, 2.6);
        this.cam.x = px - (px - this.cam.x) * (k1 / this.cam.k);
        this.cam.y = py - (py - this.cam.y) * (k1 / this.cam.k);
        this.cam.k = k1; this._wake();
      }, { passive: false });
      cv.addEventListener('pointerleave', () => { this.hoverId = null; this.card.style.opacity = '0'; this._wake(); });
    }
    _bindKeys() {
      if (this.mini) return;
      this.canvas.addEventListener('keydown', (e) => {
        const order = this.nodes.filter(n => n.kind === 'session' || n.kind === 'ghost').concat(this.nodes.filter(n => n.kind !== 'session' && n.kind !== 'ghost'));
        const i = order.findIndex(n => n.id === this.focusId);
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { e.preventDefault(); this.focusId = order[(i + 1) % order.length].id; this._emitState(); this._wake(); }
        else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { e.preventDefault(); this.focusId = order[(i - 1 + order.length) % order.length].id; this._emitState(); this._wake(); }
        else if (e.key === 'Enter' && this.focusId) { this.dispatchEvent(new CustomEvent('sb-open', { detail: { id: this.focusId, kind: (this.byId[this.focusId] || {}).kind }, bubbles: true, composed: true })); }
        else if (e.key === 'Escape') { this.focusId = null; this._emitState(); this._wake(); }
      });
    }
    _hoverCard(n, e) {
      const c = this.card;
      if (!n) { c.style.opacity = '0'; return; }
      const dim = (s) => `<span style="color:${T.dim}">${s}</span>`;
      const row = (k, v, col) => `<div style="display:flex;gap:10px;justify-content:space-between"><span style="color:${T.dim}">${k}</span><span style="color:${col || T.hi};text-align:right">${v}</span></div>`;
      let html = '';
      if (n.kind === 'session') {
        const s = n.ref;
        html = `<div style="color:${T.acc};font-weight:700;margin-bottom:6px">${s.id} ${dim('· session')}</div>` +
          row('operator', s.who + ' · ' + s.machine) + row('task', (this.room.tasks.find(t => t.id === s.taskId) || {}).name || '·') +
          row('branch', s.branch) + row('holds', s.files.length + ' leases') + row('last edit', agoStr(s.lastEditAt) + ' ago', T.acc);
      } else if (n.kind === 'ghost') {
        const g = n.ref;
        html = `<div style="color:${T.dim};font-weight:700;margin-bottom:6px">${g.id} ${dim('· reaped')}</div>` +
          row('was', g.who + ' · ' + g.machine) + row('reaped', agoStr(g.reapedAt) + ' ago') + row('branch', g.branch + ' → landed green', T.acc) + row('attended', 'no · reaper gate', T.mid);
      } else if (n.kind === 'task') {
        const t = n.ref;
        html = `<div style="color:${T.amber};font-weight:700;margin-bottom:6px">${t.id} ${dim('· task')}</div>` + row('name', t.name) +
          row('state', t.state, t.state === 'running' ? T.amber : t.state === 'queued' ? T.mid : T.acc) +
          (t.session ? row('session', t.session) : '') + (t.sha ? row('landed', '@ ' + t.sha + ' · green', T.acc) : '');
      } else if (n.kind === 'file') {
        const f = n.ref;
        html = `<div style="color:${T.hi};font-weight:700;margin-bottom:6px;word-break:break-all">${f.path}</div>` +
          row('lease', f.holder, T.acc) + row('granted', agoStr(f.grantedAt) + ' ago · silent') + row('ttl', f.ttlMin + 'm remaining') +
          (f.overlap ? row('overlap', f.overlap.withS + ' · ' + f.overlap.verdict, T.amber) + `<div style="margin-top:4px;color:${T.dim}">${f.overlap.note}</div>` : '');
      } else if (n.kind === 'contract') {
        const c2 = n.ref;
        html = `<div style="color:${T.cyan};font-weight:700;margin-bottom:6px">${c2.id} ${dim('· contract')}</div>` +
          `<div style="color:${T.hi};margin-bottom:4px">${c2.sig}</div>` +
          (c2.state === 'settling' ? row('settling', Math.max(0, Math.round((c2.settleAt - now()) / 1000)) + 's · silence is consent', T.cyan) : row('settled', agoStr(c2.settledAt) + ' ago · inherited as fact', T.acc)) +
          row('proposer', c2.proposer) + row('consumers', c2.consumers.join(' '));
      }
      c.innerHTML = html;
      c.style.opacity = '1';
      this._placeCard(e);
    }
    _placeCard(e) {
      const rc = this.getBoundingClientRect();
      const x = clamp(e.clientX - rc.left + 16, 8, rc.width - 296);
      const y = clamp(e.clientY - rc.top + 14, 8, rc.height - 170);
      this.card.style.left = x + 'px'; this.card.style.top = y + 'px';
    }

    /* ---- physics + render loop ---- */
    _resize() {
      const rc = this.getBoundingClientRect();
      const dpr = Math.min(devicePixelRatio || 1, innerWidth < 720 ? 1.25 : 2);
      this.canvas.width = Math.max(1, rc.width * dpr); this.canvas.height = Math.max(1, rc.height * dpr);
      this._dpr = dpr; this._w = rc.width; this._h = rc.height;
      if (this.mini) this.cam.k = clamp(rc.width / 1150, .38, .75);
      else this.cam.k = clamp(Math.min(rc.width / 1250, rc.height / 950), .45, 1.1);
      this._drawOnce();
    }
    _wake() {
      this._lastActive = now();
      if (this._raf) return;
      this.asleep = false;
      const loop = () => {
        this._raf = 0;
        const busy = this._step();
        this._draw();
        if (busy) this._raf = requestAnimationFrame(loop);
        else { this.asleep = true; this._emitState(); }
      };
      this._raf = requestAnimationFrame(loop);
    }
    _drawOnce() { if (!this._raf && this.ctx) { try { this._draw(); } catch (e) { } } }
    _step() {
      const dtar = this._desatTarget || 0;
      this.desat += (dtar - this.desat) * 0.04; if (Math.abs(this.desat - dtar) < .01) this.desat = dtar;
      const darkT = this.scenario === 'unreachable' ? 1 : 0;
      this.dark += (darkT - this.dark) * 0.06; if (Math.abs(this.dark - darkT) < .01) this.dark = darkT;
      this.transients = this.transients.filter(t => now() - t.born < t.ttl);
      let kinetic = 0;
      if (this.scenario !== 'empty') {
        const N = this.nodes;
        for (let i = 0; i < N.length; i++) {
          const a = N[i];
          for (let j = i + 1; j < N.length; j++) {
            const b = N[j];
            let dx = a.x - b.x, dy = a.y - b.y; let d2 = dx * dx + dy * dy; if (d2 < 1) d2 = 1;
            const d = Math.sqrt(d2); let f = Math.min(2600 / d2, 3);
            if (a.kind === 'contract' && b.kind === 'contract') f *= 3.2;
            dx /= d; dy /= d;
            if (!a.pinned) { a.vx += dx * f; a.vy += dy * f; }
            if (!b.pinned) { b.vx -= dx * f; b.vy -= dy * f; }
          }
        }
        for (const e of this.edges) {
          const a = this.byId[e.a], b = this.byId[e.b]; if (!a || !b) continue;
          let dx = b.x - a.x, dy = b.y - a.y; const d = Math.hypot(dx, dy) || 1;
          const f = (d - e.rest) * 0.018; dx /= d; dy /= d;
          if (!a.pinned) { a.vx += dx * f; a.vy += dy * f; }
          if (!b.pinned) { b.vx -= dx * f; b.vy -= dy * f; }
        }
        const driftOK = !this.reduced && this.scenario !== 'stale' && !this.dark;
        for (const n of this.nodes) {
          if (n.pinned) continue;
          n.vx += (n.ax - n.x) * 0.004; n.vy += (n.ay - n.y) * 0.004;
          if (driftOK) { n.vx += (Math.random() - .5) * 0.012; n.vy += (Math.random() - .5) * 0.012; }
          n.vx *= 0.86; n.vy *= 0.86;
          n.x += n.vx; n.y += n.vy;
          kinetic = Math.max(kinetic, Math.abs(n.vx) + Math.abs(n.vy));
        }
      }
      const anims = !this.reduced && this.scenario !== 'stale' && this.scenario !== 'unreachable' && this.scenario !== 'empty' &&
        (this.room.sessions.some(s => s.state === 'live') || this.room.tasks.some(t => t.state === 'running'));
      const busy = anims || this.transients.length > 0 || kinetic > 0.05 || Math.abs(this.desat - dtar) > .01 || Math.abs(this.dark - darkT) > .01 || (now() - this._lastActive < 400);
      return busy;
    }
    _col(hex, aMul) {
      let c = hex;
      if (this.desat > 0.01) c = mix(hex, '#5A5A5A', this.desat * .85);
      return aMul >= 1 ? c : rgba(c.startsWith('#') ? c : hex, aMul);
    }
    _draw() {
      const ctx = this.ctx; if (!ctx) return;
      const w = this._w, h = this._h, dpr = this._dpr || 1;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = T.bg; ctx.fillRect(0, 0, w, h);
      const cx = w / 2 + this.cam.x, cy = h / 2 + this.cam.y, k = this.cam.k;
      const X = (x) => cx + x * k, Y = (y) => cy + y * k;
      for (const s of this._stars) { ctx.fillStyle = `rgba(233,233,233,${s.a * (1 - this.dark * .7)})`; ctx.fillRect(cx * .0 + w / 2 + (s.x + this.cam.x * .25) * .5, h / 2 + (s.y + this.cam.y * .25) * .5, s.s, s.s); }
      if (this.scenario === 'empty') { return; }
      const t = now();
      const focus = this.focusId ? this._neighbors(this.focusId) : null;
      const alphaOf = (id) => { let a = focus ? (focus.has(id) ? 1 : 0.12) : 1; return a * (1 - this.dark * 0.8); };
      ctx.lineWidth = 1;
      const edgeStyle = { lease: [rgba(T.acc, .16), []], assign: [rgba(T.amber, .2), []], contract: [rgba(T.cyan, .2), [2, 5]], defines: [rgba(T.cyan, .12), [1, 4]] };
      for (const e of this.edges) {
        const a = this.byId[e.a], b = this.byId[e.b]; if (!a || !b) continue;
        const al = Math.min(alphaOf(e.a), alphaOf(e.b));
        const [col, dash] = edgeStyle[e.kind] || edgeStyle.lease;
        ctx.strokeStyle = this.desat > .01 ? rgba('#5A5A5A', .18 * al / Math.max(al, .0001) * al) : col;
        ctx.globalAlpha = al;
        ctx.setLineDash(dash);
        ctx.beginPath(); ctx.moveTo(X(a.x), Y(a.y)); ctx.lineTo(X(b.x), Y(b.y)); ctx.stroke();
      }
      ctx.setLineDash([]);
      for (const tr of this.transients) {
        const a = this.byId[tr.a], b = this.byId[tr.b]; if (!a || !b) continue;
        const age = (t - tr.born) / tr.ttl;
        const fade = age > .8 ? (1 - age) / .2 : 1;
        ctx.strokeStyle = rgba(T.red, .85 * fade); ctx.lineWidth = 1.5;
        ctx.setLineDash([7, 6]); ctx.lineDashOffset = this.reduced ? 0 : -(t / 40) % 26;
        ctx.globalAlpha = Math.min(alphaOf(tr.a), alphaOf(tr.b));
        ctx.beginPath(); ctx.moveTo(X(a.x), Y(a.y)); ctx.lineTo(X(b.x), Y(b.y)); ctx.stroke();
        ctx.setLineDash([]); ctx.lineWidth = 1;
      }
      const lblScale = this.posture === 'projector' ? 1.2 : 1;
      const label = (x, y, main, sub, col) => {
        if (this.mini && k < .5) return;
        ctx.textAlign = 'center';
        ctx.font = `500 ${Math.round(10 * lblScale)}px ${MONO}`;
        ctx.fillStyle = col; ctx.fillText(main, x, y);
        if (sub) { ctx.font = `400 ${Math.round(9 * lblScale)}px ${MONO}`; ctx.fillStyle = this._col(T.dim, 1); ctx.fillText(sub, x, y + 12 * lblScale); }
      };
      for (const n of this.nodes) {
        const al = alphaOf(n.id); ctx.globalAlpha = al;
        const x = X(n.x), y = Y(n.y);
        if (n.kind === 'session') {
          const live = n.ref.state === 'live' && this.scenario !== 'stale' && !this.dark;
          const breathe = live && !this.reduced ? Math.sin(t / 850 + n.x) : 0;
          ctx.fillStyle = this._col('#0E1A16', 1);
          ctx.strokeStyle = this._col(T.acc, 1);
          ctx.beginPath(); ctx.arc(x, y, n.r * k + 0, 0, 7); ctx.fill(); ctx.stroke();
          ctx.fillStyle = this._col(T.acc, 1);
          ctx.beginPath(); ctx.arc(x, y, 3, 0, 7); ctx.fill();
          ctx.strokeStyle = rgba(T.acc, live ? .45 + .25 * breathe : .25);
          if (this.desat > .01) ctx.strokeStyle = rgba('#5A5A5A', .3);
          ctx.beginPath(); ctx.arc(x, y, (n.r + 7 + breathe * 1.4) * k, 0, 7); ctx.stroke();
          label(x, y + (n.r + 20) * k + 8, n.ref.id, n.ref.machine, this._col(T.hi, 1));
        } else if (n.kind === 'ghost') {
          ctx.strokeStyle = this._col(T.ghost, 1); ctx.setLineDash([4, 4]);
          ctx.beginPath(); ctx.arc(x, y, n.r * k, 0, 7); ctx.stroke(); ctx.setLineDash([]);
          label(x, y + (n.r + 14) * k + 8, n.ref.id, 'reaped · landed green', this._col(T.dim, 1));
        } else if (n.kind === 'task') {
          const r = n.r * k;
          ctx.save(); ctx.translate(x, y); ctx.rotate(Math.PI / 4);
          const running = n.ref.state === 'running';
          ctx.fillStyle = n.ref.state === 'merged' || (n.ref.state || '').startsWith('landed') ? this._col('#12281C', 1) : this._col('#101010', 1);
          ctx.strokeStyle = this._col(running ? T.amber : n.ref.state === 'queued' ? T.dim : T.acc, 1);
          ctx.beginPath(); ctx.rect(-r * .72, -r * .72, r * 1.44, r * 1.44); ctx.fill(); ctx.stroke();
          ctx.restore();
          if (running && !this.reduced && this.scenario !== 'stale' && !this.dark) {
            ctx.strokeStyle = rgba(T.amber, .8); ctx.lineWidth = 1.5;
            const a0 = (t / 640) % (Math.PI * 2);
            ctx.beginPath(); ctx.arc(x, y, r + 6, a0, a0 + Math.PI * .6); ctx.stroke(); ctx.lineWidth = 1;
          }
          label(x, y + r + 20, n.ref.short, n.ref.state, this._col(T.mid, 1));
        } else if (n.kind === 'file') {
          const r = Math.max(3, n.r * k + 1);
          ctx.fillStyle = this._col(T.file, 1);
          ctx.fillRect(x - r, y - r, r * 2, r * 2);
          if (n.ref.overlap) { ctx.strokeStyle = this._col(T.amber, 1); ctx.strokeRect(x - r - 3, y - r - 3, r * 2 + 6, r * 2 + 6); }
          const parts = n.ref.path.split('/');
          label(x, y + r + 14, parts.slice(-2).join('/'), null, this._col(T.mid, .9) && this._col(T.file, 1));
        } else if (n.kind === 'contract') {
          const r = n.r * k;
          ctx.strokeStyle = this._col(T.cyan, 1);
          ctx.fillStyle = this._col('#0B181D', 1);
          ctx.beginPath();
          for (let i = 0; i < 6; i++) { const a = Math.PI / 6 + i * Math.PI / 3; const px = x + Math.cos(a) * r, py = y + Math.sin(a) * r; i ? ctx.lineTo(px, py) : ctx.moveTo(px, py); }
          ctx.closePath(); ctx.fill(); ctx.stroke();
          if (n.ref.state === 'settling') {
            const rem = Math.max(0, (n.ref.settleAt - t) / 1000);
            const frac = clamp(rem / 120, 0, 1);
            ctx.strokeStyle = rgba(T.cyan, .9);
            ctx.beginPath(); ctx.arc(x, y, r + 5, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * frac); ctx.stroke();
          }
          label(x, y + r + 18, n.ref.sig.split('(')[0] + (n.ref.sig.includes('(') ? '()' : ''), n.ref.state === 'settling' ? 'settling' : 'settled · fact', this._col(T.cyan, 1));
        }
      }
      ctx.globalAlpha = 1;
      if (this.dark > .02) {
        ctx.fillStyle = `rgba(3,6,7,${this.dark * .55})`; ctx.fillRect(0, 0, w, h);
      }
    }
  }
  customElements.define('sb-board', SBBoard);
})();
