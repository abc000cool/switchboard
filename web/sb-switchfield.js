/* sb-switchfield.js · the exchange: a hand-drawn patch-panel routing scene on canvas.
   Sessions on the left plug into a brushed-metal jack field; one trunk lands on
   switchboard/live. Custom rendering · brass jacks, sagging cables, engraved labels.
   Sleeps off-screen; honors prefers-reduced-motion (static frame). */
(function () {
  if (customElements.get('sb-switchfield')) return;
  const MONO = '"JetBrains Mono", ui-monospace, monospace';
  const W = 1140, H = 620;
  const G = '#35F096', R = '#FF5C5C', HI = '#EDEDED', MID = '#A3A3A3', DIM = '#5C5C5C';
  const rowY = (i) => 168 + i * 60;
  class SBSwitchfield extends HTMLElement {
    connectedCallback() {
      if (this._b) return; this._b = 1;
      this.style.cssText += ';display:block;position:absolute;inset:0;width:100%;height:100%;overflow:hidden;';
      this.cv = document.createElement('canvas');
      this.cv.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;';
      this.appendChild(this.cv);
      this.g = this.cv.getContext('2d');
      this.reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
      this.merges = 47; this.flashUntil = 0; this._vis = false;
      this.ses = [
        { id: 'sb_7f3a', mach: 'maya@studio', y: 150, row: 1 },
        { id: 'sb_9d21', mach: 'dev@laptop', y: 260, row: 2 },
        { id: 'sb_c44e', mach: 'ansh@desk', y: 370, row: 3 },
        { id: 'sb_e0b7', mach: 'reaped · lands anyway', y: 480, row: 4, ghost: true },
      ];
      this.cables = this.ses.map((s, i) => ({
        pts: this._bez([246, s.y], [341, s.y + 42], [361, rowY(s.row) + 26], [456, rowY(s.row)]),
        ghost: !!s.ghost, hz: s.ghost ? .10 : .15 + i * .018,
        pulses: [{ ph: i * .27 }, { ph: i * .27 + .52 }],
      }));
      this.trunk = { pts: this._bez([704, 288], [788, 374], [886, 380], [960, 300]), hz: .19, pulses: [{ ph: 0, prev: 0 }, { ph: .5, prev: .5 }] };
      this._ro = new ResizeObserver(() => this._resize());
      this._ro.observe(this);
      this._io = new IntersectionObserver((es) => { this._vis = es.some(e => e.isIntersecting); if (this._vis) this._start(); }, { threshold: .06 });
      this._io.observe(this);
      document.addEventListener('visibilitychange', this._vc = () => { if (!document.hidden && this._vis) this._start(); });
      this._resize();
      if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { this._static = null; this._frame(performance.now()); });
    }
    disconnectedCallback() {
      cancelAnimationFrame(this._raf); this._raf = 0;
      this._ro && this._ro.disconnect(); this._io && this._io.disconnect();
      document.removeEventListener('visibilitychange', this._vc);
    }
    _bez(p0, c1, c2, p3) {
      const pts = [];
      for (let i = 0; i <= 64; i++) {
        const t = i / 64, u = 1 - t;
        pts.push([
          u * u * u * p0[0] + 3 * u * u * t * c1[0] + 3 * u * t * t * c2[0] + t * t * t * p3[0],
          u * u * u * p0[1] + 3 * u * u * t * c1[1] + 3 * u * t * t * c2[1] + t * t * t * p3[1],
        ]);
      }
      return pts;
    }
    _resize() {
      const r = this.getBoundingClientRect();
      const dpr = Math.min(devicePixelRatio || 1, 2);
      this.cv.width = Math.max(1, Math.round(r.width * dpr));
      this.cv.height = Math.max(1, Math.round(r.height * dpr));
      this._dpr = dpr; this._w = r.width; this._h = r.height;
      const s = Math.min(r.width / W, r.height / H);
      this._k = s * dpr;
      this._tx = (this.cv.width - W * this._k) / 2;
      this._ty = (this.cv.height - H * this._k) / 2;
      this._static = null;
      this._frame(performance.now());
    }
    _start() {
      if (this._raf || this.reduced) return;
      const loop = (t) => { this._raf = 0; if (!this._vis || document.hidden || this._dead) return; this._frame(t); this._raf = requestAnimationFrame(loop); };
      this._raf = requestAnimationFrame(loop);
    }
    /* ---- drawing helpers ---- */
    _eng(g, text, x, y, px, color, align, ls, w) {
      g.font = `${w || 500} ${px}px ${MONO}`;
      g.textAlign = align || 'left';
      try { g.letterSpacing = (ls || 0) + 'px'; } catch (e) { }
      g.fillStyle = 'rgba(0,0,0,.7)'; g.fillText(text, x, y + 1);
      g.fillStyle = color; g.fillText(text, x, y);
      try { g.letterSpacing = '0px'; } catch (e) { }
    }
    _jack(g, x, y, r, occupied, dead) {
      const ring = g.createRadialGradient(x - r * .35, y - r * .35, r * .1, x, y, r);
      if (dead) { ring.addColorStop(0, '#3a3a3a'); ring.addColorStop(.55, '#262626'); ring.addColorStop(1, '#151515'); }
      else { ring.addColorStop(0, '#d9b96b'); ring.addColorStop(.45, '#8a6d3a'); ring.addColorStop(.8, '#5c4622'); ring.addColorStop(1, '#2b2317'); }
      g.fillStyle = ring;
      g.beginPath(); g.arc(x, y, r, 0, 7); g.fill();
      g.fillStyle = '#060606';
      g.beginPath(); g.arc(x, y, r * (occupied ? .5 : .42), 0, 7); g.fill();
      g.strokeStyle = 'rgba(255,255,255,.35)'; g.lineWidth = 1;
      g.beginPath(); g.arc(x, y, r * .78, -2.2, -1.2); g.stroke();
      g.strokeStyle = 'rgba(0,0,0,.5)';
      g.beginPath(); g.arc(x, y, r + .5, .6, 1.8); g.stroke();
    }
    _screw(g, x, y, a) {
      const gr = g.createRadialGradient(x - 1.5, y - 1.5, .5, x, y, 5);
      gr.addColorStop(0, '#4a4a4a'); gr.addColorStop(.7, '#262626'); gr.addColorStop(1, '#111');
      g.fillStyle = gr; g.beginPath(); g.arc(x, y, 5, 0, 7); g.fill();
      g.strokeStyle = 'rgba(0,0,0,.8)'; g.lineWidth = 1.4;
      g.beginPath(); g.moveTo(x - Math.cos(a) * 3.4, y - Math.sin(a) * 3.4); g.lineTo(x + Math.cos(a) * 3.4, y + Math.sin(a) * 3.4); g.stroke();
    }
    _cablePath(g, pts) { g.beginPath(); g.moveTo(pts[0][0], pts[0][1]); for (let i = 1; i < pts.length; i++) g.lineTo(pts[i][0], pts[i][1]); }
    _cable(g, pts, ghost) {
      g.save();
      g.translate(0, 2.5); this._cablePath(g, pts);
      g.strokeStyle = 'rgba(0,0,0,.55)'; g.lineWidth = 6; g.setLineDash([]); g.stroke();
      g.restore();
      this._cablePath(g, pts);
      g.strokeStyle = ghost ? '#181818' : '#212121'; g.lineWidth = 4.6;
      g.setLineDash(ghost ? [6, 5] : []); g.stroke(); g.setLineDash([]);
      g.save(); g.translate(0, -1.1); this._cablePath(g, pts);
      g.strokeStyle = 'rgba(255,255,255,.07)'; g.lineWidth = 1.1; g.stroke();
      g.restore();
    }
    _plug(g, pts, atEnd) {
      const i = atEnd ? pts.length - 1 : 0, j = atEnd ? pts.length - 7 : 6;
      const [x, y] = pts[i], [x2, y2] = pts[j];
      const a = Math.atan2(y - y2, x - x2);
      g.save(); g.translate(x, y); g.rotate(a);
      g.fillStyle = '#9a7b3f'; g.fillRect(0, -2, 6, 4);
      const body = g.createLinearGradient(0, -5, 0, 5);
      body.addColorStop(0, '#3a3a3a'); body.addColorStop(.5, '#222'); body.addColorStop(1, '#141414');
      g.fillStyle = body; g.fillRect(-16, -4.5, 16, 9);
      g.fillStyle = 'rgba(255,255,255,.08)'; g.fillRect(-16, -4.5, 16, 1.2);
      g.fillStyle = '#0c0c0c'; g.fillRect(-5, -5, 2.4, 10);
      g.restore();
    }
    _lamp(g, x, y, color, on, glow) {
      g.strokeStyle = '#2a2a2a'; g.lineWidth = 1.5;
      g.beginPath(); g.arc(x, y, 6.5, 0, 7); g.stroke();
      if (on) { g.save(); g.shadowColor = color; g.shadowBlur = glow || 8; g.fillStyle = color; g.globalAlpha = .9; g.beginPath(); g.arc(x, y, 4, 0, 7); g.fill(); g.restore(); }
      else { g.fillStyle = '#1a1a1a'; g.beginPath(); g.arc(x, y, 4, 0, 7); g.fill(); }
    }
    _drawStatic() {
      const c = document.createElement('canvas');
      c.width = this.cv.width; c.height = this.cv.height;
      const g = c.getContext('2d');
      g.setTransform(this._k, 0, 0, this._k, this._tx, this._ty);
      /* alignment dot grid */
      g.fillStyle = 'rgba(255,255,255,.026)';
      for (let x = 30; x < W; x += 44) for (let y = 26; y < H; y += 44) g.fillRect(x, y, 1.2, 1.2);
      /* left: session labels + jacks */
      this.ses.forEach((s) => {
        this._eng(g, s.id, 56, s.y - 3, 12.5, s.ghost ? DIM : HI, 'left', .8, 700);
        this._eng(g, s.mach, 56, s.y + 13, 9, s.ghost ? '#4A4A4A' : DIM, 'left', .4);
        this._jack(g, 230, s.y, 9, true, s.ghost);
      });
      /* cables in */
      this.cables.forEach((cb) => { this._cable(g, cb.pts, cb.ghost); this._plug(g, cb.pts, false); this._plug(g, cb.pts, true); });
      /* panel */
      g.save();
      g.fillStyle = 'rgba(0,0,0,.5)'; g.fillRect(436, 96, 280, 442);
      const met = g.createLinearGradient(0, 90, 0, 530);
      met.addColorStop(0, '#1b1b1b'); met.addColorStop(.08, '#161616'); met.addColorStop(.5, '#131313'); met.addColorStop(.92, '#171717'); met.addColorStop(1, '#101010');
      g.fillStyle = met; g.fillRect(430, 90, 280, 440);
      /* brushed streaks + noise */
      g.globalAlpha = .05;
      for (let i = 0; i < 60; i++) { g.fillStyle = i % 2 ? '#fff' : '#000'; g.fillRect(430, 90 + Math.random() * 440, 280, .7); }
      g.globalAlpha = 1;
      g.strokeStyle = 'rgba(255,255,255,.07)'; g.lineWidth = 1; g.strokeRect(430.5, 90.5, 279, 439);
      g.strokeStyle = 'rgba(0,0,0,.6)'; g.strokeRect(433.5, 93.5, 273, 433);
      this._screw(g, 444, 104, .6); this._screw(g, 696, 104, 2.2); this._screw(g, 444, 516, 1.4); this._screw(g, 696, 516, .2);
      this._eng(g, 'SWITCHBOARD · EXCHANGE Nº 01', 570, 129, 9.5, MID, 'center', 2, 700);
      this._eng(g, 'LEASED · ADJUDICATED · GATED', 570, 143, 7.5, '#4A4A4A', 'center', 1.6);
      /* etched traces from left-column jacks to trunk jack */
      g.strokeStyle = 'rgba(0,0,0,.55)'; g.lineWidth = 3;
      this.ses.forEach((s) => {
        const y = rowY(s.row);
        g.beginPath(); g.moveTo(468, y); g.lineTo(580, y); g.lineTo(580, 288); g.lineTo(692, 288); g.stroke();
      });
      g.strokeStyle = 'rgba(255,255,255,.045)'; g.lineWidth = 1;
      this.ses.forEach((s) => {
        const y = rowY(s.row);
        g.beginPath(); g.moveTo(468, y - 1); g.lineTo(580, y - 1); g.lineTo(580, 287); g.lineTo(692, 287); g.stroke();
      });
      /* jack field */
      const colX = [468, 524, 580, 636, 692];
      for (let ci = 0; ci < 5; ci++) for (let ri = 0; ri < 6; ri++) {
        const x = colX[ci], y = rowY(ri);
        const occ = (ci === 0 && ri >= 1 && ri <= 4) || (ci === 4 && ri === 2);
        if (occ) continue;
        if (ci === 4 && ri === 5) continue;
        g.globalAlpha = .5; this._jack(g, x, y, 7, false, true); g.globalAlpha = 1;
      }
      this.ses.forEach((s) => { this._jack(g, 468, rowY(s.row), 9, true, s.ghost); this._eng(g, s.id.slice(3), 482, rowY(s.row) + 3, 7.5, s.ghost ? '#3a3a3a' : 'rgba(255,255,255,.3)', 'left', .6); });
      this._jack(g, 692, 288, 9, true);
      this._eng(g, 'OUT', 692, 268, 7.5, 'rgba(255,255,255,.3)', 'center', 1.2);
      /* deny cell */
      this._eng(g, 'DENY · EVIDENCE ONLY', 676, 472, 7.5, 'rgba(255,92,92,.6)', 'right', 1);
      this._eng(g, 'MERGES LANDED', 468, 508, 7.5, '#4A4A4A', 'left', 1.4);
      g.restore();
      /* trunk out */
      this._cable(g, this.trunk.pts, false);
      this._plug(g, this.trunk.pts, false); this._plug(g, this.trunk.pts, true);
      /* output */
      this._jack(g, 976, 300, 13, true);
      this._eng(g, 'switchboard/live', 976, 346, 12, HI, 'center', .5, 700);
      this._eng(g, 'GREEN BY CONSTRUCTION', 976, 364, 8, DIM, 'center', 1.6);
      this._eng(g, 'gate: build must pass', 976, 380, 8, '#4A4A4A', 'center', .5);
      this._static = c;
    }
    _frame(tms) {
      const g = this.g; if (!g || !this._w) return;
      const t = tms / 1000;
      if (!this._static) this._drawStatic();
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, this.cv.width, this.cv.height);
      g.drawImage(this._static, 0, 0);
      g.setTransform(this._k, 0, 0, this._k, this._tx, this._ty);
      /* pulses on inbound cables */
      const pulse = (pts, pos, dim) => {
        const i = Math.min(pts.length - 1, Math.max(0, Math.round(pos * (pts.length - 1))));
        const [x, y] = pts[i];
        g.save(); g.shadowColor = G; g.shadowBlur = 11;
        g.fillStyle = `rgba(53,240,150,${dim ? .6 : .92})`;
        g.beginPath(); g.arc(x, y, 2.5, 0, 7); g.fill();
        g.shadowBlur = 0; g.fillStyle = '#D9FFEA';
        g.beginPath(); g.arc(x, y, 1.1, 0, 7); g.fill();
        g.restore();
      };
      this.cables.forEach((cb) => cb.pulses.forEach((p) => pulse(cb.pts, (t * cb.hz + p.ph) % 1, cb.ghost)));
      this.trunk.pulses.forEach((p) => {
        const pos = (t * this.trunk.hz + p.ph) % 1;
        if (pos < p.prev) { this.flashUntil = t + .55; this.merges++; }
        p.prev = pos;
        pulse(this.trunk.pts, pos, false);
      });
      /* lamps + counters */
      const flash = t < this.flashUntil;
      const breathe = .55 + Math.sin(t * 2.1) * .18;
      g.globalAlpha = flash ? 1 : breathe;
      this._lamp(g, 976, 252, G, true, flash ? 16 : 8);
      g.globalAlpha = 1;
      this._lamp(g, 692, 468, R, true, 4 + Math.sin(t * .9) * 2);
      g.font = `700 10px ${MONO}`; g.textAlign = 'left';
      g.fillStyle = G; g.fillText('· ' + String(this.merges).padStart(3, '0'), 570, 508);
      g.font = `500 8px ${MONO}`; g.textAlign = 'center';
      g.fillStyle = flash ? G : 'rgba(53,240,150,.45)';
      g.fillText(flash ? '▮ MERGE LANDED · GREEN' : '', 976, 232);
      if (this.reduced && !this._once) { this._once = 1; }
    }
  }
  customElements.define('sb-switchfield', SBSwitchfield);
})();
