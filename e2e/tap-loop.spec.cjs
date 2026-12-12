"use strict";
const {test, before, after} = require("node:test");
const assert = require("node:assert/strict");
const {launch, openSong} = require("./helpers.cjs");

let browser;
before(async () => { browser = await launch(); });
after(async () => { await browser?.close(); });

async function fixture(t) {
  const song = await openSong(browser);
  const {page, ev} = song;
  t.after(async () => {
    await song.context.close();
    assert.deepEqual(song.errors, []);
  });
  const key = k => page.keyboard.press(k);
  const row = i => page.click(`#list .row[data-i="${i}"]`);
  const range = () => ev(() => {
    const {loop} = __lyricTimer.hub;
    return loop && [loop.start, loop.end, loop.click];
  });
  const cursor = () => ev(() => {
    const {sel, snap} = __lyricTimer.S;
    return [sel, snap.cursor.index, snap.cursor.point];
  });
  const waitPos = ms => page.waitForFunction(m => __lyricTimer.hub.position() >= m, ms, {polling: 5, timeout: 12000});
  return {...song, key, row, range, cursor, waitPos};
}

test("默认循环，L 和提示条开关互通，刷新后保留连续打点设置", async t => {
  const {page, key, row, range, ev} = await fixture(t);
  await row(2);
  await key("t");
  assert.ok(await page.isChecked("#tapLoop"));
  assert.deepEqual(await range(), [2300, 8100, null]);
  assert.match(await page.innerText("#modebar"), /第 3 行 · 循环 00:02.30 – 00:08.10/);
  assert.match(await page.innerText("#hint"), /换句/);
  await key("l");
  assert.equal(await range(), null);
  assert.ok(!await page.isChecked("#tapLoop"));
  assert.match(await page.innerText("#hint"), /跳过本句/);
  await page.click("#modebar .switch");
  assert.deepEqual(await range(), [2300, 8100, null]);
  await key("l");
  await page.reload();
  assert.equal(await ev(() => __lyricTimer.S.settings.tapLoop), false);
});

test("缺失时间、无需打点、长拖音和曲尾边界", async t => {
  const {key, row, range, ev, cursor, page} = await fixture(t);
  await row(0);
  await key("t");
  assert.deepEqual(await range(), [0, 4200, null]);
  await key("ArrowUp");
  assert.equal(await page.innerText("#message"), "已是第一句");
  await row(9);
  assert.deepEqual(await range(), [20100, 28000, null]);
  await key("ArrowDown");
  assert.deepEqual(await range(), [24000, 30000, null]);
  await key("ArrowDown");
  assert.equal(await page.innerText("#message"), "已是最后一句");
  assert.deepEqual(await cursor(), [10, 10, "start"]);
  await key("Escape");
  await ev(() => __lyricTimer.act(s => s.edit(d => {
    const rs = d.document.rows;
    rs[8].exempt = true;
    rs[7].tail = {index: 3, startMs: 21000, endMs: 28500};
  })));
  await row(8);
  await key("y");
  assert.deepEqual(await cursor(), [9, 9, "start"]);
  assert.deepEqual(await range(), [12400, 28000, null]);
  await key("ArrowUp");
  assert.deepEqual(await cursor(), [7, 7, "start"]);
  assert.deepEqual(await range(), [12400, 30000, null]);
  await key("ArrowRight");
  assert.equal(await ev(() => __lyricTimer.rows()[7].tail), null);
  assert.deepEqual(await cursor(), [7, 7, "start"]);
  await key("ArrowDown");
  assert.deepEqual(await cursor(), [9, 9, "start"]);
  await page.click("#sustainBtn");
  assert.equal(await range(), null);
  assert.equal(await ev(() => __lyricTimer.hub.isPlaying()), false);
});

test("普通打点覆盖本句，两次空格可逐步撤销，半速写入原曲位置", async t => {
  const {page, key, row, ev, rows, range, cursor, waitPos} = await fixture(t);
  await row(2);
  await key("t");
  await page.click('[data-rate="0.5"]');
  assert.deepEqual(await range(), [2300, 8100, null]);
  await waitPos(3000);
  await key("Space");
  const first = (await rows())[2].s;
  assert.ok(Math.abs(first - 3000) <= 40, String(first));
  await waitPos(4000);
  await key("Space");
  const second = (await rows())[2].s;
  assert.ok(Math.abs(second - 4000) <= 40, String(second));
  assert.deepEqual(await cursor(), [2, 2, "start"]);
  assert.deepEqual(await range(), [2300, 8100, null]);
  await key("Backspace");
  assert.equal((await rows())[2].s, first);
  await key("Backspace");
  assert.equal((await rows())[2].s, 4300);
  await key("Escape");
  assert.equal(await range(), null);
  assert.deepEqual(await ev(() => [__lyricTimer.S.mode, __lyricTimer.hub.isPlaying()]), ["browse", false]);
});

test("拖音三点、跨轮重算、未敲完时重置步骤，暂停续播和跳过尾部", async t => {
  const {page, key, row, ev, rows, range, cursor, waitPos} = await fixture(t);
  await row(2);
  await key("y");
  await page.setViewportSize({width: 1024, height: 768});
  assert.match(await page.innerText("#modebar"), /新一轮从开唱重敲，会清空本句尾字开唱和唱完/);
  assert.ok(await page.locator("#modebar").evaluate(el => el.scrollWidth <= el.clientWidth));
  for (const ms of [3000, 3500, 4000]) { await waitPos(ms); await key("Space"); }
  const r = (await rows())[2];
  assert.ok(r.s < r.tail.startMs && r.tail.startMs < r.tail.endMs);
  assert.deepEqual(await cursor(), [2, 2, "start"]);
  assert.deepEqual(await range(), [2300, 8100, null]);
  await page.waitForFunction(() => __lyricTimer.hub.loop.start !== 2300, null, {timeout: 7000});
  assert.deepEqual(await range(), [r.s - 2000, 8100, null]);
  assert.deepEqual((await rows())[2], r);
  await key("Space");
  const partial = (await rows())[2];
  assert.deepEqual(partial.tail, {index: r.tail.index, startMs: null, endMs: null});
  await key("Enter");
  assert.equal(await range(), null);
  const pos = await ev(() => __lyricTimer.hub.position());
  await key("Enter");
  assert.deepEqual(await range(), [r.s - 2000, 8100, null]);
  assert.ok(Math.abs(await ev(() => __lyricTimer.hub.position()) - pos) < 250);
  assert.deepEqual(await cursor(), [2, 2, "tail"]);
  await key("ArrowRight");
  assert.equal((await rows())[2].tail, null);
  assert.equal((await rows())[2].s, partial.s);
  assert.deepEqual(await cursor(), [2, 2, "start"]);
  await key("Backspace");
  assert.deepEqual(await cursor(), [2, 2, "tail"]);
  await page.waitForFunction(() => __lyricTimer.S.snap.cursor.point === "start", null, {timeout: 9000});
  assert.deepEqual((await rows())[2], partial);
  await page.click('[data-mode="browse"]');
  assert.equal(await range(), null);
  assert.equal(await ev(() => __lyricTimer.hub.isPlaying()), false);
});

test("换句保留时间，重叠范围连续播放，时间轴点选远处歌词立即跳转", async t => {
  const {page, key, row, ev, rows, range, cursor, waitPos} = await fixture(t);
  await row(2);
  await key("t");
  await waitPos(4500);
  await key("Space");
  const written = (await rows())[2].s;
  // 即使从同一位置重启音源，听感也会断开，所以直接检查是否创建了新音源。
  await ev(() => {
    const {ctx} = __lyricTimer.hub;
    const create = ctx.createBufferSource.bind(ctx);
    window.starts = 0;
    ctx.createBufferSource = () => { window.starts++; return create(); };
  });
  await key("ArrowDown");
  assert.equal((await rows())[2].s, written);
  assert.deepEqual(await range(), [4100, 10250, null]);
  await key("ArrowUp");
  assert.deepEqual(await range(), [written - 2000, 8100, null]);
  assert.equal(await ev(() => window.starts), 0);
  assert.ok(await ev(() => __lyricTimer.hub.position()) >= written);
  await ev(() => __lyricTimer.wave.fitAll());
  const box = await page.locator("#wave").boundingBox();
  await page.mouse.click(box.x + await ev(() => __lyricTimer.wave.x(16000)), box.y + box.height - 15);
  assert.deepEqual(await cursor(), [7, 7, "start"]);
  assert.deepEqual(await range(), [12400, 24100, null]);
  assert.ok(Math.abs(await ev(() => __lyricTimer.hub.position()) - 12400) < 300);
  assert.equal(await ev(() => window.starts), 1);
  await row(1);
  assert.deepEqual(await range(), [200, written + 2000, null]);
  assert.equal(await ev(() => window.starts), 2);
});

test("全曲无时间时换句不回跳", async t => {
  const {key, ev, range, waitPos, cursor} = await fixture(t);
  await ev(() => __lyricTimer.act(s => s.edit(d => {
    for (const r of d.document.rows) r.startMs = null;
  })));
  await key("t");
  await waitPos(500);
  await key("ArrowDown");
  assert.deepEqual(await cursor(), [1, 1, "start"]);
  assert.deepEqual(await range(), [0, 30000, null]);
  assert.ok(await ev(() => __lyricTimer.hub.position()) >= 500);
});
