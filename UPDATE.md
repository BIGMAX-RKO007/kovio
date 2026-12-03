# UPDATE.md — Kovio 项目更新日志

> 每次变更后在此追加一条。格式：日期 → 原因 → 内容 → 结果。
> 顺序：新的在上，旧的在下。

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
