"use strict";
const {test, before, after} = require("node:test");
const assert = require("node:assert/strict");
const {launch, openSong} = require("./helpers.cjs");

let browser;
before(async () => { browser = await launch(); });
after(async () => { await browser?.close(); });

async function fixture(t) {
  const song = await openSong(browser);
  t.after(async () => {
    await song.context.close();
    assert.deepEqual(song.errors, []);
  });
  return song;
}

function file(name, text) {
  return {name, mimeType: "text/plain", buffer: Buffer.from(text)};
}

test("精修后立即删除，微调属于原行且仍可分步撤销", async t => {
  const {page, ev, rows} = await fixture(t);
  const before = await rows();
  // 在同一事件循环中执行，确保删除先于 300 毫秒的延迟提交。
  await ev(() => {
    __lyricTimer.enterRefine(1);
    window.dispatchEvent(new KeyboardEvent("keydown", {key: "ArrowRight"}));
    document.querySelector('[data-op="delete"]').click();
  });
  await page.waitForTimeout(380);
  const after = await rows();
  assert.deepEqual(after[1], before[2]);
  assert.equal(await ev(() => __lyricTimer.hub.loop), null);
  await page.click("#undoBtn");
  assert.equal((await rows())[1].s, before[1].s + 10);
  await page.click("#undoBtn");
  assert.deepEqual((await rows())[1], before[1]);
});

test("替换歌词可取消，确认后清除旧输入和临时插入状态", async t => {
  const {page, ev, rows} = await fixture(t);
  const fresh = file("new.lrc", "[00:09.876]新歌词\n[00:10.00]第二行");
  await page.keyboard.press("F2");
  await page.fill(".row-edit .x", "未保存输入");
  await page.setInputFiles("#lyricsInput", fresh);
  await page.click('#dialog button[value="no"]');
  assert.equal(await page.inputValue(".row-edit .x"), "未保存输入");
  await page.click('[data-op="insert"]');
  await page.fill(".row-edit .x", "临时插入的歌词");
  await page.setInputFiles("#lyricsInput", fresh);
  await page.click('#dialog button[value="ok"]');
  await page.waitForFunction(() => __lyricTimer.S.lyricsName === "new.lrc");
  assert.equal(await page.locator(".row-edit").count(), 0);
  assert.equal(await ev(() => __lyricTimer.S.justInserted), -1);
  await page.keyboard.press("F2");
  assert.equal(await page.inputValue(".row-edit .x"), "新歌词");
  await page.keyboard.press("Enter");
  assert.equal((await rows())[0].s, 9876);
});

test("精修中换歌词会停止旧循环、提示音及微调定时器", async t => {
  const {page, ev, rows} = await fixture(t);
  await ev(() => __lyricTimer.enterRefine(1));
  assert.equal(await ev(() => !!__lyricTimer.hub.loop), true);
  await page.setInputFiles("#lyricsInput", file("next.lrc", "[00:09.876]下一首"));
  await page.waitForFunction(() => __lyricTimer.S.lyricsName === "next.lrc");
  assert.deepEqual(await ev(() => {
    const {S, hub} = __lyricTimer;
    return [S.mode, S.refine, hub.loop, hub.isPlaying(), hub.extraSources.length];
  }), ["browse", null, null, false, 0]);
  assert.equal((await rows())[0].s, 9876);
});

test("输入法组词按键保留编辑器，确认候选词后可正常保存", async t => {
  const {page, rows} = await fixture(t);
  await page.keyboard.press("F2");
  const input = page.locator(".row-edit .x");
  await input.fill("日本語");
  for (const args of [{key: "Enter"}, {key: "Enter", shiftKey: true}, {key: "Escape"}]) {
    const allowed = await input.evaluate((el, options) =>
      el.dispatchEvent(new KeyboardEvent("keydown", {...options, isComposing: true, bubbles: true, cancelable: true})), args);
    assert.equal(allowed, true);
    assert.equal(await input.count(), 1);
  }
  await page.keyboard.press("Enter");
  assert.equal(await input.count(), 0);
  assert.equal((await rows())[0].t, "日本語");
});

test("仅改词保留三位小数，显式修改时间仍可保存", async t => {
  const {page, rows} = await fixture(t);
  await page.setInputFiles("#lyricsInput", file("ms.lrc", "[00:01.234]原词"));
  await page.waitForFunction(() => __lyricTimer.S.lyricsName === "ms.lrc");
  await page.keyboard.press("F2");
  assert.equal(await page.inputValue(".row-edit .t"), "00:01.234");
  await page.fill(".row-edit .x", "改词");
  await page.keyboard.press("Enter");
  assert.equal((await rows())[0].s, 1234);
  await page.keyboard.press("F2");
  await page.fill(".row-edit .t", "00:01.257");
  await page.keyboard.press("Enter");
  assert.equal((await rows())[0].s, 1257);
});

test("人声偏移在真实 Web Audio 渲染中按主轨位置及倍速起止", async t => {
  const {ev} = await fixture(t);
  const samples = await ev(async () => {
    async function render(offset, rate, start, pause = false) {
      const sr = 16000;
      const ctx = new OfflineAudioContext(1, 3 * sr, sr);
      const master = ctx.createBuffer(1, sr, sr);
      const vocal = ctx.createBuffer(1, sr, sr);
      vocal.getChannelData(0).fill(0.5);
      const hub = new AudioHub();
      hub.ctx = ctx;
      // OfflineAudioContext starts with startRendering rather than a user gesture.
      hub.resume = () => Promise.resolve();
      hub.main = {deck: LyricTransport.create(ctx, master)};
      hub.vocal = {deck: LyricTransport.create(ctx, vocal)};
      hub.setRate(rate);
      hub.setVocalOffset(offset);
      hub.play(start);
      if (pause) hub.pause();
      const pcm = (await ctx.startRendering()).getChannelData(0);
      return [25, 125, 375, 625, 900, 1125, 1625, 2125].map(ms => pcm[ms * sr / 1000]);
    }
    return [
      await render(-250, 1, 0),
      await render(-250, 0.5, 0),
      await render(-250, 1, 500),
      await render(250, 1, 0),
      await render(1100, 1, 0),
      await render(-250, 1, 0, true),
    ];
  });
  assert.deepEqual(samples, [
    [0, 0, .5, .5, .5, 0, 0, 0],
    [0, 0, 0, .5, .5, .5, .5, 0],
    [.5, .5, .5, 0, 0, 0, 0, 0],
    [.5, .5, .5, .5, 0, 0, 0, 0],
    [0, 0, 0, 0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0, 0, 0, 0],
  ]);
});
