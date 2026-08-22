/* BLOB SLASH — webcam motion-controlled jelly slicing.
   No libraries: motion comes from frame differencing on a downscaled video frame. */
'use strict';

(() => {

  // ── helpers ──────────────────────────────────────────────
  const $ = (s) => document.querySelector(s);
  const TAU = Math.PI * 2;
  const rand = (a, b) => a + Math.random() * (b - a);
  const randInt = (a, b) => Math.floor(rand(a, b + 1));
  const pick = (a) => a[Math.floor(Math.random() * a.length)];
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const lerp = (a, b, t) => a + (b - a) * t;
  /* frame-rate independent easing: reaching `rate` fraction per second */
  const approach = (a, b, rate, dt) => lerp(a, b, 1 - Math.exp(-rate * dt));

  function segDist(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
    t = clamp(t, 0, 1);
    return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
  }

  // ── sound ────────────────────────────────────────────────
  class Sfx {
    constructor() { this.ctx = null; this.on = true; }

    resume() {
      if (!this.ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        this.ctx = new AC();
      }
      if (this.ctx.state === 'suspended') this.ctx.resume();
      return this.ctx;
    }

    tone(freq, endFreq, dur, type, vol, delay = 0) {
      if (!this.on || !this.ctx) return;
      const t0 = this.ctx.currentTime + delay;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, t0);
      osc.frequency.exponentialRampToValueAtTime(Math.max(1, endFreq), t0 + dur);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(vol, t0 + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(gain).connect(this.ctx.destination);
      osc.start(t0);
      osc.stop(t0 + dur + 0.03);
    }

    swoosh(vol = 0.16, dur = 0.16) {
      if (!this.on || !this.ctx) return;
      const t0 = this.ctx.currentTime;
      const frames = Math.floor(this.ctx.sampleRate * dur);
      const buf = this.ctx.createBuffer(1, frames, this.ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < frames; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / frames);
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      const filter = this.ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(1800, t0);
      filter.frequency.exponentialRampToValueAtTime(420, t0 + dur);
      filter.Q.value = 1.1;
      const gain = this.ctx.createGain();
      gain.gain.setValueAtTime(vol, t0);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      src.connect(filter).connect(gain).connect(this.ctx.destination);
      src.start(t0);
    }

    slice(step) {
      this.swoosh();
      const base = 420 * Math.pow(1.06, Math.min(step, 22));
      this.tone(base, base * 1.9, 0.13, 'triangle', 0.16);
    }
    gold() {
      [0, 0.07, 0.14, 0.24].forEach((d, i) => this.tone(680 * (1 + i * 0.28), 1400 + i * 260, 0.24, 'sine', 0.14, d));
    }
    bomb() {
      this.tone(180, 32, 0.5, 'sawtooth', 0.3);
      this.swoosh(0.28, 0.45);
    }
    miss() { this.tone(300, 120, 0.24, 'sine', 0.14); }
    start() { [440, 620, 880].forEach((f, i) => this.tone(f, f * 1.3, 0.16, 'triangle', 0.13, i * 0.1)); }
    over() { [520, 400, 300, 190].forEach((f, i) => this.tone(f, f * 0.7, 0.32, 'sine', 0.16, i * 0.14)); }
  }

  // ── motion tracker ───────────────────────────────────────
  /* Downscales each camera frame to a tiny grid, diffs it against the previous
     frame, and reports where the strongest movement is. The brightest-moving
     cluster is usually a swinging hand, which is exactly what we want to follow. */
  const MW = 96, MH = 72;

  class MotionTracker {
    constructor(video) {
      this.video = video;
      this.canvas = document.createElement('canvas');
      this.canvas.width = MW;
      this.canvas.height = MH;
      this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
      this.gray = new Uint8Array(MW * MH);
      this.prev = new Uint8Array(MW * MH);
      this.diff = new Uint8Array(MW * MH);
      this.hasPrev = false;
      this.ready = false;
      this.mirror = true;
      this.sensitivity = 6;
      this.nx = 0.5;
      this.ny = 0.5;
      this.energy = 0;
      this.stream = null;
    }

    async start() {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        const err = new Error('unsupported');
        err.code = 'unsupported';
        throw err;
      }
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
        audio: false,
      });
      this.video.srcObject = this.stream;
      await this.video.play();
      this.hasPrev = false;
      this.ready = true;
    }

    stop() {
      if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
      this.ready = false;
    }

    get threshold() { return Math.round(34 - this.sensitivity * 2.4); }

    sample() {
      const v = this.video;
      if (!this.ready || v.readyState < 2 || !v.videoWidth) return false;

      this.ctx.save();
      if (this.mirror) { this.ctx.translate(MW, 0); this.ctx.scale(-1, 1); }
      this.ctx.drawImage(v, 0, 0, MW, MH);
      this.ctx.restore();

      const px = this.ctx.getImageData(0, 0, MW, MH).data;
      const gray = this.gray, prev = this.prev, diff = this.diff;
      const n = MW * MH;

      for (let i = 0, p = 0; i < n; i++, p += 4) {
        gray[i] = (px[p] * 77 + px[p + 1] * 150 + px[p + 2] * 29) >> 8;
      }

      if (!this.hasPrev) {
        prev.set(gray);
        this.hasPrev = true;
        return false;
      }

      const base = this.threshold;
      let peak = 0;
      for (let i = 0; i < n; i++) {
        const d = Math.abs(gray[i] - prev[i]);
        diff[i] = d;
        if (d > peak) peak = d;
      }
      prev.set(gray);

      /* Only the hottest slice of the movement counts, so a moving torso or a
         flickering background doesn't drag the blob away from the hand. */
      const cut = Math.max(base, peak * 0.55);
      let sum = 0, sx = 0, sy = 0, hot = 0;
      for (let y = 0, i = 0; y < MH; y++) {
        for (let x = 0; x < MW; x++, i++) {
          const d = diff[i];
          if (d < cut) { diff[i] = 0; continue; }
          const w = d - cut + 1;
          sum += w; sx += x * w; sy += y * w; hot++;
        }
      }

      this.energy = clamp(hot / (n * 0.06), 0, 1);
      if (hot < 4 || sum <= 0) return false;

      /* Expand around centre: hands rarely reach the edge of the frame. */
      const gain = 1.35;
      this.nx = clamp(0.5 + (sx / sum / MW - 0.5) * gain, 0, 1);
      this.ny = clamp(0.5 + (sy / sum / MH - 0.5) * gain, 0, 1);
      return true;
    }
  }

  // ── the jelly blob ───────────────────────────────────────
  class Blob {
    constructor(x, y, r) {
      this.x = x; this.y = y;
      this.px = x; this.py = y;
      this.tx = x; this.ty = y;
      this.vx = 0; this.vy = 0;
      this.speed = 0;
      this.r = r;
      this.squash = 0;
      this.charge = 0;
      this.blinkIn = rand(1.5, 4);
      this.blink = 0;
      this.trail = [];
      this.harmonics = [
        { k: 2, a: 0, v: 0, phase: rand(0, TAU), spin: rand(-1.4, 1.4), stiff: 150, damp: 5.5 },
        { k: 3, a: 0, v: 0, phase: rand(0, TAU), spin: rand(-2.2, 2.2), stiff: 240, damp: 6.5 },
        { k: 5, a: 0, v: 0, phase: rand(0, TAU), spin: rand(-3, 3), stiff: 380, damp: 8 },
      ];
    }

    aim(x, y) { this.tx = x; this.ty = y; }

    wobble(amount) {
      for (const h of this.harmonics) h.v += rand(-amount, amount) / h.k;
    }

    update(dt, follow) {
      this.px = this.x; this.py = this.y;
      this.x = approach(this.x, this.tx, follow, dt);
      this.y = approach(this.y, this.ty, follow, dt);

      const ivx = (this.x - this.px) / Math.max(dt, 1e-4);
      const ivy = (this.y - this.py) / Math.max(dt, 1e-4);
      this.vx = approach(this.vx, ivx, 22, dt);
      this.vy = approach(this.vy, ivy, 22, dt);
      this.speed = Math.hypot(this.vx, this.vy);

      for (const h of this.harmonics) {
        h.v += (-h.stiff * h.a - h.damp * h.v) * dt;
        h.a += h.v * dt;
        h.a = clamp(h.a, -0.35, 0.35);
        h.phase += h.spin * dt;
      }
      /* Fast movement drags the jelly into a teardrop. */
      this.squash = approach(this.squash, clamp(this.speed / 2600, 0, 0.5), 9, dt);

      this.blinkIn -= dt;
      if (this.blinkIn <= 0) { this.blink = 0.14; this.blinkIn = rand(2.4, 6); }
      if (this.blink > 0) this.blink -= dt;

      this.trail.push({ x: this.x, y: this.y, life: 1 });
      if (this.trail.length > 26) this.trail.shift();
      for (const t of this.trail) t.life -= dt * 3.4;
      while (this.trail.length && this.trail[0].life <= 0) this.trail.shift();
    }

    radiusAt(theta) {
      let rr = this.r;
      for (const h of this.harmonics) rr += this.r * h.a * Math.sin(h.k * theta + h.phase);
      return rr;
    }

    draw(ctx) {
      const { x, y, r } = this;
      const hot = this.charge;

      // motion trail
      if (this.trail.length > 2) {
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        for (let i = 1; i < this.trail.length; i++) {
          const a = this.trail[i - 1], b = this.trail[i];
          const f = clamp(b.life, 0, 1);
          ctx.strokeStyle = `rgba(${hot > 0.5 ? '255, 226, 140' : '110, 240, 210'}, ${0.16 * f})`;
          ctx.lineWidth = r * 1.5 * f;
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
        }
        ctx.restore();
      }

      ctx.save();
      ctx.translate(x, y);

      // squash along the direction of travel
      const ang = Math.atan2(this.vy, this.vx);
      ctx.rotate(ang);
      ctx.scale(1 + this.squash, 1 / (1 + this.squash));
      ctx.rotate(-ang);

      ctx.beginPath();
      const N = 44;
      for (let i = 0; i <= N; i++) {
        const t = (i / N) * TAU;
        const rr = this.radiusAt(t);
        const bx = Math.cos(t) * rr, by = Math.sin(t) * rr;
        if (i === 0) ctx.moveTo(bx, by); else ctx.lineTo(bx, by);
      }
      ctx.closePath();

      const grad = ctx.createRadialGradient(-r * 0.3, -r * 0.4, r * 0.1, 0, 0, r * 1.35);
      if (hot > 0.5) {
        grad.addColorStop(0, 'rgba(255, 249, 214, 0.98)');
        grad.addColorStop(0.45, 'rgba(255, 210, 120, 0.86)');
        grad.addColorStop(1, 'rgba(255, 140, 90, 0.62)');
      } else {
        grad.addColorStop(0, 'rgba(226, 255, 248, 0.96)');
        grad.addColorStop(0.45, 'rgba(124, 247, 221, 0.82)');
        grad.addColorStop(1, 'rgba(60, 190, 200, 0.55)');
      }
      ctx.shadowColor = hot > 0.5 ? 'rgba(255, 190, 90, 0.75)' : 'rgba(86, 230, 196, 0.65)';
      ctx.shadowBlur = 34 + hot * 30;
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.shadowBlur = 0;

      ctx.strokeStyle = `rgba(255,255,255,${0.42 + hot * 0.3})`;
      ctx.lineWidth = 2;
      ctx.stroke();

      // glossy highlight
      ctx.beginPath();
      ctx.ellipse(-r * 0.34, -r * 0.42, r * 0.28, r * 0.17, -0.6, 0, TAU);
      ctx.fillStyle = 'rgba(255,255,255,0.6)';
      ctx.fill();
      ctx.restore();

      // face — kept unsquashed so it stays readable
      const dir = this.speed > 20 ? Math.atan2(this.vy, this.vx) : 0;
      const look = clamp(this.speed / 900, 0, 1) * r * 0.17;
      const ex = Math.cos(dir) * look, ey = Math.sin(dir) * look;
      const eyeY = -r * 0.12;
      const open = this.blink > 0 ? 0.12 : 1;

      ctx.save();
      ctx.translate(x, y);
      for (const side of [-1, 1]) {
        const cx = side * r * 0.33 + ex * 0.4;
        ctx.beginPath();
        ctx.ellipse(cx, eyeY, r * 0.17, r * 0.21 * open, 0, 0, TAU);
        ctx.fillStyle = 'rgba(9, 22, 30, 0.92)';
        ctx.fill();
        if (open > 0.5) {
          ctx.beginPath();
          ctx.arc(cx + ex * 0.5 + r * 0.05, eyeY + ey * 0.5 - r * 0.06, r * 0.055, 0, TAU);
          ctx.fillStyle = 'rgba(255,255,255,0.9)';
          ctx.fill();
        }
      }
      // mouth: a little "o" while charged, a smile otherwise
      ctx.beginPath();
      if (hot > 0.5) {
        ctx.ellipse(ex * 0.3, r * 0.3, r * 0.12, r * 0.16, 0, 0, TAU);
        ctx.fillStyle = 'rgba(9, 22, 30, 0.8)';
        ctx.fill();
      } else {
        ctx.arc(ex * 0.3, r * 0.18, r * 0.17, 0.25 * Math.PI, 0.75 * Math.PI);
        ctx.strokeStyle = 'rgba(9, 22, 30, 0.75)';
        ctx.lineWidth = r * 0.07;
        ctx.lineCap = 'round';
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  // ── flying things ────────────────────────────────────────
  const KINDS = [
    { fill: '#56e6c4', inner: '#d5fff5' },
    { fill: '#ff6ea8', inner: '#ffdcea' },
    { fill: '#a98bff', inner: '#e7dfff' },
    { fill: '#ffb648', inner: '#ffe9c6' },
    { fill: '#57b6ff', inner: '#d7edff' },
  ];

  class Target {
    constructor(opts) {
      Object.assign(this, opts);
      this.rot = rand(0, TAU);
      this.spin = rand(-2.4, 2.4);
      this.phase = rand(0, TAU);
      this.entered = false;
      this.dead = false;
      this.slashed = false;
    }

    update(dt, g, H) {
      this.vy += g * dt;
      this.x += this.vx * dt;
      this.y += this.vy * dt;
      this.rot += this.spin * dt;
      this.phase += dt * 3;
      if (this.y < H - this.r) this.entered = true;
      if (this.y > H + this.r * 4) this.dead = true;
    }

    draw(ctx) {
      ctx.save();
      ctx.translate(this.x, this.y);
      ctx.rotate(this.rot);

      if (this.type === 'bomb') {
        ctx.shadowColor = 'rgba(255, 70, 100, 0.6)';
        ctx.shadowBlur = 24;
        ctx.beginPath();
        ctx.arc(0, 0, this.r, 0, TAU);
        const g = ctx.createRadialGradient(-this.r * 0.35, -this.r * 0.4, this.r * 0.1, 0, 0, this.r);
        g.addColorStop(0, '#4a5570');
        g.addColorStop(1, '#11151f');
        ctx.fillStyle = g;
        ctx.fill();
        ctx.shadowBlur = 0;
        ctx.strokeStyle = 'rgba(255, 93, 122, 0.85)';
        ctx.lineWidth = 2.5;
        ctx.stroke();
        // spikes
        ctx.strokeStyle = 'rgba(255, 93, 122, 0.6)';
        ctx.lineWidth = 3;
        ctx.lineCap = 'round';
        for (let i = 0; i < 8; i++) {
          const a = (i / 8) * TAU;
          ctx.beginPath();
          ctx.moveTo(Math.cos(a) * this.r * 0.95, Math.sin(a) * this.r * 0.95);
          ctx.lineTo(Math.cos(a) * this.r * 1.28, Math.sin(a) * this.r * 1.28);
          ctx.stroke();
        }
        // fuse spark
        const s = 0.7 + Math.sin(this.phase * 4) * 0.3;
        ctx.beginPath();
        ctx.arc(0, -this.r * 1.45, this.r * 0.2 * s, 0, TAU);
        ctx.fillStyle = 'rgba(255, 214, 120, 0.95)';
        ctx.shadowColor = 'rgba(255, 180, 60, 0.9)';
        ctx.shadowBlur = 18;
        ctx.fill();
        ctx.restore();
        return;
      }

      const gold = this.type === 'gold';
      const fill = gold ? '#ffcf5c' : this.kind.fill;
      const inner = gold ? '#fff2c9' : this.kind.inner;

      // wobbly jelly silhouette
      ctx.beginPath();
      const N = 34;
      for (let i = 0; i <= N; i++) {
        const t = (i / N) * TAU;
        const rr = this.r * (1 + 0.06 * Math.sin(3 * t + this.phase) + 0.04 * Math.sin(5 * t - this.phase * 0.7));
        const x = Math.cos(t) * rr, y = Math.sin(t) * rr;
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.closePath();
      const g = ctx.createRadialGradient(-this.r * 0.3, -this.r * 0.35, this.r * 0.1, 0, 0, this.r * 1.2);
      g.addColorStop(0, inner);
      g.addColorStop(1, fill);
      ctx.fillStyle = g;
      ctx.shadowColor = gold ? 'rgba(255, 207, 92, 0.8)' : fill;
      ctx.shadowBlur = gold ? 34 : 18;
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.strokeStyle = 'rgba(255,255,255,0.35)';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      ctx.beginPath();
      ctx.ellipse(-this.r * 0.32, -this.r * 0.36, this.r * 0.24, this.r * 0.14, -0.6, 0, TAU);
      ctx.fillStyle = 'rgba(255,255,255,0.7)';
      ctx.fill();

      if (gold) {
        ctx.strokeStyle = `rgba(255, 240, 190, ${0.4 + 0.3 * Math.sin(this.phase * 2)})`;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(0, 0, this.r * 1.35, 0, TAU);
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  class Half {
    constructor(x, y, r, angle, fill, inner, vx, vy) {
      this.x = x; this.y = y; this.r = r;
      this.angle = angle;
      this.fill = fill; this.inner = inner;
      this.vx = vx; this.vy = vy;
      this.spin = rand(-3.5, 3.5);
      this.life = 1;
    }
    update(dt, g) {
      this.vy += g * dt;
      this.x += this.vx * dt;
      this.y += this.vy * dt;
      this.angle += this.spin * dt;
      this.life -= dt * 0.5;
    }
    draw(ctx) {
      ctx.save();
      ctx.globalAlpha = clamp(this.life, 0, 1);
      ctx.translate(this.x, this.y);
      ctx.rotate(this.angle);
      ctx.beginPath();
      ctx.arc(0, 0, this.r, -Math.PI / 2, Math.PI / 2);
      ctx.closePath();
      ctx.fillStyle = this.fill;
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(0, -this.r);
      ctx.lineTo(0, this.r);
      ctx.strokeStyle = this.inner;
      ctx.lineWidth = 3;
      ctx.stroke();
      ctx.restore();
    }
  }

  class Particle {
    constructor(x, y, vx, vy, r, color) {
      this.x = x; this.y = y; this.vx = vx; this.vy = vy;
      this.r = r; this.color = color; this.life = 1;
      this.decay = rand(0.7, 1.5);
    }
    update(dt, g) {
      this.vy += g * 0.55 * dt;
      this.x += this.vx * dt;
      this.y += this.vy * dt;
      this.life -= dt * this.decay;
    }
    draw(ctx) {
      ctx.globalAlpha = clamp(this.life, 0, 1);
      ctx.beginPath();
      ctx.arc(this.x, this.y, this.r * clamp(this.life, 0.2, 1), 0, TAU);
      ctx.fillStyle = this.color;
      ctx.fill();
      ctx.globalAlpha = 1;
    }
  }

  class Splat {
    constructor(x, y, r, color) {
      this.x = x; this.y = y; this.r = r; this.color = color;
      this.life = 1;
      this.blobs = [];
      for (let i = 0; i < 7; i++) {
        this.blobs.push({ a: rand(0, TAU), d: rand(0, r * 0.9), r: rand(r * 0.2, r * 0.55) });
      }
    }
    update(dt) { this.life -= dt * 0.32; }
    draw(ctx) {
      ctx.save();
      ctx.globalAlpha = clamp(this.life, 0, 1) * 0.2;
      ctx.fillStyle = this.color;
      for (const b of this.blobs) {
        ctx.beginPath();
        ctx.arc(this.x + Math.cos(b.a) * b.d, this.y + Math.sin(b.a) * b.d, b.r, 0, TAU);
        ctx.fill();
      }
      ctx.restore();
    }
  }

  class FloatText {
    constructor(x, y, text, color, size) {
      this.x = x; this.y = y; this.text = text; this.color = color;
      this.size = size || 22;
      this.life = 1;
    }
    update(dt) { this.y -= 44 * dt; this.life -= dt * 1.1; }
    draw(ctx) {
      ctx.save();
      ctx.globalAlpha = clamp(this.life, 0, 1);
      ctx.font = `900 ${this.size}px Outfit, sans-serif`;
      ctx.textAlign = 'center';
      ctx.fillStyle = this.color;
      ctx.shadowColor = this.color;
      ctx.shadowBlur = 16;
      ctx.fillText(this.text, this.x, this.y);
      ctx.restore();
    }
  }

  // ── game ─────────────────────────────────────────────────
  class Game {
    constructor() {
      this.canvas = $('#game');
      this.ctx = this.canvas.getContext('2d');
      this.video = $('#cam');
      this.tracker = new MotionTracker(this.video);
      this.sfx = new Sfx();

      this.state = 'intro';
      this.inputMode = 'mouse';
      this.showFeed = true;

      this.W = 0; this.H = 0; this.dpr = 1;
      this.resize();

      this.blob = new Blob(this.W / 2, this.H / 2, this.blobRadius);
      this.targets = [];
      this.halves = [];
      this.particles = [];
      this.splats = [];
      this.floats = [];
      this.slashes = [];

      this.best = Number(localStorage.getItem('blobslash.best') || 0);
      this.reset();

      this.timeScale = 1;
      this.slowFor = 0;
      this.shake = 0;
      this.flash = null;
      this.calib = 0;
      this.calibClock = 0;
      this.countdown = 0;

      this.bindUI();
      this.show('intro');
      this.syncHud();

      this.last = performance.now();
      requestAnimationFrame(this.frame.bind(this));
    }

    get blobRadius() { return clamp(this.H * 0.042, 20, 42); }
    get gravity() { return this.H * 1.45; }
    get sliceSpeed() { return this.H * 0.32; }

    reset() {
      this.score = 0;
      this.lives = 3;
      this.combo = 0;
      this.comboTimer = 0;
      this.maxCombo = 0;
      this.sliced = 0;
      this.slicedThisFrame = 0;
      this.elapsed = 0;
      this.spawnIn = 0.8;
      this.targets.length = 0;
      this.halves.length = 0;
      this.particles.length = 0;
      this.splats.length = 0;
      this.floats.length = 0;
      this.slashes.length = 0;
      this.timeScale = 1;
      this.slowFor = 0;
    }

    // ── layout ──
    resize() {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      this.dpr = dpr;
      this.W = this.canvas.clientWidth || window.innerWidth;
      this.H = this.canvas.clientHeight || window.innerHeight;
      this.canvas.width = Math.floor(this.W * dpr);
      this.canvas.height = Math.floor(this.H * dpr);
      const g = this.ctx.createLinearGradient(0, 0, 0, this.H);
      g.addColorStop(0, '#0d1628');
      g.addColorStop(0.55, '#070c17');
      g.addColorStop(1, '#04060c');
      this.bgGrad = g;
      if (this.blob) this.blob.r = this.blobRadius;
    }

    // ── ui wiring ──
    bindUI() {
      window.addEventListener('resize', () => this.resize());

      $('#btn-cam').addEventListener('click', () => this.startCamera());
      $('#btn-mouse').addEventListener('click', () => this.startMouse());
      $('#btn-mouse-2').addEventListener('click', () => this.startMouse());
      $('#btn-retry').addEventListener('click', () => this.startCamera());
      $('#btn-again').addEventListener('click', () => this.begin());
      $('#btn-menu').addEventListener('click', () => { this.tracker.stop(); this.show('intro'); });
      $('#btn-resume').addEventListener('click', () => this.setPaused(false));
      $('#btn-quit').addEventListener('click', () => this.gameOver());

      $('#opt-sens').addEventListener('input', (e) => { this.tracker.sensitivity = Number(e.target.value); });

      const toggle = (el, fn) => el.addEventListener('click', () => {
        const on = !el.classList.contains('is-on');
        el.classList.toggle('is-on', on);
        fn(on);
      });
      toggle($('#opt-mirror'), (on) => { this.tracker.mirror = on; });
      toggle($('#opt-feed'), (on) => { this.showFeed = on; });
      toggle($('#opt-sound'), (on) => { this.sfx.on = on; if (on) this.sfx.resume(); });
      $('#opt-pause').addEventListener('click', () => this.setPaused(this.state === 'playing'));

      window.addEventListener('pointermove', (e) => {
        this.pointer = { x: e.clientX, y: e.clientY };
      });

      window.addEventListener('keydown', (e) => {
        if (e.code === 'Escape') this.setPaused(this.state === 'playing');
        if (e.code === 'Space') {
          e.preventDefault();
          if (this.state === 'over') this.begin();
          else if (this.state === 'paused') this.setPaused(false);
        }
      });

      document.addEventListener('visibilitychange', () => {
        if (document.hidden && this.state === 'playing') this.setPaused(true);
      });
    }

    show(screen) {
      this.state = screen;
      const panel = $('#panel');
      const isGame = screen === 'playing';
      panel.classList.toggle('hidden', isGame);
      panel.querySelectorAll('section').forEach((s) => {
        s.classList.toggle('active', s.dataset.screen === screen);
      });
      $('#hud').classList.toggle('hidden', !(isGame || screen === 'paused'));
      $('#signal').classList.toggle('hidden', !(this.inputMode === 'camera' && (isGame || screen === 'calibrate')));
      document.body.classList.toggle('pointer-ui', !isGame);
    }

    async startCamera() {
      this.sfx.resume();
      this.show('loading');
      try {
        await this.tracker.start();
        this.inputMode = 'camera';
        this.calib = 0;
        this.calibClock = 0;
        this.show('calibrate');
      } catch (err) {
        this.inputMode = 'mouse';
        $('#error-msg').textContent = this.describeCameraError(err);
        this.show('error');
      }
    }

    describeCameraError(err) {
      const name = err && (err.name || err.code);
      if (location.protocol === 'file:') {
        return 'Browsers block the camera on file:// pages. Run "python -m http.server 8000" in this folder and open localhost:8000/blobslash/ instead.';
      }
      if (name === 'NotAllowedError') return 'Permission was denied. Allow camera access in the address bar, then try again.';
      if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return 'No camera was found on this device.';
      if (name === 'NotReadableError') return 'Another app is already using the camera. Close it and try again.';
      return 'The camera could not be started. You can still play with the mouse.';
    }

    startMouse() {
      this.sfx.resume();
      this.inputMode = 'mouse';
      this.tracker.stop();
      this.begin();
    }

    begin() {
      this.reset();
      this.blob = new Blob(this.W / 2, this.H * 0.6, this.blobRadius);
      this.countdown = 3.2;
      this.sfx.resume();
      this.show('countdown');
      $('#count-num').textContent = '3';
      this.syncHud();
    }

    setPaused(on) {
      if (on && this.state === 'playing') this.show('paused');
      else if (!on && this.state === 'paused') this.show('playing');
    }

    gameOver() {
      this.sfx.over();
      const isBest = this.score > this.best;
      if (isBest) {
        this.best = this.score;
        localStorage.setItem('blobslash.best', String(this.best));
      }
      $('#final-score').textContent = this.score;
      $('#final-combo').textContent = this.maxCombo;
      $('#final-sliced').textContent = this.sliced;
      $('#new-best').classList.toggle('hidden', !isBest);
      this.syncHud();
      this.show('over');
    }

    syncHud() {
      $('#score').textContent = this.score;
      $('#best').textContent = this.best;
      const lives = $('#lives');
      lives.innerHTML = '';
      for (let i = 0; i < 3; i++) {
        const d = document.createElement('i');
        d.className = 'life' + (i < this.lives ? '' : ' spent');
        lives.appendChild(d);
      }
      const c = $('#combo');
      if (this.combo >= 2) {
        c.textContent = `chain ×${this.combo}  ·  ${this.multiplier}× points`;
        c.classList.add('show');
      } else {
        c.classList.remove('show');
      }
    }

    get multiplier() { return clamp(1 + Math.floor((this.combo - 1) / 3), 1, 8); }

    bumpScore(n) {
      this.score += n;
      const el = $('#score');
      el.textContent = this.score;
      el.classList.remove('bump');
      void el.offsetWidth;
      el.classList.add('bump');
    }

    // ── spawning ──
    spawn() {
      const H = this.H, W = this.W;
      const bombChance = Math.min(0.24, 0.05 + this.elapsed * 0.0028);
      const count = randInt(1, this.elapsed > 45 ? 3 : this.elapsed > 18 ? 2 : 1);

      for (let i = 0; i < count; i++) {
        const roll = Math.random();
        const type = roll < bombChance ? 'bomb' : roll < bombChance + 0.055 ? 'gold' : 'jelly';
        const r = type === 'bomb' ? rand(0.032, 0.04) * H : rand(0.036, 0.05) * H;
        const x = rand(0.12, 0.88) * W;
        const apex = rand(0.4, 0.82) * H;
        const v0 = Math.sqrt(2 * this.gravity * apex);
        this.targets.push(new Target({
          x,
          y: H + r + i * 12,
          vx: (W * 0.5 - x) * rand(0.2, 0.55) + rand(-W * 0.05, W * 0.05),
          vy: -v0,
          r,
          type,
          kind: pick(KINDS),
        }));
      }
      this.sfx.tone(140, 90, 0.1, 'sine', 0.05);
    }

    // ── slicing ──
    cut(t) {
      t.dead = true;
      t.slashed = true;
      const blob = this.blob;
      const ang = Math.atan2(blob.y - blob.py, blob.x - blob.px);
      const nx = Math.cos(ang + Math.PI / 2), ny = Math.sin(ang + Math.PI / 2);
      const spread = this.H * 0.22;

      if (t.type === 'bomb') {
        this.hitBomb(t);
        return;
      }

      const gold = t.type === 'gold';
      const fill = gold ? '#ffcf5c' : t.kind.fill;
      const inner = gold ? '#fff2c9' : t.kind.inner;

      for (const s of [1, -1]) {
        this.halves.push(new Half(
          t.x, t.y, t.r, ang + (s > 0 ? Math.PI / 2 : -Math.PI / 2), fill, inner,
          t.vx + nx * spread * s, t.vy * 0.4 + ny * spread * s - this.H * 0.06,
        ));
      }
      for (let i = 0; i < (gold ? 26 : 15); i++) {
        const a = rand(0, TAU);
        const sp = rand(0.05, 0.45) * this.H;
        this.particles.push(new Particle(t.x, t.y, Math.cos(a) * sp, Math.sin(a) * sp, rand(2, 6), gold ? '#ffe6a3' : fill));
      }
      this.splats.push(new Splat(t.x, t.y, t.r * 1.7, fill));
      this.slashes.push({ x1: blob.px, y1: blob.py, x2: blob.x, y2: blob.y, life: 1 });

      this.combo++;
      this.comboTimer = 1.3;
      this.maxCombo = Math.max(this.maxCombo, this.combo);
      this.sliced++;
      this.slicedThisFrame++;

      const mult = this.multiplier;
      const points = (gold ? 50 : 10) * mult;
      this.bumpScore(points);
      this.floats.push(new FloatText(t.x, t.y - t.r, `+${points}`, gold ? '#ffcf5c' : '#e8f1ff', gold ? 30 : 22));

      blob.wobble(gold ? 5 : 3);
      blob.charge = 1;

      if (gold) {
        this.sfx.gold();
        this.slowFor = 1.5;
        this.floats.push(new FloatText(t.x, t.y - t.r * 2.4, 'SLOW-MO', '#ffcf5c', 20));
      } else {
        this.sfx.slice(this.combo);
      }
      this.syncHud();
    }

    hitBomb(t) {
      this.sfx.bomb();
      this.shake = 30;
      this.flash = { color: '255, 93, 122', life: 1 };
      this.combo = 0;
      this.lives--;
      for (let i = 0; i < 30; i++) {
        const a = rand(0, TAU);
        const sp = rand(0.08, 0.7) * this.H;
        this.particles.push(new Particle(t.x, t.y, Math.cos(a) * sp, Math.sin(a) * sp, rand(2, 7), i % 3 ? '#ff5d7a' : '#ffd67a'));
      }
      this.floats.push(new FloatText(t.x, t.y, 'BOOM', '#ff5d7a', 34));
      this.blob.wobble(9);
      this.syncHud();
      if (this.lives <= 0) this.gameOver();
    }

    miss(t) {
      this.combo = 0;
      this.lives--;
      this.sfx.miss();
      this.flash = { color: '255, 93, 122', life: 0.5 };
      this.floats.push(new FloatText(clamp(t.x, 60, this.W - 60), this.H - 60, 'MISSED', '#ff5d7a', 22));
      this.syncHud();
      if (this.lives <= 0) this.gameOver();
    }

    // ── loop ──
    frame(now) {
      let dt = (now - this.last) / 1000;
      this.last = now;
      dt = Math.min(dt, 0.05);

      this.update(dt);
      this.render();
      requestAnimationFrame(this.frame.bind(this));
    }

    update(dt) {
      // motion tracking runs in every state so the calibration bar can react
      let tracked = false;
      if (this.inputMode === 'camera' && this.tracker.ready) {
        tracked = this.tracker.sample();
        $('#signal-fill').style.width = `${Math.round(this.tracker.energy * 100)}%`;
      }

      if (this.state === 'calibrate') {
        this.calibClock += dt;
        if (tracked) this.calib = clamp(this.calib + this.tracker.energy * dt * 2.2, 0, 1);
        else this.calib = clamp(this.calib - dt * 0.25, 0, 1);
        $('#calib-fill').style.width = `${Math.round(this.calib * 100)}%`;
        if (this.calib >= 1 || this.calibClock > 12) this.begin();
      }

      if (this.state === 'countdown') {
        this.countdown -= dt;
        const n = Math.ceil(this.countdown - 0.2);
        const el = $('#count-num');
        const label = n <= 0 ? 'GO' : String(n);
        if (el.textContent !== label) {
          el.textContent = label;
          el.style.animation = 'none';
          void el.offsetWidth;
          el.style.animation = '';
          this.sfx.tone(n <= 0 ? 880 : 520, n <= 0 ? 1200 : 620, 0.18, 'triangle', 0.14);
        }
        if (this.countdown <= -0.4) {
          this.sfx.start();
          this.show('playing');
        }
      }

      // aim the blob
      if (this.state === 'playing' || this.state === 'countdown' || this.state === 'calibrate') {
        if (this.inputMode === 'camera') {
          if (tracked) this.blob.aim(this.tracker.nx * this.W, this.tracker.ny * this.H);
        } else if (this.pointer) {
          this.blob.aim(this.pointer.x, this.pointer.y);
        }
        const follow = this.inputMode === 'camera' ? 13 : 19;
        this.blob.update(dt, follow);
        this.blob.charge = approach(this.blob.charge, this.blob.speed > this.sliceSpeed ? 1 : 0, 12, dt);
      }

      // decays that run outside gameplay too
      this.shake = approach(this.shake, 0, 6, dt);
      if (this.flash) { this.flash.life -= dt * 2.2; if (this.flash.life <= 0) this.flash = null; }
      for (const s of this.slashes) s.life -= dt * 4;
      this.slashes = this.slashes.filter((s) => s.life > 0);

      if (this.state !== 'playing') return;

      // slow motion
      if (this.slowFor > 0) { this.slowFor -= dt; this.timeScale = approach(this.timeScale, 0.32, 9, dt); }
      else this.timeScale = approach(this.timeScale, 1, 2.4, dt);

      const sdt = dt * this.timeScale;
      this.elapsed += dt;

      if (this.comboTimer > 0) {
        this.comboTimer -= dt;
        if (this.comboTimer <= 0 && this.combo) { this.combo = 0; this.syncHud(); }
      }

      // spawn waves, faster as the run goes on
      this.spawnIn -= sdt;
      if (this.spawnIn <= 0) {
        this.spawn();
        this.spawnIn = Math.max(0.5, 1.55 - this.elapsed * 0.013) * rand(0.8, 1.2);
      }

      const g = this.gravity;
      this.slicedThisFrame = 0;

      for (const t of this.targets) {
        t.update(sdt, g, this.H);
        if (t.dead && !t.slashed && t.entered && t.type === 'jelly') this.miss(t);
      }

      // slicing: sweep the blob's path from last frame against every target
      if (this.blob.speed > this.sliceSpeed) {
        const b = this.blob;
        for (const t of this.targets) {
          if (t.dead) continue;
          const d = segDist(t.x, t.y, b.px, b.py, b.x, b.y);
          if (d < t.r + b.r * 0.7) this.cut(t);
        }
      }

      if (this.slicedThisFrame >= 2) {
        const label = this.slicedThisFrame >= 3 ? 'TRIPLE!' : 'DOUBLE!';
        const bonus = this.slicedThisFrame * 15;
        this.bumpScore(bonus);
        this.floats.push(new FloatText(this.blob.x, this.blob.y - this.blob.r * 2, `${label} +${bonus}`, '#ffcf5c', 26));
      }

      this.targets = this.targets.filter((t) => !t.dead);
      for (const h of this.halves) h.update(sdt, g);
      this.halves = this.halves.filter((h) => h.life > 0 && h.y < this.H + 200);
      for (const p of this.particles) p.update(sdt, g);
      this.particles = this.particles.filter((p) => p.life > 0);
      for (const s of this.splats) s.update(dt);
      this.splats = this.splats.filter((s) => s.life > 0);
      for (const f of this.floats) f.update(dt);
      this.floats = this.floats.filter((f) => f.life > 0);
    }

    // ── drawing ──
    render() {
      const ctx = this.ctx;
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.clearRect(0, 0, this.W, this.H);

      ctx.save();
      if (this.shake > 0.4) {
        ctx.translate(rand(-this.shake, this.shake) * 0.5, rand(-this.shake, this.shake) * 0.5);
      }

      ctx.fillStyle = this.bgGrad;
      ctx.fillRect(-40, -40, this.W + 80, this.H + 80);

      this.drawFeed(ctx);
      this.drawGrid(ctx);

      for (const s of this.splats) s.draw(ctx);
      for (const h of this.halves) h.draw(ctx);
      for (const t of this.targets) t.draw(ctx);
      for (const p of this.particles) p.draw(ctx);

      // slash streaks
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      ctx.lineCap = 'round';
      for (const s of this.slashes) {
        ctx.strokeStyle = `rgba(255,255,255,${0.55 * s.life})`;
        ctx.lineWidth = 3 + 9 * s.life;
        ctx.beginPath();
        ctx.moveTo(s.x1, s.y1);
        ctx.lineTo(s.x2, s.y2);
        ctx.stroke();
      }
      ctx.restore();

      if (this.state === 'playing' || this.state === 'countdown' || this.state === 'paused' || this.state === 'calibrate') {
        this.blob.draw(ctx);
      }
      for (const f of this.floats) f.draw(ctx);

      ctx.restore();

      // low-health vignette
      if (this.state === 'playing' && this.lives === 1) {
        const pulse = 0.12 + 0.06 * Math.sin(performance.now() / 260);
        const v = ctx.createRadialGradient(this.W / 2, this.H / 2, this.H * 0.3, this.W / 2, this.H / 2, this.H * 0.85);
        v.addColorStop(0, 'rgba(255, 93, 122, 0)');
        v.addColorStop(1, `rgba(255, 93, 122, ${pulse})`);
        ctx.fillStyle = v;
        ctx.fillRect(0, 0, this.W, this.H);
      }

      if (this.flash) {
        ctx.fillStyle = `rgba(${this.flash.color}, ${0.3 * clamp(this.flash.life, 0, 1)})`;
        ctx.fillRect(0, 0, this.W, this.H);
      }
    }

    drawFeed(ctx) {
      if (!this.showFeed || !this.tracker.ready || this.inputMode !== 'camera') return;
      const v = this.video;
      if (!v.videoWidth) return;

      const scale = Math.max(this.W / v.videoWidth, this.H / v.videoHeight);
      const w = v.videoWidth * scale, h = v.videoHeight * scale;

      ctx.save();
      ctx.globalAlpha = 0.14;
      if (this.tracker.mirror) {
        ctx.translate(this.W, 0);
        ctx.scale(-1, 1);
      }
      ctx.drawImage(v, (this.W - w) / 2, (this.H - h) / 2, w, h);
      ctx.restore();

      // motion heat map — a faint dust of light where movement was detected
      const diff = this.tracker.diff;
      const cw = this.W / MW, ch = this.H / MH;
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      for (let y = 0; y < MH; y += 2) {
        for (let x = 0; x < MW; x += 2) {
          const d = diff[y * MW + x];
          if (!d) continue;
          ctx.fillStyle = `rgba(86, 230, 196, ${Math.min(0.22, d / 420)})`;
          ctx.fillRect(x * cw, y * ch, cw * 2, ch * 2);
        }
      }
      ctx.restore();
    }

    drawGrid(ctx) {
      const step = 64;
      ctx.save();
      ctx.strokeStyle = 'rgba(232, 241, 255, 0.032)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = 0; x < this.W; x += step) { ctx.moveTo(x, 0); ctx.lineTo(x, this.H); }
      for (let y = 0; y < this.H; y += step) { ctx.moveTo(0, y); ctx.lineTo(this.W, y); }
      ctx.stroke();
      ctx.restore();
    }
  }

  window.addEventListener('DOMContentLoaded', () => { window.game = new Game(); });

})();
