# scripts/archive — 一次性脚本存档

这里存放**已完成使命、不再维护**的一次性脚本，仅作历史留档，**不要直接运行**：

- 部分脚本会改写源码文件（`i18n-apply` / `i18n-fix-imports` / `i18n-move-routes` / `i18n-theme-props`）。
- `seed-images.mjs` 硬编码了 KV namespace id 且使用 `wrangler ... --remote`，运行会写生产 KV 与 D1。
- 这些脚本原先位于 `scripts/`，内部用 `new URL('..', import.meta.url)` 定位仓库根；移入 `archive/` 后相对路径已不再指向根目录。

| 脚本 | 当时的用途 |
|---|---|
| `i18n-apply.mjs` | 把 storefront 静态英文文案批量替换为 `t('key')` |
| `i18n-extract.mjs` | 扫描文案并调用本地 Ollama 判定用户可见性，输出清单 |
| `i18n-fix-imports.mjs` | 修正 i18n 路由迁移后解析不到的相对 import |
| `i18n-move-routes.mjs` | 阶段④：把 storefront 页面 `git mv` 到 `src/pages/[lang]/` |
| `i18n-scan.mjs` | i18n 文案扫描 v2（只读，输出候选 JSON） |
| `i18n-theme-props.mjs` | 把 themes/controls 的 i18n 从读 `Astro.locals` 改为接 `t` prop |
| `seed-images.mjs` | 从 picsum.photos 下载 demo 商品图写入 KV STORAGE 并更新 D1 `image_key` |

仍在使用的 i18n 工具留在 `scripts/`：`i18n-gen-locales.mjs`、`i18n-check.mjs`、`i18n-translate.mjs`。
