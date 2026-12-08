// test/host-smoke.test.js
// Exercises index.js apply() under a mock Cordis host: a real tools-service
// facade and a real spillStore facade. This is the crash-safety + retrieval
// smoke test the user asked for: does the waterfall fire, never crash, replace
// only when strictly better, and always keep the full original recoverable?
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { apply } from '../index.js';

// ---- mock Cordis services --------------------------------------------------

// memory spillStore that records saved texts, with readText for expand
function makeSpillStore() {
  const saved = new Map(); // locator -> content
  let n = 0;
  return {
    saved,
    saveText: async ({ source, suggestedName, content }) => {
      const locator = `spill://${source?.toolName}/${++n}.txt`;
      saved.set(locator, content);
      return { locator, retrievalHint: 'mock: use readText' };
    },
    readText: async (locator) => saved.get(locator),
  };
}

// a tools registry + waterfall dispatcher close to the real dsh-tools service
function makeTools() {
  const registered = new Map();
  const waterfall = {}; // key -> array of [prepend?, fn]
  return {
    registered,
    register(schema, _opts) {
      registered.set(schema.name, schema);
      return () => registered.delete(schema.name);
    },
    on(key, fn, opts) {
      (waterfall[key] = waterfall[key] || []).push([opts?.prepend === true, fn]);
      return () => {};
    },
    // run the execute chain for watermark "tools/post-execute"
    async dispatchPostExecute(exec, result, terminalDecision) {
      const listeners = (waterfall['tools/post-execute'] || []).slice();
      // prepend listeners run in reverse of insertion mirror; simulate: sort
      // so prepend-true run first, in order, then the rest; each awaits next().
      // Simplify: run them as inserted but the LAST one calls terminalDecision.
      let i = 0;
      const next = async () => {
        // real chain: the next listener, ending at terminalDecision
        if (i < listeners.length) {
          const [, fn] = listeners[i++];
          return fn(exec, result, next);
        }
        return terminalDecision;
      };
      return fnChain(listeners, exec, result, terminalDecision);
    },
  };
}

// Build a simple wrapper: exec a waterfall where each fn awaits the next
async function fnChain(listeners, exec, result, terminalDecision) {
  // order: prepend listeners first (they were registered with prepend:true),
  // then the terminal callback last
  const order = [...listeners].sort((a, b) => (a[0] === b[0] ? 0 : a[0] ? -1 : 1));
  let idx = 0;
  const next = async () => {
    if (idx < order.length) {
      const [, fn] = order[idx++];
      return fn(exec, result, next);
    }
    return terminalDecision;
  };
  return next();
}

function makeExec({ name, args, callId, sessionId }) {
  return {
    name,
    arguments: args,
    callId,
    parent: undefined,
    agent: { session: { header: { id: sessionId } } },
  };
}

function textDecision(content) {
  return { kind: 'accept', content: [{ type: 'text', text: content }] };
}

// a small plugin instance bound to mocks
// NOTE: pass `spill: null` to simulate "no spillStore backend" (a default
// parameter would otherwise fabricate a real store and defeat the test).
function boot({ spill, tools } = {}) {
  const logger = { info: () => {}, warn: () => {}, error: () => {} };
  const ctx = {
    on: tools.on.bind(tools),
    get: (k) => (k === 'tools' ? tools : k === 'spillStore' ? spill : undefined),
    logger,
  };
  const dispose = apply(ctx, {});
  return { tools, spill, dispose };
}

// ---- helpers ----------------------------------------------------------------

const BIG_TEXT = Array.from({ length: 400 }, (_, i) => `row_${i} alpha beta gamma delta epsilon data payload ${'x'.repeat(30)}`).join('\n');

test('compression waterfall fires and returns a strictly-smaller accept', async () => {
  const tools = makeTools();
  const spill = makeSpillStore();
  const { dispose } = boot({ tools, spill });
  const exec = makeExec({ name: 'ls_output', args: { path: '/' }, callId: 'c1', sessionId: 's1' });
  const result = { isError: false };
  const before = spill.saved.size;
  const out = await tools.dispatchPostExecute(exec, result, textDecision(BIG_TEXT));
  assert.equal(out.kind, 'accept');
  const outText = out.content[0].text;
  assert.ok(outText.length < BIG_TEXT.length, `elided ${BIG_TEXT.length}B -> ${outText.length}B`);
  assert.ok(outText.startsWith('[save-token #'), 'notice prefix present');
  // spill must have received the full original
  assert.equal(spill.saved.size, before + 1);
  // restore path: find id and expand
  const id = /\[save-token #([a-z0-9]+)\]/.exec(outText)[1];
  const expand = tools.registered.get('save_token_expand');
  const restored = await expand.execute({ id });
  assert.equal(restored.source, spill.saved.keys().next().value);
  assert.equal(restored.text, BIG_TEXT); // full original recovered -> no retrieval loss
  dispose();
});

test('recoverability: every elided id restores the exact original (no 缺漏)', async () => {
  const tools = makeTools();
  const spill = makeSpillStore();
  const { dispose } = boot({ tools, spill });
  const exec = makeExec({ name: 'gen_report', args: {}, callId: 'c2', sessionId: 's1' });
  let lastText = BIG_TEXT;
  for (let i = 0; i < 3; i++) {
    lastText = lastText + '\n' + BIG_TEXT; // bigger each round so it compresses again
    const out = await tools.dispatchPostExecute(exec, { isError: false }, textDecision(lastText));
    const text = out.content[0].text;
    assert.ok(text.startsWith('[save-token #'));
    const id = /\[save-token #([a-z0-9]+)\]/.exec(text)[1];
    const expand = tools.registered.get('save_token_expand');
    const restored = await expand.execute({ id });
    assert.equal(restored.text, lastText, `restore round ${i} must equal exact original`);
  }
  dispose();
});

test('read tool is exempt (write-file-then-read stays intact)', async () => {
  const tools = makeTools();
  const spill = makeSpillStore();
  const { dispose } = boot({ tools, spill });
  const exec = makeExec({ name: 'read', args: { path: '/x' }, callId: 'c3', sessionId: 's1' });
  const out = await tools.dispatchPostExecute(exec, { isError: false }, textDecision(BIG_TEXT));
  assert.equal(out.content[0].text, BIG_TEXT); // untouched
  dispose();
});

test('errored results are never stubbed or compressed below the error floor', async () => {
  const tools = makeTools();
  const spill = makeSpillStore();
  const { dispose } = boot({ tools, spill });
  const exec = makeExec({ name: 'curl', args: {}, callId: 'c4', sessionId: 's1' });
  const errText = 'FATAL: connect refused traceback\n'.repeat(50) + BIG_TEXT;
  const out = await tools.dispatchPostExecute(exec, { isError: true }, textDecision(errText));
  // still compressible? error floor is higher (6000). errText is ~200KB so yes compress.
  const text = out.content[0].text;
  assert.ok(text.startsWith('[save-token #'));
  assert.ok(text.includes('FATAL: connect refused traceback'), 'error lines survive');
  dispose();
});

test('short outputs are untouched (below minBytes)', async () => {
  const tools = makeTools();
  const spill = makeSpillStore();
  const { dispose } = boot({ tools, spill });
  const exec = makeExec({ name: 'whoami', args: {}, callId: 'c5', sessionId: 's1' });
  const short = 'alice\n';
  const out = await tools.dispatchPostExecute(exec, { isError: false }, textDecision(short));
  assert.equal(out.content[0].text, short);
  dispose();
});

test('no-spill backend keeps compression off (reversibility first)', async () => {
  const tools = makeTools();
  const { dispose } = boot({ tools, spill: null });
  const exec = makeExec({ name: 'big_nospill', args: {}, callId: 'c6', sessionId: 'sN' });
  const out = await tools.dispatchPostExecute(exec, { isError: false }, textDecision(BIG_TEXT));
  assert.equal(out.content[0].text, BIG_TEXT); // untouched because no store = can't reverse
  dispose();
});

test('statistics tool reports sane counters', async () => {
  const tools = makeTools();
  const spill = makeSpillStore();
  // unique tool name avoids collision with the module-scoped dedupe fingerprint
  const { dispose } = boot({ tools, spill });
  const exec = makeExec({ name: 'big_stats', args: {}, callId: 'c7', sessionId: 'sS' });
  await tools.dispatchPostExecute(exec, { isError: false }, textDecision(BIG_TEXT));
  const stats = tools.registered.get('token_slimmer_stats');
  const s = await stats.execute({});
  assert.equal(typeof s.compressed, 'number');
  assert.ok(s.compressed >= 1, `expected >=1 compressed, got ${s.compressed}`);
  assert.ok(s.savedBytes > 0);
  dispose();
});

test("render contract: render(args, value) — expand restores FULL text, stats renders the object (not the args)", async () => {
  const tools = makeTools();
  const spill = makeSpillStore();
  const { dispose } = boot({ tools, spill });
  const exec = makeExec({ name: 'gen_render', args: { q: 1 }, callId: 'c8', sessionId: 'sR' });

  // trigger one compression so an id is memorable
  const out = await tools.dispatchPostExecute(exec, { isError: false }, textDecision(BIG_TEXT));
  const text = out.content[0].text;
  assert.ok(text.startsWith('[save-token #'));
  const id = /\[save-token #([a-z0-9]+)\]/.exec(text)[1];

  // -- expand.render(args, value) must use the VALUE (the restored original),
  //    not the args ({ id }) — the bug that rendered `[object Object]`.
  const expand = tools.registered.get('save_token_expand');
  assert.ok(expand.output && typeof expand.output.render === 'function');
  const restored = await expand.execute({ id });
  assert.equal(restored.text, BIG_TEXT);
  const block = expand.output.render({ id }, restored);
  assert.equal(block[0].type, 'text');
  assert.equal(block[0].text, BIG_TEXT, 'render must surface the full original, not String(args)');

  // -- stats.render(args, value) must JSON-stringify the stats object
  //    (value), not the empty args `{}`.
  const statsTool = tools.registered.get('token_slimmer_stats');
  assert.ok(statsTool.output && typeof statsTool.output.render === 'function');
  const statsValue = await statsTool.execute({});
  const sBlock = statsTool.output.render({}, statsValue);
  const parsed = JSON.parse(sBlock[0].text);
  assert.ok(parsed.compressEnabled !== undefined, 'stats render must carry the config/counters object');
  assert.ok(typeof parsed.compressed === 'number');

  dispose();
});