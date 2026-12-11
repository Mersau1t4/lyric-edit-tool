/*
 * 波形时间轴：时间刻度、波形、底部歌词轨、标记、循环范围和播放头。
 * 滚轮缩放，Shift+滚轮或横向滑动平移；单击空白处定位，拖动空白处平移，拖动标记修改时间。
 * 红色播放线可以拖动：拖动中只预览位置，松手才跳转；拖到边缘时视图自动滚动。
 * 歌词轨把每句画成一块：普通行从开唱到下一句开唱，拖音行到唱完，尾段另色。
 * 块的边缘就是标记，拖边缘即改时间；单击块选中试听，拖块身平移视图，按住 Alt 拖块身整句移动。
 * 标记由页面提供：[{index, point: "start"|"tail"|"end", ms, label, state}]
 */
(() => {
  "use strict";
  const BUCKET = 128;
  const TOP = 20;   // 时间刻度高度
  const LANE = 30;  // 歌词轨高度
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
      this.o = opts; // {getMarkers, getPosition, getLoop, onSeek, onPick, onDrop, onRowClick, planMove, clampMove, onMove}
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
      this.blocks = [];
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
      const top = TOP, bottom = H - LANE, mid = top + (bottom - top) / 2, amp = (bottom - top) / 2 - 3;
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
      ctx.fillStyle = "#14171d"; ctx.fillRect(0, bottom, W, LANE);
      ctx.beginPath(); ctx.moveTo(0, bottom + 0.5); ctx.lineTo(W, bottom + 0.5); ctx.stroke();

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

    /** 标记在拖动中的显示时间。 */
    _liveMs(m) {
      const d = this.drag;
      if (d && d.kind === "marker" && d.m.index === m.index && d.m.point === m.point) return d.ms;
      if (d && d.kind === "move" && d.indices.has(m.index)) return m.ms + d.delta;
      return m.ms;
    }

    /** 把标记整理成歌词块，按开唱时间排序。普通行画到下一句开唱，拖音行画到唱完。 */
    _buildBlocks(markers) {
      const byRow = new Map();
      for (const m of markers) {
        const ms = this._liveMs(m);
        let b = byRow.get(m.index);
        if (!b) byRow.set(m.index, b = {index: m.index, state: m.state, label: "", start: null, tail: null, end: null});
        b[m.point] = ms;
        if (m.point === "start") b.label = m.label;
      }
      const list = [...byRow.values()].filter(b => b.start !== null).sort((a, b) => a.start - b.start || a.index - b.index);
      list.forEach((b, k) => {
        let next = this.duration;
        for (let j = k + 1; j < list.length; j++) if (list[j].start > b.start) { next = list[j].start; break; }
        b.to = b.end !== null && b.end > b.start ? b.end : Math.max(next, b.start);
        b.order = k;
      });
      return list;
    }

    _drawLane(ctx, W, H) {
      const y = H - LANE + 4, h = LANE - 8;
      ctx.font = "12px system-ui, sans-serif"; ctx.textBaseline = "middle";
      // 选中和多选的块最后画，压在别的块上面。
      const rank = b => (b.state === "selected" ? 2 : b.state === "multi" ? 1 : 0);
      const drawn = [...this.blocks].sort((a, b) => rank(a) - rank(b));
      for (const b of drawn) {
        const x0 = this.x(b.start), x1 = this.x(b.to);
        if (x1 < 0 || x0 > W) continue;
        const w = Math.max(2, x1 - x0);
        const base = b.state === "selected" ? "#7a6420" : b.state === "conflict" ? "#6e2a2a" : b.state === "multi" ? "#5c5230"
          : b.order % 2 ? "#26364f" : "#2e4466";
        ctx.fillStyle = base;
        ctx.fillRect(x0, y, w, h);
        if (b.tail !== null && b.tail > b.start && b.tail < b.to) {
          const xt = this.x(b.tail);
          ctx.fillStyle = b.state === "selected" ? "#8a5fd0" : "#5a3f8c";
          ctx.fillRect(xt, y, x1 - xt, h);
        }
        ctx.strokeStyle = b.state === "selected" ? "#ffcc33" : b.state === "conflict" ? "#ff6b6b" : "rgba(228,232,238,0.35)";
        ctx.lineWidth = b.state === "selected" ? 1.5 : 1;
        ctx.strokeRect(Math.round(x0) + 0.5, y + 0.5, Math.max(1, Math.round(w) - 1), h - 1);
        // 文字贴住可见部分的左侧，超出块宽的部分裁掉。
        const tx = Math.max(x0, 0) + 5, room = Math.min(x1, W) - tx - 3;
        if (room > 8) {
          ctx.save();
          ctx.beginPath(); ctx.rect(tx, y, room, h); ctx.clip();
          ctx.fillStyle = b.state === "selected" ? "#fff4cc" : "#e4e8ee";
          ctx.fillText(`${b.index + 1} ${b.label}`, tx, y + h / 2 + 1);
          ctx.restore();
        }
      }
    }

    draw() {
      this._edgeScroll();
      if (this.dirty) { this._drawBg(); this.dirty = false; }
      const ctx = this.fg.getContext("2d"), W = this.width, H = this.height;
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      const markers = this.o.getMarkers();
      this.blocks = this._buildBlocks(markers);

      const loop = this.o.getLoop();
      if (loop) {
        ctx.fillStyle = "rgba(255, 196, 0, 0.10)";
        ctx.fillRect(this.x(loop.start), TOP, (loop.end - loop.start) / this.msPerPx, H - TOP - LANE);
      }

      this._drawLane(ctx, W, H);

      for (const m of markers) {
        const dragging = this.drag && ((this.drag.kind === "marker" && this.drag.m.index === m.index && this.drag.m.point === m.point)
          || (this.drag.kind === "move" && this.drag.indices.has(m.index)));
        const x = this.x(this._liveMs(m));
        if (x < -2 || x > W + 2) continue;
        const color = m.state === "selected" ? "#ffcc33" : m.state === "conflict" ? "#ff6b6b" : m.state === "multi" ? "#ffe08a" : "rgba(228,232,238,0.7)";
        ctx.strokeStyle = color;
        ctx.lineWidth = m.state === "selected" || dragging ? 2 : 1;
        if (m.point === "tail") ctx.setLineDash([5, 3]);
        if (m.point === "end") ctx.setLineDash([2, 3]);
        const xs = Math.round(x) + 0.5;
        ctx.beginPath(); ctx.moveTo(xs, TOP); ctx.lineTo(xs, H); ctx.stroke();
        ctx.setLineDash([]);
      }

      if (this.drag && this.drag.kind === "marker" && this.drag.moved) {
        ctx.font = "11px system-ui, sans-serif"; ctx.textBaseline = "top";
        const x = this.x(this.drag.ms), label = fmt(this.drag.ms);
        const w = ctx.measureText(label).width + 8;
        ctx.fillStyle = "#ffcc33"; ctx.fillRect(x + 2, H - LANE - 20, w, 16);
        ctx.fillStyle = "#11141a"; ctx.fillText(label, x + 6, H - LANE - 18);
      }
      if (this.drag && this.drag.kind === "move" && this.drag.moved) {
        ctx.font = "11px system-ui, sans-serif"; ctx.textBaseline = "top";
        const d = this.drag, first = this.blocks.find(b => d.indices.has(b.index));
        const sign = d.delta > 0 ? "+" : d.delta < 0 ? "−" : "±";
        const label = `${sign}${Math.abs(d.delta)} 毫秒${d.blocked ? "（碰到相邻句）" : ""}`;
        const x = first ? this.x(first.start) : 0, w = ctx.measureText(label).width + 8;
        ctx.fillStyle = d.blocked ? "#f0a030" : "#ffcc33"; ctx.fillRect(x + 2, H - LANE - 20, w, 16);
        ctx.fillStyle = "#11141a"; ctx.fillText(label, x + 6, H - LANE - 18);
      }

      const head = this.headPreview();
      const px = this.x(head ?? this.o.getPosition());
      if (px >= -6 && px <= W + 6) {
        const color = head !== null ? "#ffcc33" : "#ff5a5a";
        ctx.strokeStyle = color; ctx.lineWidth = head !== null ? 2 : 1.5;
        ctx.beginPath(); ctx.moveTo(px, 0); ctx.lineTo(px, H); ctx.stroke();
        // 顶部的把手：在时间刻度里按住就能拖。
        ctx.fillStyle = color;
        ctx.beginPath(); ctx.moveTo(px - 6, 0); ctx.lineTo(px + 6, 0); ctx.lineTo(px + 6, 8); ctx.lineTo(px, 14); ctx.lineTo(px - 6, 8); ctx.closePath(); ctx.fill();
        if (head !== null) {
          ctx.font = "11px system-ui, sans-serif"; ctx.textBaseline = "top";
          const label = fmt(head), w = ctx.measureText(label).width + 8;
          const bx = px + 8 + w > W ? px - 8 - w : px + 8;
          ctx.fillStyle = "#ffcc33"; ctx.fillRect(bx, 2, w, 16);
          ctx.fillStyle = "#11141a"; ctx.fillText(label, bx + 4, 4);
        }
      }
    }

    /** 拖动中的标记（供页面显示预览）。 */
    dragPreview() { return this.drag && this.drag.kind === "marker" && this.drag.moved ? {index: this.drag.m.index, point: this.drag.m.point, ms: this.drag.ms} : null; }
    _headTo(px) { this.drag.ms = Math.round(clamp(this.at(clamp(px, 0, this.width)), 0, this.duration)); }
    /** 拖动播放线到边缘时，每帧滚动视图，越靠外滚得越快。 */
    _edgeScroll() {
      const d = this.drag;
      if (!d || d.kind !== "head" || !d.moved || d.lastX === undefined) return;
      const edge = 24, W = this.width;
      const over = d.lastX < edge ? d.lastX - edge : d.lastX > W - edge ? d.lastX - (W - edge) : 0;
      if (!over) return;
      this.panBy(clamp(over, -60, 60) * 0.5);
      this._headTo(d.lastX);
    }
    /** 拖动播放线时预览的位置；没有拖动时为 null。 */
    headPreview() { return this.drag && this.drag.kind === "head" ? this.drag.ms : null; }
    /** 整句移动中的行和位移（供页面显示预览）。 */
    movePreview() { return this.drag && this.drag.kind === "move" && this.drag.moved ? {indices: [...this.drag.indices], delta: this.drag.delta} : null; }

    // ---------- 交互 ----------
    _hit(px) {
      let best = null, bestD = 6;
      for (const m of this.o.getMarkers()) {
        const d = Math.abs(this.x(m.ms) - px) - (m.state === "selected" ? 1.5 : 0);
        if (d < bestD) { best = m; bestD = d; }
      }
      return best;
    }

    /** 是否按在播放线上：时间刻度里的把手总能按到；其他地方要比最近的标记更近，重合时让给标记。 */
    _headHit(px, py) {
      if (!this.duration) return false;
      const d = Math.abs(this.x(this.o.getPosition()) - px);
      if (d > (py < TOP ? 8 : 5)) return false;
      if (py < TOP) return true;
      const m = this._hit(px);
      return !m || d < Math.abs(this.x(m.ms) - px);
    }

    /** 歌词轨上 (px, py) 处的块；重叠时取画在最上面的。 */
    blockAt(px, py) {
      if (py < this.height - LANE) return null;
      const t = this.at(px);
      let best = null;
      const rank = b => (b.state === "selected" ? 2 : b.state === "multi" ? 1 : 0);
      for (const b of this.blocks) {
        if (t < b.start || t > b.to) continue;
        if (!best || rank(b) > rank(best) || (rank(b) === rank(best) && b.order > best.order)) best = b;
      }
      return best;
    }

    _bind() {
      const el = this.fg;
      el.addEventListener("pointerdown", e => {
        if (e.button !== 0 || !this.duration) return;
        el.setPointerCapture(e.pointerId);
        if (e.altKey && this.o.planMove) {
          const b = this.blockAt(e.offsetX, e.offsetY);
          const indices = b && this.o.planMove(b.index, e);
          if (indices && indices.length) {
            e.preventDefault();
            this.drag = {kind: "move", indices: new Set(indices), x0: e.offsetX, delta: 0, blocked: false, moved: false, block: b};
            return;
          }
        }
        if (this._headHit(e.offsetX, e.offsetY)) {
          this.drag = {kind: "head", x0: e.offsetX, ms: Math.round(this.o.getPosition()), moved: false};
          return;
        }
        const hit = this._hit(e.offsetX);
        const block = hit ? null : this.blockAt(e.offsetX, e.offsetY);
        if (hit) {
          this.o.onPick(hit, e);
          this.drag = {kind: "marker", m: hit, x0: e.offsetX, ms: hit.ms, moved: false};
        } else {
          this.drag = {kind: "pan", x0: e.offsetX, last: e.offsetX, moved: false, block};
        }
      });
      el.addEventListener("pointermove", e => {
        if (!this.drag) {
          const b = this.blockAt(e.offsetX, e.offsetY);
          el.style.cursor = this._headHit(e.offsetX, e.offsetY) ? "col-resize" : e.altKey && b ? "move" : this._hit(e.offsetX) ? "ew-resize" : b ? "pointer" : "crosshair";
          return;
        }
        if (Math.abs(e.offsetX - this.drag.x0) > 3) this.drag.moved = true;
        if (!this.drag.moved) return;
        if (this.drag.kind === "head") {
          this.drag.lastX = e.offsetX;
          this._headTo(e.offsetX);
        } else if (this.drag.kind === "move") {
          const want = Math.round((e.offsetX - this.drag.x0) * this.msPerPx);
          const r = this.o.clampMove([...this.drag.indices], want);
          this.drag.delta = r.delta; this.drag.blocked = r.blocked;
        } else if (this.drag.kind === "marker") {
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
        if (d.kind === "head") {
          if (d.moved) this.o.onSeek(d.ms);
        } else if (d.kind === "move") {
          if (d.moved && d.delta) this.o.onMove([...d.indices], d.delta);
          else if (!d.moved) this.o.onRowClick?.(d.block.index, e);
        } else if (d.kind === "marker" && d.moved && d.ms !== d.m.ms) this.o.onDrop(d.m, d.ms);
        else if (d.kind === "pan" && !d.moved) {
          if (d.block) this.o.onRowClick?.(d.block.index, e);
          else this.o.onSeek(this.at(e.offsetX));
        }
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
