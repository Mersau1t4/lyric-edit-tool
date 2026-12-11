const test = require("node:test");
const assert = require("node:assert/strict");
require("../src/transport.js");

test("use key event output time, preserve audible position through seek, pause and rate changes", t => {
  t.mock.method(performance, "now", () => 10000);
  const starts = [];
  const ctx = {
    currentTime: 0, destination: {}, outputLatency: 0.5,
    getOutputTimestamp() {
      return {performanceTime: performance.now(), contextTime: this.currentTime - 0.05};
    },
    createBufferSource() {
      return {playbackRate: {}, connect() {}, disconnect() {}, stop() {},
        start(at, offset) { starts.push([at, offset, this.playbackRate.value]); }};
    }
  };
  const deck = LyricTransport.create(ctx, {duration: 12});
  deck.seek(1000);
  deck.play();
  ctx.currentTime = 2;
  assert.ok(Math.abs(deck.positionAt(performance.now() - 100) - 2850) < 3);
  deck.setRate(0.5);
  assert.ok(Math.abs(starts[1][1] - 2.95) < 0.003);
  assert.equal(starts[1][2], 0.5);
  ctx.currentTime = 4;
  deck.pause();
  assert.equal(deck.isPlaying(), false);
  assert.ok(Math.abs(deck.positionAt() - 3925) < 3);
  ctx.currentTime = 10;
  deck.seek(15000);
  assert.equal(deck.positionAt(), 12000);
  deck.play();
  assert.deepEqual(starts.at(-1), [10, 0, 0.5]);
});
