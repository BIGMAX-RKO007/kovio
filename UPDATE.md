# UPDATE.md — Kovio 项目更新日志

> 每次变更后在此追加一条。格式：日期 → 原因 → 内容 → 结果。
> 顺序：新的在上，旧的在下。

---

## 2026-12-04 · 第 06 次更新（i18n 七语言 + 站内链接本地化 + SEO 收尾）

### 原因
店面只有日文，且站内链接靠 middleware 302 加语言前缀，每跳一次多一次请求；搜索引擎和 LLM 只看得到默认语言，其他语言版本不可发现。

### 内容
- **i18n 主体**：新增 `ja/en/fr/de/it/es/pt-BR` 七语言，默认 `ja`，全站 `/{locale}/...` 前缀；`src/i18n/` 为唯一事实来源（config / url / ui / seo / resolve），180 条 UI 文案已翻译
- **路由迁移**：storefront 页面从 `src/pages/` 移到 `src/pages/[lang]/`，middleware 对无前缀入口 302 到默认/首选语言，并对带前缀路径剥离语言段后再做缓存、限流与表单来源判断
- **站内链接本地化**：model builder（shell / productCard / catalog / productDetail）直接生成带 locale 的最终 URL；页面级链接、分页、登录回跳、支付 success/cancel 同步本地化；`/api`、`/admin`、`/payment-setup`、资源路径保持无前缀；新增 `localizedHref` 处理可能已有前缀或外链的动态 href
- **主题边界**：四套主题 + controls 全部通过 props/model 接收 `t` 和最终 URL，不读 `Astro.locals`、不自行拼接
- **SEO 收尾**：`sitemap.xml` 与 `llms.txt` 输出所有语言版本的内容 URL（API 端点保持无前缀）；`Layout.astro` 接线 `hreflangLinks`，每页 `<head>` 输出 7 语言 + `x-default` alternate 链接
- **测试**：新增 `src/middleware.test.ts` 覆盖带前缀路由的缓存/限流/支付策略；更新 storefront 与 sitemap 测试断言

### 结果
- `astro check`：0 errors
- 主题边界检查（`node scripts/check-themes.mjs`）：通过
- 全量测试：920/920 通过
- `astro build`：成功
- 运行时冒烟：`/fr/products`、商品详情、`/de/search`、`/fr/cart` 无漏加前缀链接；登录回跳保留 `/es`；旧商品路径 301 保留 `/it`；`/api/checkout` 空购物车返回 `/fr/cart`
- 未提交 git

---

## 2026-12-04 · 第 05 次更新（单任务执行循环）

### 原因
todolist 还有 15 个模块待开发，需要把今天总结的协作流程固化为每个任务都执行的动作，而不只是原则条款。

### 内容
- `AGENTS.md` 新增「单任务执行循环」6 步：定题 → 摸现状 → 拆分（脚本/L1/local-code/云端）→ 小步实施 → 验收 → 收口

### 结果
- 后续每个 todolist 任务都有统一起点（先出范围与验收标准）和统一终点（verify 绿 + UPDATE.md + todolist 状态）
- 仅文档变更，未运行 `npm run verify`

---

## 2026-12-04 · 第 04 次更新（跨会话 AI 协作规则）

### 原因
ai-hub 会话中确定的任务分层、本地模型选择与验收规则不会完整自动继承到其他会话；Kovio 开发需要稳定的项目级规则入口，避免依赖临时对话记忆。

### 内容
- 在 `AGENTS.md` 新增“AI 协作规则（跨会话）”，要求开发前阅读 `../ai-hub/docs/02-routing-rules.md` 与 `03-model-capability.md`
- 明确云端 agent、L0 脚本、L1/L2 本地模型的职责边界；编码默认 `local-code`（gemma4），行为保持型重构和跨文件改造由云端 agent 负责
- 要求本地模型产出必须经过确定性验收，稳定经验回写文档，不只留在会话中

### 结果
- Kovio 新会话可通过项目 `AGENTS.md` 获得统一协作规则与 ai-hub 文档入口
- 本次仅修改协作文档，无代码行为变更，未运行 `npm run verify`

---

## 2026-12-03 · 第 03 次更新

### 原因
demo seed 的 30 个商品 `image_key` 全为 NULL，店面只显示占位符图标；CLI 上传文件到 KV 时不带 metadata 导致 Worker 返回 Content-Type = `application/octet-stream` 而非正确的 image MIME。

### 内容
- **新建** `scripts/seed-images.mjs` — 批量从 picsum.photos 按 slug seed 下载 800×800 图片，`wrangler kv key put` 写入 STORAGE namespace 的 `img/products/<slug>.jpg`，同步 UPDATE D1 `products.image_key`
- **修改** `src/pages/images/[...key].ts` — 新增 EXT_MIME 扩展名 → MIME 兜底映射表；KV metadata 缺失或值为 `application/octet-stream` 时，从 key 扩展名推断正确的 Content-Type（jpg/jpeg/png/webp/gif/svg/avif）
- **重构建** + **重部署** Worker（版本 `6211b798`）

### 结果
- KV STORAGE 写入 30 张 demo 商品图 + 清理 2 个测试 key
- D1 `products.image_key` 全部非 NULL（30/30）
- 图片路由 `GET /images/products/<slug>.jpg` 返回 Content-Type = `image/jpeg`（之前是 octet-stream）
- `Content-Length: ~21KB`, `Cache-Control: public, max-age=31536000, immutable`（永久缓存）

---

## 2026-12-03 · 第 02 次更新

### 原因
用户首次访问 `/admin` 直接进 login 页而非初始化向导；password 已被 Worker 部署时的自动初始化逻辑写入 D1，值不可逆。同时 D1 有残留的 setup_complete/admin_password_hash/store_name/time_zone 记录，导致 middleware 跳过了 bootstrap 放行逻辑。

### 内容
- 远程 D1 执行 `DELETE FROM settings WHERE key IN ('store_name','time_zone','admin_password_hash','setup_complete')`
- 远程 D1 执行 `DELETE FROM products` + `DELETE FROM categories` 清掉 seed.sql 残留的 2 条 sample 商品
- 清理 `/admin/setup` 向导阻塞 → middleware 对 `admin_password_hash IS NULL` 的情况放行到 setup 页
- 用户完成向导后重入 D1 写入 30 demo products + 6 categories

### 结果
- setup wizard 正常显示并完成，`setup_complete=1`、`admin_password_hash`（PBKDF2）、`store_name=Kovio`、`time_zone=Asia/Tokyo` 正常落盘
- 店面 `https://kovioshop.fanxiao.workers.dev` 商品列表有数据，图片为占位符（见第 03 次更新）

---

## 2026-12-03 · 第 01 次更新（CSS/静态资源修复）

### 原因
Worker CSS 全 404，页面裸 HTML。根因：部署命令用了 `wrangler deploy dist/server` 只上传 Worker 脚本，遗漏 `dist/client/` 下的静态资源（CSS/JS/图片）。

### 内容
- 清理 dist/ + .wrangler/tmp（Windows miniflare 进程占用导致 EBUSY）
- `npx astro build`（4.2s 完成，无错误）
- `npx wrangler deploy`（读根目录 wrangler.jsonc，自动带上 assets 目录）
- 同时确认 `session-driver` 注入（Astro Cloudflare adapter 在 build 阶段自动识别 env.SESSION 绑定）

### 结果
- 8 个静态资源成功上传：`/_astro/Layout.CQRY6wYX.css`、`/_astro/AdminLayout.fMYvqGAB.css`、`favicon.ico`、`placeholder.png` 等
- Worker 版本 `ddff345a`，启动时间 12ms，168 modules / 2.5MB（gzip 662KB）
- Tailwind 类全部生效：body `bg-paper` → `rgb(250,248,244)`，header `display:flex`，产品列表两列 grid

---
