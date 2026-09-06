/* sb-duel.js — two MacBooks, two agents, one file.
   A scripted, looping terminal scene: Maya (Claude Code) and Dev (Cursor) both edit
   src/auth/session.ts. Switchboard leases the first edit silently, lets the second
   through with the facts, refuses the third only once a verdict says the two changes
   contradict each other, and lands both green in the end. Sleeps off-screen;
   reduced motion renders the final frame. The terminals are liquid-glass windows on
   a macOS-style desktop; the hub sits between the machines and narrates. */
(function () {
  if (customElements.get('sb-duel')) return;
  const G = '#35F096', R = '#FF5C5C', CY = '#3DC8F5', AM = '#F5B83D', HI = '#EDEDED', MID = '#A3A3A3', DIM = '#707070';
  const SPIN = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  const CSS = `
  .sbd{display:grid;grid-template-columns:1fr 208px 1fr;gap:22px;align-items:center}
  @media (max-width:900px){.sbd{grid-template-columns:1fr;gap:26px}.sbd-hub{order:1}.sbd-mac[data-side=a]{order:0}.sbd-mac[data-side=b]{order:2}}
  .sbd-mac{position:relative;--k:1}
  .sbd-lid{position:relative;border-radius:18px 18px 7px 7px;padding:9px 9px 11px;background:linear-gradient(180deg,#4a4a50,#2a2a2f 40%,#1f1f24);box-shadow:0 40px 90px rgba(0,0,0,.6),inset 0 1px 0 rgba(255,255,255,.28),inset 0 -1px 0 rgba(0,0,0,.6)}
  .sbd-bezel{border-radius:12px 12px 4px 4px;background:#050506;padding:7px 7px 10px;position:relative}
  .sbd-screen{position:relative;overflow:hidden;border-radius:8px 8px 3px 3px;aspect-ratio:16/10;background:radial-gradient(120% 80% at 18% 0%,rgba(53,240,150,.30),transparent 55%),radial-gradient(90% 70% at 92% 100%,rgba(61,200,245,.24),transparent 55%),linear-gradient(160deg,#1a2230 0%,#0c1119 55%,#07090e 100%)}
  .sbd-mac[data-side=b] .sbd-screen{background:radial-gradient(120% 80% at 82% 0%,rgba(61,200,245,.28),transparent 55%),radial-gradient(90% 70% at 8% 100%,rgba(245,184,61,.16),transparent 55%),linear-gradient(200deg,#1d1f2e 0%,#0e1018 55%,#08090d 100%)}
  .sbd-menubar{position:absolute;top:0;left:0;right:0;height:calc(16px*var(--k));display:flex;align-items:center;gap:calc(9px*var(--k));padding:0 calc(10px*var(--k));background:rgba(255,255,255,.08);-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px);font-family:-apple-system,'Schibsted Grotesk',sans-serif;font-size:calc(7.5px*var(--k));color:#e6e6ea;z-index:2}
  .sbd-menubar b{font-weight:700}.sbd-menubar i{font-style:normal;opacity:.6}.sbd-menubar .sp{flex:1}
  .sbd-notch{position:absolute;top:0;left:50%;transform:translateX(-50%);width:18%;min-width:44px;height:calc(15px*var(--k));background:#050506;border-radius:0 0 8px 8px;z-index:3}
  .sbd-term{position:absolute;left:calc(14px*var(--k));right:calc(14px*var(--k));top:calc(26px*var(--k));bottom:calc(30px*var(--k));border-radius:calc(12px*var(--k));overflow:hidden;display:flex;flex-direction:column;z-index:2;
    background:rgba(14,16,22,.52);-webkit-backdrop-filter:blur(18px) saturate(160%);backdrop-filter:blur(18px) saturate(160%);
    border:1px solid rgba(255,255,255,.18);box-shadow:inset 0 1px 0 rgba(255,255,255,.24),inset 0 -1px 0 rgba(0,0,0,.35),0 18px 40px rgba(0,0,0,.45)}
  .sbd-term::after{content:'';position:absolute;inset:0;pointer-events:none;background:linear-gradient(115deg,rgba(255,255,255,.10) 0%,rgba(255,255,255,.025) 28%,transparent 46%);border-radius:inherit}
  .sbd-th{display:flex;align-items:center;gap:calc(5px*var(--k));padding:calc(6px*var(--k)) calc(9px*var(--k));border-bottom:1px solid rgba(255,255,255,.08);background:rgba(255,255,255,.03)}
  .sbd-th i{width:calc(8px*var(--k));height:calc(8px*var(--k));border-radius:50%;display:block}
  .sbd-th span{flex:1;text-align:center;font-family:'JetBrains Mono',monospace;font-size:calc(8px*var(--k));color:#9a9aa2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .sbd-tb{flex:1;min-height:0;display:flex;flex-direction:column;justify-content:flex-end;gap:calc(2px*var(--k));padding:calc(8px*var(--k)) calc(11px*var(--k)) calc(10px*var(--k));font-family:'JetBrains Mono',monospace;font-size:calc(9.4px*var(--k));line-height:1.65;color:${MID};overflow:hidden}
  .sbd-ln{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:none;transition:opacity .35s}
  .sbd-ln.sb{border-left:2px solid rgba(255,255,255,.18);padding-left:calc(7px*var(--k));margin:calc(2px*var(--k)) 0}
  .sbd-ln.sb.g{border-color:${G}}.sbd-ln.sb.am{border-color:${AM}}.sbd-ln.sb.cy{border-color:${CY}}
  .sbd-ln.sb.r{border-color:${R};background:rgba(255,92,92,.10);border-radius:0 6px 6px 0;padding-top:calc(2px*var(--k));padding-bottom:calc(2px*var(--k))}
  .sbd-dock{position:absolute;left:50%;bottom:calc(5px*var(--k));transform:translateX(-50%);display:flex;gap:calc(4px*var(--k));padding:calc(3px*var(--k)) calc(6px*var(--k));border-radius:calc(9px*var(--k));background:rgba(255,255,255,.10);border:1px solid rgba(255,255,255,.14);-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px);z-index:2}
  .sbd-dock i{width:calc(9px*var(--k));height:calc(9px*var(--k));border-radius:calc(2.5px*var(--k));display:block}
  .sbd-hinge{width:98%;height:3px;margin:0 auto;background:#0a0a0b}
  .sbd-base{position:relative;width:100%;box-sizing:border-box;height:calc(12px*var(--k));background:linear-gradient(180deg,#3d3d43,#2a2a2f 60%,#1c1c20);border:1px solid #4a4a50;border-top:none;border-radius:2px 2px 14px 14px;box-shadow:0 26px 50px rgba(0,0,0,.55)}
  .sbd-base::after{content:'';position:absolute;left:50%;top:0;transform:translateX(-50%);width:16%;height:calc(4px*var(--k));background:#0c0c0e;border-radius:0 0 6px 6px}
  .sbd-shadow{width:86%;height:14px;margin:4px auto 0;background:radial-gradient(50% 100% at 50% 0%,rgba(0,0,0,.55),transparent 70%)}
  .sbd-label{margin-top:10px;text-align:center;font-family:'JetBrains Mono',monospace;font-size:10px;letter-spacing:.16em;color:${DIM};text-transform:uppercase}
  .sbd-label b{color:${MID};font-weight:500}
  .sbd-hub{position:relative;display:flex;flex-direction:column;align-items:center;gap:8px;padding:18px 14px;border-radius:18px;background:rgba(255,255,255,.035);border:1px solid rgba(255,255,255,.14);box-shadow:inset 0 1px 0 rgba(255,255,255,.10);-webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px);text-align:center;min-width:0}
  .sbd-ring{position:relative;width:54px;height:54px;display:grid;place-items:center}
  .sbd-ring::before{content:'';position:absolute;inset:-6px;border-radius:50%;border:1px dashed rgba(53,240,150,.4);animation:sbd-spin 14s linear infinite}
  .sbd-ring::after{content:'';position:absolute;inset:-18px;border-radius:50%;background:radial-gradient(circle,rgba(53,240,150,.16),transparent 62%);z-index:-1}
  @keyframes sbd-spin{to{transform:rotate(360deg)}}
  .sbd-hub-t{font-weight:800;font-size:10.5px;letter-spacing:.2em;color:${HI};font-family:'Schibsted Grotesk',system-ui,sans-serif}
  .sbd-hub-r{font-family:'JetBrains Mono',monospace;font-size:9px;letter-spacing:.12em;color:${DIM}}
  .sbd-ev{width:100%;display:flex;flex-direction:column;gap:5px;margin-top:6px;font-family:'JetBrains Mono',monospace;font-size:9.5px;line-height:1.5;text-align:left}
  .sbd-ev div{padding:6px 8px;border-radius:8px;background:rgba(0,0,0,.28);border:1px solid rgba(255,255,255,.07);color:${MID};overflow:hidden;text-overflow:ellipsis;transition:opacity .4s}
  .sbd-ev div:nth-child(2){opacity:.55}.sbd-ev div:nth-child(3){opacity:.3}
  .sbd-ev b{font-weight:500}
  .sbd-bar{display:flex;justify-content:center;align-items:center;gap:14px;margin-top:22px;font-family:'JetBrains Mono',monospace;font-size:10px;letter-spacing:.12em;color:${DIM}}
  .sbd-bar button{font:inherit;letter-spacing:inherit;color:${MID};background:none;border:1px solid rgba(255,255,255,.14);border-radius:999px;padding:6px 12px;cursor:pointer}
  .sbd-bar button:hover{color:${HI};border-color:rgba(255,255,255,.3)}
  @media (prefers-reduced-motion:reduce){.sbd-ring::before{animation:none}}
  `;
  const A = (el, kf, o) => { try { return el.animate(kf, o); } catch (e) { return null; } };
  const LOGO = `<svg width="30" height="30" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="6.5" stroke="${G}" stroke-width="1.4"/><circle cx="12" cy="12" r="2.1" fill="${G}"/><line x1="16.6" y1="7.4" x2="19.2" y2="4.8" stroke="${G}" stroke-width="1.4"/><line x1="7.4" y1="16.6" x2="4.8" y2="19.2" stroke="${G}" stroke-width="1.4"/><line x1="16.6" y1="16.6" x2="19.2" y2="19.2" stroke="${G}" stroke-width="1.4"/><circle cx="20.3" cy="3.7" r="1.5" fill="${G}"/><circle cx="3.7" cy="20.3" r="1.5" fill="${G}"/><circle cx="20.3" cy="20.3" r="1.5" fill="${G}"/></svg>`;

  class SBDuel extends HTMLElement {
    connectedCallback() {
      if (this._b) return; this._b = 1;
      if (!document.getElementById('sbd-css')) { const s = document.createElement('style'); s.id = 'sbd-css'; s.textContent = CSS; document.head.appendChild(s); }
      this.reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
      this.style.display = 'block';
      this._gen = 0; this._tm = [];
      this._build();
      this._ro = new ResizeObserver(() => this._scale());
      this._ro.observe(this);
      this._scale();
      if (this.reduced) { this._finalFrame(); return; }
      this._io = new IntersectionObserver((es) => {
        this._vis = es.some((e) => e.isIntersecting);
        if (this._vis && !this._running) this._play();
      }, { threshold: .25 });
      this._io.observe(this);
      document.addEventListener('visibilitychange', this._vc = () => { if (!document.hidden && this._vis && !this._running) this._play(); });
    }
    disconnectedCallback() {
      this._dead = 1; this._gen++;
      this._tm.forEach(clearTimeout); clearInterval(this._spI);
      this._ro && this._ro.disconnect(); this._io && this._io.disconnect();
      document.removeEventListener('visibilitychange', this._vc);
    }
    _el(tag, cls, html) { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; }
    _sleep(ms) { return new Promise((r) => { const h = setTimeout(r, ms); this._tm.push(h); }); }
    _ok(g) { return !this._dead && this._gen === g && this._vis !== false && !document.hidden; }

    _mac(side, who, model, harness, tabTitle) {
      const w = this._el('div', 'sbd-mac'); w.dataset.side = side;
      const lid = this._el('div', 'sbd-lid');
      const bezel = this._el('div', 'sbd-bezel');
      const screen = this._el('div', 'sbd-screen');
      screen.appendChild(this._el('div', 'sbd-menubar', `<b>Terminal</b><i>Shell</i><i>Edit</i><i>View</i><i>Window</i><span class="sp"></span><i>⌁ 92%</i><i>Mon 9:41</i>`));
      screen.appendChild(this._el('div', 'sbd-notch'));
      const term = this._el('div', 'sbd-term');
      term.appendChild(this._el('div', 'sbd-th', `<i style="background:#FF5F57"></i><i style="background:#FEBC2E"></i><i style="background:#28C840"></i><span>${tabTitle}</span>`));
      const body = this._el('div', 'sbd-tb');
      term.appendChild(body);
      screen.appendChild(term);
      screen.appendChild(this._el('div', 'sbd-dock', `<i style="background:#4b5a72"></i><i style="background:#3d4c63"></i><i style="background:${G}aa"></i><i style="background:#5a6a82"></i><i style="background:#6f7d94"></i>`));
      bezel.appendChild(screen); lid.appendChild(bezel); w.appendChild(lid);
      w.appendChild(this._el('div', 'sbd-hinge'));
      w.appendChild(this._el('div', 'sbd-base'));
      w.appendChild(this._el('div', 'sbd-shadow'));
      w.appendChild(this._el('div', 'sbd-label', `${model} · <b>${who}</b> · ${harness}`));
      return { el: w, body, lines: [] };
    }
    _build() {
      this.innerHTML = '';
      const grid = this._el('div', 'sbd');
      this._a = this._mac('a', 'maya@studio', 'MacBook Pro', 'Claude Code', 'maya — claude · sb_7f3a');
      this._b = this._mac('b', 'dev@laptop', 'MacBook Air', 'Cursor', 'dev — cursor-agent · sb_9d21');
      const hub = this._el('div', 'sbd-hub');
      hub.appendChild(this._el('div', 'sbd-ring', LOGO));
      hub.appendChild(this._el('div', 'sbd-hub-t', 'SWITCHBOARD'));
      hub.appendChild(this._el('div', 'sbd-hub-r', 'ROOM · demo/checkout'));
      this._ev = this._el('div', 'sbd-ev');
      hub.appendChild(this._ev);
      grid.appendChild(this._a.el); grid.appendChild(hub); grid.appendChild(this._b.el);
      this.appendChild(grid);
      const bar = this._el('div', 'sbd-bar');
      this._cap = this._el('span', '', 'ONE FILE · TWO MACHINES · LOOPS');
      bar.appendChild(this._cap);
      if (!this.reduced) {
        const rp = this._el('button', '', '↺ REPLAY');
        rp.onclick = () => { this._gen++; this._play(); };
        bar.appendChild(rp);
      }
      this.appendChild(bar);
    }
    _scale() {
      const w = this._a.el.getBoundingClientRect().width || 480;
      const k = Math.max(.62, Math.min(1.25, w / 470));
      [this._a.el, this._b.el].forEach((el) => el.style.setProperty('--k', k.toFixed(3)));
    }

    /* ---- terminal primitives ---- */
    _line(t, html, cls) {
      const d = this._el('div', 'sbd-ln' + (cls ? ' ' + cls : ''), html);
      t.body.appendChild(d); t.lines.push(d);
      while (t.lines.length > 9) { const old = t.lines.shift(); old.remove(); }
      A(d, [{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }], { duration: 220, easing: 'ease-out' });
      return d;
    }
    async _prompt(g, t, user, text) {
      const d = this._line(t, `<span style="color:${G}">${user}</span><span style="color:${DIM}"> ❯ </span><span data-t style="color:${HI}"></span><span data-c style="color:${G}">▮</span>`);
      const cur = d.querySelector('[data-c]');
      A(cur, [{ opacity: 1 }, { opacity: 0 }], { duration: 880, iterations: Infinity, easing: 'steps(2, start)' });
      const span = d.querySelector('[data-t]');
      for (let i = 0; i < text.length; i++) {
        if (!this._ok(g)) { span.textContent = text; break; }
        span.textContent += text[i];
        await this._sleep(text[i] === ' ' ? 24 : 12 + Math.random() * 20);
      }
      cur.remove();
    }
    _agent(t, text) {
      this._freeze(t);
      const d = this._line(t, `<span data-sp style="color:${G}">⠋</span> <span style="color:${MID}">${text}</span>`);
      if (!this._spI) { let i = 0; this._spI = setInterval(() => { i++; this.querySelectorAll('[data-sp]').forEach((el) => { el.textContent = SPIN[i % 10]; }); }, 120); }
      return d;
    }
    _freeze(t) { t.body.querySelectorAll('[data-sp]').forEach((el) => { el.textContent = '·'; el.removeAttribute('data-sp'); el.style.color = DIM; }); }
    _tool(t, verb, path, add, del) {
      this._freeze(t);
      const diff = add != null ? ` <span style="color:${G}">+${add}</span> <span style="color:${R}">−${del}</span>` : '';
      return this._line(t, `<span style="color:${DIM}">⎿ </span><span style="color:${CY}">${verb}</span> <span style="color:${MID}">${path}</span>${diff}`);
    }
    _sb(t, text, tone) {
      this._freeze(t);
      const c = { g: G, am: AM, r: R, cy: CY }[tone] || MID;
      return this._line(t, `<span style="color:${c}">switchboard</span> <span style="color:${DIM}">·</span> <span style="color:${tone === 'r' ? HI : MID}">${text}</span>`, 'sb ' + tone);
    }
    _hub(text, tone) {
      const c = { g: G, am: AM, r: R, cy: CY }[tone] || MID;
      const d = this._el('div', '', `<b style="color:${c}">▮</b> ${text}`);
      this._ev.prepend(d);
      while (this._ev.children.length > 3) this._ev.lastChild.remove();
      A(d, [{ opacity: 0, transform: 'translateY(-4px)' }, { opacity: 1, transform: 'none' }], { duration: 260, easing: 'ease-out' });
    }
    _clear() {
      [this._a, this._b].forEach((t) => { t.body.innerHTML = ''; t.lines = []; });
      this._ev.innerHTML = '';
      clearInterval(this._spI); this._spI = 0;
    }
    _fadeOut() {
      return Promise.all([this._a.body, this._b.body, this._ev].map((el) => {
        const an = A(el, [{ opacity: 1 }, { opacity: 0 }], { duration: 420, easing: 'ease-in', fill: 'forwards' });
        return an ? an.finished.catch(() => { }) : Promise.resolve();
      }));
    }
    _fadeIn() { [this._a.body, this._b.body, this._ev].forEach((el) => { el.getAnimations().forEach((a) => a.cancel()); }); }

    /* ---- the script ---- */
    async _play() {
      const g = ++this._gen;
      this._running = true;
      this._tm.forEach(clearTimeout); this._tm = [];
      this._fadeIn(); this._clear();
      const a = this._a, b = this._b;
      const S = (ms) => this._sleep(ms);
      const ok = () => this._ok(g);
      try {
        this._hub('room open · 2 sessions · gate green @ a41f0c2', 'g');
        await S(500); if (!ok()) return;
        const p1 = this._prompt(g, a, 'maya', 'rename validateSession to verifySession and tighten the expiry check');
        await S(700);
        const p2 = this._prompt(g, b, 'dev', 'add a remember-me flag to the session cookie');
        await Promise.all([p1, p2]); if (!ok()) return;
        await S(300);
        this._agent(a, 'reading src/auth/session.ts');
        await S(400);
        this._agent(b, 'reading src/auth/session.ts');
        await S(900); if (!ok()) return;
        this._tool(a, 'edit', 'src/auth/session.ts', 38, 21);
        this._sb(a, 'lease · src/auth/session.ts · yours, quietly', 'g');
        this._hub('lease granted · src/auth/session.ts → maya@studio · silent', 'g');
        await S(1100); if (!ok()) return;
        this._tool(b, 'edit', 'src/auth/session.ts', 12, 3);
        await S(350);
        this._hub('overlap · src/auth/session.ts · maya × dev · both continue · adjudicating', 'am');
        this._sb(b, 'overlap · maya@studio is in this file (renaming validateSession) · you both continue', 'am');
        await S(250);
        this._sb(a, 'overlap · dev@laptop is in this file (remember-me flag) · you both continue', 'am');
        await S(1500); if (!ok()) return;
        this._hub('verdict · incompatible · the cookie flag calls validateSession, which maya is renaming', 'r');
        await S(700); if (!ok()) return;
        this._agent(b, 'wiring the flag through validateSession()');
        await S(900); if (!ok()) return;
        this._tool(b, 'edit', 'src/auth/session.ts');
        await S(200);
        this._sb(b, 'deny · src/auth/session.ts · evidence: verdict incompatible with maya@studio\'s rename · expires in 30m · free: src/auth/cookie.ts', 'r');
        this._hub('deny · src/auth/session.ts → dev@laptop · cites verdict v_18c2 · 30m', 'r');
        await S(1300); if (!ok()) return;
        this._agent(b, 'moving the flag into src/auth/cookie.ts; will call verifySession once the rename lands');
        await S(1000); if (!ok()) return;
        this._tool(b, 'edit', 'src/auth/cookie.ts', 19, 0);
        this._sb(b, 'lease · src/auth/cookie.ts · yours, quietly', 'g');
        await S(900); if (!ok()) return;
        this._tool(a, 'run', 'npm test · 96 passed');
        await S(600);
        this._sb(a, 'task done · gate: build green · landed on switchboard/live @ b7e21d9', 'g');
        this._hub('merge · maya@studio → switchboard/live @ b7e21d9 · gate green', 'g');
        await S(1100); if (!ok()) return;
        this._sb(b, 'synced @ b7e21d9 · verifySession is the name now · the denial has lifted', 'cy');
        this._hub('sync · dev@laptop received b7e21d9 at its task boundary', 'cy');
        await S(800); if (!ok()) return;
        this._agent(b, 'calling verifySession from cookie.ts');
        await S(800);
        this._tool(b, 'edit', 'src/auth/cookie.ts', 3, 1);
        await S(700);
        this._tool(b, 'run', 'npm test · 98 passed');
        await S(600); if (!ok()) return;
        this._sb(b, 'task done · gate: build green · landed on switchboard/live @ c31a0e4', 'g');
        this._hub('merge · dev@laptop → switchboard/live @ c31a0e4 · gate green · 0 lost work', 'g');
        this._freeze(a); this._freeze(b);
        await S(4200); if (!ok()) return;
        await this._fadeOut(); if (!ok()) return;
        this._running = false;
        this._play();
      } finally {
        if (this._gen !== g) return;
        if (!ok()) this._running = false;
      }
    }
    _finalFrame() {
      const a = this._a, b = this._b;
      this._line(a, `<span style="color:${G}">maya</span><span style="color:${DIM}"> ❯ </span><span style="color:${HI}">rename validateSession to verifySession and tighten the expiry check</span>`);
      this._tool(a, 'edit', 'src/auth/session.ts', 38, 21);
      this._sb(a, 'lease · src/auth/session.ts · yours, quietly', 'g');
      this._sb(a, 'overlap · dev@laptop is in this file (remember-me flag) · you both continue', 'am');
      this._sb(a, 'task done · gate: build green · landed on switchboard/live @ b7e21d9', 'g');
      this._line(b, `<span style="color:${G}">dev</span><span style="color:${DIM}"> ❯ </span><span style="color:${HI}">add a remember-me flag to the session cookie</span>`);
      this._tool(b, 'edit', 'src/auth/session.ts', 12, 3);
      this._sb(b, 'overlap · maya@studio is in this file (renaming validateSession) · you both continue', 'am');
      this._sb(b, 'deny · src/auth/session.ts · evidence: verdict incompatible with maya@studio\'s rename · expires in 30m · free: src/auth/cookie.ts', 'r');
      this._tool(b, 'edit', 'src/auth/cookie.ts', 19, 0);
      this._sb(b, 'synced @ b7e21d9 · verifySession is the name now · the denial has lifted', 'cy');
      this._sb(b, 'task done · gate: build green · landed on switchboard/live @ c31a0e4', 'g');
      this._hub('merge · dev@laptop → switchboard/live @ c31a0e4 · gate green · 0 lost work', 'g');
      this._hub('merge · maya@studio → switchboard/live @ b7e21d9 · gate green', 'g');
      this._hub('deny · src/auth/session.ts → dev@laptop · cites verdict v_18c2 · 30m', 'r');
    }
  }
  customElements.define('sb-duel', SBDuel);
})();
