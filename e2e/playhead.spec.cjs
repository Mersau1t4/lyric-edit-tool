/* 拖动时间轴上的播放线：拖动中只预览、松手跳转、顶部把手、拖到边缘自动滚动、和标记重合时的取舍、精修中拖动。 */
"use strict";
const {test} = require("node:test");
const {launch, openSong, story} = require("./helpers.cjs");

test("拖动播放线", {timeout: 120000}, async t => {
  const {check, report} = story(t);
  const browser = await launch();
  try {
    const {page, errors, ev, rows, shot} = await openSong(browser);
    check("批量调整面板已移除", await ev(() => !document.getElementById("shiftBtn") && ![...document.querySelectorAll(".panel h2")].some(h => h.textContent.includes("批量"))));

    const box = await page.locator("#wave").boundingBox();
    const waveY = box.y + 60, rulerY = box.y + 8;
    const X = ms => ev(m => __lyricTimer.wave.x(m), ms).then(x => box.x + x);
    const pos = () => ev(() => __lyricTimer.hub.position());
    const view = () => ev(() => [__lyricTimer.wave.start, __lyricTimer.wave.end]);

    // 暂停时在波形区拖播放线
    await ev(() => { __lyricTimer.hub.seek(5000); __lyricTimer.wave.zoomTo(0, 10000); });
    await page.waitForTimeout(50);
    let x = await X(5000);
    await page.mouse.move(x, waveY); await page.mouse.down();
    await page.mouse.move(x + 60, waveY, {steps: 4}); await page.mouse.move(await X(8000), waveY, {steps: 4});
    const mid = await ev(() => ({pv: __lyricTimer.wave.headPreview(), pos: __lyricTimer.hub.position(), clock: document.getElementById("posText").textContent}));
    check("拖动中预览位置，时钟跟着变，音频位置不变", Math.abs(mid.pv - 8000) < 30 && Math.abs(mid.pos - 5000) < 5 && (mid.clock.startsWith("00:07.9") || mid.clock.startsWith("00:08.0")), JSON.stringify(mid));
    await shot("10-playhead");
    await page.mouse.up(); await page.waitForTimeout(50);
    check("松手后跳到拖到的位置", Math.abs(await pos() - mid.pv) < 30, String(await pos()));
    check("拖播放线不改歌词时间", JSON.stringify((await rows()).map(r => r.s)) === "[null,2200,4300,6100,8250,10000,12400,14400,22100,null,26000]");

    // 播放中拖顶部把手
    await ev(() => __lyricTimer.hub.play(2000));
    await page.waitForTimeout(100);
    x = await X(await pos());
    await page.mouse.move(x, rulerY); await page.mouse.down();
    await page.mouse.move(await X(9000), rulerY, {steps: 6});
    const during = await pos();
    await page.mouse.up(); await page.waitForTimeout(80);
    const after = await pos();
    check("播放中拖把手：拖动中音频照常走，松手后跳过去继续播放", during < 4000 && Math.abs(after - 9050) < 200 && await ev(() => __lyricTimer.hub.isPlaying()), `${during} → ${after}`);
    await ev(() => __lyricTimer.hub.pause());

    // 拖到右边缘停住：视图自动滚动
    await ev(() => { __lyricTimer.hub.seek(5000); __lyricTimer.wave.zoomTo(0, 10000); });
    await page.waitForTimeout(50);
    x = await X(5000);
    await page.mouse.move(x, waveY); await page.mouse.down();
    await page.mouse.move(box.x + box.width - 4, waveY, {steps: 8});
    await page.waitForTimeout(600);
    const v = await view();
    // 自动滚动会持续到真正松手。从 pointerup 捕获阶段取最后一帧，避免跨进程读数期间又滚一帧。
    await ev(() => {
      window.addEventListener("pointerup", () => {
        window.releasePreview = __lyricTimer.wave.headPreview();
      }, {capture: true, once: true});
    });
    await page.mouse.up(); await page.waitForTimeout(50);
    const pv = await ev(() => window.releasePreview);
    check("拖到边缘不动时视图持续滚动", v[0] > 1000 && pv > 10000, `${JSON.stringify(v)} ${pv}`);
    check("滚动后松手跳到预览位置", Math.abs(await pos() - pv) < 30);

    // 播放线和标记重合：波形区拖标记，把手拖播放线
    await ev(() => { __lyricTimer.hub.seek(4300); __lyricTimer.wave.zoomTo(0, 10000); });
    await page.waitForTimeout(50);
    x = await X(4300);
    await page.mouse.move(x, waveY); await page.mouse.down(); await page.mouse.move(x + 25, waveY, {steps: 4}); await page.mouse.up();
    await page.waitForTimeout(50);
    let r = await rows();
    check("重合时按住波形区拖的是标记", r[2].s > 4300 && Math.abs(await pos() - 4300) < 5, `${r[2].s} ${await pos()}`);
    await page.keyboard.press("Control+z");
    await page.mouse.move(x, rulerY); await page.mouse.down(); await page.mouse.move(x + 25, rulerY, {steps: 4}); await page.mouse.up();
    await page.waitForTimeout(50);
    r = await rows();
    check("重合时按住把手拖的是播放线", r[2].s === 4300 && await pos() > 4300, `${r[2].s} ${await pos()}`);

    // 单击空白处定位仍然可用
    await page.mouse.click(await X(7000), waveY);
    await page.waitForTimeout(50);
    check("单击空白处仍然定位", Math.abs(await pos() - 7000) < 30, String(await pos()));

    // 精修中拖播放线：退出精修
    await page.dblclick('.row[data-i="5"] .text');
    check("进入精修", await ev(() => __lyricTimer.S.mode) === "refine");
    await ev(() => __lyricTimer.hub.loop && null);
    const p0 = await pos();
    x = await X(p0);
    await page.mouse.move(x, rulerY); await page.mouse.down(); await page.mouse.move(x - 80, rulerY, {steps: 4});
    const pvR = await ev(() => __lyricTimer.wave.headPreview());
    await page.mouse.up(); await page.waitForTimeout(80);
    check("精修中拖播放线会退出精修并跳转", await ev(() => __lyricTimer.S.mode) === "browse" && !(await ev(() => __lyricTimer.hub.loop)) && Math.abs(await pos() - pvR) < 150, `${pvR} ${await pos()}`);

    check("无页面错误", errors.length === 0, JSON.stringify(errors));
  } finally {
    await browser.close();
    await report();
  }
});
