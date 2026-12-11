/* 按住 Alt 拖歌词块整句移动：实时预览、碰到相邻句停住、拖音三点同移、多选同移、一步撤销。 */
"use strict";
const {test} = require("node:test");
const {launch, openSong, story} = require("./helpers.cjs");

test("Alt 整句移动", {timeout: 120000}, async t => {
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
    const mspp = await ev(() => __lyricTimer.wave.msPerPx);
    const altDrag = async (fromMs, dx, mid) => {
      const x = await X(fromMs);
      await page.keyboard.down("Alt");
      await page.mouse.move(x, laneY); await page.mouse.down();
      await page.mouse.move(x + dx / 2, laneY, {steps: 4}); await page.mouse.move(x + dx, laneY, {steps: 4});
      if (mid) await mid();
      await page.mouse.up(); await page.keyboard.up("Alt"); await page.waitForTimeout(80);
    };
    const r0 = await rows();
    const same = a => JSON.stringify(a) === JSON.stringify(r0);

    // 普通行整句右移一点
    let during;
    await altDrag((r0[4].s + r0[5].s) / 2, 20, async () => {
      during = {
        doc: (await rows())[4].s,
        mv: await ev(() => __lyricTimer.wave.movePreview()),
        cell: await page.locator('.row[data-i="4"] .time').textContent(),
        cls: await page.locator('.row[data-i="4"] .time').getAttribute("class"),
      };
    });
    let r = await rows();
    const d1 = r[4].s - r0[4].s;
    check("Alt 拖块身：拖动中文档不变，列表实时变化", during.doc === r0[4].s && during.mv && during.cls.includes("live") && during.cell !== "00:08.25", JSON.stringify(during));
    check("Alt 拖块身：松手整句移动", Math.abs(d1 - 20 * mspp) < mspp * 2 && d1 === during.mv.delta, `delta ${d1}`);
    check("只移动这一句", r.every((x, i) => i === 4 || JSON.stringify(x) === JSON.stringify(r0[i])));
    check("选中被拖的行", await ev(() => __lyricTimer.S.sel) === 4);
    await page.keyboard.press("Control+z");
    check("一次撤销还原", same(await rows()));

    // 拖过头：停在下一句前 10 毫秒
    await altDrag((r0[4].s + r0[5].s) / 2, 300);
    r = await rows();
    check("拖过下一句时停在它前面 10 毫秒，不产生冲突", r[4].s === r0[5].s - 10 && (await ev(() => __lyricTimer.S.issues.conflicts.length)) === 0, `${r[4].s} vs 下一句 ${r0[5].s}`);
    await page.keyboard.press("Control+z");

    // 拖音行三个点一起移动
    await altDrag(18000, -10);
    r = await rows();
    const dd = r[7].s - 14500;
    check("拖音行开唱、尾字、唱完一起移动", dd < 0 && r[7].tail.startMs === 21500 + dd && r[7].tail.endMs === 22000 + dd, JSON.stringify([r[7].s, r[7].tail]));
    await page.keyboard.press("Control+z");

    // 往左撞上拖音行的唱完
    await altDrag(r0[8].s + 300, -200);
    r = await rows();
    check("往左拖碰到上一句唱完时停在它后面 10 毫秒", r[8].s === 22010 && (await ev(() => __lyricTimer.S.issues.conflicts.length)) === 0, `${r[8].s}`);
    await page.keyboard.press("Control+z");

    // 多选一起移动
    await page.click('.row[data-i="1"]');
    await page.click('.row[data-i="2"]', {modifiers: ["Shift"]});
    await ev(() => __lyricTimer.hub.pause());
    await altDrag((r0[2].s + r0[3].s) / 2, -8);
    r = await rows();
    const m1 = r[1].s - r0[1].s, m2 = r[2].s - r0[2].s;
    check("多选时选中的行一起移动", m1 < 0 && m1 === m2 && r[3].s === r0[3].s, `${m1} ${m2}`);
    await page.keyboard.press("Control+z");
    check("多选移动一次撤销还原", same(await rows()));

    // 不按 Alt 拖块身仍然只平移
    await ev(() => __lyricTimer.wave.zoomTo(5000, 15000)); await page.waitForTimeout(50);
    const st0 = await ev(() => __lyricTimer.wave.start);
    const xm = await X((r0[5].s + r0[6].s) / 2);
    await page.mouse.move(xm, laneY); await page.mouse.down(); await page.mouse.move(xm - 120, laneY, {steps: 6}); await page.mouse.up();
    check("不按 Alt 拖块身只平移视图", same(await rows()) && await ev(() => __lyricTimer.wave.start) > st0);

    await ev(() => __lyricTimer.wave.zoomTo(3000, 16000)); await page.waitForTimeout(50);
    await altDrag((r0[4].s + r0[5].s) / 2, 160, () => shot("09-move"));
    await page.keyboard.press("Control+z");

    check("无页面错误", errors.length === 0, JSON.stringify(errors));
  } finally {
    await browser.close();
    await report();
  }
});
