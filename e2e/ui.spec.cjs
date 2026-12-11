/* 界面：空状态与草稿卡、顶栏文件和进度、列表筛选、模式与倍速切换、精修卡、待打点占位。 */
"use strict";
const {test} = require("node:test");
const {launch, openSong, story, PAGE_URL} = require("./helpers.cjs");

test("界面", {timeout: 120000}, async t => {
  const {check, report} = story(t);
  const browser = await launch();
  try {
    // 空状态
    const blank = await (await browser.newContext({viewport: {width: 1280, height: 800}})).newPage();
    await blank.goto(PAGE_URL);
    const empty = await blank.evaluate(() => ({
      hint: !document.getElementById("emptyHint").hidden, noFiles: !document.getElementById("noFiles").hidden,
      progress: document.getElementById("progress").hidden, wave: !document.getElementById("waveEmpty").hidden,
      draft: document.getElementById("draftCard").hidden, exportOff: document.getElementById("exportBtn").disabled,
    }));
    check("没载入文件时显示拖放区，进度和导出不可用", Object.values(empty).every(Boolean), JSON.stringify(empty));
    await blank.close();

    const {page, context, errors, ev, rows, shot} = await openSong(browser);
    const id = sel => page.locator(sel);

    // 顶栏
    const top = await ev(() => ({
      audio: document.getElementById("audioName").textContent, meta: document.getElementById("audioMeta").textContent,
      lyrics: document.getElementById("lyricsName").textContent, lmeta: document.getElementById("lyricsMeta").textContent,
      done: document.getElementById("doneText").textContent, pend: __lyricTimer.S.issues.pending.length,
      total: __lyricTimer.rows().filter(r => !r.exempt).length,
    }));
    check("顶栏显示音频名、时长和文件大小", top.audio === "song.wav" && top.meta === "00:30 · 1.3 MB", JSON.stringify(top));
    check("顶栏显示歌词名和行数", top.lyrics === "song.lrc" && top.lmeta === "11 行", JSON.stringify(top));
    check("已校数等于不需跳过的行减去待打点", top.done.replace(/\s/g, "") === `${top.total - top.pend}/${top.total}`, top.done);

    // 筛选
    await page.click('#filterSeg [data-filter="pending"]');
    const shown = await ev(() => [...document.querySelectorAll("#list .row")].map(e => Number(e.dataset.i) + 1));
    const pend = await ev(() => __lyricTimer.S.issues.pending);
    check("筛选待打点只显示待打点行", JSON.stringify(shown) === JSON.stringify(pend), `${shown} vs ${pend}`);
    check("筛选后选中第一处待打点", await ev(() => __lyricTimer.S.sel) === pend[0] - 1);
    await page.keyboard.press("ArrowDown");
    check("筛选时 ↓ 跳到下一处待打点", await ev(() => __lyricTimer.S.sel) === pend[1] - 1);
    await ev(() => __lyricTimer.hub.pause());
    await page.click('#filterSeg [data-filter="all"]');
    check("回到全部", await ev(() => document.querySelectorAll("#list .row").length) === 11);
    await page.click('#filterSeg [data-filter="conflict"]');
    check("没有冲突时不能筛冲突", await ev(() => __lyricTimer.S.filter) === "all");

    // 模式切换按钮
    await page.click('.row[data-i="2"]'); await ev(() => __lyricTimer.hub.pause());
    await page.click('#modeSeg [data-mode="tap"]');
    check("点「打点」进入打点并亮起", await ev(() => __lyricTimer.S.mode) === "tap" && await id('#modeSeg [data-mode="tap"]').getAttribute("class") === "on");
    check("打点时显示提示条", await id("#modebar").isVisible() && (await id("#modebar").textContent()).includes("第 3 行"));
    await page.click('#modeSeg [data-mode="sustain"]');
    const steps = await ev(() => [...document.querySelectorAll("#modebar .step")].map(s => s.className));
    check("点「拖音打点」切换，提示条显示三步且第一步当前", await ev(() => __lyricTimer.S.mode) === "sustain" && steps.length === 3 && steps[0].includes("now"), JSON.stringify(steps));
    await page.click('#modeSeg [data-mode="browse"]');
    check("点「浏览」退出", await ev(() => __lyricTimer.S.mode) === "browse" && await id("#modebar").isHidden());
    await ev(() => __lyricTimer.hub.pause());

    // 倍速
    await page.click('#rateSeg [data-rate="0.5"]');
    check("倍速按钮", await ev(() => __lyricTimer.hub.rate) === 0.5 && await id('#rateSeg [data-rate="0.5"]').getAttribute("class") === "on");
    await page.click('#rateSeg [data-rate="1"]');

    // 精修卡
    const s2 = (await rows())[2].s;
    await page.click('.row[data-i="2"]'); await ev(() => __lyricTimer.hub.pause());
    await page.click('#modeSeg [data-mode="refine"]');
    check("点「精修」精修选中行，显示精修卡", await ev(() => __lyricTimer.S.mode) === "refine" && await id("#refineCard").isVisible()
      && await id("#refTime").textContent() === await ev(ms => PageUtil.formatTime(ms, 3), s2));
    check("没有拖音的行，尾字和唱完按钮不可用", await id('#refWhich [data-point="tail"]').isDisabled() && await id('#refWhich [data-point="end"]').isDisabled());
    await page.click('#refNudge [data-nudge="10"]'); await page.click('#refNudge [data-nudge="10"]');
    await page.waitForTimeout(60);
    check("微调按钮实时显示位移", await id("#refDelta").textContent() === "+20 毫秒" && await id("#refOrig").textContent() === "原 " + await ev(ms => PageUtil.formatTime(ms), s2));
    await page.waitForTimeout(450);
    check("停手后提交", (await rows())[2].s === s2 + 20);
    await shot("11-ui-refine");
    await page.keyboard.press("Escape");
    check("退出精修后精修卡隐藏", await id("#refineCard").isHidden());
    await page.keyboard.press("Control+z");

    // 待打点占位
    const runs = await ev(() => __lyricTimer.S.runs);
    const r10 = runs.find(r => r.first === 9);
    check("待打点行在歌词轨上有占位", !!r10 && r10.label === "10 待打点" && r10.to === 26000, JSON.stringify(runs));
    const box = await id("#wave").boundingBox();
    await ev(() => __lyricTimer.wave.fitAll());
    const x = await ev(ms => __lyricTimer.wave.x(ms), (r10.from + r10.to) / 2);
    await page.mouse.click(box.x + x, box.y + box.height - 15);
    await page.waitForTimeout(60);
    check("单击占位选中那一行", await ev(() => __lyricTimer.S.sel) === 9);
    await ev(() => __lyricTimer.hub.pause());

    // 播放按钮图标
    await ev(() => __lyricTimer.hub.play(0)); await page.waitForTimeout(80);
    const icon = await id("#playBtn").innerHTML();
    await ev(() => __lyricTimer.hub.pause()); await page.waitForTimeout(80);
    check("播放时按钮显示暂停图标", icon.includes("rect") && !(await id("#playBtn").innerHTML()).includes("rect"));

    // 草稿卡：改动后开一个新页面，不载入文件
    await page.click('.row[data-i="3"]'); await page.click('#rowTools [data-op="exempt"]');
    await page.waitForTimeout(600);
    const p2 = await context.newPage();
    await p2.goto(PAGE_URL);
    const card = await p2.evaluate(() => ({show: !document.getElementById("draftCard").hidden, name: document.getElementById("draftName").textContent, info: document.getElementById("draftInfo").textContent}));
    check("有未导出的草稿时空状态显示草稿卡", card.show && card.name === "song.wav" && /已校 \d+ \/ \d+ · 刚刚/.test(card.info), JSON.stringify(card));
    await p2.close();

    check("无页面错误", errors.length === 0, JSON.stringify(errors));
  } finally {
    await browser.close();
    await report();
  }
});
