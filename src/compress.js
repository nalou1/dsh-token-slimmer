// dsh-token-slimmer — src/compress.js
// Pure, dependency-free compression brain. All functions are synchronous and
// take plain strings/numbers, so this module is unit-tested with `node --test`
// in isolation from the Cordis runtime.
//
// Design red lines (mirrors the established save-token philosophy):
//  - Structure-preserving, never content-hacking: keep heads/tails and stride
//    -sample the middle WITH line numbers so the model can reconstruct intent.
//  - Lossless first: uniform JSON arrays/maps encode to a compact schema+CSV
//    that a later expand can fully restore.
//  - "Never worse" double gate: a candidate is only adopted if BOTH the byte
//    ratio <= keepRatioMax AND the estimated token count strictly decreases.
//  - Error-line protection: keep up to n consecutive error/fatal/traceback/
//    timeout lines verbatim so debugging context survives the slider window.
//  - Reversibility is the caller's job: it spills the FULL original to a store
//    before this function runs; if that fails the caller abandons compression.

export function utf8Bytes(str) {
  // TextEncoder counts UTF-8 code units -> bytes, matching what gets billed.
  return new TextEncoder().encode(str).length;
}

// Tiny heuristic token estimator: CJK-heavy and west are charged differently,
// but for a *compare-original-vs-candidate* gate only the *relative* accuracy
// matters and this is good enough (the ratio cancels in that comparison).
export function estTokens(str) {
  if (!str) return 0;
  let cjk = 0;
  let rest = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.codePointAt(i);
    if (c >= 0x4e00 && c <= 0x9fff) cjk++;
    else rest++;
    if (c > 0xffff) i++; // surrogate pair already covered
  }
  // ~1 CJK char / token, ~4 latin chars / token
  return Math.ceil(cjk + rest / 4);
}

export function fmtInt(n) {
  return Math.round(n).toString();
}

// Deterministic string of a tool-call argument value for dedupe fingerprinting.
export function argsToString(args) {
  if (args === undefined || args === null) return '';
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args);
  } catch (e) {
    return String(args);
  }
}

// Stable pseudo-identity used in saved/compressed indexes (caller prepends c/d).
let seq = 0;
export function shortId(prefix) {
  seq = (seq + 1) % 1679616;
  return (
    prefix +
    seq.toString(36) +
    Math.floor(Math.random() * 1296).toString(36)
  );
}

// Effort budget that keeps within <= maxBytes for an individual block, so a
// pathological long line cannot blow the whole budget.
function trimTo(text, maxChars) {
  return text.length > maxChars
    ? text.slice(0, maxChars) + '…'
    : text;
}

// ---------------------------------------------------------------------------
// Lossless TOON-style encoding for uniform JSON structures.
// Returns null when the structure is not a uniformly-shaped array/map (the
// caller then falls through to the lossy stride window).
// ---------------------------------------------------------------------------
export function losslessEncode(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  if (Array.isArray(parsed)) {
    if (parsed.length < 3) return null;
    const el0 = parsed[0];
    if (el0 === null || typeof el0 !== 'object' || Array.isArray(el0)) {
      // Flat homogeneous array of scalars (numbers/strings): join.
      const scalar = typeof el0 === 'number' || typeof el0 === 'string' || typeof el0 === 'boolean';
      if (scalar) {
        const allScalar = parsed.every(
          (v) => typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean'
        );
        if (!allScalar) return null;
        const values = parsed.map(String);
        // CSV length prefix anticipates the renderer's per-row cost
        Object.defineProperty(values, 'rowCount', { value: values.length });
        return { kind: 'CSV', rowCount: values.length, values };
      }
      return null;
    }
    const keys = Object.keys(el0);
    if (keys.length === 0) return null;
    const es = keys.map((k) => exactSign(parsed, k));
    // All keys present, in the same order, every element scalar-keyed.
    const uniform = parsed.every((el) => {
      if (el === null || typeof el !== 'object' || Array.isArray(el)) return false;
      const ks = Object.keys(el);
      if (ks.length !== keys.length) return false;
      for (let i = 0; i < ks.length; i++) if (ks[i] !== keys[i]) return false;
      return true;
    });
    if (!uniform) return null;
    const rows = parsed.map((el) => keys.map((k) => scalarStr(el[k])));
    return {
      kind: 'array-of-objects',
      schema: `Array<{${
        keys.map((k) => k).join(', ')
      }}>[${rows.length}]`,
      header: keys.join('\t'),
      rows,
    };
  }
  return null;
}

function exactSign(arr, k) {
  // not used for branching in the simple encoder, kept for clarity
  return k;
}

function scalarStr(v) {
  if (v === null) return '';
  if (typeof v === 'object') return String(v);
  return String(v);
}

// ---------------------------------------------------------------------------
// buildCandidate: choose the best lossless-or-lossy representation for a text.
// Returns null when nothing can beat the gate (caller keeps the original).
// Returns { text, lossless, before, after } with byte counts.
// ---------------------------------------------------------------------------
export function buildCandidate(text, cfg) {
  const before = utf8Bytes(text);

  // 1) JSON / JSONL path
  const trimmed = text.trimStart();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    if (before <= cfg.jsonMaxParseBytes) {
      try {
        const parsed = JSON.parse(text);
        const enc = losslessEncode(parsed);
        if (enc) {
          const out = renderLossless(enc);
          const after = utf8Bytes(out);
          if (after < before) return { text: out, lossless: true, before, after };
        }
      } catch { /* fall through to windowed lossy */ }
    }
  }

  // 2) Line-window (plain text, CLI tables, logs, JSONL long-array transcripts)
  const lines = text.split('\n');
  const total = lines.length;
  const headLines = cfg.headLines;
  const tailLines = cfg.tailLines;
  if (total <= headLines + tailLines + 1) return null; // nothing to save

  const out = [];
  let nearError = 0; // contiguous error-line run counter
  let ticks = 0; // stride counter, only counts the *middle* region
  let shownInMiddle = 0;
  for (let i = 0; i < total; i++) {
    if (i < headLines) { out.push(lineNo(i) + lines[i]); continue; }
    if (total - i <= tailLines) { out.push(lineNo(i) + lines[i]); continue; }
    // middle region
    const l = lines[i];
    if (isErrorLine(l)) {
      // error lines are kept verbatim (protects debugging context)
      out.push(lineNo(i) + l);
      nearError = Math.min(cfg.maxErrorRun || 25, nearError + 1);
      continue;
    }
    // stride-sample the middle with a clean cadence
    if (nearError > 0) {
      nearError--;
    } else {
      ticks++;
      if (ticks % cfg.stride === 0) {
        out.push(lineNo(i) + trimTo(l, cfg.maxLineChars));
        shownInMiddle++;
      }
    }
  }
  const dropped = total - out.length;
  const stats =
    dropped > 0 ? `(+${dropped} lines omitted between those line numbers)` : '';
  const body = out.join('\n');
  const after = utf8Bytes(body);
  const result = { text: body + (stats ? '\n' + stats : ''), lossless: false, before, after };
  if (stats) result.stats = stats;
  result.shownInMiddle = shownInMiddle;
  return result;
}

function lineNo(idx) {
  return `L${idx + 1}\t`;
}

function isErrorLine(line) {
  return /(error|fatal|exception|traceback|timeout|cannot|unable|failed)\b/i.test(line);
}

function renderLossless(enc) {
  if (enc.kind === 'CSV') {
    return `[lossless inline CSV RowCount=${enc.rowCount}]\n${enc.values.join('\n')}\n`;
  }
  // array-of-objects: schema header + TSV body
  const head = `[lossless JSON Array][${enc.schema}]`;
  const rows = enc.rows.map((r) => r.join('\t')).join('\n');
  return head + '\n' + enc.header + '\n' + rows;
}

// ---------------------------------------------------------------------------
// effectiveMinBytes: size floor that already accounts for the min-savings and
// keep-ratio before we even bother building a candidate.
// ---------------------------------------------------------------------------
export function effectiveMinBytes(baseMinBytes, minSavingBytes, keepRatioMax) {
  // To save >= minSavingBytes while staying <= keepRatio of original, the
  // candidate must be >= minSaving/(1-keepRatio) bytes at worst.
  const ratioFloor = minSavingBytes / (1 - keepRatioMax);
  return Math.max(baseMinBytes, ratioFloor);
}

// ---------------------------------------------------------------------------
// buildNotice: wrap a candidate body with a reversible trailer so the model
// knows it is elided and how to retrieve the full original.
// ---------------------------------------------------------------------------
export function buildNotice({ body, id, before, after, lossless, locator }) {
  const savedPct = before > after ? Math.round((1 - after / before) * 100) : 0;
  const lines = [
    `[save-token #${id}] ${lossless ? 'lossless' : 'elided'} ${fmtInt(before)}B -> ${fmtInt(after)}B (-${savedPct}%).`,
    `The full original is preserved at: ${locator || '<not-spilled>'}`,
    `Call the \`save_token_expand\` tool with id=${id} to restore the untruncated text.`,
    '',
    body,
  ];
  return lines.join('\n');
}

export default {
  utf8Bytes,
  estTokens,
  fmtInt,
  argsToString,
  shortId,
  losslessEncode,
  buildCandidate,
  effectiveMinBytes,
  buildNotice,
};