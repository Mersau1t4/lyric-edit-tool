const {test, before, after} = require("node:test");
const assert = require("node:assert/strict");
const {launch, openSong, PAGE_URL} = require("./helpers.cjs");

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

for (const gesture of ["键盘", "鼠标"]) {
  test(gesture + "范围选择只删除筛选后可见的两行", async t => {
    const {page, rows} = await fixture(t);
    const original = await rows();
    await page.click('[data-filter="pending"]');
    if (gesture === "键盘") await page.keyboard.press("Shift+ArrowDown");
    else await page.click('#list .row[data-i="9"]', {modifiers: ["Shift"]});
    await page.click('[data-op="delete"]');
    assert.deepEqual(await rows(), original.filter((_, i) => i !== 0 && i !== 9));
  });
}

test("处理当前待打点行后工具栏定位到下一条可见歌词", async t => {
  const {page, rows} = await fixture(t);
  const original = await rows();
  await page.click('[data-filter="pending"]');
  await page.click('[data-op="exempt"]');
  assert.equal(await page.locator("#list .row.sel").getAttribute("data-i"), "9");
  await page.click('[data-op="delete"]');
  assert.equal((await rows())[0].t, original[0].t);
  assert.equal((await rows()).some(r => r.t === original[9].t), false);
});

test("普通和拖音打点期间，筛选不会分离高亮行与打点游标", async t => {
  const {page, ev} = await fixture(t);
  await page.click('#list .row[data-i="2"]');
  for (const id of ["tapBtn", "sustainBtn"]) {
    await page.click("#" + id);
    assert.equal(await page.isDisabled('[data-filter="pending"]'), true);
    assert.equal(await ev(() => __lyricTimer.S.sel === __lyricTimer.S.snap.cursor.index), true);
    await page.keyboard.press("Space");
    assert.equal(await ev(() => __lyricTimer.S.sel === __lyricTimer.S.snap.cursor.index), true);
    await page.keyboard.press("Escape");
    assert.equal(await page.isEnabled('[data-filter="pending"]'), true);
  }
});

test("曲首、曲尾红牌靠屏幕内侧的区域均可拖动", async t => {
  const {page, ev} = await fixture(t);
  const box = await page.locator("#wave").boundingBox();
  for (const end of [false, true]) {
    await ev(end => {
      const {wave, hub} = __lyricTimer;
      hub.seek(end ? hub.duration : 0);
      wave.fitAll();
      wave.draw();
    }, end);
    await page.mouse.move(box.x + (end ? box.width - 56 : 56), box.y + 12);
    await page.mouse.down();
    assert.equal(await ev(() => __lyricTimer.wave.drag.kind), "head");
    await page.mouse.up();
  }
});

test("1024 像素窗口内可直接点击校准和导出", async t => {
  const {page} = await fixture(t);
  await page.setViewportSize({width: 1024, height: 720});
  for (const id of ["calibBtn", "exportBtn"]) {
    assert.equal(await page.locator("#" + id).evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.left >= 0 && r.right <= innerWidth && el.contains(document.elementFromPoint(r.right - 4, r.top + r.height / 2));
    }), true, id);
  }
});

test("已打点标签与导出舍入校验分开，净会话与脏草稿分开显示", async t => {
  const {page, context} = await fixture(t);
  await page.setInputFiles("#lyricsInput", {name: "round.lrc", mimeType: "text/plain",
    buffer: Buffer.from("[00:01.001]a<00:01.003>b<00:02.000>")});
  await page.waitForFunction(() => __lyricTimer.S.lyricsName === "round.lrc");
  assert.equal(await page.locator("#readyChip").innerText(), "已全部打点");
  await page.click("#exportBtn");
  await page.click('#dialog button[value="ok"]');
  await page.locator("#dialog[open] h3", {hasText: "无法导出"}).waitFor();
  await page.click('#dialog button[value="fix"]');
  await page.waitForFunction(() => JSON.parse(localStorage.getItem("lyric-timer:draft:v1"))?.lyricsName === "round.lrc");
  const blank = await context.newPage();
  await blank.goto(PAGE_URL);
  assert.match(await blank.locator("#draftTitle").innerText(), /^最近会话/);
  await page.click('[data-op="exempt"]');
  await page.waitForFunction(() => JSON.parse(localStorage.getItem("lyric-timer:draft:v1")).dirty);
  await blank.reload();
  assert.match(await blank.locator("#draftTitle").innerText(), /^未导出的草稿/);
});
