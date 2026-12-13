# Token Slimmer (dsh-token-slimmer)

Reversible, lossless tool-output slimmer for DeepSeek Harness (compress + dedupe + expand + stats). It trims oversized tool results so a single output does not eat the context window, without losing any information: the full original is stored and can be restored byte-for-byte with the `save_token_expand` tool.

Listed in [awesome-dsh-plugin](https://awesome-dsh-plugin.com/p/nalou1/dsh-token-slimmer/) under Usage & Billing.

## Install

```bash
# from npm (once published)
dsh plugin --profile web add @nalou1dev/dsh-token-slimmer

# or from GitHub
dsh plugin --profile web add github:nalou1/dsh-token-slimmer
```

---

为 DeepSeek Harness 的可逆地裁剪超大工具输出，让模型上下文窗口不必为单个工具结果花掉太多 token —— 而且**绝不丢失任何信息**。

## 它做什么

一个 `tools/post-execute` 钩子（prepend）检查每个工具结果。当结果大到值得处理时：

1. 把**完整原文**写进一个会话级私有存储（可逆性门槛：没有存储 → 就不启用压缩）。
2. 模型拿到的是一份**保留结构**的预览 —— JSON 数组的结构、表头、报错行原样保留；其余正文收敛成一个干净的首/尾/等距采样的窗口。
3. 只有当预览在**字节数**和**估计 token** 两方面都严格更小（「绝不更差」双重闸门）时，才用预览替换原文。
4. 去重 TTL 内字节完全相同的重复结果会被折叠成一行 stub，指向前一次的内容副本。

每条 `[token-slimmer #id]` 提示都带一个定位符。调用注册的 `save_token_expand` 工具并传入该 id，即可逐字节还原完整原文。

## 绝不丢数据（不追求「缺漏」）

- **没有存储 → 不压缩。** 如果完整原文无法被保存，输出会原样透传。
- **结构化数据无损。** 规整的 JSON 数组用可反推出的 schema 压缩，而不是丢行。
- **报错/异常行原样保留**，保证失败仍然可调试。
- **`read` 与写文件的路径被豁免** —— 经过验证的「写后精确读回」流程永不被折叠。
- `save_token_expand` 对任何仍在范围内的 id 都返回精确原文。

## 实测节省量

在一次真实会话里，工具真实输出（3.5–17 KB 的列表与配置查询）被压缩了 **14%–77%**，整体约占这些字节的 **61%**（每个块约省 7 KB 到 7 KB）。一条 506 KB 的 web-search 溢出单独就省了一个数量级还多。

## 提供的工具

| 工具 | 用途 |
|---|---|
| `save_token_expand` | 还原一条被省略的 `[token-slimmer #id]` 结果的完整原文。 |
| `token_slimmer_stats` | 累计的压缩 / 去重 / 节省字节数，以及一份跨会话持久化的汇总。 |

## 配置

所有开关都位于插件行内，安装时也可覆盖：

| 键 | 默认值 | 含义 |
|---|---|---|
| `compressEnabled` | `true` | 压缩臂的总开关。 |
| `dedupeEnabled` | `true` | 在 `dedupeTtlMs` 内折叠字节完全相同的重复结果。 |
| `minBytes` | `1400` | 只压缩比这更大（字节）的结果。 |
| `errorMinBytes` | `6000` | 报错结果更高的下限。 |
| `minSavingBytes` | `500` | 至少要省下这么多字节才动手。 |
| `keepRatioMax` | `0.72` | 预览字节数必须 ≤ 原文的这么多倍。 |
| `dedupeTtlMs` | `600000` | 去重窗口（毫秒）。 |

## 本地开发安装

```bash
dsh plugin --profile desktop add link:/path/to/dsh-token-slimmer
```

## 从 DSH 插件市场安装

本仓库自带一份 DSH 插件市场索引（`market-index.json`，format 1）。要让它能被检索到，请把该文件托管到一个 http(s) URL（例如 raw.githubusercontent.com 或 GitHub Pages），然后在 DSH 插件页面 **Discover** 页签里把这个 URL 加到你的插件市场索引里。该索引中 `dsh-token-slimmer` 的安装目标解析为一个固定 commit 的 git URL：

`git+https://github.com/nalou1/dsh-token-slimmer.git#cffa6842161b13e0023e127ab0f2616c1666db87`

## License / 许可

MIT