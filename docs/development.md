# 开发指南（Kovio）

架构全貌、不变量与配方以 [`AGENTS.md`](../AGENTS.md) 为准（本文不重复，只讲流程）。`UPDATE.md` 是变更日志，`todolist.md` 是排期与运营清单。

## 环境

- **Node 22 必须**（`nvm use 22`；Node ≥ 22.12）。不要用其它大版本，类型擦除（`--experimental-strip-types`）与工具链都按 22 锁定。
- 依赖装在仓库根目录；`mcp/` 是独立包（自有 `package.json` + `node_modules`），**禁止**把 MCP 依赖加进根 `package.json`（会破坏 Astro 构建，见 AGENTS.md 的 Gotchas）。
- 密钥不在仓库里：运行时设置走 Admin → Settings（加密保险库，依赖 Worker secret `SECRETS_KEK`）；本地开发密钥放 `.dev.vars`（已 gitignore）。

## 两种本地运行方式

| 方式 | 命令 | 用途 |
|---|---|---|
| 开发服务 | `npm run dev` | 日常改代码；热更新；内置 Local Explorer UI/API |
| 生产构建预览 | `npm run build && npm run preview` | 按线上形态运行（`wrangler dev -c dist/server/wrangler.json --persist-to .wrangler/state`）；**管理端鉴权只在生产模式生效，测登录/中间件必须用这种方式** |

查看/修改本地数据优先用 Local Explorer（`/cdn-cgi/explorer/api`，按绑定名如 `DB` 访问），不要用 `wrangler d1 execute --local` 循环读——每个进程都慢一个数量级。API 自描述，先 GET 它的 OpenAPI 说明。Explorer 无鉴权，本机可用，**不要绑定公网地址**。

## 日常循环

```sh
nvm use 22
npm run verify   # 唯一全绿信号：theme 同步 + 单测 + 类型检查 + 主题契约 + 构建 + CSS 检查 + D1 集成 + Stripe 国家数据 + MCP check
```

局部验证按需选（不要攒到最后）：

- `npm test` — Vitest 全量（100 文件 / 1042 用例）
- `npx vitest run src/features/tax` — 单模块
- `npm run check` — `astro check`（0 errors 才算过；hints 是既有的）
- `node --experimental-strip-types test/integration/tax.mjs` — 单个 D1 集成脚本（reservations / refunds / media / menus / guest-access / shipping / api-keys / tax 同理）
- `node test/integration/d1-integration.mjs` — 全迁移门禁（需要先 `npm run build`；`npm run test:d1` = build + 集成全套）

测试纪律：`*.test.ts` 必须纯函数、**不得 import `cloudflare:workers`**（Vitest 加载不了）；DB/env 逻辑通过参数传入（仿 `lightning/rate.ts`、`auth/session.ts`）。新逻辑与测试同目录放置（colocated）：`foo.ts` + `foo.test.ts`。

## 数据库迁移

- 编号文件放 `migrations/`，只增不改：`CREATE TABLE IF NOT EXISTS` / `ALTER TABLE ADD COLUMN`；已应用的迁移永不修改；
- 本地：`npm run db:migrate`；上线前先 `npm run db:migrate:remote`（或直接 `npm run deploy` 内含远程迁移）；
- wrangler 本地运行时在 Windows 上有随机抖动（“bad port” / “fetch failed”）：迁移命令可重入，失败直接重跑即可。

## 改动的标准顺序

1. 纯逻辑落进对应 feature 文件夹并补测试；
2. 需要新列先加迁移（编号顺延）；
3. 页面/路由接线（新 admin 页走 `AdminLayout` + 导航项；变更走 `/api/admin/*`，已被鉴权中间件覆盖）；
4. 收尾三件套：`npm run verify` 全绿 → `git diff --check` + `git status --short` 复查 → `UPDATE.md` 顶部追加一条（日期 → 原因 → 内容 → 结果），大阶段同步 `todolist.md` 与对应 `P{n}plan.md` 状态。

提交到 `main` 走 PR（分支受保护，直推会被拒）。部署与提交分开授权：不要在没被明确要求时运行 deploy 类命令。

## 部署

`npm run deploy`，不要裸用 `wrangler deploy`：脚本顺序是主题预检（失败不碰远程状态）→ 构建 → 远程迁移 → 部署 → 跨版本缓存清理（失败时按提示重试）。冒烟清单见 [operations.md](operations.md)。部署后回滚用 `wrangler rollback` 回到上一版本（迁移只增不删，旧代码与新列共存是安全前提）。

## 支付本地测试

- Stripe：Dashboard 拿 test key/webhook secret 在 Admin 填入；卡号 `4242 4242 4242 4242`；webhook 本地可用 `wrangler dev` 暴露或用 Stripe CLI 转发（注意 test/live 的 TaxRate 缓存按环境+key 指纹隔离，见 P7plan D11）；
- Demo 轨道：始终可用，站内页 GET 即自动下单（硬编码示例地址），是无密钥时的冒烟路径；
- Lightning：以节点复查为准，webhook 只是提示，不能拿它当已支付依据。

## 常见坑速查（细节在 AGENTS.md 的 Preflight checklist）

- Astro 表达式里裸 `<` 会被解析成标签：翻操作数或用 `!==`；
- POST 表单注意 CSRF/Origin（脚本调用要带同源 Origin）；
- FTS5 `MATCH` 必须清洗输入；`wrangler d1 export` 前先 drop FTS 虚表；
- Stripe webhook 必须 `constructEventAsync`；
- 非平凡 UI 改动后截图复核（README 的 Frontend Testing 一节）。
