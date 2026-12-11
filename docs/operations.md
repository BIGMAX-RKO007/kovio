# 运营手册（Operations Runbook）

> 日常运营与发版操作唯一入口。测试口径见 [`testing.md`](testing.md)，不在本页重复。
> 配置项只写**变量名与用途，不写值**；任何密钥值不得写入仓库、工单或聊天记录。
> 版本状态以代码为准：本文核对至 main `81604ba`（2026-12-11）。

---

## 1 环境与账号

| 项 | 现状 |
|---|---|
| Worker | `kovioshop`，生产域名 `https://kovioshop.fanxiao.workers.dev`，店铺发信域 `shop.fanxiao.link` |
| D1 | binding `DB` → `kovio-db`（主站与 MCP 共用同一库，见 §6） |
| KV | `SESSION`（Astro 会话存储）、`STORAGE`（单 namespace，前缀隔离：`img/` 公开图片、`dl/` 私有交付物） |
| 限流器 | `AUTH_RATE_LIMITER`、`CHECKOUT_RATE_LIMITER`、`SEARCH_RATE_LIMITER` 三个 Rate Limiting binding |
| Cron | `*/5 * * * *`（见 §8 三个 sweep） |
| Cloudflare 账号 | 单账号；本地 `wrangler login` 维护登录态，部署/迁移都以该身份执行 |
| Stripe 模式 | 当前 **test 模式**密钥（Admin 保险库）；切 live 见 §3 末「上线切换」 |
| MCP Worker | 独立部署（`mcp/wrangler.template.jsonc` 渲染实例配置，`npm run mcp:deploy`），与主站共用 D1 |

可选 binding（代码缺失即降级）：`IMAGES`（图片变换）、`AI`/`VECTORIZE`（语义搜索）、`EMAIL`（Cloudflare 发信）。未启用时 Admin 设置页对应项不可开启，会给出部署提示。

**管理员找回（无自助路径）**：单账号单密码，没有注册/找回表单，登录文案错误也不区分密码错与用户不存在（单密码体系本无用户维度）。确认锁死后的处置顺序：①先核对 `AUTH_SECRET`/`SECRETS_KEK` 是否在位（`wrangler secret list` 只看名字），排除配置误判；②仍锁死才考虑删除 D1 `settings` 的 `admin_password_hash` 行——删除后 `/admin/setup` 引导重开、按新密码重设（操作前先只读确认该行存在，操作需 D1 写权限，属灾难级恢复）；③轮换 `AUTH_SECRET` 只会让旧会话全失效，并不能重置密码，不要混用。

## 2 配置项

配置分两层，改动路径完全不同：

### 2.1 运行时配置（D1 `settings` 表，Admin 面板即时生效）

改完不需要发版，但**没有 diff、没有自动审计**：改高风险项（支付轨开关、税率、免邮门槛、密钥）前先只读回读现值、改后复核，变更记入更新日志（沿用 E2E 窗口期的纪律）。运费/税率两份 JSON 文档自带 `revision` 计数。回读模板（远程只读，不回显值本身）：

```sh
npx wrangler d1 execute kovio-db --remote --command "SELECT key, length(value) AS len FROM settings ORDER BY key"
npx wrangler d1 execute kovio-db --remote --command "SELECT key, json_extract(value,'$.revision') AS revision FROM settings WHERE key IN ('shipping_config','tax_config')"
```

第二条看覆盖代次（revision 只增，借此判断谁覆盖了谁）；不要把 `enc:*` 行的 `value` 原文回显到任何记录里。

关键项：

| 类别 | 项 | 说明 |
|---|---|---|
| 店铺 | `store_name`、`time_zone`、首页模式、公告栏 | 前台标题/页眉跟随 |
| 功能开关 | `accounts_enabled`、`cart_enabled`、`buy_now_enabled`、`discounts_enabled`、`tax_enabled` | 代码以 `=== '1'` 判真；`discounts_enabled`/`tax_enabled` 开启前置：Stripe 密钥对齐全 |
| 支付轨 | `payment_provider`（默认轨）+ 各轨 disabled 标记 | `toggle_payment`；启用某轨前须先配置其密钥（`isMethodAvailable`） |
| 运费 | `shipping_config` 文档（zones/rates/`freeOverCents`/packageWeight） | Admin → Shipping 表单保存，带 revision 乐观锁 |
| 税 | `tax_config` 文档（国家/税率 bps/inclusive） | Admin → Tax 表单保存；删除该行 = 无固定税（Stripe 轨再看 `tax_enabled`） |
| 邮件 | `email_enabled`、`email_provider`、`email_from(_name)`、`email_notify_to` | `email_enabled` 仅在"请求开启且密钥就绪"时删除该行（缺省开启），余者写 `'0'` |

### 2.2 构建时配置（`src/store.config.ts`，改后必须重新构建部署）

结算币种（恒 USD）、运费默认区（无运行时文档时）、图片尺寸、时区缺省、模板专属开关。展示币种不额外配置：按 locale 默认（ja JPY / en USD / de·fr·it·es EUR / pt-BR BRL）。

### 2.3 平台密钥（Worker secrets，不进仓库、不可从 Admin 回显）

| 变量 | 作用 | 轮换后果 |
|---|---|---|
| `AUTH_SECRET` | Admin 会话与顾客 magic-link 的签名 | 轮换即旧会话/token 全失效，择低峰操作 |
| `SECRETS_KEK` | 保险库 AES-256-GCM 唯一钥匙 | **直接换会解不开库内全部密文**——必须先用新 KEK 重加密全部 `enc:*` 行再切换；缺失时的降级见下 |
| `CACHE_PURGE_SECRET` | 跨版本缓存部署后 purge 签名（未启用跨版本缓存时，部署脚本回落 `AUTH_SECRET`） | 与当前部署模式绑定，误配表现为部署末步 purge 失败 |

部署前置核对：`wrangler secret list` 确认 `AUTH_SECRET`、`SECRETS_KEK` 在位（只看名字）。

**缺 KEK 的降级表现**（S4 F-03 实测）：设置页显示保险库不可用横幅；UI 本身在无 KEK 时会门控密钥输入（代码注释原话 "the UI gates key inputs on the KEK"），所以正常路径下用户根本填不进去；静默 catch（保存不落库、也不报错，见 `settings.astro` 的 `applySecrets`）只是直调 POST 时的第二层防御，不是主要体验路径。商店以 demo 轨可运行、真实支付轨不可用。

> 本地排障坑：`wrangler dev` 会自动加载 `dist/server/.dev.vars`，要模拟"无 KEK"必须显式注入空值覆盖（`--var SECRETS_KEK:`），仅省略 `--var` 不等于无 KEK（S4 踩过）。

### 2.4 保险库密钥（Admin 设置页写入，D1 存 `enc:<name>` 密文）

只列名与用途（`src/features/secrets/store.ts` 的 `SECRET_NAMES`）：

| 变量名 | 用途 |
|---|---|
| `stripe_secret_key` / `stripe_webhook_secret` | Stripe 收款与 webhook 验签（`tax_enabled`/折扣功能亦依赖此对齐全） |
| `lnbits_api_key` / `phoenixd_password` | Lightning 后端（发票/只读查询） |
| `opennode_api_key` | OpenNode 轨 |
| `shippo_api_key` | 面单购买 |
| `resend_api_key` | 邮件发送 |
| `turnstile_secret_key` | 人机验证（配 site key 一起） |

页面只显示「已保存 / 移除」，永不回显明文。

## 3 发布流程

顺序不可交换（`scripts/deploy-plan.mjs` 把顺序钉死在单测里，改顺序先改测试）：

1. **改动与自测**：分支上改动 → `npm run verify`（完整链见下）。UI 改动另跑 `npm run display:shoot` 确认基线；文案改动跑 `node scripts/i18n-check.mjs` 確保 0 issues；改文案先改 `i18n-messages.json` 源头再生成 locale 文件（只改 `.ts` 会在下次生成时被删）。
2. **开 PR → CI**：verify.yml 对 PR 与 push main 都跑（单测+类型+主题契约+构建+D1 集成+三条本地套件+国家数据+MCP；主 job 验当前主题 kovio 全套，矩阵 job 只轻量覆盖 default/market/studio 三个主题的构建校验）。全绿才可合并；合并用 merge commit，部署的必须是 CI 过的那个 commit（在干净工作区从 main 部署，并把 SHA ↔ Version ID 记进 §9 发布台账/UPDATE.md）。
3. **先迁移与配置**（有 schema/secret/binding 变更时）：先应用远程迁移（见 §6），核对 secret 名单与 binding diff 已就位，再发代码。顺序反了新代码会读到旧结构。
4. **部署**：`npm run deploy` = 构建（或 `--skip-build` 跳过）→ 主题戳校验 → 缓存配置校验 → `migrations apply --remote` → `wrangler deploy` →（跨版本缓存时）purge → **smoke 步**。全量 verify 本地约 2–3 分钟、CI 约 4 分钟（新增三条本地套件后约 +1.5 分钟；载具依赖 curl 子进程，CI 镜像自带）。
5. **冒烟与观察**（§4）：部署脚本自动跑 smoke（见 §4），其后人工观察窗 15–30 分钟看错误率与 webhook 投递。

`verify` 链现状（`package.json`）：theme:sync → vitest → astro check → theme:check → build → built-css → test:integration → **test:admin-routes → test:admin-actions → test:faults** → Stripe 国家数据 → mcp:check。`smoke:status` **不在** verify 内（它打真实线上地址，属发版动作）；`smoke`（多语言内容冒烟，读 D1 比对标题译文）同为手动命令，deploy 内嵌直调 `scripts/smoke.mjs --status`，两条 npm 命令保留作手动入口。

**上线切换（Stripe test → live，一次性清单）**：换双密钥（Admin 保险库）→ Dashboard 建 live webhook endpoint 并换签名密钥、确认事件含 `charge.refunded` → 核对 API 版本与本地 SDK 口径一致 → TaxRate 缓存按 test/live 隔离验证（切 live 后首单核对 `total_details.amount_tax`）→ 用真实小额单或测试卡走一遍下单/退款闭环。Lightning 上线同理：后端可达 + 只读密钥就位 **且** `lightning_backend`/`lnbits_url` 配置完成后才在 Admin 启用该轨（启用前自动 mint 冒烟一笔）。

## 4 发版后检查（冒烟的含义）

`npm run smoke:status -- --base <URL>` 逐项断言 12 个 URL（源码 `scripts/smoke.mjs --status`），全部通过才算健康：

| URL | 期望 | 说明 |
|---|---|---|
| `/`、`/en`（实际跑 `/ja`、`/en`） | 200 | 首页主干 |
| `/ja/products`、`/ja/cart`、`/ja/search?q=test` | 200 | 列表/购物车(空态)/搜索 |
| `/ja/checkout` | 303（容错接受 200） | 空车重定向购物车（正常，非故障）；脚本实现接受 [200, 303] 两种健康态，不要按 303 字面去硬改脚本 |
| `/ja/account` | 303（容错接受 200） | accounts 已启用时的未登录跳转到登录页；该路由关时同样接受 200 |
| `/admin/login` | 200 | 后台入口活着 |
| `/api/products` | 200 | 公开 API |
| `/robots.txt`、`/sitemap.xml` | 200 | SEO 文件（sitemap 全量带 locale 前缀） |
| `/ja/does-not-exist` | **404** | 垃圾路径收敛断言 |

另加一条文本断言：响应体不得含堆栈形态（`at Object.` / `TypeError:`）。

失败分级处理：**5xx 或非预期 404**（期望 200/303 却 404）→ 停手排查（先看 `wrangler tail` 当班日志），倾向按 §5 回滚准备；**3xx 异常或 marker 缺失** → 先核对配置与部署版本是否对版（多为设置误改或缓存未刷新），不急于回滚。冒烟步本身 warn-only，不影响部署退出码，但两类失败都要当次定位，不得带病收尾（历史教训：Admin 保存 500 曾靠冒烟外的真实操作才暴露）。

观察窗（冒烟之后 15–30 分钟）：`wrangler tail` 看错误率与未捕获异常；Stripe Dashboard 看 webhook 投递失败/重试；支付链路改动尤其要看 webhook 到达与订单状态推进是否延迟异常。

## 5 回滚

**定版口径：代码可回滚，数据只前滚。**

- **代码回滚**：`wrangler rollback [version-id]`（或 `wrangler versions list` 选上一版）。前提是迁移只增不改——旧代码读新表结构必须向后兼容（新列/新表被忽略）。已写入的新数据（新订单、新状态枚举值）不会随代码回滚消失；若新版本写了旧代码不认识的状态值，回滚后该行在旧版后台可能显示异常，属已知边界。
- **数据修复一律前滚**：写新编号迁移做补偿（backfill/纠正），走正常发布流程。不回头改已应用的迁移文件。
- **D1 Time Travel 是最后手段**：整库回到某 bookmark 时点，时点之后的全部写入都会丢失（订单、通知、设置一并回退），且需要全员停写窗口确认。仅用于数据损坏/误写生产级事故；常规"发版翻车"用代码回滚 + 前滚修复即可。迁移执行前记录当次 bookmark（迁移输出里的 `finalBookmark`），留的只是后路，不要当常规手段。
- **改名/删列走 expand-contract**（唯一例外路径）：① 加新列双写发版 → ② 切读新列发版验证 → ③ 下一版再删旧列。三步各自可回滚，任何一步不直删。
- 回滚后动作：复跑 §4 冒烟确认旧版可用；把回滚原因、目标 Version ID 与后续前滚计划记一笔到 UPDATE.md。

## 6 迁移管理

- 共 **45 个编号迁移、46 个文件**：`0001`–`0045`，其中 `0033` 有两个文件（`0033_label_url.sql`、`0033_public_ids.sql`，同号双文件，按目录序执行）。下一迁移从 `0046` 起。
- 新增：`npx wrangler d1 migrations create kovio-db <name>` 生成骨架后编辑；命名 `NNNN_snake_case.sql`；只增不改（见 §5 例外）。
- 本地：`npm run db:migrate`；远程：`npm run db:migrate:remote`（人工提前应用）或随部署自动应用（二选一，顺序都是先迁后发）。远程执行前按 §3 记录 bookmark。
- 验收：本地从零状态跑通全量迁移（`test:integration` 的 D1 集成即如此）；夹具状态目录（`test/integration/admin-*.mjs`、`faults.mjs`）在临时目录里 `migrations apply --local` + `seed.sql` + 夹具行，跑完删目录（`--keep` 保留排查）。展示夹具状态在 `.wrangler/display-state`，由 `npm run display:fixtures` 重建。
- 与 MCP 的关系：MCP Worker 与主站共用同一 D1（模板 `__DB_NAME__` 实例化）。增量迁移对它向后兼容（新列/新表忽略），常规迁移后无需同发 MCP；破坏性变更（§5 expand-contract 的切读步）才需要协调 MCP 一并验证/重发。

## 7 故障处置（四类，均为实测口径）

| 故障 | 现象与观察点 | 处置 |
|---|---|---|
| Stripe 退款失败（F-01） | 后台点退款 → 303 回跳带 `Refund failed: …` 错误；账本不写行、订单状态不变（先查本地守卫与 provider 构建，再看真异常） | 先核密钥模式与 mode 是否匹配（test key 配 live session 必失败）、`provider_session_id` 是否在单上；修好后重试同一按钮即可（无半成品要清理） |
| Resend 发送失败（F-02） | 订单/发货照常完成；`order_notifications` 行 state 非 sent、attempts 递增、last_error 有因（如 422 收件方无效、401 密钥问题） | 改配置（密钥/发信域）后等 cron 重试或后台重发；本地测试只能造到鉴权失败级（无真实密钥），与 422 同一条 outbox 路径，处置相同。**邮件失败不阻断订单状态**，无需回滚订单 |
| Cache purge 不可用（F-04） | 保存类操作仍 2xx 落库；日志无 `purger.purge is not a function`；tag purge 失败会回落整站 purge，再失败仅记 `workers_cache_purge_failed` 事件 | 先查 `cache.enabled` 配置与绑定；跨版本缓存模式下 purge 失败会让部署脚本明确报错并给出降级指引（关 `cross_version_cache` 重发），照提示操作 |
| KEK 缺失（F-03） | 设置页保险库横幅警告；保存密钥无声不落库；真实支付轨不可用、demo 轨可运行 | `wrangler secret list` 确认缺失后 `wrangler secret put SECRETS_KEK` 并**重新部署**才生效；本地复现必须显式空值覆盖 `.dev.vars`（见 §2.3 坑条） |

## 8 日常巡检

Cron 每 5 分钟跑三个 sweep（`src/worker.ts`，各自独立 try/catch，一个失败不影响其余）：

1. **库存预留释放**（优先）：到期 reservation 逐行守卫释放（Held stock 不放会让商品看起来售罄）。巡检：异常积压看 `reservations` 释放计数与商品可售量是否对不上。
2. **通知重试**：扫超时未送达的 `order_notifications`；需要 `store_url` 设置已记录（首单后自动记住），无则跳过（不猜测域名，避免死链）。
3. **汇率刷新**：展示币种汇率行超过 6 小时陈旧时才拉外部汇率；显式 per-currency 价格优先，不受影响。

人工巡检节奏：

- **每日**：Admin Dashboard 与订单列表对数；`order_notifications` 中 attempts ≥ 5 或创建超 24h 仍非 sent 的行即人工介入（先看 `last_error` 对因再处置）；refund 对账三数一致性（`orders.provider/external_refunded_cents` 与 `refunds` 账本求和，只读 SQL 核对模板在 E2E 记录里）。
- **每周**：`currency` 表 `updated_at` 是否在刷新（6h 门槛）；低库存清单处理；测试会话/订单清理节奏（保留样本单 `ord_fkyk8v8jap`（已退款全链路）、`ord_a6e46zz8ym`（数字单+Stripe Tax）各一即可，其余可留可删——删订单行会断通知/账本引用，默认不删，只下架测试商品）。
- **每月/上线前**：密钥轮换窗口（§2.3 后果列）、依赖审计（`npm audit` 只报告不阻断，lockfile 变更在 PR 里审）、`wrangler versions list` 与 UPDATE.md 台账对齐、D1 Time Travel bookmark 保留期确认。

## 9 发布台账

每次部署在 UPDATE.md 追加一条（日期 → 原因 → 内容 → 结果，带 Version ID 与 commit SHA）。回滚时以该台账定位上一可用版本。下表是同一份台账的检索视图（与 UPDATE.md 同步记录，条目细节以 UPDATE.md 为准）：

| 日期 | 原因 | SHA | Version ID | 回滚目标 | 冒烟结果 |
|---|---|---|---|---|---|
| 2026-12-11 | 批次 5 设置页 360px 溢出二次修复 | `9e3bb86` | `f75daaad` | `460495f9`（PR #33） | smoke 12/12（另见 UPDATE.md #39） |
