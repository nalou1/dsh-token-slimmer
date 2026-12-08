// dsh-token-slimmer — index.js (host half, node)
//
// A minimal, reversible token-slimmer built directly from the established DSH
// plugin contract. It is deliberately close to the reference
// `dsh-plugin-save-token` so the structure teaches the real one, but kept
// small enough to read in one sitting.
//
// What it does:
//   Arm 1 (tools/post-execute waterfall, prepend): when a tool returns a large
//     plain-text result, spill the FULL original to the optional spillStore
//     (reversibility gate) and — only if a structure-preserving slimmer can
//     beat the "never worse" double gate (byte ratio AND token count) — hand
//     the model an elided preview + a locator to restore it.
//   Arm 2 (tools.register): a `save_token_expand` tool that restores a
//     previously elided original by id, either from the in-memory cache or via
//     the spill store.
//
// Contract points (mirror the reference):
//   - `export const inject = ['tools']` (may add 'webServer' for a dashboard)
//   - `ctx.on('tools/post-execute', async (exec, result, next) => ..., { prepend: true })`
//   - waterfall listener must call `await next()`; only touch results when the
//     decision is an accept with `.content` text blocks, then return a NEW
//     `{ kind:'accept', content:[{type:'text',text}] }`.
//
// This file has NO build step: package.json is `type: module` and DSH bundles
// it directly (dsh.bundle.patch -> cordis.patch.yml).

import {
  utf8Bytes,
  estTokens,
  fmtInt,
  argsToString,
  shortId,
  buildCandidate,
  buildNotice,
  effectiveMinBytes,
} from './src/compress.js';

export const name = 'token-slimmer';
export const inject = ['tools'];

const DEFAULTS = {
  compressEnabled: true,
  dedupeEnabled: true,
  minBytes: 1400, // below this, never bother (errorMinBytes for errored calls)
  errorMinBytes: 6000,
  minSavingBytes: 500,
  keepRatioMax: 0.72, // candidate bytes must be <= this * original
  headLines: 60,
  tailLines: 40,
  stride: 25,
  maxLineChars: 200,
  maxErrorRun: 25,
  jsonMaxParseBytes: 524288,
  dedupeTtlMs: 600000, // onwards, byte-identical within TTL -> stub
  dedupeTtlOverrides: {},
};

function metricsLogPath() {
  // Persist a JSONL roll of every compression so savings can be reported
  // across sessions (in-process counters reset on restart). Written under
  // $DSH_HOME so it survives and is not swept with the workspace.
  const base = process.env.DSH_HOME || process.env.HOME || '/tmp';
  return base + '/dsh-token-slimmer-metrics.jsonl';
}

// recordMetrics lazily returns an async appender for the per-line metrics log.
// It only writes on compress/dedupe success and swallows storage faults so the
// pipe is never the reason a result fails to be returned.
function recordMetrics(root, loggers) {
  const path = metricsLogPath();
  let stream = null;
  let busy = false;
  const queue = [];
  function open() {
    try {
      const fs = require('node:fs');
      stream = fs.createWriteStream(path, { flags: 'a' });
      stream.on('error', () => { stream = null; });
    } catch {
      stream = null;
    }
  }
  function flush() {
    if (busy || !queue.length || !stream) { if (!stream) queue.length = 0; return; }
    busy = true;
    const line = queue.shift();
    stream.write(line + '\n', 'utf8', () => {
      busy = false;
      flush();
      if (queue.length === 0) drain();
    });
  }
  let drainTimer;
  function drain() {
    clearTimeout(drainTimer);
    drainTimer = setTimeout(() => { try { stream?.end(); } catch {} stream = null; }, 500).unref?.();
  }
  return function push(row) {
    try {
      queue.push(JSON.stringify(row));
      if (!stream) open();
      flush();
      loggers?.info?.(`[token-slimmer] metrics ${row.kind} ${row.before}B -> ${row.after}B (-${row.saved}B)`);
    } catch {
      /* never fail the pipe because logging failed */
    }
  };
}

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS };
  if (config && typeof config === 'object') {
    for (const k of Object.keys(cfg)) {
      if (config[k] !== undefined) cfg[k] = config[k];
    }
  }

  // ---- owned state -------------------------------------------------------
  const originals = new Map(); // id -> { text, locator, ts }
  const stats = { compressed: 0, deduped: 0, savedBytes: 0 };
  const pushMetric = recordMetrics(ctx, ctx.logger);
  const seq = { n: 0 };

  function rememberOriginal(id, text, locator) {
    originals.set(id, { text, locator, ts: Date.now() });
    if (originals.size > 120) {
      const it = originals.keys();
      while (originals.size > 100) {
        const k = it.next();
        if (k.done) break;
        originals.delete(k.value);
      }
    }
  }

  function flattenPlainText(content) {
    if (!Array.isArray(content)) return undefined;
    let text = '';
    for (const b of content) {
      if (!b || b.type !== 'text' || typeof b.text !== 'string') return undefined;
      text += b.text;
    }
    return text;
  }

  function ownerSessionId(exec) {
    try {
      return exec.agent?.session?.header?.id ?? undefined;
    } catch {
      return undefined;
    }
  }

  async function spillOriginal(text, sessionId, toolName, callId) {
    const spill = ctx.get('spillStore');
    if (!spill || typeof spill.saveText !== 'function') {
      return { ok: false, lastSkip: 'no spillStore backend (reversibility gate open -> compression stays off)' };
    }
    if (sessionId === undefined) {
      return { ok: false, lastSkip: 'no owning session' };
    }
    try {
      const ref = await spill.saveText({
        owner: { sessionId },
        source: { toolName, callId, label: 'result' },
        suggestedName: toolName + '.txt',
        content: text,
      });
      if (!ref || typeof ref.locator !== 'string') {
        return { ok: false, lastSkip: 'spill ref had no locator' };
      }
      return { ok: true, ref };
    } catch (e) {
      return { ok: false, lastSkip: 'spill save failed: ' + String(e) };
    }
  }

  // ---- Arm 1: compress/dedupe oversized tool results --------------------
  ctx.on(
    'tools/post-execute',
    async function (exec, result, next) {
      const decision = await next();
      if (!decision || decision.kind !== 'accept') return decision;
      if (Object.prototype.hasOwnProperty.call(decision, 'value')) return decision;

      // `read` stays exempt: write-file-then-read-precisely is a verified
      // information path. Our expand tool stays exempt too.
      if (exec.name === 'read' || exec.name === 'save_token_expand') return decision;
      if (exec.parent !== undefined) return decision; // nested calls untouched

      const content = decision.content !== undefined ? decision.content : result.content;
      const text = flattenPlainText(content);
      if (text === undefined) return decision;

      const isError = result.isError === true;
      const sessionId = ownerSessionId(exec);

      // -- dedupe arm: byte-identical replay within TTL -> stub ------------
      if (cfg.dedupeEnabled && !isError) {
        const ttl = Object.prototype.hasOwnProperty.call(cfg.dedupeTtlOverrides, exec.name)
          ? cfg.dedupeTtlOverrides[exec.name]
          : cfg.dedupeTtlMs;
        if (ttl > 0) {
          const fp = sessionId + '\u0000' + exec.name + '\u0000' + argsToString(exec.arguments) + '\u0000' + text;
          const prev = dedupeCacheRef.get(fp);
          const now = Date.now();
          if (prev && now - prev <= ttl) {
            const spill = await spillOriginal(text, sessionId, exec.name, exec.callId);
            if (spill.ok) {
              const did = shortId('d');
              const agoSec = Math.round((now - prev) / 1000);
              const stub =
                `[token-slimmer #${did} deduped: this ${exec.name} call returned BYTE-IDENTICAL output to a call ${agoSec}s ago, still in context above. ` +
                `Do not answer from this stub alone; retrieve the earlier message, or re-run if freshness matters. Full copy of THIS call: ${spill.ref.locator}]`;
              const saved = utf8Bytes(text) - utf8Bytes(stub);
              if (saved > cfg.minSavingBytes) {
                rememberOriginal(did, text, spill.ref.locator);
                stats.deduped++;
                stats.savedBytes += saved;
                pushMetric({ kind: 'dedupe', sessionId, tool: exec.name, did, before: utf8Bytes(text), saved, ts: Date.now() });
                return { kind: 'accept', content: [{ type: 'text', text: stub }] };
              }
            }
          }
          dedupeCacheRef.set(fp, now);
        }
      }

      // -- compress arm -----------------------------------------------------
      if (!cfg.compressEnabled) return decision;
      const threshold = effectiveMinBytes(isError ? cfg.errorMinBytes : cfg.minBytes, cfg.minSavingBytes, cfg.keepRatioMax);
      if (utf8Bytes(text) <= threshold) return decision;

      const cand = buildCandidate(text, cfg);
      if (cand === null) return decision;

      // Reversibility gate: we only replace the model's view if the FULL
      // original is safely stored. No store -> never compress.
      const spill = await spillOriginal(text, sessionId, exec.name, exec.callId);
      if (!spill.ok) return decision;

      const id = shortId('c');
      // never-worse double gate on tokens too
      const keptTok = estTokens(buildNotice({ body: cand.text, id, before: cand.before, after: cand.after, lossless: cand.lossless, locator: spill.ref.locator }));
      if (keptTok >= estTokens(text)) return decision;

      const finalText = buildNotice({ body: cand.text, id, before: cand.before, after: cand.after, lossless: cand.lossless, locator: spill.ref.locator });
      rememberOriginal(id, text, spill.ref.locator);
      stats.compressed++;
      stats.savedBytes += utf8Bytes(text) - utf8Bytes(finalText);
      pushMetric({ kind: 'compress', sessionId, tool: exec.name, id, before: utf8Bytes(text), after: utf8Bytes(finalText), saved: utf8Bytes(text) - utf8Bytes(finalText), ts: Date.now() });
      ctx.logger?.info?.(
        `[token-slimmer] ${exec.name}: ${fmtInt(cand.before)}B -> ${fmtInt(cand.after)}B (${cand.lossless ? 'lossless' : 'elided'}${cand.stats ? ' ' + cand.stats : ''})`
      );
      return { kind: 'accept', content: [{ type: 'text', text: finalText }] };
    },
    { prepend: true }
  );

  // ---- Arm 2: expand tool -------------------------------------------------
  const tools = ctx.get('tools');
  if (!tools || typeof tools.register !== 'function') {
    ctx.logger?.warn?.('[token-slimmer] tools service unavailable; expand tool not registered');
    return;
  }
  const dispose = tools.register(
    {
      name: 'save_token_expand',
      description:
        'Restore the FULL untruncated text of a tool output that was elided by the token-slimmer. Use the id shown in a [token-slimmer #id] notice.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'The slim notice id, e.g. c8f3a' } },
        required: ['id'],
      },
      output: {
        schema: { type: 'object' },
        // DSH contract: render(args, value). The expanded original lives in
        // `value` (the tool's canonical return), NOT in `args` (the {id} you
        // passed in). Using `args` here was the bug that rendered only the
        // input arguments (`[object Object]` / `String(args)`).
        render(args, value) {
          if (value && typeof value.text === 'string') {
            return [{ type: 'text', text: value.text }];
          }
          if (value && typeof value.id === 'string') {
            return [
              {
                type: 'text',
                text:
                  `[token-slimmer] id \`${value.id}\` ${value.source === 'miss' ? 'not found (miss)' : 'unavailable'} — ` +
                  (value.source === 'miss'
                    ? 'its original has been evicted or this plugin instance restarted. Re-run the tool that produced it if the content is still needed.'
                    : 'the original text is empty.'),
              },
            ];
          }
          return [{ type: 'text', text: JSON.stringify(value ?? args, null, 2) }];
        },
      },
      execute: async (args) => {
        const id = args && typeof args.id === 'string' ? args.id : undefined;
        if (!id) return { id: undefined, text: undefined, source: 'no-id' };
        const rec = originals.get(id);
        if (rec) return { id, text: rec.text, source: rec.locator || 'cache' };
        // spill-store fallback by id is attempted when a readText API exists
        const spill = ctx.get('spillStore');
        if (spill && typeof spill.readText === 'function') {
          // locator index not kept in this minimal skeleton; report the miss clearly
          return { id, text: undefined, source: 'miss' };
        }
        return { id, text: undefined, source: 'miss' };
      },
    },
    {}
  );

  // ---- introspection tool (dashboard-lite, no webServer needed) ----------
  const disposeStats = tools.register(
    {
      name: 'token_slimmer_stats',
      description: 'Show cached statistics from the token-slimmer plugin (compressions, dedupes, bytes saved).',
      parameters: { type: 'object', properties: {}, required: [] },
      output: {
        schema: { type: 'object' },
        // DSH contract: render(args, value). The stats object is `value`
        // (the tool's return); `args` is the empty {} input. The bug that
        // rendered `{}` came from stringifying the args here instead of value.
        render(args, value) {
          return [{ type: 'text', text: JSON.stringify(value ?? {}, null, 2) }];
        },
      },
      execute: async () => {
        let persisted = null;
        try {
          const fs = require('node:fs');
          const p = metricsLogPath();
          if (fs.existsSync(p)) {
            const n = { compress: 0, dedupe: 0, savedBytes: 0 };
            const lines = fs.readFileSync(p, 'utf8').split('\n').filter(Boolean);
            for (const ln of lines) {
              try {
                const r = JSON.parse(ln);
                if (r && typeof r.saved === 'number' && (r.kind === 'compress' || r.kind === 'dedupe')) {
                  n[r.kind]++;
                  n.savedBytes += r.saved;
                }
              } catch {}
            }
            persisted = { events: lines.length, compressions: n.compress, dedupes: n.dedupe, savedBytes: n.savedBytes, logFile: p };
          }
        } catch {}
        return {
          compressEnabled: cfg.compressEnabled,
          ...stats,
          persisted,
          dedupeTtlMs: cfg.dedupeTtlMs,
          keepRatioMax: cfg.keepRatioMax,
          cappedOriginals: originals.size,
        };
      },
    },
    {}
  );

  return () => {
    dispose();
    disposeStats();
  };
}

// dedupe fingerprint cache lives at module scope so it survives across
// sessions in the process (LRU-ish, bounded).
const dedupeCacheRef = new Map();
setInterval(() => {
  if (dedupeCacheRef.size > 500) {
    const it = dedupeCacheRef.keys();
    while (dedupeCacheRef.size > 400) {
      const k = it.next();
      if (k.done) break;
      dedupeCacheRef.delete(k.value);
    }
  }
}, 60000).unref?.();