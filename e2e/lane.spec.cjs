/* 时间轴歌词轨：色块范围、单击试听、拖边缘实时改时间、拖块身平移、双击精修。 */
"use strict";
const {test} = require("node:test");
const {launch, openSong, story} = require("./helpers.cjs");

test("歌词轨", {timeout: 120000}, async t => {
  const {check, report} = story(t);
  const browser = await launch();
  try {
    const {page, errors, ev, rows, makeSustainRow, shot} = await openSong(browser);
    await makeSustainRow();
    await ev(() => __lyricTimer.wave.fitAll());
    await page.waitForTimeout(100);

    const box = await page.locator("#wave").boundingBox();
    const laneY = box.y + box.height - 15;
    const X = ms => ev(m => __lyricTimer.wave.x(m), ms).then(x => box.x + x);
    const blocks = () => ev(() => __lyricTimer.wave.blocks.map(b => ({i: b.index, s: b.start, to: b.to, tail: b.tail})));

    let bl = await blocks(), r = await rows();
    const b1 = bl.find(b => b.i === 1), b7 = bl.find(b => b.i === 7);
    check("普通行画到下一句开唱", b1 && b1.to === r[2].s, JSON.stringify(b1));
    check("拖音行画到唱完，含尾字位置", b7 && b7.to === 22000 && b7.tail === 21500, JSON.stringify(b7));
    check("待打点行和无时间行不画块", !bl.some(b => b.i === 9 || b.i === 0), bl.map(b => b.i).join(","));
    await shot("07-lane");

    // 单击块：选中并试听
    await page.mouse.click(await X((r[4].s + r[5].s) / 2), laneY);
    await page.waitForTimeout(100);
    check("单击歌词块选中该行并播放", await ev(() => __lyricTimer.S.sel) === 4 && await ev(() => __lyricTimer.hub.isPlaying()));
    await ev(() => __lyricTimer.hub.pause());

    // 拖左边缘（开唱）：拖动中列表实时变化，松手记一步撤销
    const s4 = r[4].s, x4 = await X(s4);
    await page.mouse.move(x4, laneY); await page.mouse.down();
    await page.mouse.move(x4 + 20, laneY, {steps: 4}); await page.mouse.move(x4 + 40, laneY, {steps: 4});
    const liveText = await page.locator('.row[data-i="4"] .time').textContent();
    const liveCls = await page.locator('.row[data-i="4"] .time').getAttribute("class");
    const dragMs = await ev(() => __lyricTimer.wave.dragPreview()?.ms);
    check("拖动中列表时间实时跟着变并高亮", liveCls.includes("live") && dragMs > s4 && liveText !== "00:08.25", `${liveText} ${liveCls} ${dragMs}`);
    const blk = (await blocks()).find(b => b.i === 4);
    check("拖动中歌词块跟着变", blk.s === dragMs, JSON.stringify(blk));
    check("拖动中文档尚未修改", (await rows())[4].s === s4);
    await page.mouse.up(); await page.waitForTimeout(80);
    r = await rows();
    check("松手后写入新时间", r[4].s === dragMs, `${s4} -> ${r[4].s}`);
    check("松手后列表恢复普通样式", !(await page.locator('.row[data-i="4"] .time').getAttribute("class")).includes("live"));
    await page.keyboard.press("Control+z");
    check("一次撤销即还原", (await rows())[4].s === s4);

    // 拖拖音行内部分界（尾字开唱）
    const xt = await X(21500);
    await page.mouse.move(xt, laneY); await page.mouse.down();
    await page.mouse.move(xt - 30, laneY, {steps: 6});
    const chip = await page.locator('.row[data-i="7"] .pt[data-point="tail"]').textContent();
    await page.mouse.up(); await page.waitForTimeout(80);
    r = await rows();
    check("拖尾段分界改尾字开唱，标签实时变化", r[7].tail.startMs < 21500 && r[7].tail.startMs > 20000 && chip.startsWith("尾") && !chip.includes("21.50"), `${chip} ${r[7].tail.startMs}`);

    // 拖块身：只平移视图，不改时间
    await ev(() => __lyricTimer.wave.zoomTo(5000, 15000));
    await page.waitForTimeout(50);
    const before = JSON.stringify(await rows()), st0 = await ev(() => __lyricTimer.wave.start);
    const rr = await rows();
    const xm = await X((rr[5].s + rr[6].s) / 2);
    await page.mouse.move(xm, laneY); await page.mouse.down();
    await page.mouse.move(xm - 150, laneY, {steps: 8}); await page.mouse.up();
    check("拖动块身只平移视图，不改时间", JSON.stringify(await rows()) === before && await ev(() => __lyricTimer.wave.start) > st0);

    // 双击块：精修开唱
    await page.mouse.dblclick(await X((rr[5].s + rr[6].s) / 2), laneY);
    await page.waitForTimeout(150);
    const rf = await ev(() => ({mode: __lyricTimer.S.mode, i: __lyricTimer.S.refine?.index, p: __lyricTimer.S.refine?.point}));
    check("双击歌词块进入该行开唱精修", rf.mode === "refine" && rf.i === 5 && rf.p === "start", JSON.stringify(rf));
    await page.keyboard.press("ArrowRight"); await page.keyboard.press("ArrowRight");
    await page.waitForTimeout(60);
    const live2 = await page.locator('.row[data-i="5"] .time').textContent();
    const want = await ev(ms => PageUtil.formatTime(ms), rr[5].s + 20);
    check("精修微调未提交时列表也实时显示", live2 === want && (await page.locator('.row[data-i="5"] .time').getAttribute("class")).includes("live"), live2 + " 期望 " + want);
    await shot("08-lane-refine");
    await page.keyboard.press("Escape");

    check("无页面错误", errors.length === 0, JSON.stringify(errors));
  } finally {
    await browser.close();
    await report();
  }
});
