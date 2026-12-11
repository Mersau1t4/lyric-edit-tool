/* 页面用的小工具：编码识别、时间格式、冲突说明。可在 Node 中加载测试。 */
(() => {
  "use strict";

  /** 字节 → 文本：识别 BOM、UTF-8，再在 GBK 与 Shift-JIS 之间判断。 */
  function decodeBytes(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (u8[0] === 0xEF && u8[1] === 0xBB && u8[2] === 0xBF) return {text: new TextDecoder("utf-8").decode(u8.subarray(3)), encoding: "UTF-8"};
    if (u8[0] === 0xFF && u8[1] === 0xFE) return {text: new TextDecoder("utf-16le").decode(u8.subarray(2)), encoding: "UTF-16"};
    if (u8[0] === 0xFE && u8[1] === 0xFF) return {text: new TextDecoder("utf-16be").decode(u8.subarray(2)), encoding: "UTF-16"};
    const attempt = enc => { try { return new TextDecoder(enc, {fatal: true}).decode(u8); } catch { return null; } };
    const utf8 = attempt("utf-8");
    if (utf8 !== null) return {text: utf8, encoding: "UTF-8"};
    const sjis = attempt("shift_jis");
    const gbk = attempt("gb18030");
    // 日文几乎总带平假名；GBK 中文误按 Shift-JIS 解码时很少出现平假名。
    const hiragana = s => (s.match(/[ぁ-ゖ]/g) || []).length;
    if (sjis !== null && hiragana(sjis) >= 2) return {text: sjis, encoding: "Shift-JIS"};
    if (gbk !== null) return {text: gbk, encoding: "GBK"};
    if (sjis !== null) return {text: sjis, encoding: "Shift-JIS"};
    return {text: new TextDecoder("utf-8").decode(u8), encoding: "UTF-8（有无法识别的字符）"};
  }

  /** 毫秒 → mm:ss.xx（digits=2）或 mm:ss.xxx（digits=3）。null 显示为占位。 */
  function formatTime(ms, digits = 2) {
    if (ms === null || ms === undefined || !Number.isFinite(ms)) return digits === 3 ? "--:--.---" : "--:--.--";
    const unit = digits === 3 ? 1 : 10;
    const per = 1000 / unit;
    const n = Math.round(Math.max(0, ms) / unit);
    const pad = (v, w = 2) => String(v).padStart(w, "0");
    return pad(Math.floor(n / (60 * per))) + ":" + pad(Math.floor(n / per) % 60) + "." + pad(n % per, digits);
  }

  /** 用户输入的时间：mm:ss.xx / mm:ss.xxx / mm:ss / 秒数。失败返回 null。 */
  function parseTimeInput(str) {
    const s = String(str).trim().replace("：", ":").replace("．", ".");
    const frac = f => (f ? Math.round(Number(f) * 10 ** (3 - f.length)) : 0);
    let m = s.match(/^(\d{1,3}):(\d{1,2})(?:\.(\d{1,3}))?$/);
    if (m) return Number(m[2]) >= 60 ? null : Number(m[1]) * 60000 + Number(m[2]) * 1000 + frac(m[3]);
    m = s.match(/^(\d+)(?:\.(\d{1,3}))?$/);
    return m ? Number(m[1]) * 1000 + frac(m[2]) : null;
  }

  /** 平移量：-200、−200、+150、200ms。失败返回 null。 */
  function parseShift(str) {
    const s = String(str).trim().replace(/[−–—－]/g, "-").replace(/＋/g, "+").replace(/\s*(ms|毫秒)$/i, "");
    return /^[+-]?\d+$/.test(s) ? parseInt(s, 10) : null;
  }

  const CONFLICT_TEXT = {
    "line-order": "开唱早于上一句",
    "overlap": "上一句唱完晚于本句开唱",
    "tail-order": "本句开唱、尾字、唱完的顺序不对",
    "out-of-range": "时间超出音频范围",
  };
  const conflictText = code => CONFLICT_TEXT[code] || code;

  const WARNING_TEXT = {
    "extra-inline-times": "这一行的逐字时间多于两个，只保留了尾字开唱和唱完",
  };
  const warningText = w => `第 ${w.line} 行：${WARNING_TEXT[w.code] || w.code}`;

  /** [1,2,3,5,7,8] → "1–3、5、7–8"，过长时截断。 */
  function compactLines(nos) {
    const s = [...new Set(nos)].sort((a, b) => a - b);
    const parts = [];
    for (let i = 0; i < s.length; i++) {
      let j = i;
      while (j + 1 < s.length && s[j + 1] === s[j] + 1) j++;
      parts.push(j > i ? `${s[i]}–${s[j]}` : `${s[i]}`);
      i = j;
    }
    return parts.length > 8 ? parts.slice(0, 8).join("、") + ` 等共 ${s.length}` : parts.join("、");
  }

  /** 合句时，两端都是拉丁字母或数字才补空格。 */
  function joinText(a, b) {
    if (!a) return b;
    if (!b) return a;
    return /[A-Za-z0-9,.!?'’)]$/.test(a) && /^[A-Za-z0-9('‘]/.test(b) ? a + " " + b : a + b;
  }

  /** 文本中按字（字素）划分的边界位置，用于挪动尾段切分点。 */
  const segmenter = new Intl.Segmenter(undefined, {granularity: "grapheme"});
  function boundaries(text) {
    const out = [];
    for (const p of segmenter.segment(text)) out.push(p.index);
    out.push(text.length);
    return out;
  }

  globalThis.PageUtil = Object.freeze({decodeBytes, formatTime, parseTimeInput, parseShift, conflictText, warningText, compactLines, joinText, boundaries});
})();
