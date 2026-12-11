/*
 * 主流程：载入、无需打点、打点、拖音、精修、批量调整、冲突、拆句、导出、草稿恢复。
 * 打点部分要真实播放音频，整段约 40 秒。
 */
"use strict";
const fs = require("node:fs");
const {test} = require("node:test");
const {launch, openSong, story} = require("./helpers.cjs");

test("主流程", {timeout: 180000}, async t => {
  const {check, report} = story(t);
  const browser = await launch();
  try {
    const {fx, page, errors, ev, rows, shot} = await openSong(browser);
    const waitPos = ms => page.waitForFunction(m => __lyricTimer.hub.position() >= m, ms, {timeout: 20000, polling: 5});
    const clickBtn = async label => { await page.locator("#dialog .actions").getByRole("button", {name: label, exact: true}).click(); await page.waitForTimeout(80); };

    // 载入
    const st = await ev(() => ({n: __lyricTimer.rows().length, ctx: __lyricTimer.hub.ctx.state, dur: __lyricTimer.hub.duration}));
    check("载入音频和歌词", st.n === 11 && Math.abs(st.dur - 30000) < 5, JSON.stringify(st));
    await shot("01-loaded");

    // A. 无需打点
    await page.click('.row[data-i="0"]');
    await page.click('#rowTools [data-op="exempt"]');
    check("A 作词行标为无需打点后不计待打点", JSON.stringify(await ev(() => __lyricTimer.S.issues.pending)) === "[10]");

    // B. 打点模式
    await page.click('.row[data-i="1"]');
    await page.keyboard.press("t");
    check("B 打点模式从起始句前 3 秒开播", await ev(() => __lyricTimer.S.mode) === "tap" && Math.abs(await ev(() => __lyricTimer.hub.position())) < 300);
    for (const ms of [2000, 4000, 6000]) { await waitPos(ms); await page.keyboard.press("Space"); }
    let r = await rows();
    check("B 三次打点写入当时位置（±40 毫秒）", [1, 2, 3].every((i, k) => Math.abs(r[i].s - [2000, 4000, 6000][k]) <= 40), r.slice(1, 4).map(x => x.s).join(","));
    await shot("02-tap");
    await page.keyboard.press("Backspace");
    r = await rows();
    check("B Backspace 撤销上一次打点，选中行退回", r[3].s === 6100 && await ev(() => __lyricTimer.S.sel) === 3);
    await page.keyboard.press("Escape");

    // C. 拖音模式
    await page.click('.row[data-i="7"]');
    await page.keyboard.press("y");
    for (const ms of [14500, 21500, 22000]) { await waitPos(ms); await page.keyboard.press("Space"); }
    r = await rows();
    const tl = r[7].tail;
    check("C 拖音模式三下：开唱、尾字开唱、唱完", Math.abs(r[7].s - 14500) <= 40 && tl && Math.abs(tl.startMs - 21500) <= 40 && Math.abs(tl.endMs - 22000) <= 40 && tl.index === 3, JSON.stringify([r[7].s, tl]));
    check("C 打完三下后跳到下一句开唱", JSON.stringify(await ev(() => __lyricTimer.S.snap.cursor)) === '{"index":8,"point":"start"}');
    await waitPos(22150); await page.keyboard.press("Space");
    await page.keyboard.press("ArrowRight");
    r = await rows();
    check("C → 跳过尾部后只记开唱", Math.abs(r[8].s - 22150) <= 40 && r[8].tail === null, JSON.stringify(r[8]));
    await shot("03-sustain");
    await page.keyboard.press("Escape");
    await ev(() => __lyricTimer.hub.pause());

    // D. 精修
    const before = (await rows())[2].s;
    await page.dblclick('.row[data-i="2"] .text');
    check("D 双击进入精修并循环", await ev(() => __lyricTimer.S.mode) === "refine" && await ev(() => !!__lyricTimer.hub.loop));
    for (let k = 0; k < 3; k++) await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Shift+ArrowLeft");
    await page.waitForTimeout(500);
    const loop = await ev(() => __lyricTimer.hub.loop);
    check("D 微调 +30−50，停手后提交并从新标记前 1 秒重播", (await rows())[2].s === before - 20 && loop && loop.start === before - 20 - 1000 && loop.click === before - 20, JSON.stringify(loop));
    await shot("04-refine");
    await page.keyboard.press("Control+z");
    check("D 连续微调一次撤销恢复", (await rows())[2].s === before);
    await page.keyboard.press("Control+y");
    await page.keyboard.press("Escape");

    // E. 批量调整
    await page.click('.row[data-i="8"]'); await ev(() => __lyricTimer.hub.pause());
    await page.selectOption("#shiftRange", "toEnd");
    await page.fill("#shiftInput", "−200");
    await page.click("#shiftBtn"); await clickBtn("移动");
    await page.waitForTimeout(100);
    const refused = await ev(() => document.getElementById("dialog").open && document.querySelector("#dialog h3").textContent);
    check("E 会造成冲突的平移被拒绝并说明", refused === "没有移动", String(refused));
    if (refused) await clickBtn("确定");
    const b8 = (await rows()).map(x => x.s);
    await page.fill("#shiftInput", "+100");
    await page.click("#shiftBtn"); await clickBtn("移动");
    const a8 = (await rows()).map(x => x.s);
    check("E 从本句到结尾 +100，前面不变", a8[8] === b8[8] + 100 && a8[10] === b8[10] + 100 && a8[9] === null && a8[7] === b8[7]);
    await page.keyboard.press("Control+z");
    check("E 一次撤销恢复", JSON.stringify((await rows()).map(x => x.s)) === JSON.stringify(b8));

    // F. 冲突
    await page.click('.row[data-i="10"]'); await ev(() => __lyricTimer.hub.pause());
    await page.keyboard.press("F2");
    await page.fill(".row-edit .t", "00:20.00");
    await page.keyboard.press("Enter");
    check("F 冲突按钮显示个数", await ev(() => !document.getElementById("conflictBtn").hidden && document.querySelector("#conflictBtn b").textContent) === "1");
    await page.click('.row[data-i="0"]');
    await page.click("#conflictBtn");
    check("F 冲突按钮跳到冲突行", await ev(() => __lyricTimer.S.sel) === 10);
    await page.click("#exportBtn");
    const t1 = await ev(() => document.querySelector("#dialog h3").textContent);
    const btns = await ev(() => [...document.querySelectorAll("#dialog .actions button")].map(b => b.textContent));
    check("F 有冲突时导出只给「去修改」", t1.includes("冲突") && JSON.stringify(btns) === '["去修改"]', t1 + " " + btns);
    await shot("05-conflict");
    await clickBtn("去修改");
    await page.keyboard.press("Control+z");
    check("F 改正后冲突按钮消失", await ev(() => document.getElementById("conflictBtn").hidden));

    // H. 拆句
    await page.click('.row[data-i="3"]'); await ev(() => __lyricTimer.hub.pause());
    await page.keyboard.press("F2");
    await page.locator(".row-edit .x").evaluate(el => el.setSelectionRange(4, 4));
    await page.keyboard.press("Shift+Enter");
    r = await rows();
    check("H Shift+Enter 在光标处拆句，第二行待打点", r[3].t === "第三句" && r[4].t === "带停顿 的歌词" && r[4].s === null && r.length === 12, `${r[3].t}|${r[4].t}`);
    await page.keyboard.press("Control+z");
    check("H 撤销拆句", (await rows()).length === 11);

    // G. 导出（有待打点，选 B）
    await page.click("#exportBtn");
    const btns2 = await ev(() => [...document.querySelectorAll("#dialog .actions button")].map(b => b.textContent));
    check("G 有待打点时给 A / B", JSON.stringify(btns2) === '["A 返回补打","B 估算后导出"]', btns2);
    await shot("06-export");
    const dl = page.waitForEvent("download");
    await clickBtn("B 估算后导出");
    const d = await dl;
    const text = fs.readFileSync(await d.path(), "utf8");
    check("G 导出文件名", d.suggestedFilename() === "song.校时.lrc", d.suggestedFilename());
    check("G 导出文件含拖音行增强写法", /\[00:14\.\d\d\]我是一<00:21\.\d\d>个<00:22\.\d\d>/.test(text), text);
    check("G 无需打点行用 00:00.00，估算行在前后句之间", text.includes("[00:00.00]作词：某某") && /\[00:2[2-5]\.\d\d\]第九句/.test(text), text);
    check("G 估算只写进导出文件", (await rows())[9].s === null);

    // I. 刷新后恢复草稿
    await page.waitForTimeout(600);
    const snapBefore = JSON.stringify(await rows());
    await page.reload();
    await page.setInputFiles("#audioInput", fx.wav);
    await page.waitForFunction(() => document.getElementById("dialog").open, null, {timeout: 10000});
    const t2 = await ev(() => document.querySelector("#dialog h3").textContent);
    await clickBtn("恢复");
    await page.waitForTimeout(200);
    check("I 刷新后载入同一音频提示恢复，内容一致", t2.includes("恢复") && JSON.stringify(await rows()) === snapBefore);

    check("无页面错误", errors.length === 0, JSON.stringify(errors));
  } finally {
    await browser.close();
    await report();
  }
});
