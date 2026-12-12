/*
 * 页面音频层。主轨和人声辅轨各用一个 LyricTransport（src/transport.js），
 * 通过包装的 context 把声音接到各自的音量节点，以便调节混音与人声的比例。
 * 另外负责：打点和精修循环、标记提示音、节拍器校准。时间基准始终是主轨。
 */
(() => {
  "use strict";

  /** 给 LyricTransport 的 context：输出接到 dest，其余转给真实的 AudioContext。 */
  function routed(ctx, dest) {
    return {
      get currentTime() { return ctx.currentTime; },
      get baseLatency() { return ctx.baseLatency; },
      get outputLatency() { return ctx.outputLatency; },
      destination: dest,
      createBufferSource: () => ctx.createBufferSource(),
      getOutputTimestamp: ctx.getOutputTimestamp ? () => ctx.getOutputTimestamp() : undefined,
    };
  }

  class AudioHub {
    constructor() {
      this.ctx = null;
      this.main = null;   // {buffer, deck, name, size}
      this.vocal = null;  // {buffer, deck, name}
      this.vocalOffset = 0;
      this.balance = 0;   // 0 只听混音，1 只听人声
      this.rate = 1;
      this.loop = null;   // {start, end, click, timer, onRepeat}
      this.clickOn = true;
      this.extraSources = [];
    }

    context() {
      if (!this.ctx) {
        this.ctx = new (window.AudioContext || window.webkitAudioContext)({latencyHint: "interactive"});
        this.mainGain = this.ctx.createGain();
        this.vocalGain = this.ctx.createGain();
        this.clickGain = this.ctx.createGain();
        this.clickGain.gain.value = 0.55;
        for (const g of [this.mainGain, this.vocalGain, this.clickGain]) g.connect(this.ctx.destination);
        this.clickBuffer = this._clickBuffer();
        this._applyBalance();
      }
      return this.ctx;
    }

    /** 必须在用户操作（点击、按键）的回调里调用。 */
    resume() { const c = this.context(); if (c.state === "suspended") return c.resume(); return Promise.resolve(); }

    async decode(file) {
      const data = await file.arrayBuffer();
      return await this.context().decodeAudioData(data);
    }

    async loadMain(file) {
      const buffer = await this.decode(file);
      this.stopAll();
      this.main = {buffer, name: file.name, size: file.size, deck: LyricTransport.create(routed(this.ctx, this.mainGain), buffer)};
      this.main.deck.setRate(this.rate);
      if (this.vocal) this.vocal.deck.seek(this.vocalOffset);
      return buffer;
    }

    async loadVocal(file) {
      const buffer = await this.decode(file);
      const loop = this.loop;
      const wasPlaying = this.isPlaying();
      this.stopAll();
      this.vocal = {buffer, name: file.name, deck: LyricTransport.create(routed(this.ctx, this.vocalGain), buffer)};
      this.vocal.deck.setRate(this.rate);
      this._applyBalance();
      if (loop) this._repeatLoop(loop);
      else if (wasPlaying) this.play();
      return buffer;
    }

    removeVocal() {
      const loop = this.loop;
      const wasPlaying = this.isPlaying();
      this.stopAll();
      this.vocal = null;
      this._applyBalance();
      if (loop) this._repeatLoop(loop);
      else if (wasPlaying) this.play();
    }

    get duration() { return this.main ? this.main.deck.durationMs : 0; }

    setBalance(v) { this.balance = v; this._applyBalance(); }
    _applyBalance() {
      if (!this.mainGain) return;
      const v = this.vocal ? this.balance : 0;
      this.mainGain.gain.value = v <= 0.5 ? 1 : (1 - v) * 2;
      this.vocalGain.gain.value = v >= 0.5 ? 1 : v * 2;
    }
    setVocalOffset(ms) {
      this.vocalOffset = ms;
      if (this.isPlaying() && !this.loop) this.play(this.position());
    }

    // ---------- 播放 ----------
    position(eventMs) { return this.main ? this.main.deck.positionAt(eventMs) : 0; }
    isPlaying() { return !!this.main && this.main.deck.isPlaying(); }

    /** 从 from（缺省为当前位置）开始播放，人声辅轨同步起播。会结束正在进行的循环。 */
    play(from) {
      this._stopLoop();
      this._play(from);
    }

    _play(from) {
      if (!this.main) return;
      this.resume();
      const d = this.main.deck;
      const pos = from === undefined ? d.positionAt() : from;
      const mainStart = pos >= this.duration ? 0 : Math.max(0, pos);
      const at = this.ctx.currentTime;
      d.startAt(mainStart, at);
      if (this.vocal) {
        // 主轨位置 + 偏移 = 辅轨位置。负位置对应曲首静音，按播放速度换算等待时间。
        const vocalStart = mainStart + this.vocalOffset;
        const delaySeconds = Math.max(0, -vocalStart) / (1000 * this.rate);
        this.vocal.deck.startAt(Math.max(0, vocalStart), at + delaySeconds, this.duration + this.vocalOffset);
      }
    }

    pause() {
      this._stopLoop();
      if (!this.main) return;
      this.main.deck.pause();
      if (this.vocal) this.vocal.deck.pause();
    }

    stopAll() {
      this._stopLoop();
      this.main?.deck.pause();
      this.vocal?.deck.pause();
      for (const s of this.extraSources) { try { s.stop(); } catch { /* 已停止 */ } }
      this.extraSources = [];
    }

    toggle() { if (this.isPlaying() || this.loop) this.pause(); else this.play(); }

    seek(ms) {
      this._stopLoop();
      if (!this.main) return;
      const pos = Math.min(this.duration, Math.max(0, ms));
      if (this.isPlaying()) this._play(pos);
      else { this.main.deck.seek(pos); this.vocal?.deck.seek(Math.max(0, pos + this.vocalOffset)); }
    }

    setRate(rate) {
      this.rate = rate;
      if (!this.main) return;
      const loop = this.loop;
      this._stopLoop();
      const playing = this.isPlaying();
      const pos = this.position();
      this.main.deck.pause();
      this.vocal?.deck.pause();
      this.main.deck.setRate(rate);
      this.vocal?.deck.setRate(rate);
      if (loop) this._repeatLoop(loop);
      else if (playing) this.play(pos);
      else this.main.deck.seek(pos);
    }

    /** from 用于暂停后续播。换句时可保留区间内正在播放的音源，只改重播计时。 */
    playLoop(start, end, click, {from = start, keepPlaying = false, onRepeat = null} = {}) {
      if (!this.main) return;
      const pos = this.position();
      const keep = keepPlaying && this.isPlaying() && pos >= start && pos < end;
      this._stopLoop();
      if (keep) from = pos;
      else this._play(from);
      if (this.clickOn && click !== null && click >= from && click <= end) {
        this.clickAt(this.ctx.currentTime + (click - from) / 1000 / this.rate);
      }
      const loop = {start, end, click, onRepeat};
      this.loop = loop;
      loop.timer = setTimeout(() => {
        if (this.loop === loop) this._repeatLoop(loop);
      }, Math.max(50, (end - from) / this.rate));
    }

    // 打点由页面根据最新歌词启动下一轮，精修沿用固定范围。
    _repeatLoop(loop) {
      if (loop.onRepeat) loop.onRepeat();
      else this.playLoop(loop.start, loop.end, loop.click);
    }

    _stopLoop() {
      if (this.loop) { clearTimeout(this.loop.timer); this.loop = null; }
      for (const s of this.extraSources) { try { s.stop(); } catch { /* 已停止 */ } }
      this.extraSources = [];
    }

    clickAt(when) {
      const s = this.ctx.createBufferSource();
      s.buffer = this.clickBuffer;
      s.connect(this.clickGain);
      s.start(when);
      this.extraSources.push(s);
      if (this.extraSources.length > 64) this.extraSources.shift();
    }

    _clickBuffer() {
      const sr = this.ctx.sampleRate, n = Math.round(sr * 0.03);
      const b = this.ctx.createBuffer(1, n, sr), d = b.getChannelData(0);
      for (let i = 0; i < n; i++) d[i] = Math.sin(2 * Math.PI * 2000 * i / sr) * Math.exp(-i / (sr * 0.005));
      return b;
    }

    // ---------- 节拍器校准 ----------
    /** 某个 performance.now() 时刻，扬声器正在发出的声音对应的音频时钟（秒）。与 transport 的算法一致。 */
    heardContextTime(eventMs) {
      const ctx = this.context();
      const stamp = ctx.getOutputTimestamp?.();
      if (stamp && stamp.performanceTime > 0 && Number.isFinite(stamp.contextTime)) {
        return Math.min(ctx.currentTime, stamp.contextTime + (eventMs - stamp.performanceTime) / 1000);
      }
      const latency = (ctx.baseLatency || 0) + (ctx.outputLatency || 0);
      return ctx.currentTime + Math.min(0, eventMs - performance.now()) / 1000 - latency;
    }

    /** 从现在起 lead 秒后按 bpm 播放 count 下提示音，返回每一下的音频时钟时刻。 */
    metronome(bpm, count, lead = 1) {
      this.pause();
      const ctx = this.context();
      const t0 = ctx.currentTime + lead, step = 60 / bpm, times = [];
      for (let i = 0; i < count; i++) { this.clickAt(t0 + i * step); times.push(t0 + i * step); }
      return times;
    }
  }

  globalThis.AudioHub = AudioHub;
})();
