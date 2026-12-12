/*
 * 页面主逻辑。编辑与导出全部通过 src/editor.js 的会话接口完成；
 * 页面只负责选中、模式、快捷键、播放调度、波形和预览。
 */
(() => {
  "use strict";
  const U = PageUtil;
  const $ = id => document.getElementById(id);
  const hub = new AudioHub();
  const PREROLL_LISTEN = 1000;  // 单击试听：从开唱前 1 秒
  const PREROLL_TAP = 3000;     // 连续打点：从起始句前 3 秒
  const NUDGE_IDLE = 300;       // 精修：停手 0.3 秒后提交并重播
  const DRAFT_KEY = "lyric-timer:draft:v1";
  const SETTINGS_KEY = "lyric-timer:settings:v1";
  const POINT_NAME = {start: "开唱", tail: "尾字开唱", end: "唱完"};

  const S = {
    session: null,
    snap: null,          // session.snapshot()
    issues: {pending: [], conflicts: []},
    conflictLines: new Map(), // 行号 → [code]
    markers: [],
    lyricsName: "",
    sel: -1,
    multi: new Set(),
    mode: "browse",      // browse | tap | sustain | refine
    tapRange: null,      // 本轮固定范围，暂停时保留
    refine: null,        // {index, point, temp, timer}
    editing: -1,
    justInserted: -1,
    dirty: false,
    playingRow: -1,
    filter: "all",       // 列表筛选：all | pending | conflict
    runs: [],            // 待打点占位（时间轴歌词轨用）
    settings: {comp: 0, preview: "fade", fadeMs: 200, clickOn: true, tapLoop: true},
  };

  // ---------- 设置 ----------
  try { Object.assign(S.settings, JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}")); } catch { /* 忽略损坏的设置 */ }
  const saveSettings = () => { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(S.settings)); } catch { /* 存储不可用 */ } };

  // ---------- 提示 ----------
  let msgTimer = 0;
  function say(text, err = false) {
    const m = $("message"), box = m.parentElement;
    m.textContent = text;
    box.classList.toggle("err", err);
    clearTimeout(msgTimer);
    msgTimer = setTimeout(() => box.classList.remove("err"), 6000);
  }

  // ---------- 对话框 ----------
  function ask({title, html = "", buttons = [{label: "确定", value: "ok", kind: "primary"}], onOpen}) {
    const dlg = $("dialog"), form = $("dialogForm");
    form.innerHTML = `<h3></h3><div class="body"></div><div class="actions"></div>`;
    form.querySelector("h3").textContent = title;
    const body = form.querySelector(".body");
    if (typeof html === "string") body.innerHTML = html; else body.append(html);
    const actions = form.querySelector(".actions");
    for (const b of buttons) {
      const el = document.createElement("button");
      el.value = b.value; el.textContent = b.label;
      if (b.kind) el.className = b.kind;
      actions.append(el);
    }
    return new Promise(resolve => {
      dlg.returnValue = "";
      dlg.addEventListener("close", () => resolve(dlg.returnValue || null), {once: true});
      dlg.showModal();
      const primary = actions.querySelector(".primary") || actions.lastElementChild;
      primary?.focus();
      onOpen?.(dlg, body);
    });
  }
  const esc = s => String(s).replace(/[&<>"]/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"}[c]));

  // ---------- 会话与状态 ----------
  const rows = () => (S.snap ? S.snap.document.rows : []);

  function newSession(document) {
    if (S.mode !== "browse") exitMode();
    S.editing = -1;
    S.justInserted = -1;
    S.session = LyricEditor.create(document, {durationMs: hub.duration || Infinity});
    S.sel = 0;
    S.multi.clear();
    S.filter = "all";
    refresh();
    render();
  }

  function refresh() {
    if (!S.session) { S.snap = null; S.issues = {pending: [], conflicts: []}; S.conflictLines.clear(); S.markers = []; return; }
    S.snap = S.session.snapshot();
    S.issues = S.session.inspect();
    S.conflictLines = new Map();
    for (const c of S.issues.conflicts) {
      if (!S.conflictLines.has(c.line)) S.conflictLines.set(c.line, []);
      S.conflictLines.get(c.line).push(c.code);
    }
    const n = rows().length;
    if (S.sel >= n) S.sel = n - 1;
    if (S.sel < 0 && n) S.sel = 0;
    reconcileFilter();
    buildMarkers();
  }

  /** 修改文档的统一入口：执行、刷新、重绘、自动保存。 */
  function act(fn, message) {
    if (!S.session) return undefined;
    const result = fn(S.session);
    refresh();
    S.dirty = true;
    render();
    scheduleDraftSave();
    if (message) say(typeof message === "function" ? message(result) : message);
    return result;
  }

  /** 修改某个点的时间（一步撤销）。 */
  function setPoint(i, point, ms, message) {
    act(s => s.edit(d => {
      const r = d.document.rows[i];
      if (point === "start") r.startMs = ms;
      else if (r.tail) r.tail[point === "tail" ? "startMs" : "endMs"] = ms;
    }), message || `第 ${i + 1} 行${POINT_NAME[point]} ${U.formatTime(ms)}`);
  }

  function pointTime(row, point) {
    if (!row) return null;
    if (point === "start") return row.startMs;
    if (!row.tail) return null;
    return point === "tail" ? row.tail.startMs : row.tail.endMs;
  }

  function buildMarkers() {
    const out = [];
    rows().forEach((r, i) => {
      if (r.exempt) return;
      const line = i + 1;
      const state = i === S.sel ? "selected" : S.conflictLines.has(line) ? "conflict" : S.multi.has(i) ? "multi" : "";
      if (r.startMs !== null) out.push({index: i, point: "start", ms: r.startMs, label: r.text || "（空行）", state});
      if (r.tail?.startMs != null) out.push({index: i, point: "tail", ms: r.tail.startMs, state});
      if (r.tail?.endMs != null) out.push({index: i, point: "end", ms: r.tail.endMs, state});
    });
    S.markers = out;
    S.runs = pendingRuns();
  }

  /**
   * 待打点占位：连续的待打点行合成一段，放在前后两句已知时间之间。
   * 前一句有唱完点就从唱完开始，否则从前一句开唱后至多 4 秒开始。
   */
  function pendingRuns() {
    const rs = rows(), out = [];
    const timed = i => !rs[i].exempt && rs[i].startMs !== null;
    let i = 0;
    while (i < rs.length) {
      if (rs[i].exempt || rs[i].startMs !== null) { i++; continue; }
      const lines = [];
      let j = i;
      for (; j < rs.length && !timed(j); j++) if (!rs[j].exempt) lines.push(j);
      let p = i - 1;
      while (p >= 0 && !timed(p)) p--;
      const prev = p >= 0 ? rs[p] : null, next = j < rs.length ? rs[j] : null;
      const to = next ? next.startMs : hub.duration;
      let from = 0;
      if (prev) from = prev.tail?.endMs ?? prev.startMs + Math.min(4000, Math.max(0, ((next?.startMs ?? prev.startMs + 8000) - prev.startMs) / 2));
      if (to && to - from > 50) out.push({from, to, first: lines[0], label: `${U.compactLines(lines.map(k => k + 1))} 待打点`});
      i = j;
    }
    return out;
  }

  /** 精修中尚未提交的时间，叠加到标记上显示。 */
  function liveMarkers() {
    const rf = S.refine;
    if (!rf || rf.temp === null) return S.markers;
    return S.markers.map(m => (m.index === rf.index && m.point === rf.point ? {...m, ms: rf.temp} : m));
  }

  function prevStart(i) {
    const rs = rows();
    for (let j = i - 1; j >= 0; j--) if (!rs[j].exempt && rs[j].startMs !== null) return rs[j].startMs;
    return null;
  }

  // ---------- 选中 ----------
  function select(i, {additive = false, range = false, scroll = true} = {}) {
    const n = rows().length;
    if (!n) return;
    i = Math.max(0, Math.min(n - 1, i));
    if ((S.mode === "tap" || S.mode === "sustain") && (i !== S.snap.cursor.index || additive || range)) exitMode();
    // 时间轴、冲突跳转等入口可以明确定位到筛选外的行。
    if (!rowFilter()(i)) {
      S.filter = "all";
      renderList();
    }
    if (range && S.sel >= 0) {
      S.multi = new Set();
      const show = rowFilter();
      for (let k = Math.min(S.sel, i); k <= Math.max(S.sel, i); k++) {
        if (show(k)) S.multi.add(k);
      }
    } else if (additive) {
      if (!S.multi.size && S.sel >= 0) S.multi.add(S.sel);
      if (S.multi.has(i) && S.multi.size > 1) S.multi.delete(i); else S.multi.add(i);
    } else {
      S.multi.clear();
    }
    S.sel = i;
    buildMarkers();
    paintSelection();
    renderTools();
    if (scroll) scrollToRow(i);
  }

  /** 只更新选中样式，不重建列表（重建会打断双击）。 */
  function paintSelection() {
    for (const el of $("list").children) {
      const i = Number(el.dataset.i);
      el.classList.toggle("sel", i === S.sel);
      el.classList.toggle("multi", S.multi.size > 1 && S.multi.has(i));
    }
  }

  function selectedIndices() {
    if (S.multi.size > 1) return [...S.multi].sort((a, b) => a - b);
    return S.sel >= 0 ? [S.sel] : [];
  }

  function scrollToRow(i) {
    const el = $("list").querySelector(`.row[data-i="${i}"]`);
    el?.scrollIntoView({block: "nearest"});
  }

  /** 选中某行并把波形移到那里。 */
  function jumpTo(i, point = "start") {
    select(i);
    const t = pointTime(rows()[i], point) ?? prevStart(i);
    if (t !== null && t !== undefined) wave.reveal(t, 0.3);
  }

  // ---------- 渲染 ----------
  function render() {
    renderList();
    renderTools();
    renderCounts();
    renderMode();
    renderFiles();
  }

  /** 顶栏的文件、进度，以及没有歌词时的空状态。 */
  function renderFiles() {
    const a = hub.main, has = !!(a || S.snap);
    $("noFiles").hidden = has;
    $("openAudio").hidden = $("openLyrics").hidden = !has;
    $("openAudio").classList.toggle("empty", !a);
    $("audioName").textContent = a ? a.name : "打开音频";
    // 浏览器解码时会重采样到声卡的采样率，拿不到文件本身的采样率，所以只显示时长和大小。
    $("audioMeta").textContent = a ? `${U.formatTime(hub.duration).slice(0, 5)} · ${(a.size / 1048576).toFixed(1)} MB` : "";
    $("openLyrics").classList.toggle("empty", !S.snap);
    $("lyricsName").textContent = S.snap ? (S.lyricsName || "未命名歌词") : "打开歌词";
    $("lyricsMeta").textContent = S.snap ? `${rows().length} 行` : "";
    const empty = !S.snap;
    for (const id of ["lyricsHead", "cols", "list", "rowTools"]) $(id).hidden = empty;
    $("emptyHint").hidden = !empty;
    $("progress").hidden = empty;
    $("screenEmpty").hidden = !empty;
    $("nextBox").hidden = empty;
    $("waveEmpty").hidden = !!a;
    if (empty) renderEmptyState();
  }

  const ago = t => {
    const m = Math.round((Date.now() - t) / 60000);
    return m < 1 ? "刚刚" : m < 60 ? `${m} 分钟前` : m < 1440 ? `${Math.round(m / 60)} 小时前` : `${Math.round(m / 1440)} 天前`;
  };
  function renderEmptyState() {
    const a = hub.main;
    $("slotAudio").classList.toggle("loaded", !!a);
    $("slotAudioText").textContent = a ? `已载入 ${a.name}` : "MP3 · WAV · FLAC · M4A 等";
    const d = loadDraft();
    const same = a && d?.audio?.name === a.name && d?.audio?.size === a.size;
    const show = !!(d?.document?.rows?.length && !same);
    $("draftCard").hidden = !show;
    if (!show) return;
    $("draftTitle").textContent = d.dirty ? "未导出的草稿 · 载入同一音频后可恢复" : "最近会话 · 载入同一音频后可恢复";
    const total = d.document.rows.filter(r => !r.exempt).length;
    let pend = total;
    try { pend = LyricLrc.inspect(d.document).pending.length; } catch { /* 草稿损坏时按全部待打点显示 */ }
    const done = total - pend;
    $("draftName").textContent = d.audio?.name || "未知音频";
    $("draftInfo").textContent = `已校 ${done} / ${total} · ${ago(d.savedAt)}`;
    $("draftBar").style.width = `${total ? done / total * 100 : 0}%`;
  }

  function renderCounts() {
    const pend = S.issues.pending.length;
    const conf = S.issues.conflicts.length ? new Set(S.issues.conflicts.map(x => x.line)).size : 0;
    const total = rows().filter(r => !r.exempt).length, done = total - pend;
    $("doneText").innerHTML = `${done}<span class="muted"> / ${total}</span>`;
    $("doneBar").style.width = total ? `${done / total * 100}%` : "0";
    $("pendBar").style.width = total ? `${pend / total * 100}%` : "0";
    $("pendingBtn").hidden = !pend;
    $("pendingBtn").querySelector("b").textContent = pend;
    $("conflictBtn").hidden = !conf;
    $("conflictBtn").querySelector("b").textContent = conf;
    $("readyChip").hidden = !!(pend || conf || !total);
    const n = rows().length;
    $("lyricsCount").textContent = n ? `${n} 行` : "";
    $("fAll").textContent = n;
    $("fPend").textContent = pend;
    $("fConf").textContent = conf;
    $("fPend").style.color = pend ? "var(--warn)" : "var(--muted)";
    $("fConf").style.color = conf ? "var(--danger)" : "var(--muted)";
  }

  function renderTools() {
    const has = S.sel >= 0 && !!S.snap;
    const row = has ? rows()[S.sel] : null;
    for (const b of $("rowTools").querySelectorAll("button")) {
      const op = b.dataset.op;
      let ok = has;
      if (op === "merge") ok = has && S.sel < rows().length - 1 && rowFilter()(S.sel + 1);
      if (["tailLeft", "tailRight", "untail"].includes(op)) ok = has && !!row.tail;
      b.disabled = !ok;
    }
    const idx = selectedIndices();
    $("rowWho").innerHTML = !has ? "" : idx.length > 1
      ? `第 <b class="num">${U.compactLines(idx.map(i => i + 1))}</b> 行`
      : `第 <b class="num">${S.sel + 1}</b> 行`;
    const exemptBtn = $("rowTools").querySelector('[data-op="exempt"]');
    exemptBtn.textContent = has && idx.every(i => rows()[i].exempt) ? "恢复打点" : "无需打点";
    $("exportBtn").disabled = !S.snap;
    $("undoBtn").disabled = $("redoBtn").disabled = !S.snap;
  }

  const MODE_KEYS = {
    tapLoop: [["空格", "记录"], ["↑↓", "换句"], ["Backspace", "撤销"], ["L", "循环开关"], ["Esc", "退出"]],
    browse: [["空格", "播放/暂停"], ["T", "打点"], ["Y", "拖音打点"], ["F2", "编辑"], ["?", "全部快捷键"]],
    tap: [["空格", "记录开唱"], ["↓", "跳过本句"], ["Backspace", "撤销上一点"], ["Enter", "播放/暂停"], ["Esc", "退出"]],
    sustain: [["空格", "依次记录"], ["→", "跳过尾部"], ["↓", "跳过本句"], ["Backspace", "撤销上一点"], ["Enter", "播放/暂停"]],
    refine: [["← →", "±10 毫秒"], ["Shift ← →", "±50 毫秒"], ["Tab", "切换标记"], ["↑ ↓", "上下句"], ["Esc", "退出"]],
  };
  const kbdHtml = keys => keys.split(" ").map(k => `<kbd>${esc(k)}</kbd>`).join("");
  function renderMode() {
    for (const button of $("filterSeg").children) button.disabled = S.mode === "tap" || S.mode === "sustain";
    document.body.dataset.mode = S.mode;
    for (const b of $("modeSeg").children) b.classList.toggle("on", b.dataset.mode === S.mode);
    $("hint").innerHTML = MODE_KEYS[S.tapRange ? "tapLoop" : S.mode].map(([k, v]) => `<span class="k">${kbdHtml(k)}${esc(v)}</span>`).join("");
    $("legendLoop").hidden = S.mode !== "refine" && !S.tapRange;
    wave.mode = S.mode;
    renderModebar();
    renderRefineCard();
  }

  /** 歌词面板顶部的模式提示条。 */
  function renderModebar() {
    const mb = $("modebar");
    mb.className = "modebar " + S.mode;
    if (S.mode === "browse" || !S.snap) { mb.hidden = true; return; }
    mb.hidden = false;
    const c = S.snap.cursor;
    const keys = list => `<span class="spacer"></span><span class="keys">${list.map(([k, v]) => `${kbdHtml(k)} ${esc(v)}`).join(" · ")}</span>`;
    if (S.mode === "tap" || S.mode === "sustain") {
      const sustain = S.mode === "sustain", range = S.tapRange;
      let at = c.index >= 0 ? `第 ${c.index + 1} 行` : "已到最后一句";
      if (range) at += ` · 循环 ${U.formatTime(range.start)} – ${U.formatTime(range.end)}`;
      let html = `<span class="t">${sustain ? "拖音打点" : "打点"}</span><span class="muted">${at}</span>`;
      if (sustain) {
        const order = ["start", "tail", "end"], now = order.indexOf(c.point);
        const steps = order.map((p, k) => `<span class="step ${k < now ? "done" : k === now ? "now" : ""}">${k === now ? `<span class="n">${k + 1}</span>` : ""}${POINT_NAME[p]}</span>`)
          .join('<span class="arrow">›</span>');
        html += `<div class="steps">${steps}</div>`;
      }
      if (!range) html += keys([["空格", "记录"], ...(sustain ? [["→", "跳过尾部"]] : []), ["↓", "跳过本句"], ["Esc", "退出"]]);
      html += `<label class="switch"><input id="tapLoop" type="checkbox" ${range ? "checked" : ""}><span class="track"></span>循环本句 <kbd>L</kbd></label>`;
      if (range && sustain) html += '<span class="tap-note">新一轮从开唱重敲，会清空本句尾字开唱和唱完</span>';
      mb.innerHTML = html;
      $("tapLoop").onchange = toggleTapLoop;
    } else if (S.mode === "refine" && S.refine) {
      const rf = S.refine, [a, b] = loopFor(rf.point, refineTime());
      mb.innerHTML = `<span class="t">精修</span><span class="muted">第 ${rf.index + 1} 行 · ${POINT_NAME[rf.point]} · 循环 ${U.formatTime(a)} – ${U.formatTime(b)}</span>`
        + keys([["← →", "±10 毫秒"], ["Shift", "±50"], ["Tab", "切换标记"], ["Esc", "退出"]]);
    }
  }

  /** 侧栏的精修卡：只在精修时显示。 */
  function renderRefineCard() {
    const card = $("refineCard"), rf = S.refine;
    card.hidden = !(S.mode === "refine" && rf);
    if (card.hidden) return;
    const r = rows()[rf.index];
    $("refRow").textContent = `第 ${rf.index + 1} 行`;
    for (const b of $("refWhich").children) {
      b.classList.toggle("on", b.dataset.point === rf.point);
      b.disabled = pointTime(r, b.dataset.point) === null;
    }
    updateRefineCard();
  }
  function updateRefineCard() {
    const rf = S.refine;
    if (!rf || $("refineCard").hidden) return;
    const t = refineTime(), d = Math.round(t - rf.orig);
    const time = U.formatTime(t, 3);
    if ($("refTime").textContent !== time) $("refTime").textContent = time;
    $("refDelta").hidden = !d;
    $("refDelta").textContent = `${d > 0 ? "+" : "−"}${Math.abs(d)} 毫秒`;
    $("refOrig").textContent = `原 ${U.formatTime(rf.orig)}`;
  }

  const CONFLICT_SHORT = {"line-order": "早于上句", "overlap": "压到上句", "tail-order": "顺序不对", "out-of-range": "超出音频"};
  const ptHtml = (p, t) => `<i>${p === "tail" ? "尾" : "止"}</i> ${U.formatTime(t)}`;

  /** 当前筛选下要显示的行。 */
  function rowFilter() {
    if (S.filter === "pending") { const set = new Set(S.issues.pending); return i => set.has(i + 1); }
    if (S.filter === "conflict") return i => S.conflictLines.has(i + 1);
    return () => true;
  }

  function reconcileFilter() {
    if (S.filter === "pending" && !S.issues.pending.length) S.filter = "all";
    if (S.filter === "conflict" && !S.issues.conflicts.length) S.filter = "all";
    const show = rowFilter(), n = rows().length;
    for (const i of S.multi) if (i >= n || !show(i)) S.multi.delete(i);
    if (n && !show(S.sel)) {
      const next = rows().findIndex((_, i) => i >= S.sel && show(i));
      S.sel = next >= 0 ? next : rows().findLastIndex((_, i) => show(i));
      S.multi.clear();
    }
  }

  function renderList() {
    const list = $("list");
    for (const b of $("filterSeg").children) b.classList.toggle("on", b.dataset.filter === S.filter);
    const show = rowFilter();
    const frag = document.createDocumentFragment();
    const cursor = S.snap && (S.mode === "tap" || S.mode === "sustain") ? S.snap.cursor : null;
    const pending = new Set(S.issues.pending);
    rows().forEach((r, i) => {
      if (!show(i) && i !== S.editing) return;
      const line = i + 1;
      const el = document.createElement("div");
      el.className = "row";
      el.dataset.i = i;
      if (i === S.sel) el.classList.add("sel");
      if (S.multi.has(i) && S.multi.size > 1) el.classList.add("multi");
      if (r.exempt) el.classList.add("exempt");
      if (S.conflictLines.has(line)) el.classList.add("conflict");
      if (i === S.playingRow) el.classList.add("playing");

      if (i === S.editing) {
        el.innerHTML = `<span class="no">${line}</span>`;
        el.append(buildEditor(r, i));
        frag.append(el);
        return;
      }

      const no = document.createElement("span"); no.className = "no"; no.textContent = line;
      const time = document.createElement("span");
      time.className = "time" + (r.startMs === null ? " none" : "");
      time.textContent = r.exempt ? "" : U.formatTime(r.startMs);
      const text = document.createElement("span"); text.className = "text";
      if (!r.text) text.innerHTML = '<span class="empty-text">（空行）</span>';
      else if (r.tail) {
        text.innerHTML = `${esc(r.text.slice(0, r.tail.index))}<span class="split"></span><span class="tail">${esc(r.text.slice(r.tail.index))}</span>`;
      } else text.textContent = r.text;
      text.title = r.text;
      const sus = document.createElement("span"); sus.className = "sus";
      if (r.tail && !r.exempt) {
        for (const p of ["tail", "end"]) {
          const t = pointTime(r, p);
          const chip = document.createElement("span");
          chip.className = "pt" + (t === null ? " none" : "");
          chip.dataset.point = p;
          chip.innerHTML = ptHtml(p, t);
          chip.title = `${POINT_NAME[p]}（双击精修）`;
          sus.append(chip);
        }
      }
      const st = document.createElement("span"); st.className = "st";
      const tag = (cls, txt, title) => { const b = document.createElement("span"); b.className = "tag " + cls; b.textContent = txt; if (title) b.title = title; st.append(b); };
      const codes = S.conflictLines.get(line);
      if (cursor && cursor.index === i) tag("cursor" + (S.mode === "sustain" ? " sustain" : ""), "● " + POINT_NAME[cursor.point || "start"]);
      else if (codes) tag("conflict", CONFLICT_SHORT[codes[0]] || "冲突", codes.map(U.conflictText).join("；"));
      else if (r.exempt) tag("exempt", "无需打点");
      else if (pending.has(line)) tag("pending", "待打点");
      el.append(no, time, text, sus, st);
      frag.append(el);
    });
    // 编辑中重绘时保留已输入的内容和光标。
    const old = list.querySelector(`.row[data-i="${S.editing}"] .row-edit`);
    const kept = old && {t: old.querySelector(".t").value, x: old.querySelector(".x").value, pos: old.querySelector(".x").selectionStart, focus: document.activeElement?.className};
    list.replaceChildren(frag);
    S.playedFor = -2; // 让下一帧重新标出已唱过的行
    const box = list.querySelector(".row-edit");
    if (box) {
      const x = box.querySelector(".x");
      if (kept) { box.querySelector(".t").value = kept.t; x.value = kept.x; }
      const target = kept && kept.focus === "t" ? box.querySelector(".t") : x;
      target.focus();
      const pos = kept && target === x ? kept.pos : target.value.length;
      target.setSelectionRange(pos, pos);
    }
  }

  // ---------- 行内编辑 ----------
  function buildEditor(r, i) {
    const box = document.createElement("div");
    box.className = "row-edit";
    box.innerHTML = `<input class="t" type="text" title="开唱时间，如 01:23.45；留空为待打点">
      <input class="x" type="text" title="Enter 保存 · Shift+Enter 在光标处拆句 · Esc 取消">
      <button type="button" data-a="split" title="Shift+Enter">在光标处拆句</button>
      <button type="button" data-a="save" class="primary">保存</button>
      <button type="button" data-a="cancel">取消</button>`;
    const t = box.querySelector(".t"), x = box.querySelector(".x");
    t.defaultValue = r.startMs === null ? "" : U.formatTime(r.startMs, 3);
    x.defaultValue = r.text;
    box.addEventListener("keydown", e => {
      e.stopPropagation();
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") { e.preventDefault(); endEdit(false); }
      else if (e.key === "Enter" && e.shiftKey && e.target === x) { e.preventDefault(); endEdit(true, x.selectionStart); }
      else if (e.key === "Enter") { e.preventDefault(); endEdit(true); }
    });
    box.addEventListener("click", e => {
      e.stopPropagation();
      const a = e.target.dataset?.a;
      if (a === "save") endEdit(true);
      else if (a === "cancel") endEdit(false);
      else if (a === "split") endEdit(true, x.selectionStart);
    });
    box.addEventListener("dblclick", e => e.stopPropagation());
    box.addEventListener("mousedown", e => e.stopPropagation());
    return box;
  }

  function startEdit(i = S.sel) {
    if (i < 0 || !S.snap) return;
    if (S.mode !== "browse") exitMode();
    S.editing = i;
    renderList();
  }

  /** 结束编辑。splitAt 为文本框中的光标位置时，保存后在该处拆句。 */
  function endEdit(save, splitAt) {
    const i = S.editing;
    if (i < 0) return;
    const box = $("list").querySelector(".row-edit");
    const timeStr = box.querySelector(".t").value.trim();
    const text = box.querySelector(".x").value;
    S.editing = -1;
    const r = rows()[i];
    if (!save) {
      if (r && r.text === "" && r.startMs === null && S.justInserted === i) act(s => s.undo(), "已取消插入");
      S.justInserted = -1;
      renderList();
      return;
    }
    S.justInserted = -1;
    let ms = r.startMs;
    if (timeStr === "") ms = null;
    else if (timeStr !== box.querySelector(".t").defaultValue) {
      const parsed = U.parseTimeInput(timeStr);
      if (parsed === null) { say(`时间“${timeStr}”无法识别，时间未修改`, true); }
      else ms = parsed;
    }
    if (ms !== null && hub.duration && ms > hub.duration) { say("时间超出音频长度，时间未修改", true); ms = r.startMs; }
    const trimmed = text.trim();
    if (trimmed !== r.text) act(s => s.setText(i, trimmed));
    if (ms !== r.startMs) act(s => s.edit(d => { d.document.rows[i].startMs = ms; }));
    if (splitAt !== undefined) {
      // 文本框里的位置换算到去掉首尾空白后的文本。
      const lead = text.length - text.trimStart().length;
      splitRow(i, Math.max(0, Math.min(trimmed.length, splitAt - lead)));
    } else {
      say(`已保存第 ${i + 1} 行`);
      renderList();
    }
  }

  // ---------- 行操作（都是一步撤销） ----------
  function adjustCursor(d, fn) {
    if (d.cursor && d.cursor.index >= 0) d.cursor.index = fn(d.cursor.index);
  }

  function splitRow(i, pos) {
    const r = rows()[i];
    const a = r.text.slice(0, pos).trimEnd(), b = r.text.slice(pos).trimStart();
    if (!a || !b) { say("光标在句首或句尾，无法拆句", true); renderList(); return; }
    const bStart = r.text.length - b.length;
    act(s => s.edit(d => {
      const row = d.document.rows[i];
      const nr = {text: b, startMs: null, tail: null, exempt: row.exempt};
      if (row.tail) {
        if (row.tail.index >= bStart) { nr.tail = {...row.tail, index: row.tail.index - bStart}; row.tail = null; }
        else if (row.tail.index >= a.length) { nr.tail = {...row.tail, index: 0}; row.tail = null; }
      }
      row.text = a;
      d.document.rows.splice(i + 1, 0, nr);
      adjustCursor(d, c => (c > i ? c + 1 : c));
    }), `已拆分第 ${i + 1} 行，第 ${i + 2} 行待打点`);
    select(i + 1);
  }

  function mergeNext(i = S.sel) {
    if (i < 0 || i >= rows().length - 1) return;
    act(s => s.edit(d => {
      const rs = d.document.rows, a = rs[i], b = rs[i + 1];
      const joined = U.joinText(a.text, b.text);
      const off = joined.length - b.text.length;
      a.tail = b.tail ? {...b.tail, index: b.tail.index + off} : a.tail;
      a.text = joined;
      a.exempt = a.exempt && b.exempt;
      rs.splice(i + 1, 1);
      adjustCursor(d, c => (c > i ? c - 1 : c));
    }), `已合并第 ${i + 1}、${i + 2} 行，保留第 ${i + 1} 行的开唱时间`);
    select(i);
  }

  function insertAfter(i = S.sel) {
    const at = i < 0 ? rows().length : i + 1;
    act(s => s.edit(d => {
      d.document.rows.splice(at, 0, {text: "", startMs: null, tail: null, exempt: false});
      adjustCursor(d, c => (c >= at ? c + 1 : c));
    }));
    S.sel = at;
    S.justInserted = at;
    startEdit(at);
  }

  function deleteRows() {
    const del = selectedIndices();
    if (!del.length) return;
    const set = new Set(del);
    act(s => s.edit(d => {
      d.document.rows = d.document.rows.filter((_, k) => !set.has(k));
      adjustCursor(d, c => (set.has(c) ? -1 : c - del.filter(k => k < c).length));
    }), `已删除第 ${U.compactLines(del.map(k => k + 1))} 行（可撤销）`);
    S.multi.clear();
    if (S.filter === "all") select(Math.min(del[0], rows().length - 1));
    else select(S.sel);
  }

  function toggleExempt() {
    const idx = selectedIndices();
    if (!idx.length) return;
    const all = idx.every(i => rows()[i].exempt);
    act(s => s.edit(d => { for (const i of idx) d.document.rows[i].exempt = !all; }),
      all ? `第 ${U.compactLines(idx.map(i => i + 1))} 行恢复打点` : `第 ${U.compactLines(idx.map(i => i + 1))} 行标为无需打点`);
  }

  function clearTimes() {
    const idx = selectedIndices();
    if (!idx.length) return;
    act(s => s.edit(d => {
      for (const i of idx) {
        const r = d.document.rows[i];
        r.startMs = null;
        if (r.tail) { r.tail.startMs = null; r.tail.endMs = null; }
      }
    }), `已清除第 ${U.compactLines(idx.map(i => i + 1))} 行的时间`);
  }

  function moveTail(dir) {
    const i = S.sel, r = rows()[i];
    if (!r?.tail) return;
    const b = U.boundaries(r.text);
    const k = b.indexOf(r.tail.index);
    const nk = k + dir;
    if (k < 0 || nk < 1 || nk > b.length - 2) { say("尾段不能再挪了", true); return; }
    act(s => s.edit(d => { d.document.rows[i].tail.index = b[nk]; }),
      () => `第 ${i + 1} 行尾段：${r.text.slice(b[nk])}`);
  }

  function removeTail() {
    const i = S.sel;
    if (!rows()[i]?.tail) return;
    act(s => s.edit(d => { d.document.rows[i].tail = null; }), `第 ${i + 1} 行已取消拖音，只保留开唱`);
  }

  function undo() {
    if (!S.session) return;
    if (S.mode === "refine") exitMode();
    const ok = act(s => s.undo());
    if (!ok) { say("没有可撤销的操作"); return; }
    followCursor();
    say("已撤销");
  }
  function redo() {
    if (!S.session) return;
    if (S.mode === "refine") exitMode();
    const ok = act(s => s.redo());
    if (!ok) { say("没有可重做的操作"); return; }
    followCursor();
    say("已重做");
  }
  function followCursor() {
    // 跨句或切换模式后撤销，历史游标不能把打点目标带离本句。
    if (S.tapRange && (S.snap.cursor.index !== S.sel || S.snap.mode !== tapMode())) {
      if (!rows()[S.sel] || rows()[S.sel].exempt) { exitMode(); return; }
      S.session.begin(S.sel, tapMode());
      refresh();
      render();
    }
    if ((S.mode === "tap" || S.mode === "sustain") && S.snap.cursor.index >= 0) select(S.snap.cursor.index);
  }

  // ---------- 播放 ----------
  function needAudio() {
    if (hub.main) return true;
    say("请先打开音频", true);
    return false;
  }

  /** 单击试听：从该行开唱前 1 秒播放。 */
  function listenRow(i) {
    if (!hub.main) return;
    const r = rows()[i];
    if (!r || r.exempt) return;
    const t = r.startMs ?? prevStart(i);
    if (t === null) return;
    hub.play(Math.max(0, t - PREROLL_LISTEN));
  }

  // ---------- 打点模式 ----------
  const tapMode = () => S.mode === "sustain" ? "sustain" : "normal";

  function tapLoopRange(i) {
    const rs = rows(), row = rs[i];
    const anchor = row.startMs ?? prevStart(i) ?? 0;
    const start = Math.min(hub.duration, Math.max(0, anchor - 2000));
    let end = hub.duration;
    for (let j = i + 1; j < rs.length; j++) {
      if (!rs[j].exempt && rs[j].startMs !== null) { end = rs[j].startMs + 2000; break; }
    }
    if (row.tail?.endMs != null && row.tail.endMs > end) end = row.tail.endMs + 2000;
    return {start, end: Math.min(hub.duration, Math.max(0, end))};
  }

  function playTapRange(keepPlaying = false, from = S.tapRange.start) {
    const {start, end} = S.tapRange;
    hub.playLoop(start, end, null, {
      keepPlaying, from: from >= start && from < end ? from : start,
      onRepeat: () => startTapRow(S.snap.cursor.index),
    });
  }

  /** 进入、换句、重播都从开唱开始。只有换句时允许沿用正在播放的音源。 */
  function startTapRow(i, keepPlaying = false) {
    if (i < 0 || !rows().some((r, j) => j >= i && !r.exempt)) {
      say("从选中行往后没有需要打点的行", true);
      if (!keepPlaying) exitMode();
      return;
    }
    S.session.begin(i, tapMode());
    refresh();
    const ci = S.snap.cursor.index;
    select(ci);
    S.tapRange = S.settings.tapLoop ? tapLoopRange(ci) : null;
    if (S.tapRange) {
      if (S.tapRange.start >= S.tapRange.end) {
        exitMode();
        say("本句循环范围无效，请先检查歌词时间", true);
        return;
      }
      playTapRange(keepPlaying);
    } else {
      hub.play(Math.max(0, (rows()[ci].startMs ?? prevStart(ci) ?? 0) - PREROLL_TAP));
    }
    render();
  }

  function moveTapRow(dir) {
    for (let i = S.snap.cursor.index + dir; i >= 0 && i < rows().length; i += dir) {
      if (!rows()[i].exempt) { startTapRow(i, true); return; }
    }
    say(dir > 0 ? "已是最后一句" : "已是第一句");
  }

  function toggleTapLoop() {
    S.settings.tapLoop = !S.settings.tapLoop;
    saveSettings();
    startTapRow(S.snap.cursor.index);
  }

  function togglePlayback() {
    if (S.tapRange && !hub.loop && !hub.isPlaying()) playTapRange(false, hub.position());
    else hub.toggle();
  }

  function enterTap(kind) {
    if (!S.session || !needAudio()) return;
    if (S.mode === kind) { exitMode(); return; }
    exitMode();
    S.filter = "all";
    S.mode = kind;
    startTapRow(Math.max(0, S.sel));
    if (S.mode !== kind) return;
    if (S.tapRange && !rows().some(r => !r.exempt && r.startMs !== null)) {
      say("还没有开唱时间，建议按 L 关闭循环，先连续打一遍");
    } else say(kind === "sustain" ? "拖音打点：每句敲三下——开唱、尾字开唱、唱完" : "打点：听到每句起音敲空格");
  }

  function tap(e) {
    const c = S.snap.cursor;
    if (c.index < 0) { exitMode(); return; }
    const heard = hub.position(e.timeStamp);
    let ok;
    try {
      ok = act(s => {
        const written = s.tap(heard, S.settings.comp, hub.rate);
        if (written && S.tapRange && (S.mode === "tap" || c.point === "end")) s.begin(c.index, tapMode());
        return written;
      });
    } catch (err) {
      say("当前位置超出音频范围，未写入", true);
      return;
    }
    if (!ok) { exitMode(); return; }
    const written = pointTime(rows()[c.index], c.point || "start");
    say(`第 ${c.index + 1} 行${POINT_NAME[c.point || "start"]} ${U.formatTime(written)}`);
    afterCursorMove();
  }

  function afterCursorMove() {
    const ci = S.snap.cursor.index;
    if (ci < 0) { say("已打到最后一句"); exitMode(); return; }
    select(ci);
  }

  function skipRow() {
    const ci = S.snap.cursor.index;
    if (ci < 0) return;
    act(s => s.skip(), `第 ${ci + 1} 行已跳过，留作待打点`);
    afterCursorMove();
  }

  function skipTail() {
    const c = S.snap.cursor;
    // 循环中敲完三点已回到开唱，此时也可以直接去掉已录的尾部。
    if (S.tapRange && c.point === "start" && rows()[c.index]?.tail) { removeTail(); return; }
    if (c.index < 0 || c.point === "start") { say("先敲开唱，再按 → 跳过尾部", true); return; }
    act(s => {
      s.skip(true);
      if (S.tapRange) s.begin(c.index, tapMode());
    }, `第 ${c.index + 1} 行只记开唱`);
    afterCursorMove();
  }

  // ---------- 精修模式 ----------
  function loopFor(point, t) {
    const dur = hub.duration;
    if (point === "end") return [Math.max(0, t - 2000), Math.min(dur, t + 1000)];
    return LyricEditor.loopRange(t, dur);
  }

  function enterRefine(i, point = "start") {
    if (!needAudio()) return;
    const r = rows()[i];
    if (!r || r.exempt) return;
    const t = pointTime(r, point);
    if (t === null) { say(`第 ${i + 1} 行${POINT_NAME[point]}还没有时间，先打点`, true); return; }
    if (S.mode !== "browse" && S.mode !== "refine") exitMode();
    commitNudge();
    S.mode = "refine";
    S.refine = {index: i, point, temp: null, timer: 0, orig: t};
    select(i);
    const [a, b] = loopFor(point, t);
    wave.zoomTo(Math.max(0, a - 1500), Math.min(hub.duration, b + 1500));
    startLoop();
    renderMode();
  }

  function refineTime() {
    const rf = S.refine;
    return rf.temp ?? pointTime(rows()[rf.index], rf.point);
  }

  function startLoop() {
    const rf = S.refine;
    if (!rf) return;
    const t = refineTime();
    const [a, b] = loopFor(rf.point, t);
    hub.resume();
    hub.playLoop(a, b, t);
  }

  function nudge(delta) {
    const rf = S.refine;
    if (!rf) return;
    rf.temp = Math.max(0, Math.min(hub.duration, refineTime() + delta));
    clearTimeout(rf.timer);
    rf.timer = setTimeout(() => { commitNudge(); startLoop(); }, NUDGE_IDLE);
    say(`第 ${rf.index + 1} 行${POINT_NAME[rf.point]} ${U.formatTime(rf.temp, 3)}`);
  }

  function commitNudge() {
    const rf = S.refine;
    if (!rf || rf.temp === null) return;
    clearTimeout(rf.timer);
    const ms = rf.temp;
    rf.temp = null;
    setPoint(rf.index, rf.point, ms, `第 ${rf.index + 1} 行${POINT_NAME[rf.point]}改为 ${U.formatTime(ms, 3)}`);
  }

  function refineSwitchPoint() {
    const rf = S.refine, r = rows()[rf.index];
    const order = r.tail ? ["start", "tail", "end"] : ["start"];
    for (let k = 1; k <= order.length; k++) {
      const p = order[(order.indexOf(rf.point) + k) % order.length];
      if (pointTime(r, p) !== null) { enterRefine(rf.index, p); return; }
    }
  }

  function refineMoveRow(dir) {
    const rs = rows();
    for (let i = S.refine.index + dir; i >= 0 && i < rs.length; i += dir) {
      if (!rs[i].exempt && rs[i].startMs !== null) { enterRefine(i, "start"); return; }
    }
  }

  /** 回到浏览。停止循环，连续打点保持播放。 */
  function exitMode() {
    if (S.mode === "refine") { commitNudge(); hub.pause(); S.refine = null; }
    if (S.tapRange) { hub.pause(); S.tapRange = null; }
    S.mode = "browse";
    render();
  }

  // ---------- 整句移动 ----------
  const conflictKey = c => c.line + ":" + c.code;
  const hasTimes = r => !r.exempt && (r.startMs !== null || r.tail?.startMs != null || r.tail?.endMs != null);

  /** 预演移动：返回移动后新出现的冲突，文档里原有的冲突不算。 */
  function shiftConflicts(idx, delta) {
    const doc = structuredClone(S.snap.document);
    for (const i of new Set(idx)) if (!doc.rows[i].exempt) LyricLrc.moveTimes(doc.rows[i], delta);
    const before = new Set(S.issues.conflicts.map(conflictKey));
    return LyricLrc.inspect(doc, hub.duration || Infinity).conflicts.filter(c => !before.has(conflictKey(c)));
  }

  /** 移动若干行（一步撤销）。会产生新冲突时不动，返回这些冲突。 */
  function doShift(idx, delta, message) {
    const fresh = shiftConflicts(idx, delta);
    if (fresh.length) return fresh;
    // 核心的 shift 在文档里已有冲突时会拒绝任何移动；这时改用 edit 执行同样的移动。
    if (!S.issues.conflicts.length) act(s => s.shift(idx, delta), message);
    else act(s => s.edit(d => { for (const i of new Set(idx)) if (!d.document.rows[i].exempt) LyricLrc.moveTimes(d.document.rows[i], delta); }), message);
    return [];
  }

  /** 拖动整句时能走到的最远位移：碰到相邻句就停在它前面 10 毫秒。 */
  function clampMove(idx, want) {
    if (!want || !shiftConflicts(idx, want).length) return {delta: want, blocked: false};
    let ok = 0, bad = want;
    while (Math.abs(bad - ok) > 1) {
      const mid = Math.trunc((ok + bad) / 2);
      if (shiftConflicts(idx, mid).length) bad = mid; else ok = mid;
    }
    // 退开 10 毫秒，免得和相邻句时间重合（导出精度是百分之一秒）。
    const back = ok - Math.sign(want) * 10;
    return {delta: Math.sign(back) === Math.sign(want) ? back : 0, blocked: true};
  }

  const signed = d => `${d > 0 ? "+" : "−"}${Math.abs(d)}`;

  // ---------- 导出 ----------
  async function exportFlow() {
    if (!S.session) return;
    if (S.mode === "refine") commitNudge();
    const {pending, conflicts} = S.session.inspect();
    const lineText = l => esc((rows()[l - 1]?.text || "（空行）").slice(0, 24));
    if (conflicts.length) {
      const byLine = new Map();
      for (const c of conflicts) { if (!byLine.has(c.line)) byLine.set(c.line, []); byLine.get(c.line).push(U.conflictText(c.code)); }
      await ask({
        title: `有 ${byLine.size} 处顺序冲突，改正后才能导出`,
        html: `<ul>${[...byLine].map(([l, t]) => `<li>第 ${l} 行「${lineText(l)}」：${t.join("；")}</li>`).join("")}</ul>`,
        buttons: [{label: "去修改", value: "fix", kind: "primary"}],
      });
      jumpTo(conflicts[0].line - 1);
      return;
    }
    const fmt = `<p><label class="field"><input type="radio" name="fmt" value="enhanced" checked> 增强 LRC（拖音行带尾字开唱和唱完）</label><br>
      <label class="field"><input type="radio" name="fmt" value="plain"> 普通 LRC（只有行起点，给不支持尖括号时间的播放器）</label></p>`;
    let buttons, html;
    if (pending.length) {
      html = `<p>还有 <b>${pending.length}</b> 行待打点：</p><ul>${pending.slice(0, 30).map(l => `<li>第 ${l} 行「${lineText(l)}」</li>`).join("")}${pending.length > 30 ? "<li>……</li>" : ""}</ul>
        <p class="muted small">B：按前后句时间估算缺少的开唱时间；缺少的尾字开唱或唱完不写出。估算只写进导出文件，不改动编辑中的歌词。</p>` + fmt;
      buttons = [{label: "A 返回补打", value: "back"}, {label: "B 估算后导出", value: "estimate", kind: "primary"}];
    } else {
      html = `<p>检查通过：没有待打点，也没有顺序冲突。</p>` + fmt;
      buttons = [{label: "取消", value: "no"}, {label: "导出", value: "ok", kind: "primary"}];
    }
    let plain = false;
    const answer = await ask({
      title: "导出 LRC", html, buttons,
      onOpen: (dlg) => dlg.querySelectorAll('input[name="fmt"]').forEach(r => r.addEventListener("change", () => { plain = r.value === "plain" && r.checked; })),
    });
    if (answer === "back") { jumpTo(pending[0] - 1); return; }
    if (answer !== "ok" && answer !== "estimate") return;
    const res = S.session.exportLrc({plain, estimate: answer === "estimate"});
    if (res.text === null) {
      await ask({
        title: "无法导出",
        html: `<p>估算或按百分之一秒取整后出现了下列冲突：</p><ul>${res.conflicts.map(c => `<li>第 ${c.line} 行：${U.conflictText(c.code)}</li>`).join("")}</ul>`,
        buttons: [{label: "去修改", value: "fix", kind: "primary"}],
      });
      if (res.conflicts[0]) jumpTo(res.conflicts[0].line - 1);
      return;
    }
    download(res.text, exportName(plain));
    S.dirty = false;
    saveDraft();
    say(answer === "estimate" ? `已导出；第 ${U.compactLines(pending)} 行为估算时间` : "已导出");
  }

  function exportName(plain) {
    const base = (S.lyricsName || hub.main?.name || "歌词").replace(/\.[^.]+$/, "");
    return `${base}.校时${plain ? ".普通" : ""}.lrc`;
  }

  function download(text, name) {
    const url = URL.createObjectURL(new Blob([text + "\n"], {type: "text/plain;charset=utf-8"}));
    const a = document.createElement("a");
    a.href = url; a.download = name;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  // ---------- 自动保存 ----------
  let draftTimer = 0;
  function audioKey() { return hub.main ? {name: hub.main.name, size: hub.main.size, durationMs: Math.round(hub.duration)} : null; }
  function scheduleDraftSave() {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(saveDraft, 400);
  }
  function saveDraft() {
    if (!S.snap || !hub.main) return;
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify({audio: audioKey(), lyricsName: S.lyricsName, document: S.snap.document, savedAt: Date.now(), dirty: S.dirty}));
    } catch { say("浏览器本地存储已满，进度未能自动保存", true); }
  }
  function loadDraft() {
    try { return JSON.parse(localStorage.getItem(DRAFT_KEY) || "null"); } catch { return null; }
  }

  async function offerRestore() {
    const d = loadDraft(), k = audioKey();
    if (!d || !k || d.audio?.name !== k.name || d.audio?.size !== k.size || Math.abs(d.audio.durationMs - k.durationMs) > 2) return false;
    const when = new Date(d.savedAt).toLocaleString();
    const ans = await ask({
      title: "恢复上次的进度？",
      html: `<p>找到这首音频上次的校时进度：歌词「${esc(d.lyricsName || "未命名")}」，共 ${d.document.rows.length} 行，保存于 ${esc(when)}。</p>`
        + (S.snap ? `<p class="muted small">恢复后会替换当前载入的歌词。</p>` : ""),
      buttons: [{label: "不恢复", value: "no"}, {label: "恢复", value: "ok", kind: "primary"}],
    });
    if (ans !== "ok") return false;
    S.lyricsName = d.lyricsName || "";
    newSession(d.document);
    S.dirty = !!d.dirty;
    say("已恢复上次的进度");
    return true;
  }

  // ---------- 文件 ----------
  const AUDIO_EXT = /\.(mp3|wav|flac|m4a|aac|ogg|oga|opus|webm)$/i;
  const LYRIC_EXT = /\.(lrc|txt)$/i;

  async function openAudio(file) {
    say(`正在解码 ${file.name}……`);
    try {
      await hub.loadMain(file);
    } catch (err) {
      say(`无法解码 ${file.name}：浏览器不支持这种音频格式`, true);
      return;
    }
    if (S.mode !== "browse") exitMode();
    wave.setBuffer("mix", hub.main.buffer);
    $("durText").textContent = U.formatTime(hub.duration, 3);
    say(`已载入音频 ${file.name}`);
    const restored = await offerRestore();
    if (!restored && S.snap) {
      // 用新音频的时长重建会话，撤销记录随之清空。
      if (S.editing >= 0) endEdit(true);
      const sel = S.sel;
      newSession(S.snap.document);
      select(Math.max(0, sel));
    }
    render();
  }

  async function openLyrics(file) {
    const editorChanged = Array.from($("list").querySelectorAll(".row-edit input"))
      .some(input => input.value !== input.defaultValue);
    if (S.snap && (S.dirty || editorChanged || S.refine?.temp != null)) {
      const ans = await ask({
        title: "替换当前歌词？",
        html: "<p>当前歌词有未导出的修改。载入新歌词会替换它们（自动保存的草稿也会被覆盖）。</p>",
        buttons: [{label: "取消", value: "no"}, {label: "替换", value: "ok", kind: "danger"}],
      });
      if (ans !== "ok") return;
    }
    const {text, encoding} = U.decodeBytes(await file.arrayBuffer());
    const {document, warnings} = LyricLrc.parse(text);
    if (!document.rows.length) { say(`${file.name} 里没有找到歌词`, true); return; }
    S.lyricsName = file.name;
    newSession(document);
    S.dirty = false;
    scheduleDraftSave();
    const notes = [];
    if (encoding !== "UTF-8") notes.push(`按 ${encoding} 编码读取`);
    const untimed = document.rows.filter(r => r.startMs === null).length;
    if (untimed === document.rows.length) notes.push("没有时间戳，整首标为待打点");
    say(`已载入歌词 ${file.name}，${document.rows.length} 行` + (notes.length ? `（${notes.join("，")}）` : ""));
    if (warnings.length) {
      await ask({title: "导入提示", html: `<ul>${warnings.map(w => `<li>${esc(U.warningText(w))}</li>`).join("")}</ul>`});
    }
  }

  async function openVocal(file) {
    if (!needAudio()) return;
    say(`正在解码人声轨 ${file.name}……`);
    try { await hub.loadVocal(file); } catch { say(`无法解码 ${file.name}`, true); return; }
    wave.setBuffer("vocal", hub.vocal.buffer);
    $("vocalName").textContent = file.name;
    $("vocalName").title = file.name;
    $("vocalRemove").hidden = false;
    $("vocalControls").hidden = false;
    hub.setBalance(Number($("balance").value) / 100);
    say("已载入人声轨；时间基准仍是主音频");
  }

  async function handleFiles(files) {
    for (const f of files) {
      if (LYRIC_EXT.test(f.name)) { await openLyrics(f); continue; }
      if (AUDIO_EXT.test(f.name) || f.type.startsWith("audio/")) {
        if (!hub.main) { await openAudio(f); continue; }
        const ans = await ask({
          title: `载入 ${f.name}`,
          html: "<p>已经有主音频了。这个文件作为什么载入？</p>",
          buttons: [{label: "取消", value: "no"}, {label: "人声轨", value: "vocal"}, {label: "替换主音频", value: "main", kind: "primary"}],
        });
        if (ans === "vocal") await openVocal(f);
        else if (ans === "main") await openAudio(f);
        continue;
      }
      say(`不认识的文件类型：${f.name}`, true);
    }
  }

  // ---------- 校准 ----------
  async function calibrate() {
    const BPM = 100, COUNT = 20, SKIP = 4;
    let times = null;
    const offsets = [];
    let result = null;
    const body = document.createElement("div");
    body.innerHTML = `<p>戴上平时打点用的耳机。点“开始”后会响 ${COUNT} 下提示音，每听到一下就按一次<kbd>空格</kbd>，尽量跟准节拍。前 ${SKIP} 下不计入。</p>
      <p class="big-number" id="calibNum">—</p><p class="muted" id="calibInfo">当前补偿 ${S.settings.comp} 毫秒</p>`;
    const onKey = e => {
      if (e.code !== "Space" || e.repeat || !times) return;
      e.preventDefault();
      const heard = hub.heardContextTime(e.timeStamp);
      let k = 0;
      for (let j = 1; j < times.length; j++) if (Math.abs(times[j] - heard) < Math.abs(times[k] - heard)) k = j;
      const off = (heard - times[k]) * 1000;
      e.stopPropagation();
      if (k >= SKIP && Math.abs(off) < 400) offsets.push(off);
      body.querySelector("#calibInfo").textContent = `已记录 ${offsets.length} 下`;
    };
    const run = () => {
      offsets.length = 0;
      result = null;
      hub.resume();
      times = hub.metronome(BPM, COUNT);
      body.querySelector("#calibNum").textContent = "听节拍按空格……";
      const endMs = (times.at(-1) - hub.ctx.currentTime) * 1000 + 800;
      setTimeout(() => {
        times = null;
        if (offsets.length < 6) { body.querySelector("#calibNum").textContent = "记录太少，请重来"; return; }
        const s = offsets.slice().sort((a, b) => a - b);
        result = Math.round(s[Math.floor(s.length / 2)]);
        const spread = Math.round((s[Math.floor(s.length * 0.8)] - s[Math.floor(s.length * 0.2)]) / 2);
        body.querySelector("#calibNum").textContent = `${result} 毫秒`;
        body.querySelector("#calibInfo").textContent = `根据 ${offsets.length} 下得出，大多数偏差在 ±${spread} 毫秒内。点“采用”设为打点补偿。`;
      }, endMs);
    };
    window.addEventListener("keydown", onKey, true);
    let ans;
    for (;;) {
      ans = await ask({
        title: "校准打点补偿", html: body,
        onOpen: () => document.activeElement?.blur(),
        buttons: [{label: "关闭", value: "no"}, {label: result === null ? "开始" : "重来", value: "run"}, {label: "采用", value: "use", kind: "primary"}],
      });
      if (ans === "run") { run(); continue; }
      if (ans === "use" && result === null) { continue; }
      break;
    }
    window.removeEventListener("keydown", onKey, true);
    hub.stopAll();
    if (ans === "use" && result !== null) {
      S.settings.comp = result;
      $("compInput").value = result;
      saveSettings();
      say(`打点补偿设为 ${result} 毫秒`);
    }
  }

  // ---------- 预览 ----------
  function previewAt(pos) {
    const rf = S.refine;
    const drag = wave.dragPreview(), mv = wave.movePreview();
    const timeOf = (r, i, p) => {
      if (rf && rf.temp !== null && rf.index === i && rf.point === p) return rf.temp;
      if (drag && drag.index === i && drag.point === p) return drag.ms;
      const t = pointTime(r, p);
      if (mv && t !== null && mv.indices.includes(i)) return t + mv.delta;
      return t;
    };
    const fade = S.settings.preview === "fade" ? S.settings.fadeMs : 0;
    const timed = [];
    rows().forEach((r, i) => { if (!r.exempt) { const t = timeOf(r, i, "start"); if (t !== null) timed.push({r, i, t}); } });
    timed.sort((a, b) => a.t - b.t || a.i - b.i);
    let k = -1, from = 0;
    for (let j = 0; j < timed.length; j++) {
      const s = fade ? Math.max(timed[j].t - fade, j ? timed[j - 1].t : 0, 0) : timed[j].t;
      if (s <= pos) { k = j; from = s; } else break;
    }
    if (k < 0) return {html: "", opacity: 0, next: timed[0]?.r.text || ""};
    const {r, i, t} = timed[k];
    const opacity = pos >= t || t === from ? 1 : (pos - from) / (t - from);
    let html = esc(r.text);
    if (r.tail) {
      const ts = timeOf(r, i, "tail");
      const lit = ts !== null && pos >= ts;
      html = esc(r.text.slice(0, r.tail.index)) + `<span class="${lit ? "" : "dim"}">${esc(r.text.slice(r.tail.index))}</span>`;
    }
    return {html, opacity: Math.max(0, Math.min(1, opacity)), next: timed[k + 1]?.r.text || "", index: i};
  }

  let lastPreview = "";
  function updatePreview(pos) {
    const p = previewAt(pos);
    const sub = $("subtitle");
    if (p.html !== lastPreview) { sub.innerHTML = p.html; lastPreview = p.html; }
    sub.style.opacity = p.opacity;
    const next = p.next || "";
    if ($("nextLine").textContent !== next) $("nextLine").textContent = next;
  }

  /** 正在唱的行：开唱时间不晚于当前位置的最后一行。 */
  function currentRow(pos) {
    let best = -1, bt = -1;
    rows().forEach((r, i) => { if (!r.exempt && r.startMs !== null && r.startMs <= pos && r.startMs >= bt) { best = i; bt = r.startMs; } });
    return best;
  }

  /** 拖动标记、整句移动或精修微调时，列表里对应的时间跟着变；停止后恢复为文档里的值。 */
  let liveCells = new Map(); // "行:点" → 显示的毫秒
  function updateLiveList() {
    const live = new Map();
    const drag = wave.dragPreview(), mv = wave.movePreview(), rf = S.refine;
    if (drag) live.set(`${drag.index}:${drag.point}`, drag.ms);
    if (rf && rf.temp !== null) live.set(`${rf.index}:${rf.point}`, rf.temp);
    if (mv) for (const i of mv.indices) for (const p of ["start", "tail", "end"]) {
      const t = pointTime(rows()[i], p);
      if (t !== null) live.set(`${i}:${p}`, t + mv.delta);
    }
    const cellOf = key => {
      const [i, p] = key.split(":");
      const row = $("list").querySelector(`.row[data-i="${i}"]`);
      return row && (p === "start" ? row.querySelector(".time") : row.querySelector(`.pt[data-point="${p}"]`));
    };
    const put = (el, key, ms) => {
      const p = key.split(":")[1];
      if (p === "start") { const t = U.formatTime(ms); if (el.textContent !== t) el.textContent = t; }
      else { const h = ptHtml(p, ms); if (el.innerHTML !== h) el.innerHTML = h; }
    };
    for (const key of liveCells.keys()) {
      if (live.has(key)) continue;
      const el = cellOf(key), r = rows()[Number(key.split(":")[0])];
      if (el && r) { el.classList.remove("live"); put(el, key, pointTime(r, key.split(":")[1])); }
    }
    for (const [key, ms] of live) {
      const el = cellOf(key);
      if (!el) continue;
      el.classList.add("live");
      put(el, key, ms);
    }
    liveCells = live;
  }

  // ---------- 每帧刷新 ----------
  const ICON_PLAY = '<svg viewBox="0 0 16 16"><path d="M4 2.5v11l9.5-5.5z"/></svg>';
  const ICON_PAUSE = '<svg viewBox="0 0 16 16"><rect x="3.5" y="2.5" width="3.2" height="11" rx="1"/><rect x="9.3" y="2.5" width="3.2" height="11" rx="1"/></svg>';
  function frame() {
    // 拖播放线时，时钟、字幕预览和列表高亮都显示拖到的位置。
    const pos = wave.headPreview() ?? hub.position();
    const clock = U.formatTime(pos, 3);
    if ($("posText").textContent !== clock) { $("posText").textContent = clock; $("screenTc").textContent = clock; }
    const playing = hub.isPlaying() || !!hub.loop;
    if (playing !== frame.playing) { $("playBtn").innerHTML = playing ? ICON_PAUSE : ICON_PLAY; frame.playing = playing; }
    if (hub.isPlaying() && S.mode !== "refine" && !wave.drag) wave.follow(pos);
    wave.draw();
    const range = hub.main ? `${U.formatTime(wave.start)} – ${U.formatTime(Math.min(wave.end, hub.duration))}` : "";
    if ($("rangeText").textContent !== range) $("rangeText").textContent = range;
    if (S.snap) {
      updateLiveList();
      updatePreview(pos);
      updateRefineCard();
      const cr = currentRow(pos);
      if (cr !== S.playingRow || S.playedFor !== cr) {
        // 正在唱的行高亮，已经唱过的行文字变暗。
        const rs = rows();
        for (const el of $("list").children) {
          const i = Number(el.dataset.i), r = rs[i];
          el.classList.toggle("playing", i === cr);
          el.classList.toggle("played", !!r && i !== cr && !r.exempt && r.startMs !== null && r.startMs < pos);
        }
        S.playingRow = cr;
        S.playedFor = cr;
      }
    }
    requestAnimationFrame(frame);
  }

  // ---------- 波形 ----------
  const wave = new Waveform($("wave"), {
    getMarkers: liveMarkers,
    getPending: () => S.runs,
    getPosition: () => hub.position(),
    getLoop: () => hub.loop,
    onSeek: ms => {
      if (S.mode === "refine") exitMode();
      if (S.tapRange && hub.loop) { playTapRange(false, ms); return; }
      hub.seek(ms);
    },
    onPick: (m, e) => {
      if (S.mode === "refine" && (S.refine.index !== m.index || S.refine.point !== m.point)) commitNudge();
      if (e.ctrlKey || e.metaKey) select(m.index, {additive: true});
      else if (e.shiftKey) select(m.index, {range: true});
      else select(m.index);
    },
    onDrop: (m, ms) => {
      if (S.mode === "refine") {
        commitNudge();
        setPoint(m.index, m.point, ms);
        enterRefine(m.index, m.point);
      } else {
        setPoint(m.index, m.point, ms);
      }
    },
    onRowClick: (i, e) => {
      if (S.editing >= 0) return;
      clickRow(i, e);
      scrollToRow(i);
    },
    // 按住 Alt 拖块身：整句移动。拖的行在多选里时，选中的行一起移动。
    planMove: i => {
      if (S.editing >= 0 || S.mode === "tap" || S.mode === "sustain" || !S.snap) return null;
      if (S.mode === "refine") exitMode();
      const group = S.multi.size > 1 && S.multi.has(i) ? selectedIndices() : (select(i, {scroll: false}), [i]);
      scrollToRow(i);
      return group.filter(k => hasTimes(rows()[k]));
    },
    clampMove,
    onMove: (idx, delta) => {
      const lines = U.compactLines(idx.map(i => i + 1));
      const fresh = doShift(idx, delta, `第 ${lines} 行已移动 ${signed(delta)} 毫秒`);
      if (fresh.length) say(`没有移动：第 ${fresh[0].line} 行${U.conflictText(fresh[0].code)}`, true);
    },
  });
  $("wave").addEventListener("dblclick", e => {
    if (S.mode === "tap" || S.mode === "sustain" || S.editing >= 0) return;
    const m = wave._hit(e.offsetX);
    if (m) { enterRefine(m.index, m.point); return; }
    const b = wave.blockAt(e.offsetX, e.offsetY);
    if (b) enterRefine(b.index, "start");
  });

  // ---------- 键盘 ----------
  const typing = el => el && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName)) && !(el.type === "checkbox" || el.type === "radio" || el.type === "range");

  window.addEventListener("keydown", e => {
    if ($("dialog").open) return;
    if (typing(e.target)) return;
    const k = e.key, mod = e.ctrlKey || e.metaKey;

    if (mod && (k === "z" || k === "Z")) { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
    if (mod && (k === "y" || k === "Y")) { e.preventDefault(); redo(); return; }
    if (mod) return;

    if (S.mode === "tap" || S.mode === "sustain") {
      if (e.code === "Space") { e.preventDefault(); if (!e.repeat) tap(e); return; }
      if (k === "l" || k === "L") { e.preventDefault(); if (!e.repeat) toggleTapLoop(); return; }
      if (S.tapRange && (k === "ArrowUp" || k === "ArrowDown")) { e.preventDefault(); moveTapRow(k === "ArrowUp" ? -1 : 1); return; }
      if (k === "ArrowDown") { e.preventDefault(); skipRow(); return; }
      if (k === "ArrowRight" && S.mode === "sustain") { e.preventDefault(); skipTail(); return; }
      if (k === "Backspace") { e.preventDefault(); undo(); return; }
      if (k === "Enter") { e.preventDefault(); togglePlayback(); return; }
      if (k === "Escape") { e.preventDefault(); exitMode(); say("已退出打点"); return; }
      return;
    }

    if (S.mode === "refine") {
      if (k === "ArrowLeft" || k === "ArrowRight") { e.preventDefault(); nudge((k === "ArrowLeft" ? -1 : 1) * (e.shiftKey ? 50 : 10)); return; }
      if (e.code === "Space") { e.preventDefault(); if (hub.loop) { commitNudge(); hub.pause(); } else startLoop(); return; }
      if (k === "Tab") { e.preventDefault(); refineSwitchPoint(); return; }
      if (k === "ArrowUp" || k === "ArrowDown") { e.preventDefault(); refineMoveRow(k === "ArrowUp" ? -1 : 1); return; }
      if (k === "Escape" || k === "Enter") { e.preventDefault(); exitMode(); say("已退出精修"); return; }
      return;
    }

    // 浏览
    if (e.code === "Space") { e.preventDefault(); if (needAudio()) hub.toggle(); return; }
    if (!S.snap) { if (k === "?") showHelp(); return; }
    if (k === "ArrowUp" || k === "ArrowDown") {
      e.preventDefault();
      const show = rowFilter(), dir = k === "ArrowUp" ? -1 : 1;
      let i = S.sel + dir;
      while (i >= 0 && i < rows().length && !show(i)) i += dir;
      if (i < 0 || i >= rows().length) return;
      select(i, {range: e.shiftKey});
      if (!e.shiftKey) listenRow(i);
      return;
    }
    if ((k === "ArrowLeft" || k === "ArrowRight") && e.altKey) { e.preventDefault(); moveTail(k === "ArrowLeft" ? -1 : 1); return; }
    if (k === "ArrowLeft" || k === "ArrowRight") { e.preventDefault(); if (hub.main) hub.seek(hub.position() + (k === "ArrowLeft" ? -1 : 1) * (e.shiftKey ? 5000 : 1000)); return; }
    if (k === "Enter") { e.preventDefault(); listenRow(S.sel); return; }
    if (k === "F2") { e.preventDefault(); startEdit(); return; }
    if (k === "t" || k === "T") { e.preventDefault(); enterTap("tap"); return; }
    if (k === "y" || k === "Y") { e.preventDefault(); enterTap("sustain"); return; }
    if (k === "f" || k === "F") { e.preventDefault(); enterRefine(S.sel, "start"); return; }
    if (k === "Escape") { S.multi.clear(); select(S.sel); return; }
    if (k === "?") { showHelp(); }
  });

  // 鼠标点过的按钮不保留焦点，避免空格再次触发按钮。
  document.addEventListener("mouseup", e => { const b = e.target.closest("button"); if (b && !b.closest("dialog") && !b.closest(".row-edit")) b.blur(); });
  document.addEventListener("change", e => { if (e.target.matches("select, input[type=radio], input[type=checkbox], input[type=range]")) e.target.blur(); });

  function showHelp() {
    const row = (keys, what) => `<tr><td>${keys.map(k => `<kbd>${k}</kbd>`).join(" ")}</td><td>${what}</td></tr>`;
    ask({
      title: "快捷键",
      html: `<table>
        <tr><td colspan="2"><b>浏览</b></td></tr>
        ${row(["空格"], "播放 / 暂停")}${row(["↑", "↓"], "上一句 / 下一句并试听（Shift 多选）")}
        ${row(["←", "→"], "后退 / 前进 1 秒（Shift 5 秒）")}${row(["Enter"], "从选中句前 1 秒试听")}
        ${row(["T"], "打点")}${row(["Y"], "拖音打点")}${row(["F"], "精修选中句的开唱")}${row(["F2"], "编辑歌词和时间")}
        ${row(["Alt+←", "Alt+→"], "挪动尾段切分位置")}${row(["Ctrl+Z", "Ctrl+Y"], "撤销 / 重做")}
        <tr><td colspan="2"><b>打点 / 拖音打点</b></td></tr>
        ${row(["L"], "切换循环本句和连续打点，默认循环本句")}
        ${row(["空格"], "记录开唱（拖音依次记录开唱、尾字开唱、唱完），循环时可在本句重敲")}
        ${row(["↑", "↓"], "循环时换到上一句 / 下一句，保留已记录的时间")}${row(["↓"], "连续打点时跳过本句，留作待打点")}
        ${row(["→"], "拖音打点：跳过本句剩下的尾字开唱和唱完")}${row(["Backspace"], "撤销上一次打点")}
        ${row(["Enter"], "播放 / 暂停")}${row(["Esc"], "退出")}
        <tr><td colspan="2"><b>精修</b></td></tr>
        ${row(["←", "→"], "移动 10 毫秒（Shift 50 毫秒），停手后自动从新标记前重播")}${row(["Tab"], "在开唱、尾字开唱、唱完之间切换")}
        ${row(["↑", "↓"], "上一句 / 下一句")}${row(["空格"], "暂停 / 继续循环")}${row(["Esc"], "退出")}
        <tr><td colspan="2"><b>时间轴</b></td></tr>
        ${row(["拖竖线", "拖块边缘"], "改开唱、尾字开唱或唱完，拖动中列表和预览实时变化，松手记为一步撤销")}
        ${row(["单击歌词块"], "选中并试听")}${row(["双击歌词块"], "精修这句开唱")}${row(["Alt+拖块身"], "整句移动（多选时选中的行一起移动），碰到相邻句停住")}${row(["拖块身", "拖空白"], "平移视图")}
        ${row(["滚轮"], "缩放（Shift 平移）")}${row(["单击空白"], "定位")}
        ${row(["拖播放头"], "拖动中只预览，松手跳转；顶部的红色时间牌总能抓到，拖到边缘视图自动滚动")}
        <tr><td colspan="2"><b>编辑框</b></td></tr>
        ${row(["Enter"], "保存")}${row(["Shift+Enter"], "在光标处拆句")}${row(["Esc"], "取消")}
      </table>`,
      buttons: [{label: "关闭", value: "ok", kind: "primary"}],
    });
  }

  // ---------- 事件绑定 ----------
  /** 分段按钮：点哪个亮哪个。回调返回 false 时不切换。 */
  function segClick(seg, fn) {
    seg.addEventListener("click", e => {
      const b = e.target.closest("button");
      if (!b || b.classList.contains("on")) return;
      if (fn(b) === false) return;
      for (const x of seg.children) x.classList.toggle("on", x === b);
    });
  }
  const list = $("list");
  list.addEventListener("mousedown", e => { if (e.shiftKey || e.detail > 1) e.preventDefault(); });
  list.addEventListener("click", e => {
    const el = e.target.closest(".row");
    if (!el || S.editing >= 0) return;
    clickRow(Number(el.dataset.i), e, e.target.closest(".pt")?.dataset.point);
  });
  /** 单击一行（列表或歌词轨）：打点模式下从这行重新开始，否则选中并试听。point 为点击的尾/止标签。 */
  function clickRow(i, e, point) {
    if (e.ctrlKey || e.metaKey) { select(i, {additive: true}); return; }
    if (e.shiftKey) { select(i, {range: true}); return; }
    if (S.mode === "tap" || S.mode === "sustain") {
      startTapRow(i, true);
      return;
    }
    if (S.mode === "refine") exitMode();
    select(i, {scroll: false});
    const t = point ? pointTime(rows()[i], point) : null;
    if (point && t !== null) hub.play(Math.max(0, t - PREROLL_LISTEN));
    else listenRow(i);
    const at = point ? t : rows()[i].startMs;
    if (at !== null && at !== undefined) wave.reveal(at, 0.3);
  }
  list.addEventListener("dblclick", e => {
    const el = e.target.closest(".row");
    if (!el || S.editing >= 0 || S.mode === "tap" || S.mode === "sustain") return;
    const chip = e.target.closest(".pt");
    enterRefine(Number(el.dataset.i), chip ? chip.dataset.point : "start");
  });

  $("rowTools").addEventListener("click", e => {
    const op = e.target.closest("button")?.dataset.op;
    if (!op || !S.snap) return;
    if (S.mode === "refine" || (S.tapRange && ["exempt", "delete", "merge", "untail"].includes(op))) exitMode();
    if (S.editing >= 0 && op !== "edit") endEdit(true);
    ({
      edit: () => startEdit(), merge: () => mergeNext(), insert: () => insertAfter(), delete: deleteRows,
      exempt: toggleExempt, clear: clearTimes, tailLeft: () => moveTail(-1), tailRight: () => moveTail(1), untail: removeTail,
    })[op]?.();
  });

  $("openAudio").onclick = () => $("audioInput").click();
  $("openLyrics").onclick = () => $("lyricsInput").click();
  $("vocalBtn").onclick = () => $("vocalInput").click();
  $("audioInput").onchange = e => { const f = e.target.files[0]; e.target.value = ""; if (f) openAudio(f); };
  $("lyricsInput").onchange = e => { const f = e.target.files[0]; e.target.value = ""; if (f) openLyrics(f); };
  $("vocalInput").onchange = e => { const f = e.target.files[0]; e.target.value = ""; if (f) openVocal(f); };
  $("vocalRemove").onclick = () => {
    hub.removeVocal(); wave.setBuffer("vocal", null);
    $("vocalName").textContent = "可选 · 波形显示人声更易对点"; $("vocalName").title = "";
    $("vocalRemove").hidden = true; $("vocalControls").hidden = true;
    for (const b of $("wfSeg").children) b.classList.toggle("on", b.dataset.wf === "mix");
  };
  $("balance").oninput = e => hub.setBalance(Number(e.target.value) / 100);
  $("vocalOffset").onchange = e => { const v = Math.round(Number(e.target.value) || 0); hub.setVocalOffset(v); wave.setVocalOffset(v); };
  segClick($("wfSeg"), b => { if (b.dataset.wf === "vocal" && !hub.vocal) return false; wave.setSource(b.dataset.wf); });

  $("playBtn").onclick = () => { if (needAudio()) { if (S.mode === "refine") exitMode(); else togglePlayback(); } };
  segClick($("rateSeg"), b => { hub.setRate(Number(b.dataset.rate)); say(`播放速度 ${b.dataset.rate}×（直接变速，音调随之变化；写入的时间仍是原曲位置）`); });
  $("modeSeg").addEventListener("click", e => {
    const m = e.target.closest("button")?.dataset.mode;
    if (!m) return;
    if (S.editing >= 0) endEdit(true);
    if (m === "browse") { if (S.mode !== "browse") exitMode(); return; }
    if (m === "tap" || m === "sustain") { enterTap(m); return; }
    if (S.mode === "refine") exitMode();
    else if (S.snap && S.sel >= 0) enterRefine(S.sel, "start");
  });
  $("filterSeg").addEventListener("click", e => {
    const f = e.target.closest("button")?.dataset.filter;
    if (!f || !S.snap) return;
    if (f === "pending" && !S.issues.pending.length) { say("没有待打点的行"); return; }
    if (f === "conflict" && !S.issues.conflicts.length) { say("没有冲突"); return; }
    if (S.editing >= 0) endEdit(true);
    if (S.mode === "refine") exitMode();
    S.filter = f;
    reconcileFilter();
    buildMarkers();
    render();
    scrollToRow(S.sel);
  });
  for (const b of document.querySelectorAll("[data-open]")) b.onclick = () => $(b.dataset.open === "audio" ? "audioInput" : "lyricsInput").click();
  $("refWhich").addEventListener("click", e => {
    const p = e.target.closest("button")?.dataset.point;
    if (p && S.refine) enterRefine(S.refine.index, p);
  });
  $("refNudge").addEventListener("click", e => {
    const d = Number(e.target.closest("button")?.dataset.nudge);
    if (d) nudge(d);
  });
  $("compInput").value = S.settings.comp;
  $("compInput").onchange = e => { S.settings.comp = Math.round(Number(e.target.value) || 0); e.target.value = S.settings.comp; saveSettings(); };
  $("calibBtn").onclick = calibrate;
  $("undoBtn").onclick = undo;
  $("redoBtn").onclick = redo;
  $("exportBtn").onclick = exportFlow;
  $("helpBtn").onclick = showHelp;

  const cycle = (lines, label) => {
    if (!lines.length) return;
    const next = lines.find(l => l - 1 > S.sel) ?? lines[0];
    jumpTo(next - 1);
    say(`${label}：第 ${next} 行（共 ${lines.length} 处）`);
  };
  $("pendingBtn").onclick = () => cycle(S.issues.pending, "待打点");
  $("conflictBtn").onclick = () => {
    const lines = [...new Set(S.issues.conflicts.map(c => c.line))].sort((a, b) => a - b);
    cycle(lines, "冲突");
    const codes = S.conflictLines.get(S.sel + 1);
    if (codes) say(`冲突：第 ${S.sel + 1} 行${codes.map(U.conflictText).join("；")}（共 ${lines.length} 处）`);
  };

  for (const b of $("pvSeg").children) b.classList.toggle("on", b.dataset.pv === S.settings.preview);
  $("fadeBox").style.opacity = S.settings.preview === "fade" ? "" : ".45";
  segClick($("pvSeg"), b => { S.settings.preview = b.dataset.pv; saveSettings(); $("fadeBox").style.opacity = b.dataset.pv === "fade" ? "" : ".45"; });
  $("fadeMs").value = S.settings.fadeMs;
  $("fadeMs").onchange = e => { S.settings.fadeMs = Math.max(0, Math.round(Number(e.target.value) || 0)); e.target.value = S.settings.fadeMs; saveSettings(); };
  $("clickOn").checked = S.settings.clickOn;
  hub.clickOn = S.settings.clickOn;
  $("clickOn").onchange = e => { S.settings.clickOn = hub.clickOn = e.target.checked; saveSettings(); };

  $("zoomIn").onclick = () => wave.zoomBy(0.5);
  $("zoomOut").onclick = () => wave.zoomBy(2);
  $("zoomFit").onclick = () => wave.fitAll();

  // 拖入文件
  let dragDepth = 0;
  window.addEventListener("dragenter", e => { if (e.dataTransfer?.types.includes("Files")) { dragDepth++; $("dropOverlay").hidden = false; } });
  window.addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; $("dropOverlay").hidden = true; } });
  window.addEventListener("dragover", e => e.preventDefault());
  window.addEventListener("drop", e => {
    e.preventDefault();
    dragDepth = 0; $("dropOverlay").hidden = true;
    const files = [...(e.dataTransfer?.files || [])];
    // 先载入音频，再载入歌词，这样恢复提示和时长检查都基于音频。
    files.sort((a, b) => (LYRIC_EXT.test(a.name) ? 1 : 0) - (LYRIC_EXT.test(b.name) ? 1 : 0));
    handleFiles(files);
  });

  window.addEventListener("beforeunload", e => {
    if (S.dirty) { saveDraft(); e.preventDefault(); e.returnValue = ""; }
  });
  window.addEventListener("pagehide", () => { if (S.snap) saveDraft(); });

  render();

  // 供自动化检查读取状态。
  globalThis.__lyricTimer = {S, hub, wave, rows, act, select, enterTap, enterRefine, exportFlow, handleFiles};

  render();
  requestAnimationFrame(frame);
})();
