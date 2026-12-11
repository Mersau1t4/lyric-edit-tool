/*
 * 波形时间轴：波形、时间刻度、标记、循环范围和播放头。
 * 滚轮缩放，Shift+滚轮或横向滑动平移；单击空白处定位，拖动空白处平移，拖动标记修改时间。
 * 标记由页面提供：[{index, point: "start"|"tail"|"end", ms, label, state}]
 */
(() => {
  "use strict";
  const BUCKET = 128;
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  /** 多级峰值：第 k 级每格覆盖 BUCKET·2^k 个采样，存最小值和最大值（各声道合并）。 */
  function buildPeaks(buffer) {
    const chans = [];
    for (let c = 0; c < buffer.numberOfChannels; c++) chans.push(buffer.getChannelData(c));
    const n = Math.ceil(buffer.length / BUCKET);
    const min = new Float32Array(n), max = new Float32Array(n);
    for (let b = 0; b < n; b++) {
      let lo = 1, hi = -1;
      const s0 = b * BUCKET, s1 = Math.min(buffer.length, s0 + BUCKET);
      for (const d of chans) for (let s = s0; s < s1; s++) { const v = d[s]; if (v < lo) lo = v; if (v > hi) hi = v; }
      min[b] = lo; max[b] = hi;
    }
    const levels = [{size: BUCKET, min, max}];
    while (levels.at(-1).min.length > 2) {
      const p = levels.at(-1), m = Math.ceil(p.min.length / 2);
      const nmin = new Float32Array(m), nmax = new Float32Array(m);
      for (let i = 0; i < m; i++) {
        const a = 2 * i, b = Math.min(2 * i + 1, p.min.length - 1);
        nmin[i] = Math.min(p.min[a], p.min[b]); nmax[i] = Math.max(p.max[a], p.max[b]);
      }
      levels.push({size: p.size * 2, min: nmin, max: nmax});
    }
    return {levels, chans, sampleRate: buffer.sampleRate, length: buffer.length};
  }

  const fmt = ms => PageUtil.formatTime(ms, 3);

  class Waveform {
    constructor(el, opts) {
      this.el = el;
      this.o = opts; // {getMarkers, getPosition, getLoop, onSeek, onPick, onDrop}
      this.bg = el.querySelector(".wf-bg");
      this.fg = el.querySelector(".wf-fg");
      this.peaks = {mix: null, vocal: null};
      this.source = "mix";
      this.vocalOffset = 0;
      this.duration = 0;
      this.start = 0;
      this.msPerPx = 20;
      this.dirty = true;
      this.drag = null;
      new ResizeObserver(() => this.resize()).observe(el);
      this._bind();
      this.resize();
    }

    get width() { return this.el.clientWidth; }
    get height() { return this.el.clientHeight; }
    get end() { return this.start + this.width * this.msPerPx; }

    resize() {
      const dpr = window.devicePixelRatio || 1;
      for (const c of [this.bg, this.fg]) {
        c.width = Math.max(1, Math.round(this.width * dpr));
        c.height = Math.max(1, Math.round(this.height * dpr));
      }
      this.dpr = dpr;
      this._clamp();
      this.dirty = true;
    }

    setBuffer(kind, buffer) {
      this.peaks[kind] = buffer ? buildPeaks(buffer) : null;
      if (kind === "mix") { this.duration = buffer ? buffer.duration * 1000 : 0; this.fitAll(); }
      if (kind === "vocal" && !buffer) this.source = "mix";
      this.dirty = true;
    }
    setSource(kind) { this.source = kind; this.dirty = true; }
    setVocalOffset(ms) { this.vocalOffset = ms; this.dirty = true; }

    // ---------- 视图 ----------
    _clamp() {
      const w = Math.max(1, this.width), total = Math.max(this.duration, 1000);
      this.msPerPx = clamp(this.msPerPx, 0.25, Math.max(0.25, total / w));
      this.start = clamp(this.start, 0, Math.max(0, total - w * this.msPerPx));
    }
    fitAll() { this.msPerPx = Math.max(this.duration, 1000) / Math.max(1, this.width); this.start = 0; this._clamp(); this.dirty = true; }
    zoomTo(a, b) { this.msPerPx = Math.max(1, b - a) / Math.max(1, this.width); this.start = a; this._clamp(); this.dirty = true; }
    zoomBy(f, ax = this.width / 2) {
      const t = this.start + ax * this.msPerPx;
      this.msPerPx *= f; this._clamp();
      this.start = t - ax * this.msPerPx; this._clamp();
      this.dirty = true;
    }
    panBy(px) { this.start += px * this.msPerPx; this._clamp(); this.dirty = true; }
    /** 让 ms 出现在视图内；不在视图内时把它放到左侧 margin 处。 */
    reveal(ms, margin = 0.15) {
      if (ms >= this.start && ms <= this.end) return;
      this.start = ms - this.width * this.msPerPx * margin;
      this._clamp(); this.dirty = true;
    }
    /** 播放跟随：播放头接近右边缘时整页翻过去。 */
    follow(ms) {
      if (ms > this.end - this.width * this.msPerPx * 0.05 || ms < this.start) {
        this.start = ms - this.width * this.msPerPx * 0.1;
        this._clamp(); this.dirty = true;
      }
    }
    x(ms) { return (ms - this.start) / this.msPerPx; }
    at(px) { return this.start + px * this.msPerPx; }

    // ---------- 绘制 ----------
    _drawBg() {
      const ctx = this.bg.getContext("2d"), W = this.width, H = this.height;
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      const top = 20, mid = top + (H - top) / 2, amp = (H - top) / 2 - 3;
      const steps = [10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 15000, 30000, 60000];
      const step = steps.find(s => s / this.msPerPx >= 80) || 60000;
      ctx.font = "11px system-ui, sans-serif"; ctx.textBaseline = "top";
      ctx.strokeStyle = "#262c37"; ctx.fillStyle = "#7d8696";
      ctx.beginPath();
      for (let t = Math.floor(this.start / step) * step; t <= this.end; t += step) {
        const x = Math.round(this.x(t)) + 0.5;
        ctx.moveTo(x, 14); ctx.lineTo(x, H);
        const label = step >= 1000 ? PageUtil.formatTime(t, 2).slice(0, 5) : step >= 100 ? PageUtil.formatTime(t, 2) : fmt(t);
        ctx.fillText(label, x + 3, 2);
      }
      ctx.stroke();
      ctx.beginPath(); ctx.moveTo(0, top - 0.5); ctx.lineTo(W, top - 0.5); ctx.stroke();

      const pk = (this.source === "vocal" && this.peaks.vocal) || this.peaks.mix;
      if (!pk) return;
      const isVocal = pk === this.peaks.vocal;
      const offset = isVocal ? this.vocalOffset : 0;
      ctx.fillStyle = isVocal ? "#b48cf0" : "#4c8ad6";
      const spp = this.msPerPx / 1000 * pk.sampleRate;
      let level = null;
      for (const l of pk.levels) if (l.size <= spp) level = l;
      for (let x = 0; x < W; x++) {
        const t0 = this.start + x * this.msPerPx + offset;
        const s0 = Math.floor(t0 / 1000 * pk.sampleRate);
        const s1 = Math.max(s0 + 1, Math.floor((t0 + this.msPerPx) / 1000 * pk.sampleRate));
        if (s1 <= 0 || s0 >= pk.length) continue;
        let lo = 1, hi = -1;
        if (level) {
          const b0 = Math.max(0, Math.floor(s0 / level.size)), b1 = Math.min(level.min.length, Math.ceil(s1 / level.size));
          for (let b = b0; b < b1; b++) { if (level.min[b] < lo) lo = level.min[b]; if (level.max[b] > hi) hi = level.max[b]; }
        } else {
          for (const d of pk.chans) for (let s = Math.max(0, s0); s < Math.min(pk.length, s1); s++) { const v = d[s]; if (v < lo) lo = v; if (v > hi) hi = v; }
        }
        if (hi < lo) continue;
        const y0 = mid - hi * amp, y1 = mid - lo * amp;
        ctx.fillRect(x, y0, 1, Math.max(1, y1 - y0));
      }
    }

    draw() {
      if (this.dirty) { this._drawBg(); this.dirty = false; }
      const ctx = this.fg.getContext("2d"), W = this.width, H = this.height;
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);

      const loop = this.o.getLoop();
      if (loop) {
        ctx.fillStyle = "rgba(255, 196, 0, 0.10)";
        ctx.fillRect(this.x(loop.start), 20, (loop.end - loop.start) / this.msPerPx, H - 20);
      }

      ctx.font = "11px system-ui, sans-serif"; ctx.textBaseline = "top";
      let row = 0;
      for (const m of this.o.getMarkers()) {
        const dragging = this.drag && this.drag.kind === "marker" && this.drag.m.index === m.index && this.drag.m.point === m.point;
        const ms = dragging ? this.drag.ms : m.ms;
        const x = this.x(ms);
        if (x < -220 || x > W + 2) continue;
        const color = m.state === "selected" ? "#ffcc33" : m.state === "conflict" ? "#ff6b6b" : m.state === "multi" ? "#ffe08a" : "#e4e8ee";
        ctx.strokeStyle = color;
        ctx.lineWidth = m.state === "selected" ? 2 : 1;
        if (m.point === "tail") ctx.setLineDash([5, 3]);
        if (m.point === "end") ctx.setLineDash([2, 3]);
        const xs = Math.round(x) + 0.5;
        ctx.beginPath(); ctx.moveTo(xs, 20); ctx.lineTo(xs, H); ctx.stroke();
        ctx.setLineDash([]);
        let label;
        if (m.point === "start") {
          const raw = `${m.index + 1} ${m.label}`;
          label = raw.length > 14 ? raw.slice(0, 14) + "…" : raw;
        } else {
          label = m.point === "tail" ? `${m.index + 1} 尾` : `${m.index + 1} 止`;
        }
        const y = m.point === "start" ? 24 + (row++ % 3) * 15 : H - 16;
        const tw = ctx.measureText(label).width + 6;
        ctx.fillStyle = m.state === "selected" ? "rgba(255,204,51,0.92)" : "rgba(17,20,26,0.82)";
        ctx.fillRect(x + 2, y, tw, 14);
        ctx.fillStyle = m.state === "selected" ? "#11141a" : color;
        ctx.fillText(label, x + 5, y + 1);
      }

      if (this.drag && this.drag.kind === "marker" && this.drag.moved) {
        const x = this.x(this.drag.ms), label = fmt(this.drag.ms);
        const w = ctx.measureText(label).width + 8;
        ctx.fillStyle = "#ffcc33"; ctx.fillRect(x + 2, H - 34, w, 16);
        ctx.fillStyle = "#11141a"; ctx.fillText(label, x + 6, H - 32);
      }

      const px = this.x(this.o.getPosition());
      if (px >= 0 && px <= W) {
        ctx.strokeStyle = "#ff5a5a"; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(px, 0); ctx.lineTo(px, H); ctx.stroke();
      }
    }

    /** 拖动中的标记（供页面显示预览）。 */
    dragPreview() { return this.drag && this.drag.kind === "marker" && this.drag.moved ? {index: this.drag.m.index, point: this.drag.m.point, ms: this.drag.ms} : null; }

    // ---------- 交互 ----------
    _hit(px) {
      let best = null, bestD = 6;
      for (const m of this.o.getMarkers()) {
        const d = Math.abs(this.x(m.ms) - px) - (m.state === "selected" ? 1.5 : 0);
        if (d < bestD) { best = m; bestD = d; }
      }
      return best;
    }

    _bind() {
      const el = this.fg;
      el.addEventListener("pointerdown", e => {
        if (e.button !== 0 || !this.duration) return;
        el.setPointerCapture(e.pointerId);
        const hit = this._hit(e.offsetX);
        if (hit) {
          this.o.onPick(hit, e);
          this.drag = {kind: "marker", m: hit, x0: e.offsetX, ms: hit.ms, moved: false};
        } else {
          this.drag = {kind: "pan", x0: e.offsetX, last: e.offsetX, moved: false};
        }
      });
      el.addEventListener("pointermove", e => {
        if (!this.drag) { el.style.cursor = this._hit(e.offsetX) ? "ew-resize" : "crosshair"; return; }
        if (Math.abs(e.offsetX - this.drag.x0) > 3) this.drag.moved = true;
        if (!this.drag.moved) return;
        if (this.drag.kind === "marker") {
          this.drag.ms = Math.round(clamp(this.drag.m.ms + (e.offsetX - this.drag.x0) * this.msPerPx, 0, this.duration));
        } else {
          this.panBy(this.drag.last - e.offsetX);
          this.drag.last = e.offsetX;
        }
      });
      el.addEventListener("pointerup", e => {
        const d = this.drag;
        this.drag = null;
        if (!d) return;
        if (d.kind === "marker" && d.moved && d.ms !== d.m.ms) this.o.onDrop(d.m, d.ms);
        else if (d.kind === "pan" && !d.moved) this.o.onSeek(this.at(e.offsetX));
      });
      el.addEventListener("pointercancel", () => { this.drag = null; });
      el.addEventListener("wheel", e => {
        e.preventDefault();
        if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) this.panBy((e.shiftKey ? e.deltaY : e.deltaX) * 0.8);
        else this.zoomBy(Math.exp(e.deltaY * 0.0015), e.offsetX);
      }, {passive: false});
    }
  }

  globalThis.Waveform = Waveform;
})();
