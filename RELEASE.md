# dsh-token-slimmer — 发布记录（GitHub + DSH 插件市场）

## 里程碑

1. **v1.0.0 提交 + 标签** — `180a8d7` "dsh-token-slimmer v1.0.0"，标签 `v1.0.0`。
2. **render 契约修复** — `4574645` "Fix render(args, value) contract for expand/stats tools + regression test"（含 `test/host-smoke.test.js` 回归测试，21/21 通过）。
3. **市场格式修复** — `cffa684` "Add docs/DETAIL.md feature image + point meta.detail at it"（`docs/DETAIL.md` + `docs/preview.svg`，`meta.detail` 指向 `docs/DETAIL.md`）。
4. **市场索引** — `market-index.json` (format 1)，通过官方 `@deepseek-ai/dsh-plugin-market-index` 校验器验证有效，安装目标解析为 commit-pinned git URL。

## 交付结果

- 仓库：https://github.com/nalou1/dsh-token-slimmer （Public）
- main 分支 HEAD = `cffa6842161b13e0023e127ab0f2616c1666db87`
- 标签：`v1.0.0` = `457464569ae6dfae2e2557614b28b3d054971cbc`

## 市场格式文件（DSH 插件市场标准）

- `package.json` — 声明 `dsh.bundle.patch: ./cordis.patch.yml`，exports 含 `./locale/*.json`、`./icon`
- `cordis.patch.yml` — Loader 插件补丁
- `locale/en.json` + `locale/zh.json` — `meta.title` / `meta.description` / `meta.detail`
- `docs/DETAIL.md` + `docs/preview.svg` — 详情页单图文档
- `icon.svg` — 图标
- `docs/README.md` — 使用文档（作为包说明）
- `market-index.json` — DSH 插件市场索引（format 1）

## 市场可发现性

插件市场通过用户配置的索引 URL 工作（`dsh-plugin-market` 服务，Web「发现」页 / `plugin_market` 工具读取）。

已有 `market-index.json`（已验证有效）。安装命令由官方解析器生成：
`git+https://github.com/nalou1/dsh-token-slimmer.git#cffa6842161b13e0023e127ab0f2616c1666db87`

要让本插件被社区/插件市场检索到，需要把该索引托管在一个 http(s) URL 上（例如 GitHub Pages / raw.githubusercontent），然后用户可在 DSH 的插件「发现」页将其添加为索引地址。此步涉及向社区市场提交，属于后续可执行项。

## 敏感信息注意事项

- GitHub fine-grained PAT（`dsh-push-token`，30 天，仅本仓库 Contents 读写）只用于临时 push，已从 `git remote` 的 URL 中清除（remote 现在是干净的 `https://github.com/nalou1/dsh-token-slimmer.git`）。
- 个人待办 `重启后待办.md` 已加入 `.gitignore`，未发布。