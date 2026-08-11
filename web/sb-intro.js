/* sb-intro.js — Switchboard cinematic intro.
   Act 0: two terminals collide, conflict overruled, wordmark + CONTINUE.
   Act 1: four prompts on real devices (MacBook with two terminals, desktop PC + tower, cloud rack).
   Act 2: the orchestrator, hub ring with ports aligned to each device, events, gate green.
   Act 3: the merge fires like a railgun; the camera chases it with lag and shake.
   Act 4: it lands in a boring staging page, the page rebuilds into THIS site, then fills the screen.
   Skippable everywhere; reduced motion jumps to the end. */
(function () {
  if (customElements.get('sb-intro')) return;
  const MONO = "'JetBrains Mono', ui-monospace, monospace";
  const DISP = "'Unbounded','Schibsted Grotesk',system-ui,sans-serif";
  const G = '#35F096', R = '#FF5C5C', CY = '#3DC8F5', AM = '#F5B83D', HI = '#EDEDED', MID = '#A3A3A3', DIM = '#5C5C5C', LN = '#1F1F1F';
  const SPIN = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  const LOGO = (px, sw) => `<svg width="${px}" height="${px}" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="6.5" stroke="${G}" stroke-width="${sw}"></circle><circle cx="12" cy="12" r="2.1" fill="${G}"></circle><line x1="16.6" y1="7.4" x2="19.2" y2="4.8" stroke="${G}" stroke-width="${sw}"></line><line x1="7.4" y1="16.6" x2="4.8" y2="19.2" stroke="${G}" stroke-width="${sw}"></line><line x1="16.6" y1="16.6" x2="19.2" y2="19.2" stroke="${G}" stroke-width="${sw}"></line><circle cx="20.3" cy="3.7" r="1.5" fill="${G}"></circle><circle cx="3.7" cy="20.3" r="1.5" fill="${G}"></circle><circle cx="20.3" cy="20.3" r="1.5" fill="${G}"></circle></svg>`;
  const A = (el, kf, o) => { try { return el.animate(kf, o); } catch (e) { return null; } };

  class SBIntro extends HTMLElement {
    connectedCallback() {
      if (this._b) return; this._b = 1;
      this.reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
      this.style.cssText += ';display:block;position:absolute;inset:0;width:100%;height:100%;overflow:hidden;';
      this._gen = 0;
      this._fx = { mode: 'idle' };
      this._startLoop();
      this._start();
    }
    disconnectedCallback() { this._dead = 1; clearInterval(this._spI); (this._tm || []).forEach(clearTimeout); cancelAnimationFrame(this._raf); }
    _ok(g) { return !this._dead && this._gen === g; }
    _sleep(ms) { return new Promise(r => { const h = setTimeout(r, ms); (this._tm = this._tm || []).push(h); }); }
    _el(tag, css, html) { const e = document.createElement(tag); e.style.cssText = css; if (html != null) e.innerHTML = html; return e; }

    _start() {
      this._gen++;
      clearInterval(this._spI); this._spI = 0;
      (this._tm || []).forEach(clearTimeout); this._tm = [];
      this._finShown = 0;
      this._doneSent = 0;
      this._fx = { mode: 'idle' };
      this._build();
      if (this.reduced) this._final(true); else this._act0(this._gen);
    }
    _build() {
      this.innerHTML = '';
      this._narrow = (this.clientWidth || innerWidth) < 780;
      const root = this._root = this._el('div', 'position:absolute;inset:0;');
      this.appendChild(root);
      this._stageWrap = this._el('div', 'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;');
      root.appendChild(this._stageWrap);
      this._svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      this._svg.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;overflow:visible;z-index:2';
      root.appendChild(this._svg);
      const stage = this._stage = this._el('div', `display:flex;flex-direction:${this._narrow ? 'column' : 'row'};gap:${this._narrow ? '40px' : 'clamp(56px,9vw,150px)'};width:min(1080px,93%);align-items:stretch;justify-content:center;transition:opacity .6s ease,transform .6s ease,filter .6s ease`);
      this._stageWrap.appendChild(stage);
      this._termL = this._term('maya@studio · claude', stage);
      this._termR = this._term('dev@laptop · claude', stage);
      this._stamp = this._el('div', `position:absolute;left:50%;top:47%;transform:translate(-50%,-50%) scale(.93);opacity:0;transition:opacity .26s ease,transform .26s ease;text-align:center;background:rgba(10,10,10,.96);border:1px solid rgba(255,92,92,.55);border-top:2px solid ${R};padding:18px 30px 15px;box-shadow:0 30px 90px rgba(0,0,0,.65);z-index:3;max-width:86%`,
        `<div style="position:relative;display:inline-block"><div data-st style="font-family:${MONO};font-weight:800;font-size:clamp(19px,3vw,29px);letter-spacing:.32em;color:${R};padding-left:.16em">CONFLICT</div><div data-strike style="position:absolute;left:-4%;top:52%;width:108%;height:3px;background:${G};transform:scaleX(0);transform-origin:0 50%;transition:transform .26s cubic-bezier(.2,0,.1,1)"></div></div><div data-ss style="margin-top:7px;font-family:${MONO};font-size:10px;letter-spacing:.08em;color:${MID}">src/auth/session.ts · two sessions · one file · zero shared facts</div>`);
      root.appendChild(this._stamp);
      this._world = this._el('div', 'position:absolute;inset:0;display:none;z-index:4');
      root.appendChild(this._world);
      this._cv = document.createElement('canvas');
      this._cv.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:5';
      root.appendChild(this._cv);
      this._g = this._cv.getContext('2d');
      const skip = this._skip = this._el('button', `position:absolute;top:12px;right:14px;z-index:9;font-family:${MONO};font-size:9px;font-weight:500;letter-spacing:.18em;color:${DIM};background:#0A0A0A;border:1px solid ${LN};padding:6px 11px;cursor:pointer`, 'SKIP ▸');
      skip.onclick = () => this._toFinal();
      this.appendChild(skip);
    }
    _toFinal() { this._gen++; this._fx = { mode: 'idle' }; this._final(true); this._reveal(); }
    _done() {
      if (this._doneSent) return; this._doneSent = 1;
      this.dispatchEvent(new CustomEvent('sb-intro-done', { bubbles: true, composed: true }));
    }
    _reveal() {
      if (this._finEl) { this._finEl.style.visibility = ''; this._finEl.style.zIndex = '8'; }
      if (this._world) { this._world.style.display = 'none'; this._world.innerHTML = ''; this._world.style.transform = ''; }
      if (this._skip) { this._skip.style.display = 'none'; }
      this._fx = { mode: 'idle' };
      this._done();
    }

    /* ---------- shared terminal bits ---------- */
    _term(title, parent) {
      const box = this._el('div', `flex:1 1 0;min-width:0;max-width:500px;background:#0D0D0D;border:1px solid ${LN};box-shadow:0 30px 70px rgba(0,0,0,.55)`);
      box.appendChild(this._el('div', `display:flex;align-items:center;gap:6px;padding:9px 12px;border-bottom:1px solid ${LN}`,
        `<span style="width:8px;height:8px;border-radius:50%;background:#242424"></span><span style="width:8px;height:8px;border-radius:50%;background:#242424"></span><span style="width:8px;height:8px;border-radius:50%;background:#242424"></span><span style="flex:1;text-align:center;font-family:${MONO};font-size:9.5px;letter-spacing:.08em;color:${DIM};white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${title}</span><span style="font-family:${MONO};font-size:9px;color:#2E2E2E">80×24</span>`));
      const body = this._el('div', `padding:13px 15px 15px;min-height:${this._narrow ? 138 : 196}px;font-family:${MONO};font-size:11.5px;line-height:1.8;color:${MID}`);
      box.appendChild(body);
      parent.appendChild(box);
      return { box, body };
    }
    _line(t, html, css) { const d = this._el('div', 'margin:0 0 3px;word-break:break-word;' + (css || ''), html); t.body.appendChild(d); return d; }
    async _typeInto(g, span, text, cps) {
      for (let i = 0; i < text.length; i++) {
        if (!this._ok(g)) { span.textContent = text; return; }
        span.textContent += text[i];
        await this._sleep(text[i] === ' ' ? (cps || 26) : (cps ? cps * .6 : 13) + Math.random() * 22);
      }
    }
    _prompt(g, t, user, text, cps) {
      const d = this._line(t, `<span style="color:${G}">${user}</span><span style="color:${DIM}"> ❯ </span><span data-t style="color:${HI}"></span><span data-c style="color:${G}">▮</span>`);
      A(d.querySelector('[data-c]'), [{ opacity: 1 }, { opacity: 0 }], { duration: 880, iterations: Infinity, easing: 'steps(2, start)' });
      return this._typeInto(g, d.querySelector('[data-t]'), text, cps);
    }
    _agent(t, text) {
      this._freeze(t);
      const d = this._line(t, `<span data-sp style="color:${G}">⠋</span> <span style="color:${MID}">${text}</span>`);
      if (!this._spI) { let i = 0; this._spI = setInterval(() => { i++; this.querySelectorAll('[data-sp]').forEach(el => el.textContent = SPIN[i % 10]); }, 120); }
      return d;
    }
    _freeze(t) { t.body.querySelectorAll('[data-sp]').forEach(el => { el.textContent = '·'; el.removeAttribute('data-sp'); el.style.color = DIM; }); }
    _tool(t, path, add, del) {
      return this._line(t, `<span style="color:${DIM}">⎿ </span><span style="color:${CY}">edit</span> <span data-p style="color:${MID}">${path}</span>  <span style="color:${G}">+${add}</span> <span style="color:${R}">−${del}</span>`);
    }

    /* ---------- act 0 ---------- */
    async _act0(g) {
      await this._sleep(420); if (!this._ok(g)) return;
      const L = this._termL, Rt = this._termR;
      const a = this._prompt(g, L, 'maya@studio', 'make refund creation idempotent across client retries');
      await this._sleep(650);
      const b = this._prompt(g, Rt, 'dev@laptop', 'rotate signing keys without invalidating live sessions');
      await Promise.all([a, b]); if (!this._ok(g)) return;
      await this._sleep(260);
      this._agent(L, 'agent · keying retries on payment_intent id');
      await this._sleep(430);
      this._agent(Rt, 'agent · two-phase rotation: k2 in, verify either, retire k1');
      await this._sleep(620); this._freeze(L);
      this._tool(L, 'src/payments/refunds.ts', 41, 12);
      await this._sleep(480); this._freeze(Rt);
      this._tool(Rt, 'src/auth/rotate.ts', 66, 8);
      await this._sleep(560);
      this._cfL = this._tool(L, 'src/auth/session.ts', 9, 2);
      await this._sleep(360);
      this._cfR = this._tool(Rt, 'src/auth/session.ts', 14, 3);
      await this._sleep(520); if (!this._ok(g)) return;
      this._conflict();
      await this._sleep(1700); if (!this._ok(g)) return;
      this._strike();
      await this._sleep(900); if (!this._ok(g)) return;
      this._act0End(g);
    }
    _conflict() {
      [this._cfL, this._cfR].forEach(d => {
        if (!d) return;
        d.style.background = 'rgba(255,92,92,.08)'; d.style.borderLeft = `2px solid ${R}`;
        d.style.paddingLeft = '6px'; d.style.marginLeft = '-8px';
        const p = d.querySelector('[data-p]'); if (p) p.style.color = R;
      });
      const rr = this._root.getBoundingClientRect();
      if (this._cfL && this._cfR && rr.width) {
        const a = this._cfL.getBoundingClientRect(), b = this._cfR.getBoundingClientRect();
        let p0, p1, dp;
        if (this._narrow) {
          p0 = [a.left - rr.left + a.width * .5, a.bottom - rr.top + 3];
          p1 = [b.left - rr.left + b.width * .5, b.top - rr.top - 3];
          const my = (p0[1] + p1[1]) / 2;
          dp = `M ${p0[0]} ${p0[1]} C ${p0[0]} ${my}, ${p1[0]} ${my}, ${p1[0]} ${p1[1]}`;
        } else {
          p0 = [a.right - rr.left + 8, a.top - rr.top + a.height / 2];
          p1 = [b.left - rr.left - 8, b.top - rr.top + b.height / 2];
          const mx = (p0[0] + p1[0]) / 2;
          dp = `M ${p0[0]} ${p0[1]} C ${mx} ${p0[1]}, ${mx} ${p1[1]}, ${p1[0]} ${p1[1]}`;
        }
        const path = this._edge = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', dp); path.setAttribute('fill', 'none');
        path.setAttribute('stroke', R); path.setAttribute('stroke-width', '1.5'); path.setAttribute('stroke-dasharray', '7 6');
        path.style.cssText = 'opacity:0;transition:opacity .3s';
        this._svg.appendChild(path);
        requestAnimationFrame(() => path.style.opacity = '.9');
        A(path, [{ strokeDashoffset: 0 }, { strokeDashoffset: -260 }], { duration: 5200, iterations: Infinity, easing: 'linear' });
      }
      this._stamp.style.opacity = '1';
      this._stamp.style.transform = 'translate(-50%,-50%) scale(1)';
      A(this._stage, [{ transform: 'translateX(0)' }, { transform: 'translateX(-3px)' }, { transform: 'translateX(3px)' }, { transform: 'translateX(-2px)' }, { transform: 'translateX(0)' }], { duration: 300, easing: 'ease-out' });
    }
    _strike() {
      const bar = this._stamp.querySelector('[data-strike]'); if (bar) bar.style.transform = 'scaleX(1)';
      const h = setTimeout(() => {
        const st = this._stamp.querySelector('[data-st]'); if (st) st.style.opacity = '.38';
        const ss = this._stamp.querySelector('[data-ss]'); if (ss) ss.innerHTML = `<span style="color:${G}">overruled. the hub told both parties, once</span>`;
        if (this._edge) this._edge.style.opacity = '.14';
        [this._cfL, this._cfR].forEach(d => { if (d) { d.style.opacity = '.5'; d.style.textDecoration = 'line-through'; d.style.textDecorationColor = 'rgba(53,240,150,.6)'; } });
      }, 250);
      this._tm.push(h);
    }
    _dimScene() {
      const st = this._stage;
      st.style.opacity = '0'; st.style.transform = 'scale(.94)'; st.style.pointerEvents = 'none';
      if (this._svg) { this._svg.style.transition = 'opacity .4s'; this._svg.style.opacity = '0'; }
      this._stamp.style.opacity = '0'; this._stamp.style.pointerEvents = 'none';
      clearInterval(this._spI); this._spI = 0;
    }
    _act0End(g) {
      this._dimScene();
      const p = this._el('div', 'position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:min(960px,94%);text-align:center;z-index:6');
      const wm = this._el('div', '');
      Object.assign(wm.style, { fontFamily: DISP, fontWeight: '800', fontSize: 'clamp(30px,7.2vw,98px)', lineHeight: '.98', letterSpacing: '.01em', color: HI });
      wm.textContent = 'SWITCHBOARD';
      const btn = this._el('button', `margin-top:34px;font-family:${MONO};font-size:13px;font-weight:700;letter-spacing:.24em;color:#0A0A0A;background:${G};border:none;padding:17px 42px;cursor:pointer`, '▶ CONTINUE');
      btn.onmouseenter = () => btn.style.background = '#8CF7C4';
      btn.onmouseleave = () => btn.style.background = G;
      const sk = this._el('button', `display:block;margin:18px auto 0;font-family:${MONO};font-size:9px;letter-spacing:.18em;color:${DIM};background:none;border:none;cursor:pointer`, 'SKIP THE DEMO · GO TO THE SITE ↓');
      sk.onclick = () => this._toFinal();
      btn.onclick = () => {
        if (!this._ok(g)) return;
        A(p, [{ opacity: 1 }, { opacity: 0 }], { duration: 300, fill: 'both' });
        const h = setTimeout(() => { p.remove(); this._act1(g); }, 320);
        this._tm.push(h);
      };
      p.appendChild(wm); p.appendChild(btn); p.appendChild(sk);
      this._root.appendChild(p);
      A(wm, [
        { clipPath: 'inset(0 100% 0 0)', textShadow: '-4px 0 rgba(255,92,92,.55), 4px 0 rgba(61,200,245,.55)' },
        { clipPath: 'inset(0 0% 0 0)', textShadow: '-4px 0 rgba(255,92,92,.55), 4px 0 rgba(61,200,245,.55)', offset: .55 },
        { clipPath: 'inset(0 0% 0 0)', textShadow: '0 0 rgba(255,92,92,0), 0 0 rgba(61,200,245,0)' },
      ], { duration: 1100, easing: 'cubic-bezier(.25,0,.15,1)', fill: 'both' });
      [btn, sk].forEach((el, i) => A(el, [{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 420, delay: 520 + i * 140, easing: 'ease-out', fill: 'both' }));
    }

    /* ---------- devices ---------- */
    _macTerm(title, host) {
      const box = this._el('div', 'flex:1 1 0;min-width:0;background:rgba(14,14,16,.94);border:1px solid rgba(255,255,255,.09);border-radius:6px;overflow:hidden;box-shadow:0 10px 26px rgba(0,0,0,.55);display:flex;flex-direction:column');
      box.appendChild(this._el('div', `display:flex;align-items:center;gap:5px;padding:4px 7px;background:rgba(30,30,34,.92);border-bottom:1px solid rgba(0,0,0,.5)`,
        `<span style="width:7px;height:7px;border-radius:50%;background:#FF5F57"></span><span style="width:7px;height:7px;border-radius:50%;background:#FEBC2E"></span><span style="width:7px;height:7px;border-radius:50%;background:#28C840"></span><span style="flex:1;text-align:center;font-family:${MONO};font-size:7px;color:#7a7a7e;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${title}</span>`));
      const body = this._el('div', `flex:1;padding:8px 10px;font-family:${MONO};font-size:${this._narrow ? 8 : 9.5}px;line-height:1.8;color:${MID};overflow:hidden`);
      box.appendChild(body);
      host.appendChild(box);
      return { box, body };
    }
    _macbook(host) {
      const w = this._el('div', 'flex:1.7 1 0;min-width:0;max-width:430px;display:flex;flex-direction:column;align-items:center');
      const lid = this._el('div', 'width:100%;box-sizing:border-box;background:linear-gradient(180deg,#5a5a60,#3a3a3f 30%,#2c2c31);border-radius:11px 11px 3px 3px;padding:3px;box-shadow:0 30px 70px rgba(0,0,0,.6), inset 0 1px 0 rgba(255,255,255,.25)');
      const glass = this._el('div', 'background:#050505;border-radius:9px 9px 2px 2px;padding:5px 5px 7px;position:relative');
      const disp = this._el('div', 'position:relative;border-radius:6px 6px 2px 2px;overflow:hidden;display:flex;flex-direction:column;aspect-ratio:1.85/1;background:radial-gradient(110% 90% at 82% 0%, rgba(53,240,150,.12), transparent 55%), linear-gradient(205deg,#1b2634 0%,#121a28 46%,#0a0e16 100%)');
      disp.appendChild(this._el('div', `display:flex;align-items:center;gap:8px;height:15px;padding:0 9px;background:rgba(13,17,24,.78);font-family:-apple-system,'Schibsted Grotesk',sans-serif;font-size:7.5px;color:#d6d6da`,
        `<span style="font-size:9px">\uF8FF</span><span style="font-weight:700">Terminal</span><span style="opacity:.6">File</span><span style="opacity:.6">Edit</span><span style="opacity:.6">View</span><span style="flex:1"></span><span style="opacity:.75">⌁ 87%</span><span style="opacity:.75">Mon 9:41</span>`));
      disp.appendChild(this._el('div', 'position:absolute;top:0;left:50%;transform:translateX(-50%);width:17%;min-width:46px;height:15px;background:#050505;border-radius:0 0 7px 7px;z-index:2', '<span style="position:absolute;left:50%;top:4.5px;transform:translateX(-50%);width:4px;height:4px;border-radius:50%;background:#11141a;box-shadow:inset 0 0 1.5px #2c3440"></span>'));
      const desk = this._el('div', 'flex:1;min-height:0;display:flex;gap:9px;padding:10px');
      disp.appendChild(desk);
      disp.appendChild(this._el('div', 'position:absolute;left:50%;bottom:4px;transform:translateX(-50%);padding:2.5px 6px;border-radius:7px;background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.09);display:flex;gap:4px;z-index:2', '<span style="width:7px;height:7px;border-radius:2px;background:#4a5568"></span><span style="width:7px;height:7px;border-radius:2px;background:#3d4a5c"></span><span style="width:7px;height:7px;border-radius:2px;background:#35F09688"></span><span style="width:7px;height:7px;border-radius:2px;background:#4a5568"></span><span style="width:7px;height:7px;border-radius:2px;background:#5c6a7e"></span>'));
      disp.appendChild(this._el('div', 'position:absolute;inset:0;pointer-events:none;background:linear-gradient(112deg,rgba(255,255,255,.05) 0%,rgba(255,255,255,.012) 26%,transparent 42%);z-index:3'));
      glass.appendChild(disp); lid.appendChild(glass); w.appendChild(lid);
      /* hinge slit */
      w.appendChild(this._el('div', 'width:99%;height:3px;background:#0a0a0b'));
      /* base: aluminum deck, black key well between speaker grilles */
      const base = this._el('div', 'width:100%;box-sizing:border-box;position:relative;background:linear-gradient(180deg,#3a3a40,#2b2b30 14%,#232328 86%,#1b1b1f);border:1px solid #45454b;border-top:none;border-radius:2px 2px 13px 13px;padding:7px 9px 9px;box-shadow:0 26px 56px rgba(0,0,0,.55)');
      const kbRow = this._el('div', 'display:flex;gap:7px;align-items:stretch');
      const grille = () => this._el('div', 'flex:0 0 5.5%;border-radius:4px;background-color:#26262b;background-image:radial-gradient(rgba(0,0,0,.62) 34%, transparent 36%);background-size:3px 3px;box-shadow:inset 0 1px 2px rgba(0,0,0,.5)');
      const well = this._el('div', 'flex:1;min-width:0;background:#0d0d10;border-radius:6px;padding:4px;box-shadow:inset 0 1px 3px rgba(0,0,0,.8);display:flex;flex-direction:column;gap:3px');
      const key = (f, h2) => this._el('span', `flex:${f} 1 0;height:${h2}px;background:linear-gradient(180deg,#232328,#18181c);border-radius:3px;box-shadow:inset 0 .5px 0 rgba(255,255,255,.09), 0 1px 1px rgba(0,0,0,.6);box-sizing:border-box`);
      const kh = this._narrow ? 14 : 20, fh = Math.round(kh * .55);
      [
        [fh, [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]],
        [kh, [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1.5]],
        [kh, [1.5, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]],
        [kh, [1.8, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1.9]],
        [kh, [2.3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2.4]],
      ].forEach(([h2, ks]) => { const r = this._el('div', 'display:flex;gap:3px'); ks.forEach(f => r.appendChild(key(f, h2))); well.appendChild(r); });
      /* bottom row with inverted-T arrows */
      const br = this._el('div', 'display:flex;gap:3px');
      [1, 1, 1, 1.25].forEach(f => br.appendChild(key(f, kh)));
      br.appendChild(key(5.2, kh));
      br.appendChild(key(1.25, kh));
      const arr = this._el('div', 'flex:2.1 1 0;display:flex;gap:2px;align-items:flex-end');
      arr.appendChild(key(1, Math.floor(kh / 2)));
      const ud = this._el('div', 'flex:1 1 0;display:flex;flex-direction:column;gap:1px');
      ud.appendChild(key(1, Math.floor(kh / 2) - 1)); ud.appendChild(key(1, Math.floor(kh / 2) - 1));
      arr.appendChild(ud);
      arr.appendChild(key(1, Math.floor(kh / 2)));
      br.appendChild(arr);
      well.appendChild(br);
      kbRow.appendChild(grille()); kbRow.appendChild(well); kbRow.appendChild(grille());
      base.appendChild(kbRow);
      /* trackpad etched into the aluminum */
      base.appendChild(this._el('div', `width:40%;height:${this._narrow ? 17 : 28}px;margin:6px auto 0;border-radius:6px;background:linear-gradient(180deg,#26262b,#202025);box-shadow:inset 0 0 0 1px rgba(0,0,0,.55), inset 0 1px 0 rgba(255,255,255,.05)`));
      /* thumb scoop on the front edge */
      base.appendChild(this._el('div', 'position:absolute;left:50%;bottom:-1px;transform:translateX(-50%);width:54px;height:5px;background:#0c0c0e;border-radius:7px 7px 0 0'));
      w.appendChild(base);
      w.appendChild(this._el('div', 'width:88%;height:12px;margin-top:4px;background:radial-gradient(50% 100% at 50% 0%, rgba(0,0,0,.5), transparent 70%)'));
      w.appendChild(this._el('div', `margin-top:5px;text-align:center;font-family:${MONO};font-size:8.5px;letter-spacing:.16em;color:${DIM}`, 'MACBOOK · maya@studio · TWO SESSIONS'));
      host.appendChild(w);
      return { el: w, anchor: lid, a: this._macTerm('maya · zsh · sb_7f3a', desk), b: this._macTerm('maya · zsh · sb_2c19', desk) };
    }
    _pc(host) {
      const w = this._el('div', 'flex:1 1 0;min-width:0;display:flex;gap:7px;align-items:stretch');
      const monWrap = this._el('div', 'flex:1;min-width:0;display:flex;flex-direction:column;align-items:center');
      const mon = this._el('div', 'width:100%;max-width:350px;box-sizing:border-box;background:#0e0e10;border:2px solid #2c2c30;border-radius:5px;padding:5px;box-shadow:0 26px 60px rgba(0,0,0,.6), inset 0 1px 0 rgba(255,255,255,.06);position:relative');
      const scr = this._el('div', 'position:relative;background:#0C0C0E;border-radius:2px;overflow:hidden;display:flex;flex-direction:column;aspect-ratio:1.68/1;min-height:0');
      scr.appendChild(this._el('div', `display:flex;align-items:center;gap:6px;padding:3px 7px;background:#17171a;font-family:${MONO};font-size:7px;color:#8a8a8e`, `<span style="color:${CY}">⌂</span><span style="flex:1;white-space:nowrap;overflow:hidden">powershell · dev@tower</span><span style="letter-spacing:2px;color:#5C5C5C">— □ ✕</span>`));
      const pcBody = this._el('div', `flex:1;min-height:0;padding:8px 10px;font-family:${MONO};font-size:${this._narrow ? 8 : 9.5}px;line-height:1.8;color:${MID}`);
      scr.appendChild(pcBody);
      scr.appendChild(this._el('div', 'display:flex;align-items:center;gap:5px;height:9px;padding:0 6px;background:#1a1c22', `<span style="width:6px;height:6px;background:${CY}66;border-radius:1px"></span><span style="width:22px;height:3px;background:#2c2f38"></span><span style="flex:1"></span><span style="font-family:${MONO};font-size:6px;color:#5C5C5C">09:41</span>`));
      mon.appendChild(scr);
      mon.appendChild(this._el('div', 'position:absolute;inset:5px;pointer-events:none;background:linear-gradient(105deg,rgba(255,255,255,.045),transparent 34%)'));
      mon.appendChild(this._el('div', 'position:absolute;right:9px;bottom:1px;width:4px;height:4px;border-radius:50%;background:#35F096;box-shadow:0 0 5px #35F096'));
      mon.appendChild(this._el('div', `position:absolute;left:50%;bottom:0;transform:translate(-50%,1px);font-family:${MONO};font-size:5.5px;letter-spacing:.34em;color:#5a5a5f`, 'DELTA'));
      const stand = this._el('div', 'width:16%;height:13px;background:linear-gradient(#232326,#151517);clip-path:polygon(22% 0,78% 0,100% 100%,0 100%)');
      const base = this._el('div', 'width:42%;height:4px;background:#1c1c1f;border-radius:2px');
      monWrap.appendChild(mon); monWrap.appendChild(stand); monWrap.appendChild(base);
      const tower = this._el('div', 'flex:none;width:34px;background:linear-gradient(180deg,#1c1c1f,#111113);border:1px solid #2c2c30;border-radius:3px;display:flex;flex-direction:column;align-items:center;padding:6px 0;gap:3px;box-shadow:0 20px 44px rgba(0,0,0,.55)');
      tower.appendChild(this._el('span', 'width:11px;height:11px;border-radius:50%;border:1px solid #3a3a3f;display:block'));
      tower.appendChild(this._el('span', 'width:3px;height:3px;border-radius:50%;background:#35F096;box-shadow:0 0 4px #35F096;display:block'));
      tower.appendChild(this._el('span', 'width:20px;height:3px;background:#26262b;display:block;border-radius:1px;margin-top:2px'));
      tower.appendChild(this._el('span', 'width:20px;height:3px;background:#26262b;display:block;border-radius:1px'));
      tower.appendChild(this._el('div', 'flex:1;width:18px;background:repeating-linear-gradient(180deg,#232327 0 2px,transparent 2px 5px);margin-top:3px'));
      const wrap = this._el('div', 'display:flex;flex-direction:column;flex:1;min-width:0');
      const row2 = this._el('div', 'display:flex;gap:7px;align-items:stretch');
      row2.appendChild(monWrap); row2.appendChild(tower);
      wrap.appendChild(row2);
      wrap.appendChild(this._el('div', `margin-top:9px;text-align:center;font-family:${MONO};font-size:8.5px;letter-spacing:.16em;color:${DIM}`, 'DESKTOP PC · dev@tower'));
      w.appendChild(wrap);
      host.appendChild(w);
      return { el: w, anchor: mon, t: { box: scr, body: pcBody } };
    }
    _cloud(host) {
      const w = this._el('div', 'flex:1 1 0;min-width:0;display:flex;flex-direction:column');
      const rack = this._el('div', 'background:#131315;border:1px solid #2c2c30;border-radius:4px;padding:5px;box-shadow:0 22px 50px rgba(0,0,0,.55)');
      rack.appendChild(this._el('div', `display:flex;align-items:center;gap:6px;padding:0 2px 4px;font-family:${MONO};font-size:7px;letter-spacing:.12em;color:${AM}`,
        `<svg width="15" height="10" viewBox="0 0 20 13" fill="none"><path d="M5 12 h10 a4 4 0 0 0 0-8 a6 6 0 0 0-11 1.5 A3.5 3.5 0 0 0 5 12 Z" stroke="${AM}" stroke-width="1.3"></path></svg>REGION us-east-1 · FLEET 04 · HEADLESS`));
      for (let u = 0; u < 3; u++) {
        const unit = this._el('div', 'display:flex;align-items:center;gap:5px;height:17px;margin-top:3px;padding:0 5px;background:linear-gradient(180deg,#1e1e21,#151517);border:1px solid #26262a;border-radius:2px');
        unit.appendChild(this._el('span', 'width:3px;height:3px;border-radius:50%;background:#333;display:block'));
        unit.appendChild(this._el('div', 'flex:1;height:7px;background:repeating-linear-gradient(90deg,#101012 0 3px,#1c1c20 3px 5px)'));
        const led1 = this._el('span', `width:3px;height:3px;border-radius:50%;background:${G};display:block`);
        const led2 = this._el('span', `width:3px;height:3px;border-radius:50%;background:${u ? AM : G};display:block`);
        A(led1, [{ opacity: 1 }, { opacity: .15 }], { duration: 700 + u * 300, iterations: Infinity, direction: 'alternate' });
        A(led2, [{ opacity: .2 }, { opacity: 1 }], { duration: 950 + u * 200, iterations: Infinity, direction: 'alternate' });
        unit.appendChild(led1); unit.appendChild(led2);
        unit.appendChild(this._el('span', `font-family:${MONO};font-size:5.5px;color:#4a4a4e`, 'U' + (u + 1)));
        rack.appendChild(unit);
      }
      const con = this._el('div', 'margin-top:5px;background:#0C0C0E;border:1px solid #26262a;border-radius:2px;display:flex;flex-direction:column');
      con.appendChild(this._el('div', `padding:3px 7px;font-family:${MONO};font-size:6.5px;letter-spacing:.1em;color:#6a6a6e;border-bottom:1px solid #1c1c1f`, 'ci@fleet-04 · job console · sb_c44e'));
      const body = this._el('div', `padding:7px 10px;min-height:${this._narrow ? 48 : 66}px;font-family:${MONO};font-size:${this._narrow ? 8 : 9.5}px;line-height:1.8;color:${MID}`);
      con.appendChild(body);
      rack.appendChild(con);
      w.appendChild(rack);
      w.appendChild(this._el('div', `margin-top:9px;text-align:center;font-family:${MONO};font-size:8.5px;letter-spacing:.16em;color:${DIM}`, 'CLOUD RUNNER · NO SCREEN AT ALL'));
      host.appendChild(w);
      return { el: w, anchor: rack, t: { box: con, body } };
    }

    /* ---------- act 1 ---------- */
    async _act1(g) {
      const w = this._world;
      w.style.display = 'block'; w.innerHTML = '';
      w.style.transform = '';
      const sceneL = this._sceneL = this._el('div', 'position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;will-change:transform');
      w.appendChild(sceneL);
      const kick = this._el('div', `font-family:${MONO};font-size:9.5px;letter-spacing:.26em;color:${DIM};margin-bottom:20px`, 'ONE ROOM · FOUR SESSIONS · THREE MACHINES');
      sceneL.appendChild(kick);
      const row = this._devRow = this._el('div', `display:flex;flex-direction:${this._narrow ? 'column' : 'row'};gap:${this._narrow ? '20px' : '4.2%'};width:min(1240px,96%);align-items:${this._narrow ? 'stretch' : 'flex-end'}`);
      sceneL.appendChild(row);
      const mac = this._mac = this._macbook(row);
      const col = this._el('div', `flex:1 1 0;min-width:0;display:flex;flex-direction:column;gap:${this._narrow ? '20px' : '30px'};align-self:stretch;justify-content:flex-end`);
      row.appendChild(col);
      const pc = this._pcD = this._pc(col), cl = this._clD = this._cloud(col);
      [mac.el, pc.el, cl.el].forEach((el, i) => A(el, [{ opacity: 0, transform: 'translateY(20px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 520, delay: i * 170, easing: 'cubic-bezier(.2,0,.1,1)', fill: 'both' }));
      A(kick, [{ opacity: 0 }, { opacity: 1 }], { duration: 400, fill: 'both' });
      await this._sleep(760); if (!this._ok(g)) return;
      const P = (t, user, txt) => this._prompt(g, t, user, txt, 9);
      const p1 = P(mac.a, 'maya', 'make refunds idempotent across retries');
      await this._sleep(420);
      const p2 = P(pc.t, 'dev', 'rotate signing keys, keep sessions alive');
      await this._sleep(380);
      const p3 = P(mac.b, 'maya', 'tighten invite rate limits');
      await this._sleep(360);
      const p4 = P(cl.t, 'ci', 'rebuild search on tokenizer v2');
      await Promise.all([p1, p2, p3, p4]); if (!this._ok(g)) return;
      await this._sleep(220);
      const T = (t, path, a2, d2) => this._line(t, `<span style="color:${DIM}">⎿ </span><span style="color:${CY}">edit</span> <span style="color:${MID}">${path}</span> <span style="color:${G}">+${a2}</span> <span style="color:${R}">−${d2}</span>`);
      this._agent(mac.a, 'working'); this._agent(pc.t, 'working');
      await this._sleep(420);
      this._agent(mac.b, 'working'); this._agent(cl.t, 'working');
      await this._sleep(500); this._freeze(mac.a); T(mac.a, 'payments/refunds.ts', 41, 12);
      await this._sleep(300); this._freeze(pc.t); T(pc.t, 'auth/rotate.ts', 66, 8);
      await this._sleep(300); this._freeze(mac.b); T(mac.b, 'api/invites.ts', 18, 4);
      await this._sleep(300); this._freeze(cl.t); T(cl.t, 'search/indexer.ts', 120, 34);
      await this._sleep(800); if (!this._ok(g)) return;
      this._act2(g);
    }

    /* ---------- act 2: the orchestrator ---------- */
    async _act2(g) {
      const shrink = this._narrow ? 'scale(.46) translateY(-42%)' : 'scale(.5) translateY(-34%)';
      A(this._devRow, [{ transform: 'none', opacity: 1 }, { transform: shrink, opacity: .8 }], { duration: 850, easing: 'cubic-bezier(.3,0,.1,1)', fill: 'both' });
      const kick = this._sceneL.firstChild;
      if (kick) A(kick, [{ opacity: 1 }, { opacity: 0 }], { duration: 300, fill: 'both' });
      const hub = this._hub = this._el('div', 'position:absolute;left:50%;top:64%;transform:translate(-50%,-50%);text-align:center;z-index:2');
      const sz = this._narrow ? 78 : 118;
      const glow = this._hubGlow = this._el('div', `position:absolute;left:50%;top:${sz / 2}px;transform:translate(-50%,-50%);width:${sz * 3}px;height:${sz * 3}px;border-radius:50%;background:radial-gradient(circle, rgba(53,240,150,.17) 0%, rgba(53,240,150,.05) 45%, transparent 70%);`);
      hub.appendChild(glow);
      const logoW = this._logoW = this._el('div', 'position:relative;display:inline-block');
      logoW.innerHTML = LOGO(sz, 1.1);
      const ring1 = this._el('div', `position:absolute;inset:${-sz * .17}px;border:1px dashed rgba(53,240,150,.4);border-radius:50%`);
      const ring2 = this._el('div', `position:absolute;inset:${-sz * .32}px;border:1px solid rgba(53,240,150,.14);border-radius:50%`);
      logoW.appendChild(ring1); logoW.appendChild(ring2);
      A(ring1, [{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }], { duration: 12000, iterations: Infinity, easing: 'linear' });
      A(ring2, [{ transform: 'rotate(360deg)' }, { transform: 'rotate(0deg)' }], { duration: 26000, iterations: Infinity, easing: 'linear' });
      for (let oi = 0; oi < 2; oi++) {
        const orb = this._el('div', `position:absolute;inset:${-sz * .32}px;border-radius:50%`);
        orb.appendChild(this._el('span', `position:absolute;left:50%;top:-2.5px;transform:translateX(-50%);width:5px;height:5px;border-radius:50%;background:${G};box-shadow:0 0 8px ${G}`));
        A(orb, [{ transform: `rotate(${oi * 180}deg)` }, { transform: `rotate(${oi * 180 + 360}deg)` }], { duration: 7000, iterations: Infinity, easing: 'linear' });
        logoW.appendChild(orb);
      }
      hub.appendChild(logoW);
      hub.appendChild(this._el('div', `margin-top:12px;font-family:${DISP};font-weight:800;font-size:${this._narrow ? 13 : 18}px;letter-spacing:.3em;color:${HI};padding-left:.3em`, 'SWITCHBOARD'));
      hub.appendChild(this._el('div', `margin-top:5px;font-family:${MONO};font-size:8.5px;letter-spacing:.24em;color:${DIM}`, 'THE ORCHESTRATOR · EVERY EVENT, ONCE'));
      const stats = this._el('div', `display:flex;justify-content:center;gap:7px;margin-top:11px;flex-wrap:wrap`);
      [['LEASES', '8', G], ['OVERLAPS', '1', AM], ['CONTRACTS', '2', CY], ['GATE', 'green', G]].forEach(([k, v, c]) => {
        stats.appendChild(this._el('span', `font-family:${MONO};font-size:8px;letter-spacing:.1em;padding:3px 8px;border:1px solid #1F1F1F;background:rgba(10,10,10,.85);color:${DIM}`, `${k} <span style="color:${c};font-weight:700">${v}</span>`));
      });
      hub.appendChild(stats);
      const strip = this._el('div', `margin-top:11px;font-family:${MONO};font-size:${this._narrow ? 8.5 : 10}px;color:${MID};min-height:16px`);
      hub.appendChild(strip);
      this._world.appendChild(hub);
      A(hub, [{ opacity: 0, transform: 'translate(-50%,-44%) scale(.92)' }, { opacity: 1, transform: 'translate(-50%,-50%) scale(1)' }], { duration: 650, delay: 380, easing: 'cubic-bezier(.2,0,.1,1)', fill: 'both' });
      await this._sleep(1120); if (!this._ok(g)) return;
      /* aligned tethers: one per session terminal, landing on ring ports */
      const rr = this._root.getBoundingClientRect();
      const hb = logoW.getBoundingClientRect();
      const hx = hb.left - rr.left + hb.width / 2, hy = hb.top - rr.top + hb.height / 2;
      const ringR = hb.width / 2 + sz * .32;
      const anchors = [
        [this._mac.a.box, 'sb_7f3a'], [this._mac.b.box, 'sb_2c19'],
        [this._pcD.anchor, 'sb_9d21'], [this._clD.anchor, 'sb_c44e'],
      ].map(([el, id]) => {
        const b = el.getBoundingClientRect();
        return { x: b.left - rr.left + b.width / 2, y: b.bottom - rr.top - 4, id };
      });
      const lines = anchors.map(a2 => {
        const dx = a2.x - hx, dy = a2.y - hy, d = Math.hypot(dx, dy) || 1;
        return { x0: a2.x, y0: a2.y, x1: hx + dx / d * ringR, y1: hy + dy / d * ringR, id: a2.id };
      });
      this._fx = { mode: 'pulses', lines, hx, hy, t0: performance.now() };
      const DEV = { a: this._mac.a, b: this._mac.b, pc: this._pcD.t, cl: this._clD.t };
      const IDX = { a: 0, b: 1, pc: 2, cl: 3 };
      const flash = (key, color, ln) => {
        const t2 = DEV[key]; if (!t2) return;
        A(t2.box, [{ boxShadow: '0 0 0 0 rgba(53,240,150,0)' }, { boxShadow: `0 0 0 3px ${color}66, 0 0 18px ${color}44` }, { boxShadow: '0 0 0 0 rgba(53,240,150,0)' }], { duration: 900, easing: 'ease-out' });
        if (ln) { const d = this._line(t2, `<span style="color:${color}">⎿ ${ln}</span>`); A(d, [{ opacity: 0 }, { opacity: 1 }], { duration: 240, fill: 'both' }); }
        if (this._fx && this._fx.mode === 'pulses') (this._fx.bursts = this._fx.bursts || []).push({ i: IDX[key], t0: performance.now(), c: color });
      };
      const EVENTS = [
        [`lease granted · payments/refunds.ts → sb_7f3a · silent`, G, [['a', 'lease · payments/* · 30m']]],
        [`overlap · auth/session.ts · verdict: co_located, both proceed`, CY, [['a', 'overlap noted · both proceed'], ['pc', 'overlap noted · both proceed']]],
        [`contract settled · SearchDoc v2 · silence is consent`, CY, [['cl', 'contract fact · SearchDoc v2'], ['pc', 'contract fact · SearchDoc v2']]],
        [`gate · build green · 96 checks · merge window open`, G, [['a', 'synced @ a41f0c2'], ['b', 'synced @ a41f0c2'], ['pc', 'synced @ a41f0c2'], ['cl', 'synced @ a41f0c2']]],
      ];
      for (let i = 0; i < EVENTS.length; i++) {
        if (!this._ok(g)) return;
        strip.innerHTML = `<span style="color:${EVENTS[i][1]}">▮</span> ${EVENTS[i][0]}`;
        A(strip, [{ opacity: 0 }, { opacity: 1 }], { duration: 220, fill: 'both' });
        EVENTS[i][2].forEach(([k, ln], j) => { const h2 = setTimeout(() => flash(k, EVENTS[i][1], ln), 240 + j * 140); this._tm.push(h2); });
        await this._sleep(i === EVENTS.length - 1 ? 1000 : 1250);
      }
      if (!this._ok(g)) return;
      strip.innerHTML = `<span style="color:${AM}">▮</span> <span style="color:${AM};letter-spacing:.2em">CHARGING MERGE · a41f0c2 → switchboard/live</span>`;
      this._fx = { mode: 'charge', hx, hy, t0: performance.now() };
      A(glow, [{ transform: 'translate(-50%,-50%) scale(1)' }, { transform: 'translate(-50%,-50%) scale(1.6)' }], { duration: 1050, easing: 'cubic-bezier(.4,0,.6,1)', fill: 'both' });
      A(logoW, [{ transform: 'scale(1)' }, { transform: 'scale(1.12)' }], { duration: 1050, easing: 'cubic-bezier(.4,0,.6,1)', fill: 'both' });
      await this._sleep(1100); if (!this._ok(g)) return;
      this._act3(g, hx, hy);
    }

    /* ---------- act 3: railgun with a chasing camera ---------- */
    _boringSite(body) {
      body.innerHTML = '';
      const s = this._el('div', 'background:#ECEBE6;min-height:100%;font-family:Arial,Helvetica,sans-serif;display:flex;flex-direction:column');
      s.appendChild(this._el('div', 'display:flex;align-items:center;gap:10px;padding:8px 12px;background:#F7F6F2;border-bottom:1px solid #D8D6CE', `<span style="font-size:11px;font-weight:700;color:#444">Switchboard</span><span style="font-size:8px;color:#999">Home</span><span style="font-size:8px;color:#999">About</span><span style="font-size:8px;color:#999">Contact</span><span style="flex:1"></span><span style="font-size:8px;color:#3B6FD4;text-decoration:underline">Sign in</span>`));
      const heroB = this._el('div', 'padding:16px 14px;text-align:left');
      heroB.appendChild(this._el('div', 'font-size:14px;font-weight:700;color:#333', 'Welcome to our website'));
      heroB.appendChild(this._el('div', 'margin-top:6px;width:82%;height:5px;background:#D8D6CE;border-radius:2px'));
      heroB.appendChild(this._el('div', 'margin-top:4px;width:64%;height:5px;background:#D8D6CE;border-radius:2px'));
      heroB.appendChild(this._el('div', 'margin-top:4px;width:71%;height:5px;background:#D8D6CE;border-radius:2px'));
      heroB.appendChild(this._el('div', 'margin-top:11px;display:inline-block;padding:5px 14px;background:#3B6FD4;border-radius:3px;color:#fff;font-size:8.5px', 'Learn more'));
      s.appendChild(heroB);
      s.appendChild(this._el('div', 'margin-top:auto;padding:6px 12px;background:#E2E0D8;font-size:7px;color:#999', '© 2019 · under construction'));
      body.appendChild(s);
      return s;
    }
    async _act3(g, hx, hy) {
      const vw = this.clientWidth || innerWidth, vh = this.clientHeight || innerHeight;
      if (this._hub) {
        A(this._hub, [{ opacity: 1, transform: 'translate(-50%,-50%) scale(1)' }, { opacity: 0, transform: 'translate(-58%,-50%) scale(.9)' }], { duration: 750, delay: 220, easing: 'cubic-bezier(.5,0,.6,1)', fill: 'both' });
      }
      if (this._hub) A(this._hub.children[1], [{ filter: 'brightness(1)' }, { filter: 'brightness(1.8)' }, { filter: 'brightness(1)' }], { duration: 320 });
      /* target window, boring UI, parked in world space to the right */
      const winW = Math.min(this._narrow ? vw * .92 : 640, vw * .92, Math.round(vh * .82 * vw / (vh + 90)));
      const win = this._win = this._el('div', `position:absolute;left:0;top:50%;width:${winW}px;background:#0D0D0D;border:1px solid #2a2a2a;box-shadow:0 40px 110px rgba(0,0,0,.7);z-index:3;will-change:transform`);
      const chrome = this._winChrome = this._el('div', `display:flex;align-items:center;gap:6px;padding:8px 11px;border-bottom:1px solid ${LN}`,
        `<span style="width:8px;height:8px;border-radius:50%;background:#FF5F57"></span><span style="width:8px;height:8px;border-radius:50%;background:#FEBC2E"></span><span style="width:8px;height:8px;border-radius:50%;background:#28C840"></span><span data-url style="flex:1;margin:0 8px;padding:3px 10px;background:#0A0A0A;border:1px solid #1c1c1c;border-radius:3px;font-family:${MONO};font-size:9px;color:${DIM};text-align:center">staging.switchboard.dev · old build</span>`);
      win.appendChild(chrome);
      const zs = this._zs = winW / vw;
      const body = this._winBody = this._el('div', `position:relative;height:${Math.round((vh + 90) * zs)}px;overflow:hidden`);
      win.appendChild(body);
      this._boring = this._boringSite(body);
      this._world.appendChild(win);
      /* world-space chase: bolt goes 0 → worldLen; camera lags behind */
      const worldLen = vw * 2.35;
      const winX = worldLen + vw * .02;
      win.style.transform = `translate(calc(${winX}px - 50%), -50%)`;
      const done = () => { if (this._ok(g)) this._act4(g); };
      this._world.style.transformOrigin = '50% 50%';
      this._world.style.willChange = 'transform';
      this._fx = {
        mode: 'bolt', t0: performance.now(), dur: 2300, vw, vh,
        x0: hx, y0: hy, worldLen, winX, cam: 0, prevT: performance.now(),
        sceneL: this._sceneL, hubEl: this._hub, win, world: this._world, done,
      };
      await this._sleep(2450);
    }

    /* ---------- act 4: the page rebuilds, then becomes the site ---------- */
    async _act4(g) {
      const win = this._win, body = this._winBody;
      const rr = this._root.getBoundingClientRect();
      const b = win.getBoundingClientRect();
      this._fx = { mode: 'impact', x: b.left - rr.left + b.width * .42, y: b.top - rr.top + b.height / 2, t0: performance.now(), world: this._world };
      win.style.borderColor = G;
      win.style.boxShadow = '0 0 0 1px rgba(53,240,150,.55), 0 0 70px rgba(53,240,150,.3), 0 40px 110px rgba(0,0,0,.7)';
      const baseT = win.style.transform;
      A(win, [{ transform: baseT }, { transform: baseT + ' translateX(9px)' }, { transform: baseT + ' translateX(-5px)' }, { transform: baseT }], { duration: 360, easing: 'ease-out' });
      const url = win.querySelector('[data-url]');
      await this._sleep(240); if (!this._ok(g)) return;
      /* boring page dies */
      A(this._boring, [{ opacity: 1, filter: 'none' }, { opacity: 0, filter: 'saturate(0) brightness(1.6)' }], { duration: 380, easing: 'ease-in', fill: 'both' });
      if (url) { url.innerHTML = `<span style="color:${G}">●</span> switchboard.dev · <span style="color:${G}">deploy a41f0c2 live</span>`; url.style.borderColor = 'rgba(53,240,150,.4)'; }
      await this._sleep(360); if (!this._ok(g)) return;
      /* build the REAL final hero now (hidden beneath the world), then show an exact scaled clone
         of it inside the window: the zoom maps the clone 1:1 onto the final — no cut, no fade */
      this._deferDone = 1; this._final(true, true); this._deferDone = 0;
      const fin = this._finEl; fin.style.visibility = 'hidden';
      const vw = this.clientWidth || innerWidth, vh = this.clientHeight || innerHeight;
      const s = this._zs || ((win.offsetWidth - 2) / vw), K = 1 / s;
      const NAVH = 52, FOOTH = 38;
      const site = this._el('div', 'position:absolute;inset:0;background:#0A0A0A;overflow:hidden');
      const full = this._el('div', `position:absolute;left:0;top:0;width:${vw}px;height:${vh + NAVH + FOOTH}px;transform:scale(${s});transform-origin:0 0;display:flex;flex-direction:column;background:#0A0A0A;box-sizing:border-box`);
      const navC = this._el('div', `flex:none;height:${NAVH}px;display:flex;align-items:stretch;border-bottom:1px solid ${LN};box-sizing:border-box`,
        `<span style="display:flex;align-items:center;gap:10px;padding:0 18px;border-right:1px solid ${LN}">${LOGO(20, 1.6)}<span style="font-family:'Schibsted Grotesk',system-ui,sans-serif;font-weight:800;font-size:12.5px;letter-spacing:.15em;color:${HI}">SWITCHBOARD</span></span><span style="display:flex;align-items:center;padding:0 14px;font-family:${MONO};font-size:9.5px;letter-spacing:.16em;color:${DIM};border-right:1px solid ${LN}">REL 1.0 · COORDINATION PLANE</span><span style="flex:1"></span><span style="display:flex;align-items:center;gap:6px;padding:0 16px;border-left:1px solid ${LN};font-family:${MONO};font-size:10px;letter-spacing:.12em;color:${MID}"><span style="color:${DIM}">02</span>EVIDENCE</span><span style="display:flex;align-items:center;gap:6px;padding:0 16px;border-left:1px solid ${LN};font-family:${MONO};font-size:10px;letter-spacing:.12em;color:${MID}"><span style="color:${DIM}">04</span>GREEN</span><span style="display:flex;align-items:center;padding:0 20px;border-left:1px solid ${LN};background:${G};color:#0A0A0A;font-family:${MONO};font-size:10px;font-weight:700;letter-spacing:.12em">OPEN THE BOARD ↗</span>`);
      const heroWrap = this._el('div', 'flex:1;min-height:0;position:relative');
      const heroC = fin.cloneNode(true);
      heroC.style.visibility = 'visible'; heroC.style.zIndex = 'auto';
      heroWrap.appendChild(heroC);
      const footC = this._el('div', `flex:none;height:${FOOTH}px;display:flex;align-items:stretch;border-top:1px solid ${LN};font-family:${MONO};font-size:10px;box-sizing:border-box`,
        `<span style="display:flex;align-items:center;padding:0 16px;border-right:1px solid ${LN};letter-spacing:.18em;color:${DIM};flex:none">ROOM FEED</span><span style="flex:1;display:flex;align-items:center;padding:0 16px;color:${MID};white-space:nowrap;overflow:hidden">▮ merge gated · green · switchboard/live @ b7e21d9</span><span style="display:flex;align-items:center;gap:7px;padding:0 16px;border-left:1px solid ${LN};color:${G};flex:none"><span style="font-size:11.5px">⠋</span>LIVE</span>`);
      full.appendChild(navC); full.appendChild(heroWrap); full.appendChild(footC);
      site.appendChild(full);
      body.appendChild(site);
      A(site, [{ opacity: 0 }, { opacity: 1 }], { duration: 260, fill: 'both' });
      const rvC = heroC.firstChild;
      [navC, ...(rvC ? Array.from(rvC.children) : []), footC].forEach((el, i) => A(el, [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 300, delay: 90 + i * 80, easing: 'ease-out', fill: 'both' }));
      /* big caption so it is unmissable: above the window, clamped inside the host */
      const capTop = Math.max(10, vh / 2 - win.offsetHeight / 2 - (this._narrow ? 58 : 72));
      const cap = this._el('div', `position:absolute;top:${capTop}px;text-align:center;z-index:4;width:94%`,
        `<div style="font-family:${MONO};font-size:${this._narrow ? 10 : 13}px;font-weight:700;letter-spacing:.3em;color:${G}">THIS PAGE IS THE MERGE</div><div style="margin-top:6px;font-family:${MONO};font-size:8.5px;letter-spacing:.18em;color:${DIM}">FOUR AGENTS · THREE MACHINES · ONE DEPLOY · YOU ARE LOOKING AT IT</div>`);
      cap.style.left = win.style.left; cap.style.transform = 'none';
      const wb2 = win.getBoundingClientRect();
      cap.style.left = (wb2.left - rr.left + wb2.width / 2) + 'px';
      cap.style.transform = 'translateX(-50%)';
      this._world.appendChild(cap);
      A(cap, [{ opacity: 0, transform: 'translateX(-50%) translateY(8px)' }, { opacity: 1, transform: 'translateX(-50%) translateY(0)' }], { duration: 420, delay: 600, easing: 'ease-out', fill: 'both' });
      await this._sleep(2050); if (!this._ok(g)) return;
      /* zoom: map the clone's hero region exactly onto the viewport */
      const wb = win.getBoundingClientRect();
      const cx = wb.left - rr.left + wb.width / 2, cy = wb.top - rr.top + wb.height / 2;
      const chromeH = this._winChrome.offsetHeight;
      const dx = K * (win.offsetWidth / 2 - 1) - cx;
      const dy = K * (win.offsetHeight / 2 - 1 - chromeH - NAVH * s) - cy;
      this._fx = { mode: 'idle' };
      A(cap, [{ opacity: 1 }, { opacity: 0 }], { duration: 250, fill: 'both' });
      A(this._winChrome, [{ opacity: 1 }, { opacity: 0 }], { duration: 300, delay: 450, fill: 'both' });
      win.style.transition = 'border-color .7s ease, box-shadow .7s ease';
      win.style.borderColor = '#0A0A0A'; win.style.boxShadow = 'none';
      const cur = win.style.transform;
      A(win, [
        { transform: cur, offset: 0 },
        { transform: `translate(${dx}px, ${dy}px) ` + cur + ` scale(${K})`, offset: 1 },
      ], { duration: 1500, easing: 'cubic-bezier(.5,0,.1,1)', fill: 'both' });
      const h = setTimeout(() => { if (this._gen === g) this._reveal(); }, 1560);
      this._tm.push(h);
    }

    /* ---------- final: the real page ---------- */
    _final(instant, fromZoom) {
      if (this._finShown) return; this._finShown = 1;
      this._fx = { mode: 'idle' };
      clearInterval(this._spI); this._spI = 0;
      if (this._skip && !this._deferDone) this._skip.style.display = 'none';
      if (document.fonts && document.fonts.load) { try { document.fonts.load('800 60px Unbounded'); } catch (e) { } }
      const fin = this._el('div', 'position:absolute;inset:0;z-index:8;background:#0A0A0A;display:flex;align-items:center;justify-content:center');
      this._finEl = fin;
      if (fromZoom) fin.style.zIndex = '3';
      const rv = this._el('div', 'width:min(980px,94%);text-align:center');
      const wm = this._el('div', '');
      Object.assign(wm.style, { fontFamily: DISP, fontWeight: '800', fontSize: 'clamp(30px,7.2vw,98px)', lineHeight: '.98', letterSpacing: '.01em', color: HI });
      wm.textContent = 'SWITCHBOARD';
      const rule = this._el('div', `height:2px;background:${G};width:min(300px,58%);margin:22px auto 0`);
      const sub = this._el('div', `margin-top:18px;font-family:'Schibsted Grotesk',system-ui,sans-serif;font-size:clamp(14px,1.7vw,16.5px);line-height:1.6;color:${MID}`, 'Several people, several coding agents, one repo. Full speed by default, and a deny needs evidence.');
      const dirs = this._el('div', 'display:flex;flex-wrap:wrap;justify-content:center;gap:10px 30px;margin-top:20px');
      ['LEASES, NOT LOCKS', 'VERDICTS RUN ASYNC', 'LIVE STAYS GREEN'].forEach(t => dirs.appendChild(this._el('span', `font-family:${MONO};font-size:9.5px;font-weight:500;letter-spacing:.2em;color:${DIM}`, `<span style="color:${G}">▮</span> ${t}`)));
      const ctas = this._el('div', 'display:flex;justify-content:center;align-items:stretch;margin-top:30px;flex-wrap:wrap');
      ctas.appendChild(this._el('span', '', `<a href="Switchboard%20Board.dc.html" style="display:flex;align-items:center;font-family:${MONO};font-size:11px;font-weight:700;letter-spacing:.1em;color:#0A0A0A;background:${G};padding:13px 22px">OPEN THE LIVE BOARD ↗</a>`));
      ctas.appendChild(this._el('span', '', `<a href="#docs" style="display:flex;align-items:center;font-family:${MONO};font-size:11px;letter-spacing:.1em;color:${HI};border:1px solid ${LN};border-left:none;background:#0A0A0A;padding:13px 22px">QUICKSTART → 09</a>`));
      rv.appendChild(wm); rv.appendChild(rule); rv.appendChild(sub); rv.appendChild(dirs); rv.appendChild(ctas);
      if (!this.reduced) {
        const replay = this._el('button', `margin-top:22px;font-family:${MONO};font-size:9px;letter-spacing:.18em;color:${DIM};background:none;border:none;cursor:pointer`, '↺ REPLAY THE DEMO');
        replay.onclick = () => { this._gen++; this._start(); };
        rv.appendChild(replay);
      }
      const hint = this._el('div', `position:absolute;left:0;right:0;bottom:14px;text-align:center;font-family:${MONO};font-size:8.5px;letter-spacing:.26em;color:${DIM}`, 'SCROLL ▾ THE FULL SITE');
      fin.appendChild(rv); fin.appendChild(hint);
      this._root.appendChild(fin);
      if (!instant && !this.reduced) {
        if (fromZoom) {
          A(fin, [{ opacity: 0 }, { opacity: 1 }], { duration: 260, easing: 'ease-out', fill: 'both' });
          A(hint, [{ opacity: 0 }, { opacity: 1 }], { duration: 400, delay: 700, fill: 'both' });
        } else {
          A(fin, [{ opacity: 0 }, { opacity: 1 }], { duration: 520, easing: 'ease-out', fill: 'both' });
          A(wm, [{ letterSpacing: '.06em', opacity: .4 }, { letterSpacing: '.01em', opacity: 1 }], { duration: 800, easing: 'cubic-bezier(.2,0,.1,1)', fill: 'both' });
          A(rule, [{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }], { duration: 420, delay: 350, easing: 'cubic-bezier(.2,0,.1,1)', fill: 'both' });
          [sub, dirs, ctas].forEach((el, i) => A(el, [{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 420, delay: 320 + i * 130, easing: 'ease-out', fill: 'both' }));
          A(hint, [{ opacity: 0 }, { opacity: 1 }], { duration: 400, delay: 900, fill: 'both' });
        }
      }
      if (!fromZoom) {
        const worldEl = this._world;
        const h = setTimeout(() => { if (worldEl) { worldEl.style.display = 'none'; worldEl.innerHTML = ''; } }, 600);
        this._tm.push(h);
      }
      if (!this._deferDone) this._done();
    }

    /* ---------- fx canvas ---------- */
    _startLoop() {
      const loop = () => {
        if (this._dead) return;
        try { this._fxDraw(); } catch (e) { this._fx = { mode: 'idle' }; }
        this._raf = requestAnimationFrame(loop);
      };
      this._raf = requestAnimationFrame(loop);
    }
    _fxDraw() {
      const cv = this._cv, g = this._g; if (!cv || !g) return;
      const w = this.clientWidth, h = this.clientHeight;
      if (!w || !h) return;
      const dpr = Math.min(devicePixelRatio || 1, 1.75);
      if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, w, h);
      const fx = this._fx; if (!fx || fx.mode === 'idle') return;
      const now = performance.now();
      const t = (now - fx.t0) / 1000;
      if (fx.mode === 'pulses') {
        (fx.lines || []).forEach((L, i) => {
          g.strokeStyle = 'rgba(53,240,150,.13)'; g.lineWidth = 1;
          g.beginPath(); g.moveTo(L.x0, L.y0); g.lineTo(L.x1, L.y1); g.stroke();
          g.save(); g.shadowColor = G; g.shadowBlur = 6;
          g.fillStyle = 'rgba(53,240,150,.8)'; g.beginPath(); g.arc(L.x1, L.y1, 2.4, 0, 7); g.fill();
          g.restore();
          g.fillStyle = 'rgba(92,92,92,.9)'; g.font = `500 7px ${MONO}`; g.textAlign = 'center';
          g.fillText(L.id, L.x0, L.y0 + 12);
          for (let k = 0; k < 2; k++) {
            const p = (t * .5 + i * .19 + k * .5) % 1;
            const x = L.x0 + (L.x1 - L.x0) * p, y = L.y0 + (L.y1 - L.y0) * p;
            g.save(); g.shadowColor = G; g.shadowBlur = 9;
            g.fillStyle = 'rgba(53,240,150,.9)'; g.beginPath(); g.arc(x, y, 2, 0, 7); g.fill();
            g.restore();
          }
        });
        (fx.bursts || []).forEach(b2 => {
          const L = (fx.lines || [])[b2.i]; if (!L) return;
          const bp = Math.min(1, (now - b2.t0) / 620);
          const x = L.x1 + (L.x0 - L.x1) * bp, y = L.y1 + (L.y0 - L.y1) * bp;
          g.save(); g.shadowColor = b2.c || G; g.shadowBlur = 12;
          g.fillStyle = b2.c || G; g.beginPath(); g.arc(x, y, 3, 0, 7); g.fill();
          g.restore();
        });
        fx.bursts = (fx.bursts || []).filter(b2 => now - b2.t0 < 620);
      } else if (fx.mode === 'charge') {
        if (!fx.parts) fx.parts = Array.from({ length: 34 }, () => ({ a: Math.random() * 6.28, r: 90 + Math.random() * 150, s: .8 + Math.random() * 1.7 }));
        fx.parts.forEach(p => {
          p.r -= p.s * 2.6;
          if (p.r < 14) { p.r = 90 + Math.random() * 150; p.a = Math.random() * 6.28; }
          const x = fx.hx + Math.cos(p.a) * p.r, y = fx.hy + Math.sin(p.a) * p.r * .72;
          g.fillStyle = `rgba(53,240,150,${.14 + (1 - p.r / 240) * .5})`;
          g.fillRect(x, y, 1.6, 1.6);
        });
        g.save(); g.shadowColor = G; g.shadowBlur = 32 + Math.sin(t * 18) * 12;
        g.fillStyle = 'rgba(216,255,234,.9)';
        g.beginPath(); g.arc(fx.hx, fx.hy, 4.5 + Math.sin(t * 22) * 1.6, 0, 7); g.fill();
        g.restore();
      } else if (fx.mode === 'bolt') {
        const dt = Math.min(.05, (now - fx.prevT) / 1000); fx.prevT = now;
        const dur = fx.dur / 1000;
        const p = Math.min(1, t / dur);
        if (p >= 1) {
          fx.mode = 'settle'; fx.t0 = now; fx.target = Math.max(0, fx.worldLen - fx.vw * .58);
          return;
        }
        /* bolt position in world: slow ignition, brutal acceleration, decel at the very end */
        const acc = p < .18 ? (p / .18) * (p / .18) * .06 : .06 + (1 - Math.pow(Math.max(0, 1 - (p - .18) / .82), 2.6)) * .94;
        const boltW = fx.worldLen * acc;
        /* camera chases with lag */
        const target = Math.max(0, boltW - fx.vw * .58);
        fx.cam += (target - fx.cam) * (1 - Math.pow(.002, dt));
        const speed = (target - fx.cam);
        const amp = Math.min(4, Math.abs(speed) / 120) + (p > .9 ? 0 : 1.2) + (p < .12 ? (1 - p / .12) * 5 : 0);
        const sx = (Math.random() - .5) * amp, sy = (Math.random() - .5) * amp;
        if (fx.sceneL) fx.sceneL.style.transform = `translate3d(${-fx.cam + sx}px, ${sy}px, 0)`;
        if (fx.win) fx.win.style.transform = `translate(calc(${fx.winX - fx.cam + sx}px - 50%), calc(-50% + ${sy}px))`;
        /* the camera orbits the projectile: the world tilts around it while the bolt holds frame */
        if (fx.world) {
          const sw = Math.sin(p * Math.PI);
          const ry = -17 * Math.sin(Math.min(1, p * 1.12) * Math.PI);
          const rx = 3.2 * sw, rz = -2.4 * sw, sc = 1 + .07 * sw;
          fx.world.style.transform = `perspective(1000px) rotateY(${ry}deg) rotateX(${rx}deg) rotateZ(${rz}deg) scale(${sc})`;
        }
        const x = boltW - fx.cam;
        const yTarget = fx.vh * .5;
        const y = fx.y0 + (yTarget - fx.y0) * p - Math.sin(p * Math.PI) * fx.vh * .07 + Math.sin(p * 16) * 5 * (1 - p);
        /* speed streaks scale with camera velocity */
        if (!fx.streaks) fx.streaks = Array.from({ length: 34 }, () => ({ x: Math.random() * w, y: Math.random() * h, l: 30 + Math.random() * 130 }));
        const sv = 6 + Math.abs(speed) * .12;
        fx.streaks.forEach(s => {
          s.x -= sv * (s.l / 90);
          if (s.x + s.l < 0) { s.x = w + Math.random() * 120; s.y = Math.random() * h; }
          g.strokeStyle = `rgba(53,240,150,${.05 + Math.min(.09, sv / 300)})`; g.lineWidth = 1;
          g.beginPath(); g.moveTo(s.x, s.y); g.lineTo(s.x + s.l, s.y); g.stroke();
        });
        /* muzzle flash + screen flicker at ignition */
        if (p < .14) {
          const mp = p / .14;
          g.fillStyle = `rgba(53,240,150,${.16 * (1 - mp)})`;
          g.fillRect(0, 0, w, h);
          g.save(); g.shadowColor = G; g.shadowBlur = 46;
          g.fillStyle = `rgba(216,255,234,${.85 * (1 - mp)})`;
          g.beginPath(); g.arc(fx.x0 - fx.cam, fx.y0, 10 + mp * 34, 0, 7); g.fill();
          g.restore();
        }
        /* trail: hot double streak */
        const tl = 170 + Math.abs(speed) * .55;
        const grad = g.createLinearGradient(x - tl, y, x, y);
        grad.addColorStop(0, 'rgba(53,240,150,0)'); grad.addColorStop(.7, 'rgba(53,240,150,.55)'); grad.addColorStop(1, 'rgba(234,255,244,.95)');
        g.strokeStyle = grad; g.lineWidth = 4.5;
        g.beginPath(); g.moveTo(x - tl, y + Math.sin(p * 9) * 3); g.lineTo(x, y); g.stroke();
        g.strokeStyle = 'rgba(234,255,244,.5)'; g.lineWidth = 1.5;
        g.beginPath(); g.moveTo(x - tl * .5, y); g.lineTo(x, y); g.stroke();
        /* electric arcs, both flanks + one crackling ahead */
        for (let a2 = 0; a2 < 6; a2++) {
          const cyA = a2 === 5;
          const len = tl * (.55 + (a2 % 3) * .18);
          g.strokeStyle = cyA ? 'rgba(61,200,245,.4)' : `rgba(140,247,196,${.6 - a2 * .09})`;
          g.lineWidth = a2 ? 1 : 1.6;
          g.beginPath(); g.moveTo(x - len, y);
          const fw = a2 === 4 ? 28 : 0;
          for (let s2 = 1; s2 <= 9; s2++) {
            g.lineTo(x - len + s2 * ((len + fw) / 9), y + (Math.random() - .5) * 30 * (1 - s2 / 12));
          }
          g.stroke();
        }
        /* shed sparks */
        if (!fx.shed) fx.shed = [];
        for (let ns = 0; ns < 3; ns++) fx.shed.push({ x, y: y + (Math.random() - .5) * 10, vx: -(3 + Math.random() * 7), vy: (Math.random() - .5) * 3.2, life: 1 });
        if (fx.shed.length > 70) fx.shed.splice(0, fx.shed.length - 70);
        fx.shed.forEach(sp => {
          sp.x += sp.vx; sp.y += sp.vy; sp.life -= .045;
          if (sp.life > 0) { g.fillStyle = `rgba(140,247,196,${sp.life * .8})`; g.fillRect(sp.x, sp.y, 1.8, 1.8); }
        });
        fx.shed = fx.shed.filter(sp => sp.life > 0);
        /* afterimages */
        for (let ai = 1; ai <= 3; ai++) {
          g.fillStyle = `rgba(53,240,150,${.28 / ai})`;
          g.beginPath(); g.arc(x - ai * (10 + Math.abs(speed) * .02), y, 5 - ai, 0, 7); g.fill();
        }
        /* stretched white-hot core */
        g.save(); g.shadowColor = G; g.shadowBlur = 34;
        g.translate(x, y); g.scale(2.6, 1);
        g.fillStyle = '#F4FFF9'; g.beginPath(); g.arc(0, 0, 5, 0, 7); g.fill();
        g.restore();
        g.save(); g.shadowColor = G; g.shadowBlur = 16;
        g.fillStyle = 'rgba(53,240,150,.55)'; g.beginPath(); g.arc(x, y, 11, 0, 7); g.fill();
        g.restore();
      } else if (fx.mode === 'settle') {
        const dt = Math.min(.05, (now - fx.prevT) / 1000); fx.prevT = now;
        fx.cam += (fx.target - fx.cam) * (1 - Math.pow(.0004, dt));
        if (fx.sceneL) fx.sceneL.style.transform = `translate3d(${-fx.cam}px,0,0)`;
        if (fx.win) fx.win.style.transform = `translate(calc(${fx.winX - fx.cam}px - 50%), -50%)`;
        if (fx.world) {
          const k = Math.max(0, 1 - t / .42);
          fx.world.style.transform = k < .03 ? '' : `perspective(1000px) rotateY(${-3 * k}deg) scale(${1 + .02 * k})`;
        }
        if (t >= .42) {
          fx.cam = fx.target;
          if (fx.sceneL) fx.sceneL.style.transform = `translate3d(${-fx.cam}px,0,0)`;
          if (fx.win) fx.win.style.transform = `translate(calc(${fx.winX - fx.cam}px - 50%), -50%)`;
          if (fx.world) fx.world.style.transform = '';
          const done = fx.done; this._fx = { mode: 'idle' };
          if (done) done();
        }
      } else if (fx.mode === 'impact') {
        const p = Math.min(1, t / .6);
        if (fx.world) fx.world.style.transform = p < .3 ? `translate(${(Math.random() - .5) * 7 * (1 - p / .3)}px, ${(Math.random() - .5) * 7 * (1 - p / .3)}px)` : '';
        if (p >= 1) { if (fx.world) fx.world.style.transform = ''; this._fx = { mode: 'idle' }; return; }
        g.save();
        g.strokeStyle = `rgba(53,240,150,${.8 * (1 - p)})`; g.lineWidth = 2;
        g.beginPath(); g.arc(fx.x, fx.y, 10 + p * 110, 0, 7); g.stroke();
        if (!fx.sparks) fx.sparks = Array.from({ length: 16 }, () => ({ a: Math.random() * 6.28, v: 70 + Math.random() * 180 }));
        fx.sparks.forEach(s => {
          const d = s.v * p;
          g.strokeStyle = `rgba(140,247,196,${.7 * (1 - p)})`; g.lineWidth = 1.2;
          g.beginPath(); g.moveTo(fx.x + Math.cos(s.a) * d * .7, fx.y + Math.sin(s.a) * d * .7);
          g.lineTo(fx.x + Math.cos(s.a) * d, fx.y + Math.sin(s.a) * d); g.stroke();
        });
        g.fillStyle = `rgba(53,240,150,${.16 * (1 - p)})`;
        g.fillRect(0, 0, w, h);
        g.restore();
      }
    }
  }
  customElements.define('sb-intro', SBIntro);
})();
