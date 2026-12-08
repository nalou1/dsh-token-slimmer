# Token Slimmer (token-slimmer)

Reversibly slim oversized tool output in DeepSeek Harness so the model's context window spends less on a single tool result — without ever losing information.

## What it does

A `tools/post-execute` hook (prepended) inspects every tool result. When a result is large enough to be worth it:

1. The **full original** is spilled to a private session-scoped store (reversibility gate: no store → compression stays off).
2. The model receives a **structure-preserving preview** — JSON array schemas, table headers, and error lines survive verbatim; the bulk is kept as a clean head/tail/stride window.
3. Only when the preview is strictly smaller in both bytes **and** estimated tokens (the "never worse" double gate) is the original replaced.
4. Byte-identical replays within a dedupe TTL are collapsed to a one-line stub that points back at the earlier copy.

Every `[token-slimmer #id]` notice carries a locator. Call the registered `save_token_expand` tool with that id to restore the original byte-for-byte.

## Never loses data ("缺漏" is a non-goal)

- **No store → no compression.** If the full original cannot be saved, the output is passed through untouched.
- **Lossless for structured data.** Uniform JSON arrays compress with a re-derivable schema instead of dropping rows.
- **Error/exception lines survive verbatim** so failures stay debuggable.
- **`read` and write-file paths are exempt** — the verified "write-then-read-precisely" flow is never folded.
- `save_token_expand` returns the exact original for any id still in scope.

## Savings observed

In a live session, real tool outputs (lists and config queries of 3.5–17 KB) shrank **14%–77%**, totalling ~61% of those bytes (≈ 7 KB to ≈ 7 KB saved per chunk). A 506 KB web-search spill saved over an order of magnitude more on its own.

## Tools provided

| Tool | Purpose |
|---|---|
| `save_token_expand` | Restore the full original of an elided `[token-slimmer #id]` result. |
| `token_slimmer_stats` | Cumulative compressions / dedupes / bytes saved, plus a persisted cross-session roll-up. |

## Configuration

All knobs live in the plugin row and can be overridden at install:

| Key | Default | Meaning |
|---|---|---|
| `compressEnabled` | `true` | Master switch for the compress arm. |
| `dedupeEnabled` | `true` | Collapse byte-identical replays within `dedupeTtlMs`. |
| `minBytes` | `1400` | Compress only results larger than this (bytes). |
| `errorMinBytes` | `6000` | Higher floor for errored results. |
| `minSavingBytes` | `500` | Don't bother unless at least this many bytes are saved. |
| `keepRatioMax` | `0.72` | Preview must be ≤ this × the original (bytes). |
| `dedupeTtlMs` | `600000` | Dedupe window (ms). |

## Install (local dev)

```bash
dsh plugin --profile desktop add link:/path/to/dsh-token-slimmer
```

## Install from the DSH plugin market

The repo ships a DSH plugin market index (`market-index.json`, format 1). To make it
discoverable, host that file at an http(s) URL (e.g. raw.githubusercontent.com or
GitHub Pages), then add the URL to your DSH plugin market indexes in the **Discover**
tab of the Plugins page. The index's install target for `dsh-token-slimmer` resolves to
a commit-pinned git URL:

`git+https://github.com/nalou1/dsh-token-slimmer.git#cffa6842161b13e0023e127ab0f2616c1666db87`

## License

MIT