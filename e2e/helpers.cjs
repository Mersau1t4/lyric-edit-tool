/*
 * 端到端测试的公共部分：生成测试素材、启动浏览器、打开页面、汇总检查项。
 * 素材每次运行时生成到系统临时目录，不放进仓库。
 */
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const assert = require("node:assert/strict");

const ROOT = path.resolve(__dirname, "..");
const PAGE_URL = pathToFileURL(path.join(ROOT, "index.html")).href;
const OUT = path.join(__dirname, "output"); // 截图，已在 .gitignore 中忽略

/** 起音时刻（毫秒）。14.5 秒处是拖音，持续到 21.5 秒。 */
const ONSETS = [2000, 4000, 6000, 8000, 10000, 12000, 22000, 24000, 26000];
const SUSTAIN = [14500, 21500];

const LRC = `[ti:测试歌曲]
[ar:测试]
作词：某某
[00:02.20]第一句歌词
[00:04.30]第二句歌词
[00:06.10]第三句 带停顿 的歌词
[00:08.25]Hello world again
[00:10.00]第五句
[00:12.40]第六句
[00:14.40]我是一个
[00:22.10]第八句
第九句
[00:26.00]第十句
`;

/** 30 秒单声道 16 位 WAV：每个起音是一段衰减的正弦波，拖音段是持续的正弦波。 */
function makeWav() {
  const sr = 22050, n = sr * 30;
  const pcm = new Int16Array(n);
  const put = (i, v) => { pcm[i] = Math.max(-32767, Math.min(32767, Math.round(pcm[i] + v * 32767))); };
  for (const t of ONSETS) {
    const s0 = Math.round(t / 1000 * sr);
    for (let k = 0; k < sr * 1.5 && s0 + k < n; k++) put(s0 + k, 0.48 * Math.exp(-k / (sr * 0.4)) * Math.sin(2 * Math.PI * 660 * k / sr));
  }
  const a = Math.round(SUSTAIN[0] / 1000 * sr), b = Math.round(SUSTAIN[1] / 1000 * sr), edge = sr * 0.005;
  for (let s = a; s < b; s++) {
    const env = Math.min(1, (s - a) / edge, (b - s) / edge);
    put(s, 0.44 * env * Math.sin(2 * Math.PI * 330 * (s - a) / sr));
  }
  const buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write("WAVE", 8);
  buf.write("fmt ", 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24); buf.writeUInt32LE(sr * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write("data", 36); buf.writeUInt32LE(n * 2, 40);
  Buffer.from(pcm.buffer).copy(buf, 44);
  return buf;
}

let fixtures = null;
function getFixtures() {
  if (fixtures) return fixtures;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lyric-timer-e2e-"));
  fixtures = {dir, wav: path.join(dir, "song.wav"), lrc: path.join(dir, "song.lrc")};
  fs.writeFileSync(fixtures.wav, makeWav());
  fs.writeFileSync(fixtures.lrc, LRC);
  return fixtures;
}

/**
 * 启动无界面浏览器。依次尝试：环境变量 E2E_CHANNEL 指定的浏览器、Playwright 自带的 Chromium、
 * 本机的 Edge、本机的 Chrome。Windows 上一般装有 Edge，可以不下载 Playwright 的浏览器。
 */
async function launch() {
  let chromium;
  try { ({chromium} = require("playwright")); } catch {
    throw new Error("没有找到 Playwright。在仓库根目录运行 npm install。");
  }
  const args = ["--autoplay-policy=no-user-gesture-required"];
  // Linux 在 POSIX 语言环境下，Chromium 会把中文下载文件名换成 download，这里补上 UTF-8。
  const env = {...process.env};
  if (process.platform === "linux" && !/utf-?8/i.test(env.LC_ALL || env.LANG || "")) env.LANG = env.LC_ALL = "C.UTF-8";
  const tries = process.env.E2E_CHANNEL ? [{channel: process.env.E2E_CHANNEL}] : [{}, {channel: "msedge"}, {channel: "chrome"}];
  const errors = [];
  for (const opt of tries) {
    try { return await chromium.launch({...opt, args, env}); } catch (e) { errors.push(`${opt.channel || "chromium"}: ${e.message.split("\n")[0]}`); }
  }
  throw new Error("无法启动浏览器。运行 npx playwright install chromium，或安装 Edge / Chrome。\n" + errors.join("\n"));
}

/** 打开页面并载入测试音频和歌词。返回页面和常用的小函数。 */
async function openSong(browser) {
  const fx = getFixtures();
  const context = await browser.newContext({viewport: {width: 1280, height: 800}, acceptDownloads: true});
  const page = await context.newPage();
  const errors = [];
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", e => errors.push("PAGEERROR " + e.message));
  await page.goto(PAGE_URL);
  await page.setInputFiles("#audioInput", fx.wav);
  await page.waitForFunction(() => __lyricTimer.hub.main);
  await page.setInputFiles("#lyricsInput", fx.lrc);
  await page.waitForTimeout(200);
  const ev = (f, a) => page.evaluate(f, a);
  const rows = () => ev(() => __lyricTimer.rows().map(r => ({t: r.text, s: r.startMs, tail: r.tail && {...r.tail}, ex: r.exempt})));
  /** 第 8 行做成拖音行：14.5 开唱，21.5 尾字开唱，22.0 唱完。 */
  const makeSustainRow = () => ev(() => __lyricTimer.act(s => s.edit(d => {
    const r = d.document.rows[7]; r.startMs = 14500; r.tail = {index: 3, startMs: 21500, endMs: 22000};
  })));
  const shot = name => { fs.mkdirSync(OUT, {recursive: true}); return page.screenshot({path: path.join(OUT, name + ".png")}); };
  return {fx, context, page, errors, ev, rows, makeSustainRow, shot};
}

/**
 * 一个测试文件就是一段连续操作。操作中途用 check 记录检查项，失败也继续往下走；
 * 结束后每个检查项报告为一个子测试，一次就能看到全部结果。
 */
function story(t) {
  const checks = [];
  const check = (name, ok, extra = "") => checks.push({name, ok: !!ok, extra: String(extra)});
  const report = async () => {
    for (const c of checks) await t.test(c.name, () => assert.ok(c.ok, c.extra || "检查未通过"));
  };
  return {check, report};
}

module.exports = {ROOT, PAGE_URL, ONSETS, SUSTAIN, getFixtures, launch, openSong, story};
