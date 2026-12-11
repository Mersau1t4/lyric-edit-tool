(() => {
  "use strict";

  const lrc = globalThis.LyricLrc;
  if (!lrc) throw new Error("Load src/lrc.js before src/editor.js");

  const segmenter = new Intl.Segmenter(undefined, {granularity: "grapheme"});
  function defaultTailIndex(text) {
    const word = /[A-Za-z]+(?:['’\-][A-Za-z]+)*[\p{P}\s]*$/u.exec(text);
    if (word) return word.index;
    const parts = Array.from(segmenter.segment(text));
    return parts.findLast(p => /[^\p{P}\s]/u.test(p.segment))?.index ?? 0;
  }

  function next(state, from) {
    const index = state.document.rows.findIndex((row, i) => i >= from && !row.exempt);
    state.cursor = {index, point: "start"};
  }

  function compensatedTime(heardMs, compensationMs, rate = 1) {
    if (![heardMs, compensationMs, rate].every(Number.isFinite) || rate <= 0) throw new RangeError("Invalid clock");
    return Math.max(0, Math.round(heardMs - compensationMs * rate));
  }

  function loopRange(pointMs, durationMs) {
    return [Math.max(0, pointMs - 1000), Math.min(durationMs, pointMs + 2000)];
  }

  function create(document, {durationMs = Infinity} = {}) {
    let state = {document: structuredClone(document), cursor: {index: -1, point: "start"}, mode: "normal"};
    const past = [], future = [];

    // All edits work on a draft. A failed edit leaves the document and history intact.
    function edit(change) {
      const draft = structuredClone(state);
      change(draft);
      past.push(state);
      if (past.length > 100) past.shift();
      future.length = 0;
      state = draft;
    }

    function begin(index = 0, mode = "normal") {
      if (!["normal", "sustain"].includes(mode)) throw new RangeError("Unknown mode");
      if (!Number.isInteger(index) || index < 0) throw new RangeError("Invalid row index");
      state = {...state, mode};
      next(state, index);
    }

    function tap(heardMs, compensationMs = 0, rate = 1) {
      if (state.cursor.index < 0) return false;
      const ms = compensatedTime(heardMs, compensationMs, rate);
      if (ms > durationMs) throw new RangeError("Position outside audio");
      edit(draft => {
        const {index, point} = draft.cursor;
        const row = draft.document.rows[index];
        if (point === "start") {
          row.startMs = ms;
          if (draft.mode === "sustain") {
            row.tail = {index: row.tail?.index ?? defaultTailIndex(row.text), startMs: null, endMs: null};
            draft.cursor.point = "tail";
          } else {
            next(draft, index + 1);
          }
        } else if (point === "tail") {
          row.tail.startMs = ms;
          draft.cursor.point = "end";
        } else {
          row.tail.endMs = ms;
          next(draft, index + 1);
        }
      });
      return true;
    }

    function skip(remainingTail = false) {
      if (state.cursor.index < 0 || (remainingTail && state.cursor.point === "start")) return false;
      edit(draft => {
        const index = draft.cursor.index;
        const row = draft.document.rows[index];
        if (!remainingTail) row.startMs = null;
        row.tail = null;
        next(draft, index + 1);
      });
      return true;
    }

    function shift(indices, deltaMs) {
      if (!Number.isSafeInteger(deltaMs)) throw new RangeError("Expected integer milliseconds");
      const draft = structuredClone(state);
      for (const i of new Set(indices)) {
        const row = draft.document.rows[i];
        if (!row) throw new RangeError("Unknown row");
        if (!row.exempt) lrc.moveTimes(row, deltaMs);
      }
      const issues = lrc.inspect(draft.document, durationMs);
      if (!issues.conflicts.length) edit(s => { s.document = draft.document; });
      return issues;
    }

    function setText(index, text) {
      edit(draft => {
        const row = draft.document.rows[index];
        if (row.tail) {
          const length = Array.from(segmenter.segment(row.text.slice(row.tail.index))).length;
          const parts = Array.from(segmenter.segment(text));
          row.tail.index = parts[Math.max(0, parts.length - length)]?.index ?? text.length;
        }
        row.text = text;
      });
    }

    function restore(from, to) {
      if (!from.length) return false;
      to.push(state);
      state = from.pop();
      return true;
    }

    return Object.freeze({
      snapshot: () => structuredClone(state), begin, tap, skip, shift, setText, edit,
      inspect: () => lrc.inspect(state.document, durationMs),
      exportLrc: options => lrc.write(state.document, {...options, durationMs}),
      undo: () => restore(past, future), redo: () => restore(future, past)
    });
  }

  globalThis.LyricEditor = Object.freeze({create, compensatedTime, loopRange, defaultTailIndex});
})();
