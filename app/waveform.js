/*
 * 波形时间轴：时间刻度、波形、底部歌词轨、标记、循环范围和播放头。
 * 滚轮缩放，Shift+滚轮或横向滑动平移；单击空白处定位，拖动空白处平移，拖动标记修改时间。
 * 红色播放线可以拖动：拖动中只预览位置，松手才跳转；拖到边缘时视图自动滚动。
 * 歌词轨把每句画成一块：普通行从开唱到下一句开唱，拖音行到唱完，尾段另色。
 * 块的边缘就是标记，拖边缘即改时间；单击块选中试听，拖块身平移视图，按住 Alt 拖块身整句移动。
 * 标记由页面提供：[{index, point: "start"|"tail"|"end", ms, label, state}]
 * 待打点占位由页面提供：[{from, to, label, first}]，画成虚线框，前一块画到占位框为止。
 * 已播放部分的波形画在另一张画布上，用 clip-path 露出播放头左侧，每帧不必重绘波形。
 */
(() => {
  "use strict";
  const BUCKET = 128;
  const TOP = 24;   // 时间刻度高度
  const LANE = 40;  // 歌词轨高度
  const FONT = "'Segoe UI', 'Microsoft YaHei UI', 'Microsoft YaHei', 'PingFang SC', system-ui, sans-serif";
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  /** 选中行在不同模式下的颜色：线、块底、块字。 */
  const SEL = {
    browse: ["#ffc83d", "rgba(255,200,61,.17)", "#fff2c8"],
    tap: ["#ffc83d", "rgba(255,200,61,.17)", "#fff2c8"],
    sustain: ["#b592ff", "rgba(181,146,255,.22)", "#eadfff"],
    refine: ["#4fd1e6", "rgba(79,209,230,.2)", "#bff4fc"],
  };
  function roundRect(c, x, y, w, h, r) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    c.beginPath(); c.moveTo(x + r, y);
    c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath();
  }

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
      this.o = opts; // {getMarkers, getPending, getPosition, getLoop, onSeek, onPick, onDrop, onRowClick, planMove, clampMove, onMove}
      this.bg = el.querySelector(".wf-bg");
      this.played = el.querySelector(".wf-played");
      this.fg = el.querySelector(".wf-fg");
      this.mode = "browse"; // 页面的模式，决定选中行的颜色
      this.runs = [];
      this._cut = null;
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
      this._cut = null;
      for (const c of [this.bg, this.played, this.fg]) {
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
    /** 背景：时间刻度、网格、歌词轨底色和波形。波形画两份：未播放色在底图，已播放色在 played 画布。 */
    _drawBg() {
      const ctx = this.bg.getContext("2d"), pc = this.played.getContext("2d"), W = this.width, H = this.height;
      for (const c of [ctx, pc]) { c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0); c.clearRect(0, 0, W, H); }
      if (!this.duration) return; // 没有音频时只显示空白和提示
      const bottom = H - LANE, mid = TOP + (bottom - TOP) / 2, amp = (bottom - TOP) / 2 - 8;

      // 时间刻度：标签间隔不少于 90 像素，半格画短刻度。
      const steps = [10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 15000, 30000, 60000];
      const step = steps.find(v => v / this.msPerPx >= 90) || 60000;
      ctx.fillStyle = "#0e1116"; ctx.fillRect(0, 0, W, TOP);
      ctx.fillStyle = "#0c0f14"; ctx.fillRect(0, bottom, W, LANE);
      ctx.strokeStyle = "#1d222b"; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(0, TOP + 0.5); ctx.lineTo(W, TOP + 0.5); ctx.moveTo(0, bottom + 0.5); ctx.lineTo(W, bottom + 0.5); ctx.stroke();
      ctx.font = "11px " + FONT; ctx.textBaseline = "alphabetic";
      const half = step / 2;
      for (let t = Math.floor(this.start / half) * half; t <= this.end; t += half) {
        const x = Math.round(this.x(t)) + 0.5, major = Math.round(t / half) % 2 === 0;
        ctx.strokeStyle = major ? "#2a303b" : "#1a1f27";
        ctx.beginPath(); ctx.moveTo(x, major ? TOP - 8 : TOP - 4); ctx.lineTo(x, TOP); ctx.stroke();
        ctx.strokeStyle = major ? "#151920" : "#101318";
        ctx.beginPath(); ctx.moveTo(x, TOP); ctx.lineTo(x, bottom); ctx.stroke();
        if (major) {
          const label = step >= 1000 ? PageUtil.formatTime(t, 2).replace(/\.00$/, "") : step >= 100 ? PageUtil.formatTime(t, 2) : fmt(t);
          ctx.fillStyle = "#6b7487"; ctx.fillText(label, x + 4, 15);
        }
      }

      const pk = (this.source === "vocal" && this.peaks.vocal) || this.peaks.mix;
      if (!pk) return;
      const isVocal = pk === this.peaks.vocal;
      const offset = isVocal ? this.vocalOffset : 0;
      const grad = (c, cols) => {
        const g = c.createLinearGradient(0, mid - amp, 0, mid + amp);
        g.addColorStop(0, cols[0]); g.addColorStop(0.5, cols[1]); g.addColorStop(1, cols[0]);
        return g;
      };
      ctx.fillStyle = grad(ctx, isVocal ? ["#8a6cc8", "#5e4a8f"] : ["#4a7cc0", "#335b92"]);
      pc.fillStyle = grad(pc, isVocal ? ["#d2bbff", "#a688f0"] : ["#7fb2f2", "#5a93df"]);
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
          for (let k = b0; k < b1; k++) { if (level.min[k] < lo) lo = level.min[k]; if (level.max[k] > hi) hi = level.max[k]; }
        } else {
          for (const d of pk.chans) for (let k = Math.max(0, s0); k < Math.min(pk.length, s1); k++) { const v = d[k]; if (v < lo) lo = v; if (v > hi) hi = v; }
        }
        if (hi < lo) continue;
        const y0 = mid - hi * amp, h = Math.max(1, (hi - lo) * amp);
        ctx.fillRect(x, y0, 1, h);
        pc.fillRect(x, y0, 1, h);
      }
    }

    /** 标记在拖动中的显示时间。 */
    _liveMs(m) {
      const d = this.drag;
      if (d && d.kind === "marker" && d.m.index === m.index && d.m.point === m.point) return d.ms;
      if (d && d.kind === "move" && d.indices.has(m.index)) return m.ms + d.delta;
      return m.ms;
    }

    /** 把标记整理成歌词块，按开唱时间排序。普通行画到下一句开唱或待打点占位框，拖音行画到唱完。 */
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
        for (const r of this.runs) if (r.from > b.start && r.from < next) next = r.from;
        b.to = b.end !== null && b.end > b.start ? b.end : Math.max(next, b.start);
        b.order = k;
      });
      return list;
    }

    _drawLane(ctx, W, H) {
      const y = H - LANE + 7, h = LANE - 14;
      const [selLine, selFill, selText] = SEL[this.mode] || SEL.browse;
      ctx.font = "12px " + FONT; ctx.textBaseline = "middle";

      // 待打点占位
      for (const r of this.runs) {
        const x0 = Math.max(-4, this.x(r.from) + 3), x1 = Math.min(W + 4, this.x(r.to) - 3);
        if (x1 - x0 < 6) continue;
        ctx.setLineDash([4, 4]); ctx.strokeStyle = "rgba(245,165,36,.5)"; ctx.lineWidth = 1;
        roundRect(ctx, x0 + 0.5, y + 0.5, x1 - x0 - 1, h - 1, 5); ctx.stroke(); ctx.setLineDash([]);
        const tx = Math.max(x0, 0) + 9, room = Math.min(x1, W) - tx - 4;
        if (room > 12) {
          ctx.save(); ctx.beginPath(); ctx.rect(tx, y, room, h); ctx.clip();
          ctx.fillStyle = "rgba(245,165,36,.85)"; ctx.fillText(r.label, tx, y + h / 2 + 1);
          ctx.restore();
        }
      }

      // 选中和多选的块最后画，压在别的块上面。
      const rank = b => (b.state === "selected" ? 2 : b.state === "multi" ? 1 : 0);
      const drawn = [...this.blocks].sort((a, b) => rank(a) - rank(b));
      for (const b of drawn) {
        const x0 = this.x(b.start) + 1, x1 = this.x(b.to) - 1;
        if (x1 < 0 || x0 > W) continue;
        const w = Math.max(3, x1 - x0);
        const sel = b.state === "selected", conflict = b.state === "conflict", multi = b.state === "multi";
        ctx.fillStyle = sel ? selFill : conflict ? "rgba(255,100,100,.18)" : multi ? "rgba(255,200,61,.11)" : "#1f2a3d";
        roundRect(ctx, x0, y, w, h, 5); ctx.fill();
        if (b.tail !== null && b.tail > b.start && b.tail < b.to) {
          ctx.save(); roundRect(ctx, x0, y, w, h, 5); ctx.clip();
          ctx.fillStyle = "rgba(181,146,255,.3)"; ctx.fillRect(this.x(b.tail), y, x1 - this.x(b.tail), h);
          ctx.restore();
        }
        ctx.strokeStyle = sel ? selLine : conflict ? "rgba(255,100,100,.6)" : multi ? "rgba(255,200,61,.5)" : "#2d3d58";
        ctx.lineWidth = sel ? 1.5 : 1;
        roundRect(ctx, x0 + 0.5, y + 0.5, w - 1, h - 1, 5); ctx.stroke();
        // 文字贴住可见部分的左侧，超出块宽的部分裁掉。
        const tx = Math.max(x0, 0) + 8, room = Math.min(x1, W) - tx - 5;
        if (room > 8) {
          ctx.save(); ctx.beginPath(); ctx.rect(tx, y, room, h); ctx.clip();
          ctx.fillStyle = sel ? selText : conflict ? "#ffb3b3" : "#c8d3e6";
          ctx.fillText(`${b.index + 1}  ${b.label}`, tx, y + h / 2 + 1);
          ctx.restore();
        }
      }
    }

    /** 时间小标签（拖动标记、整句移动时显示）。 */
    _tag(ctx, x, y, text, bg, ink, W) {
      ctx.font = "600 11px " + FONT; ctx.textBaseline = "middle";
      const w = ctx.measureText(text).width + 10;
      const bx = clamp(x, 1, W - w - 1);
      ctx.fillStyle = bg; roundRect(ctx, bx, y, w, 17, 4); ctx.fill();
      ctx.fillStyle = ink; ctx.fillText(text, bx + 5, y + 9);
    }

    draw() {
      this._edgeScroll();
      if (this.dirty) { this._drawBg(); this.dirty = false; }
      const ctx = this.fg.getContext("2d"), W = this.width, H = this.height;
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      const markers = this.o.getMarkers();
      this.runs = this.o.getPending ? this.o.getPending() : [];
      this.blocks = this._buildBlocks(markers);
      const bottom = H - LANE;
      const [selLine] = SEL[this.mode] || SEL.browse;

      // 精修循环
      const loop = this.o.getLoop();
      if (loop) {
        const l = this.x(loop.start), r = this.x(loop.end);
        ctx.fillStyle = "rgba(79,209,230,.07)"; ctx.fillRect(l, TOP, r - l, H - TOP);
        ctx.strokeStyle = "rgba(79,209,230,.38)"; ctx.lineWidth = 1; ctx.setLineDash([3, 3]);
        ctx.beginPath(); ctx.moveTo(Math.round(l) + 0.5, TOP); ctx.lineTo(Math.round(l) + 0.5, H); ctx.moveTo(Math.round(r) - 0.5, TOP); ctx.lineTo(Math.round(r) - 0.5, H); ctx.stroke();
        ctx.setLineDash([]);
        ctx.font = "11px " + FONT; ctx.textBaseline = "alphabetic"; ctx.fillStyle = "rgba(79,209,230,.85)";
        ctx.fillText("循环", l + 6, TOP + 14);
      }

      this._drawLane(ctx, W, H);

      // 标记线：开唱白色带三角把手，尾字开唱紫色虚线，唱完紫色实线。
      ctx.font = "11px " + FONT; ctx.textBaseline = "alphabetic";
      for (const m of markers) {
        const dragging = this.drag && ((this.drag.kind === "marker" && this.drag.m.index === m.index && this.drag.m.point === m.point)
          || (this.drag.kind === "move" && this.drag.indices.has(m.index)));
        const x = this.x(this._liveMs(m));
        if (x < -6 || x > W + 6) continue;
        const sel = m.state === "selected";
        const base = m.point === "start" ? "rgba(255,255,255,.78)" : "#b592ff";
        const color = m.state === "conflict" ? "#ff6464" : sel ? selLine : m.state === "multi" ? "#ffe08a" : base;
        ctx.strokeStyle = color; ctx.fillStyle = color;
        ctx.lineWidth = sel || dragging ? 2 : 1;
        if (m.point === "tail") ctx.setLineDash([4, 3]);
        const xs = Math.round(x) + 0.5;
        ctx.beginPath(); ctx.moveTo(xs, TOP); ctx.lineTo(xs, H); ctx.stroke();
        ctx.setLineDash([]);
        if (m.point === "start") {
          ctx.beginPath(); ctx.moveTo(xs - 4, TOP); ctx.lineTo(xs + 4, TOP); ctx.lineTo(xs, TOP + 6); ctx.closePath(); ctx.fill();
        } else {
          ctx.fillText(m.point === "tail" ? "尾" : "止", xs + 4, TOP + 14);
        }
      }

      if (this.drag && this.drag.kind === "marker" && this.drag.moved) {
        this._tag(ctx, this.x(this.drag.ms) + 4, bottom - 22, fmt(this.drag.ms), "#ffc83d", "#1a1405", W);
      }
      if (this.drag && this.drag.kind === "move" && this.drag.moved) {
        const d = this.drag, first = this.blocks.find(b => d.indices.has(b.index));
        const sign = d.delta > 0 ? "+" : d.delta < 0 ? "−" : "±";
        this._tag(ctx, (first ? this.x(first.start) : 0) + 4, bottom - 22, `${sign}${Math.abs(d.delta)} 毫秒${d.blocked ? "（碰到相邻句）" : ""}`,
          d.blocked ? "#f5a524" : "#ffc83d", "#1a1405", W);
      }

      // 播放头：红线加时间牌，拖时间牌即拖播放头。已播放的波形用 clip-path 露出。
      const head = this.headPreview();
      const pos = head ?? this.o.getPosition();
      const px = this.x(pos);
      const cut = this.duration ? Math.round(clamp(this.x(this.o.getPosition()), 0, W)) : 0;
      if (cut !== this._cut) { this.played.style.clipPath = `inset(0 ${W - cut}px 0 0)`; this._cut = cut; }
      this.headLabel = null;
      if (this.duration && px >= -40 && px <= W + 40) {
        const color = head !== null ? "#ffc83d" : "#ff5a5a";
        const xs = Math.round(px) + 0.5;
        ctx.strokeStyle = color; ctx.lineWidth = head !== null ? 2 : 1.5;
        ctx.beginPath(); ctx.moveTo(xs, 0); ctx.lineTo(xs, H); ctx.stroke();
        ctx.font = "600 11px " + FONT; ctx.textBaseline = "middle";
        const label = fmt(pos), w = Math.max(68, ctx.measureText(label).width + 12);
        const bx = clamp(xs - w / 2, 1, W - w - 1);
        this.headLabel = {left: bx, right: bx + w};
        ctx.fillStyle = color; roundRect(ctx, bx, 3, w, 17, 4); ctx.fill();
        ctx.fillStyle = head !== null ? "#1a1405" : "#fff"; ctx.textAlign = "center";
        ctx.fillText(label, bx + w / 2, 12); ctx.textAlign = "left";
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

    /** 是否按在播放线上：时间刻度里的时间牌总能按到；其他地方要比最近的标记更近，重合时让给标记。 */
    _headHit(px, py) {
      if (!this.duration) return false;
      if (py >= 3 && py <= 20 && this.headLabel && px >= this.headLabel.left && px <= this.headLabel.right) return true;
      const d = Math.abs(this.x(this.o.getPosition()) - px);
      if (d > 5) return false;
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
      if (best) return best;
      // 待打点占位：单击选中其中第一行。
      const r = this.runs.find(x => t >= x.from && t <= x.to);
      return r ? {index: r.first, start: r.from, to: r.to, order: -1, state: "", pending: true} : null;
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
