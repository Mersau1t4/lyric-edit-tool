const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
require("../src/lrc.js");
require("../src/editor.js");
const {LyricLrc: lrc, LyricEditor: editor} = globalThis;
const parse = text => lrc.parse(text).document;
const draft = (text, options) => editor.create(parse(text), options);

test("classic scripts load in a browser-style global scope", () => {
  const context = vm.createContext({structuredClone});
  for (const name of ["lrc", "editor"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "../src", name + ".js"), "utf8"), context);
  }
  const session = context.LyricEditor.create(context.LyricLrc.parse("歌词").document);
  session.begin();
  session.tap(1200);
  assert.equal(session.exportLrc().text, "[00:01.20]歌词");
});

test("offset, metadata, BOM, repeated stamps, and millisecond rounding", () => {
  const doc = parse("\uFEFF[ar:作者]\r\n[00:01.235][00:05.00]同一句\r\n[offset:+100]");
  assert.deepEqual(doc.rows.map(r => r.startMs), [1135, 4900]);
  assert.equal(lrc.write(doc).text, "[ar:作者]\n[00:01.14]同一句\n[00:04.90]同一句");
});

test("three taps, skip remaining tail, enhanced round trip, plain export", () => {
  const session = draft("我是一个\n下一句");
  session.begin(0, "sustain");
  for (const t of [40000, 48000, 50000, 51000]) session.tap(t);
  session.skip(true);
  const saved = session.exportLrc().text;
  assert.equal(saved, "[00:40.00]我是一<00:48.00>个<00:50.00>\n[00:51.00]下一句");
  assert.deepEqual(parse(saved), session.snapshot().document);
  assert.equal(session.exportLrc({plain: true}).text, "[00:40.00]我是一个\n[00:51.00]下一句");
  assert.equal(session.tap(60000), false);
});

test("skip and undo restore a partial three-tap cursor", () => {
  const session = draft("a\nb");
  session.begin(0, "sustain");
  session.tap(1000);
  session.skip();
  assert.deepEqual(session.inspect().pending, [1, 2]);
  session.undo();
  assert.deepEqual(session.snapshot().cursor, {index: 0, point: "tail"});
  session.tap(1500);
  session.undo();
  session.redo();
  assert.deepEqual(session.snapshot().cursor, {index: 0, point: "end"});
});

test("compensation uses playback rate, and repeat windows stop at boundaries", () => {
  assert.equal(editor.compensatedTime(3500, 120, 0.5), 3440);
  assert.deepEqual(editor.loopRange(200, 10000), [0, 2200]);
  assert.deepEqual(editor.loopRange(9250, 10000), [8250, 10000]);
});

test("bulk shift is atomic and undo moves all three markers back", () => {
  const session = draft("[00:01.00]a\n[00:02.00]x<00:03.00>y<00:04.00>", {durationMs: 4500});
  const initial = session.exportLrc().text;
  assert.ok(session.shift([1], 501).conflicts.length);
  assert.equal(session.exportLrc().text, initial);
  assert.deepEqual(session.shift([1, 1], -200).conflicts, []);
  assert.equal(session.exportLrc().text, "[00:01.00]a\n[00:01.80]x<00:02.80>y<00:03.80>");
  session.undo();
  assert.equal(session.exportLrc().text, initial);
});

test("exempt rows inherit timestamps, skip punching, and keep estimates in export only", () => {
  const session = draft("作者\n[00:01.00]a\n段落\nb\n[00:03.00]c");
  session.edit(s => { for (const i of [0, 2]) s.document.rows[i].exempt = true; });
  session.begin(0);
  assert.equal(session.snapshot().cursor.index, 1);
  assert.deepEqual(session.inspect().pending, [4]);
  assert.equal(session.exportLrc().text, null);
  assert.equal(session.exportLrc({estimate: true}).text, "[00:00.00]作者\n[00:01.00]a\n[00:01.00]段落\n[00:02.00]b\n[00:03.00]c");
  assert.equal(session.snapshot().document.rows[3].startMs, null);
});

test("partial tails preserve known times, additional inline times generate a warning", () => {
  const {document, warnings} = lrc.parse("[00:01.00]a<00:02.00>b<00:03.00>c<00:04.00>\n[00:05.00]x<00:06.00>y");
  assert.deepEqual(warnings, [{line: 1, code: "extra-inline-times"}]);
  const out = lrc.write(document, {estimate: true});
  assert.deepEqual(out.pending, [2]);
  assert.equal(out.text, "[00:01.00]ab<00:03.00>c<00:04.00>\n[00:05.00]x<00:06.00>y");
});

test("ordering and serialized timestamp collisions block export", () => {
  const doc = parse("[00:01.00]a<00:03.00>b<00:04.00>\n[00:02.00]c");
  assert.deepEqual(lrc.write(doc).conflicts, [{line: 2, code: "overlap"}]);
  assert.equal(lrc.write(parse("[00:01.001]x<00:01.003>y<00:02.00>")).text, null);
});

test("tail length survives text edits, English tail starts at the final word", () => {
  const session = draft("[00:01.00]a<00:02.00>尾<00:03.00>");
  session.setText(0, "新的歌词");
  assert.equal(session.exportLrc().text, "[00:01.00]新的歌<00:02.00>词<00:03.00>");
  assert.equal(editor.defaultTailIndex("I love you!"), 7);
});
