/* Web Audio adapter. The UI owns the AudioContext and user-gesture lifecycle. */
(() => {
  "use strict";

  function create(context, buffer) {
    const durationMs = buffer.duration * 1000;
    let source = null, anchor = null, parkedMs = 0, rate = 1;
    const clamp = ms => Math.min(durationMs, Math.max(0, ms));

    function heardContextTime(eventMs) {
      const stamp = context.getOutputTimestamp?.();
      if (stamp && stamp.performanceTime > 0 && Number.isFinite(stamp.contextTime)) {
        return Math.min(context.currentTime, stamp.contextTime + (eventMs - stamp.performanceTime) / 1000);
      }
      // Evaluate latency once, only on browsers without a usable output timestamp.
      const latency = (context.baseLatency || 0) + (context.outputLatency || 0);
      return context.currentTime + Math.min(0, eventMs - performance.now()) / 1000 - latency;
    }

    function positionAt(eventMs = performance.now()) {
      if (!anchor) return parkedMs;
      const elapsed = Math.max(0, heardContextTime(eventMs) - anchor.contextTime);
      return Math.min(anchor.endMs, anchor.positionMs + elapsed * rate * 1000);
    }

    function release() {
      if (source) {
        source.onended = null;
        source.stop();
        source.disconnect();
        source = null;
      }
      anchor = null;
    }

    // Both decks can share one AudioContext start time. Buffer positions are in song milliseconds.
    function startAt(ms, at = context.currentTime, endMs = durationMs) {
      if (![ms, at, endMs].every(Number.isFinite) || at < 0) throw new RangeError("Invalid playback range");
      release();
      parkedMs = clamp(ms);
      endMs = clamp(endMs);
      if (parkedMs >= endMs) return;
      const node = context.createBufferSource();
      node.buffer = buffer;
      node.playbackRate.value = rate;
      node.connect(context.destination);
      node.start(at, parkedMs / 1000, (endMs - parkedMs) / 1000);
      source = node;
      anchor = {contextTime: at, positionMs: parkedMs, endMs};
      node.onended = () => {
        node.disconnect();
        if (source === node) source = null;
        // Retain the clock anchor until the last output samples reach the listener.
      };
    }

    function isPlaying() {
      return anchor !== null && positionAt() < anchor.endMs;
    }

    function play() {
      if (isPlaying()) return;
      const from = positionAt();
      startAt(from >= durationMs ? 0 : from);
    }

    function pause() {
      parkedMs = positionAt();
      release();
    }

    function seek(ms) {
      if (!Number.isFinite(ms)) throw new RangeError("Invalid position");
      const resume = isPlaying();
      release();
      parkedMs = clamp(ms);
      if (resume) startAt(parkedMs);
    }

    function setRate(value) {
      if (!Number.isFinite(value) || value <= 0) throw new RangeError("Invalid playback rate");
      if (rate === value) return;
      const resume = isPlaying();
      pause();
      rate = value;
      if (resume) startAt(parkedMs);
    }

    return Object.freeze({play, startAt, pause, seek, setRate, isPlaying, positionAt, durationMs,
      get rate() { return rate; }});
  }

  globalThis.LyricTransport = Object.freeze({create});
})();
