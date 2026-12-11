/* Browser entry point: load this classic script before editor.js. */
(() => {
  "use strict";

  const stamp = String.raw`(\d+):([0-5]\d)(?:\.(\d{2,3}))?`;
  const lineStamp = new RegExp("^\\[" + stamp + "\\]");
  const inlineStamps = () => new RegExp("<" + stamp + ">", "g");

  function milliseconds(match) {
    return (Number(match[1]) * 60 + Number(match[2])) * 1000
      + Number((match[3] || "").padEnd(3, "0"));
  }

  function formatTime(ms) {
    const cs = Math.round(ms / 10);
    const pad = n => String(n).padStart(2, "0");
    return pad(Math.floor(cs / 6000)) + ":" + pad(Math.floor(cs / 100) % 60) + "." + pad(cs % 100);
  }

  function parse(text) {
    const metadata = [], rows = [], warnings = [];
    let offset = 0;
    const lines = text.replace(/^\uFEFF/, "").split(/\r\n?|\n/);
    for (const [i, line] of lines.entries()) {
      if (!line.trim()) continue;
      const shift = line.match(/^\[offset:\s*([+-]?\d+)\s*\]$/i);
      if (shift) {
        offset = Number(shift[1]);
        continue;
      }
      if (/^\[[a-z][\w-]*:[^\]]*\]$/i.test(line)) {
        metadata.push(line);
        continue;
      }
      const starts = [];
      let body = line, match;
      while ((match = lineStamp.exec(body))) {
        starts.push(milliseconds(match));
        body = body.slice(match[0].length);
      }
      const marks = Array.from(body.matchAll(inlineStamps()));
      const lyric = body.replace(inlineStamps(), "");
      const last = marks.at(-1);
      const end = last && last.index + last[0].length === body.length ? last : null;
      const cut = marks.at(end ? -2 : -1);
      const index = cut ? body.slice(0, cut.index).replace(inlineStamps(), "").length : lyric.length;
      if (marks.length > Number(Boolean(end)) + Number(Boolean(cut))) {
        warnings.push({line: i + 1, code: "extra-inline-times"});
      }
      for (const startMs of starts.length ? starts : [null]) {
        const delta = startMs === null ? 0 : startMs - starts[0];
        const tail = marks.length ? {
          index, startMs: cut ? milliseconds(cut) + delta : null,
          endMs: end ? milliseconds(end) + delta : null
        } : null;
        rows.push({text: lyric, startMs, tail, exempt: false});
      }
    }
    for (const row of rows) moveTimes(row, -offset);
    return {document: {version: 1, metadata, rows}, warnings};
  }

  function moveTimes(row, delta) {
    if (row.startMs !== null) row.startMs += delta;
    if (!row.tail) return;
    if (row.tail.startMs !== null) row.tail.startMs += delta;
    if (row.tail.endMs !== null) row.tail.endMs += delta;
  }

  function inspect(doc, durationMs = Infinity) {
    const pending = [], conflicts = [];
    let previous = null;
    doc.rows.forEach((row, index) => {
      if (row.exempt) return;
      const line = index + 1;
      const times = row.tail ? [row.startMs, row.tail.startMs, row.tail.endMs] : [row.startMs];
      if (times.includes(null)) pending.push(line);
      const known = times.filter(t => t !== null);
      if (known.some(t => !Number.isSafeInteger(t) || t < 0 || t > durationMs)) {
        conflicts.push({line, code: "out-of-range"});
      }
      if (known.some((t, i) => i > 0 && t <= known[i - 1])) {
        conflicts.push({line, code: "tail-order"});
      }
      if (row.startMs === null) return;
      if (previous && row.startMs < previous.startMs) conflicts.push({line, code: "line-order"});
      if (previous?.tail?.endMs > row.startMs) conflicts.push({line, code: "overlap"});
      previous = row;
    });
    return {pending, conflicts};
  }

  function estimateStarts(rows) {
    const lyrics = rows.filter(row => !row.exempt);
    let i = 0;
    while (i < lyrics.length) {
      if (lyrics[i].startMs !== null) { i++; continue; }
      const first = i;
      while (i < lyrics.length && lyrics[i].startMs === null) i++;
      const left = lyrics[first - 1]?.startMs;
      const right = lyrics[i]?.startMs;
      const count = i - first;
      for (let j = 0; j < count; j++) {
        if (right === undefined) lyrics[first + j].startMs = (left ?? -2000) + (j + 1) * 2000;
        else if (left === undefined) lyrics[first + j].startMs = Math.round(right * j / count);
        else lyrics[first + j].startMs = Math.round(left + (right - left) * (j + 1) / (count + 1));
      }
    }
  }

  function write(doc, {plain = false, estimate = false, durationMs = Infinity} = {}) {
    const issues = inspect(doc, durationMs);
    if (issues.conflicts.length || (issues.pending.length && !estimate)) {
      return {text: null, ...issues};
    }
    const copy = structuredClone(doc);
    if (issues.pending.length) estimateStarts(copy.rows);
    for (const row of copy.rows) {
      if (plain) row.tail = null;
    }
    const estimated = inspect(copy, durationMs);
    if (estimated.conflicts.length) return {text: null, pending: issues.pending, conflicts: estimated.conflicts};
    // Centisecond serialization can collapse two distinct markers.
    const round = t => Math.round(t / 10) * 10;
    for (const row of copy.rows) {
      if (row.exempt) continue;
      row.startMs = round(row.startMs);
      if (row.tail) {
        if (row.tail.startMs !== null) row.tail.startMs = round(row.tail.startMs);
        if (row.tail.endMs !== null) row.tail.endMs = round(row.tail.endMs);
      }
    }
    const rounded = inspect(copy);
    if (rounded.conflicts.length) return {text: null, pending: issues.pending, conflicts: rounded.conflicts};
    const lines = [...copy.metadata];
    let start = 0;
    for (const row of copy.rows) {
      if (!row.exempt) start = row.startMs;
      let body = row.text;
      if (!row.exempt && row.tail) {
        const {index, startMs, endMs} = row.tail;
        if (startMs !== null) body = body.slice(0, index) + "<" + formatTime(startMs) + ">" + body.slice(index);
        if (endMs !== null) body += "<" + formatTime(endMs) + ">";
      }
      lines.push("[" + formatTime(start) + "]" + body);
    }
    return {text: lines.join("\n"), ...issues};
  }

  globalThis.LyricLrc = Object.freeze({parse, write, inspect, moveTimes});
})();
