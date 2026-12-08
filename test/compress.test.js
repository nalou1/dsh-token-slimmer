// dsh-token-slimmer — test/compress.test.js
// Plain `node --test` unit suite for the pure compression brain (src/compress.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  utf8Bytes,
  estTokens,
  argsToString,
  losslessEncode,
  buildCandidate,
  effectiveMinBytes,
  buildNotice,
} from '../src/compress.js';

const CFG = {
  headLines: 60,
  tailLines: 40,
  stride: 25,
  maxLineChars: 200,
  maxErrorRun: 25,
  jsonMaxParseBytes: 524288,
};

function manyLines(n, fill = 'Lorem ipsum dolor sit amet consectetur adipiscing elit row') {
  return Array.from({ length: n }, (_, i) => `row_${i} ${fill}`).join('\n');
}

test('utf8Bytes counts bytes', () => {
  assert.equal(utf8Bytes('abc'), 3);
  assert.equal(utf8Bytes('😀'), 4); // surrogate pair = 4 bytes
  assert.equal(utf8Bytes('中'), 3);
});

test('estTokens counts CJK heavy and latin separately', () => {
  assert.ok(estTokens('a'.repeat(4000)) > 0);
  // a long CJK string costs more tokens than the same *byte* latin string
  const latin = estTokens('a'.repeat(2000));
  const cjk = estTokens('中'.repeat(1000)); // 1000 CJK chars = 1000 bytes, ~1000 tokens
  assert.ok(cjk >= latin * 0.9, `cjk~=${cjk}, latin~=${latin}`);
});

test('argsToString deterministic', () => {
  assert.equal(argsToString(undefined), '');
  assert.equal(argsToString('hello world'), 'hello world');
  assert.equal(argsToString({ a: 1, b: [2, 3] }), JSON.stringify({ a: 1, b: [2, 3] }));
});

// --- lossless TOON-style encoding ------------------------------------------
test('losslessEncode uniform array-of-objects -> schema + header + TSV rows', () => {
  const parsed = [
    { name: 'a', price: 1 },
    { name: 'b', price: 2 },
    { name: 'c', price: 3 },
  ];
  const enc = losslessEncode(parsed);
  assert.ok(enc);
  assert.equal(enc.kind, 'array-of-objects');
  assert.equal(enc.header, 'name\tprice');
  assert.equal(enc.rows.length, 3);
});

test('losslessEncode array-of-scalars -> CSV rows', () => {
  const enc = losslessEncode([1, 2, 3, 4, 5]);
  assert.ok(enc);
  assert.equal(enc.kind, 'CSV');
  assert.equal(enc.rowCount, 5);
  assert.equal(enc.values.length, 5);
});

test('losslessEncode non-uniform -> null (falls through to lossy window)', () => {
  assert.equal(losslessEncode([{ a: 1 }, { b: 2 }]), null);
  assert.equal(losslessEncode([1, 'x', { a: 1 }]), null);
  assert.equal(losslessEncode(undefined), null);
  assert.equal(losslessEncode('nope'), null);
});

// --- buildCandidate ---------------------------------------------------------
test('short text -> null (nothing to save)', () => {
  assert.equal(buildCandidate('hello world', CFG), null);
});

test('long uniform text is wedged to head+stride+tail, strictly smaller bytes', () => {
  const text = manyLines(300);
  const cand = buildCandidate(text, CFG);
  assert.ok(cand);
  assert.deepEqual(cand.lossless, false);
  assert.ok(cand.after < cand.before, `after=${cand.after} should be < before=${cand.before}`);
  // preserves the first and last visible row
  assert.ok(cand.text.includes('row_0 '));
  assert.ok(cand.text.includes('row_299 '));
  // line numbers let the model reconstruct intent
  assert.ok(/L\d+\t/.test(cand.text));
});

test('window keeps error lines verbatim across the skipped region', () => {
  // big text with an error line buried in the middle (past headLines)
  const body = Array.from({ length: 200 }, (_, i) => (i === 100 ? 'FATAL: something crashed traceback' : `row_${i} normal payload`));
  const text = body.join('\n');
  const cand = buildCandidate(text, CFG);
  assert.ok(cand);
  assert.ok(cand.text.includes('FATAL: something crashed traceback'), 'error line must survive the slider');
});

test('lossy candidate reports how many lines were dropped', () => {
  const text = manyLines(400);
  const cand = buildCandidate(text, CFG);
  assert.ok(cand);
  const m = /(\d+) lines omitted/.exec(cand.stats || '');
  assert.ok(m, 'expect a "N lines omitted" stat, got: ' + cand.stats);
  assert.ok(Number(m[1]) > 0);
});

test('uniform JSON array compresses losslessly with a schema header', () => {
  const arr = Array.from({ length: 60 }, (_, i) => ({ model: 'm' + i, price: i }));
  const text = JSON.stringify(arr);
  const cand = buildCandidate(text, CFG);
  assert.ok(cand);
  assert.equal(cand.lossless, true);
  assert.ok(cand.after < cand.before);
  assert.ok(/\[lossless JSON Array\]/.test(cand.text));
});

// --- effectiveMinBytes -------------------------------------------------------
test('effectiveMinBytes accounts for keep-ratio and min-savings', () => {
  const out = effectiveMinBytes(1400, 500, 0.72);
  // 500 / (1 - 0.72) = 500 / 0.28 = 1785.7 -> max(1400, 1785.7) ~ 1786
  assert.ok(out >= 1785 && out <= 1787);
});

// --- buildNotice --------------------------------------------------------------
test('buildNotice tags the win and a hidden lossless/elided marker', () => {
  const notice = buildNotice({
    body: 'abc',
    id: 'cabc',
    before: 1000,
    after: 400,
    lossless: false,
    locator: 'spill://x.txt',
  });
  assert.ok(notice.includes('[save-token #cabc]'));
  assert.ok(notice.includes('spill://x.txt'));
  assert.ok(notice.includes('-60%')); // 1000 -> 400
});