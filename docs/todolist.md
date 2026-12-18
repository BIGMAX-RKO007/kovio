# todo.md — Kovio vs Medusa 功能差距清单

> 生成日期 2026-12-03。基线：Medusa 24 Commerce Modules（Headless Commerce Platform，Express.js + Postgres + Redis）。
> 最新产品定位（2026-12-05）：一人公司 / 个人独立站 + 少量精选 SKU + X（Twitter）社媒引流 + 面向海外多国买家。优先购物流转、跨国履约与通知，不再以 Medusa 全模块覆盖率为目标。
> 第一、二节为 2026-12-03 的 Medusa 差距基线，已按 2026-12-10 现状更新（建成/不做/仍缺失逐项标注）；当前裁剪范围、交付状态与执行顺序以第三、四节为准。
> Kovio 架构约束：Cloudflare Workers + D1 SQLite + KV（无长驻进程、无 Redis、无 PostgreSQL JSONB）。

---

## 一、Kovio 已覆盖或有基础的 Medusa 模块（9/24，2026-12-10 更新）

| Medusa Module | Kovio 现状 | 完成度 |
|---|---|---|
| Product | 完整 + variants + 图片 + related_products + digital_file | ★★★★☆ |
| Cart | KV session 购物车 + checkout reservation + 两步访客结账（P4，2026-12-07） | ★★★☆☆ |
| Order | 完整状态机（pending/paid/fulfilled/refunded）+ refunds 账本 + Outbox 通知（P6，真实投递已验 2026-12-10） | ★★★★☆ |
| Payment | Stripe + Demo + Lightning + OpenNode（运行时设置 + 密钥保险库选轨，2026-12-10 已配 Stripe 并真实下单通过） | ★★★☆☆ |
| Fulfillment | tracking_carrier + tracking_number + shipping_labels（migrations 0034-0038） | ★★★☆☆ |
| Inventory | products.stock 单字段 + checkout reservation | ★★☆☆☆ |
| Promotion | 单一 promo code 字段 orders.discount_cents | ★☆☆☆☆ |
| Settings | settings 全表运行时设置（店铺/支付/邮件/功能开关/运费·税务配置文档）+ 加密密钥保险库（`enc:*`） | ★★★★☆ |
| Store / Currency | 店铺构建时单一结算币种（USD，恒定）+ locale 默认展示币种双价（approx + 结算价括号；2026-12-10，含 BRL 行 0045） | ★★☆☆☆ |

---

## 二、Medusa 模块在 Kovio 的处置（15/24，2026-12-10 更新：✅已建 5 · 极简/子集已建 3 · 设计不做 3 · 暂缓 1 · 仍缺失未排期 3）

### 🔴 高难度（2~4 周 · 架构层面新增）

| # | 模块 | 做什么 | Kovio 缺什么 | 为什么难 |
|---|---|---|---|---|
| 1 | Sales Channel / Region / Stock Location | 多站点、多 region、多仓库、多币种自动定价 | 🟡 极简版已建（P5）：按国家/洲配送区 + 运费模板 + 满额包邮；多站点/多仓/按币种自动定价按设计不做（§三） | 新 Region 表 + 定价引擎 + 每个 region 独立库存池，完全重构 catalog/checkout 层 |
| 2 | Inventory（多级） | 多仓库库存、预留库存、库存转移、安全库存 | 仅单仓 `products.stock` + 原子 reservation（当前范围已满足，§三明确不做多级） | 新 InventoryLevel / StockItem 表 + 原子性 reservation（SQLite 下无 SKIP LOCKED） |
| 3 | Pricing Module | Volume 定价、Tier 定价、Customer-specific 定价 | 仅基础价 + 多币种展示（§三明确不做 PriceSet/Tier/客户专属价） | 新 PriceRule / PriceSet 表 + 每次商品展示动态匹配 + 缓存策略 |
| 4 | Notification Module | 订单邮件、密码重置、shipping 通知（SendGrid / SES / Webhook） | ✅ 已建（P6）：Outbox 统一通知 + Resend 真实投递（2026-12-10 订单/退款/数字交付全链路 sent+delivered）；密码重置由 magic-link 覆盖 | Worker 无 SMTP，必须集成 MailChannels（Workers 邮件）或外部 ESP API；需要 email queue + 模板系统 |
| 5 | Workflow Engine + Event Bus | Pub/Sub、异步任务重试、长流程编排 | 无通用 Workflow Engine（§三不做）；事件重试子集由 Outbox（通知）+ cron sweep（库存预留过期）覆盖 | Worker 无长驻、无 pub/sub。需在 KV/D1 自建事件队列或迁 Cloudflare Queues |

### 🟠 中难度（1~2 周 · 现有表扩展 + 新路由）

| # | 模块 | 做什么 | Kovio 缺什么 | 难度点 |
|---|---|---|---|---|
| 6 | **Multi-currency / Exchange** | 多币种定价 + 汇率自动刷新 | 🟡 展示子集已建（P2）：5 币种参考价（显式价优先/汇率兜底）+ 展示切换；按币种结账按范围不做（统一 USD 结算） | 新 currency_rates 表 + Worker cron 拉汇率 + storefront price display 切换 |
| 7 | **Customer Portal** | 注册/登录/订单历史/地址簿/密码重置 | ✅ 代码已建（P1）：magic-link 登录/订单历史/地址簿（密码重置由 magic-link 承载）；生产 Accounts 开关未开（§6.5 可选验收） | KV session（可复用）+ 密码哈希（可复用）+ 顾客邮箱验证 |
| 8 | **Admin RBAC** | 多管理员、角色（owner/staff/editor/viewer）、细粒度权限 | 单密码入口，无多管理员（§三明确不做，一人店） | 新 admins 表 + 角色枚举 + middleware 细粒度检查 |
| 9 | **Promotion Engine** | 满减、买 A 送 B、品类限定、时间窗口 | 仅单一 promo code（Stripe promotion codes），规则引擎暂缓（§四暂停项） | 新 promotion_rules 表 + 规则表达式引擎（SQLite 下比 Postgres 难） |
| 10 | **Tax Module** | 本地税 / VAT / Sales Tax 计算 | ✅ 已建轻量版（P7）：按国固定税率 + 含税/另加 + Stripe TaxRate 桥接（已部署；Stripe 沙箱 T08b/T08c 已实发通过，§6.4）；完整税务引擎不做（§三） | Stripe Tax 绑定 + 地址→税率 lookup 接口 |
| 11 | **API Keys / Service Access** | 商家 API key、Webhook 签名 | ✅ 已建（P3）：api_keys 表 + HMAC 签名服务中间件（已部署 2026-12-06，迁移 0043） | 新 api_keys 表 + HMAC 签名中间件 |

### 🟢 低难度（< 1 周 · 改现有文件 + 加几个路由）

| # | 模块 | 做什么 | Kovio 缺什么 | 怎么做 |
|---|---|---|---|---|
| 12 | **i18n / Translation Module** | 多语言路由 + 产品描述翻译 + storefront UI 本地化 | ✅ 已建（P0）：7 locale 路由 + locale 文件（源头 `i18n-messages.json`）+ 运行时回退链（i18n-check 0 issues，2026-12-10） | Astro getStaticPaths + locale 路由段 + 新 translations 表 + i18next 替换硬编码文案；storefront URL 变为 /:locale/... |
| 13 | Store Credit | 客户余额、礼品卡、退款转余额 | 无 | 新 store_credit / store_credit_tx 表 + checkout 抵扣 |
| 14 | Loyalty Program | 积分、等级、兑换 | 无 | loyalty_points / loyalty_tiers 表 + 订单完成时加积分 |
| 15 | Bulk / CSV Import | 批量 product CSV 导入 | 无 | 后台 import 路由，D1 INSERT ... ON CONFLICT UPDATE |

---

## 三、架构约束（不做的 Medusa 模块）

| Medusa 模块 | 为什么在 Kovio 里不做 |
|---|---|
| Workflow Engine | Worker 无长驻进程，无法做 Redis 式 pub/sub |
| Locking Module | Workers 是 request-isolated，天然不需要分布式锁 |
| Caching Module | Workers 自带 caches.default + KV 本身就是分布式缓存 |
| Plugin 系统 | Kovio 不是插件化架构，是单一 repo |
| Fulfillment Provider（ShipStation/Sendle 等） | SaaS API 集成，等真正需要时再接 |
| Admin RBAC（多管理员） | 当前只有一名运营者；沿用现有单管理员密码 / Cloudflare Access，不做 admins 表和角色权限矩阵 |
| Inventory（多级 / 多仓） | 单仓 `products.stock` + 原子 reservation 已满足当前范围，不做 Stock Location、库存转移与多仓库存池 |
| Pricing（PriceSet / Tier / Customer-specific） | 只做基础价 + 多币种展示；默认可统一 USD 结算，复杂定价引擎不做，Stripe 自动多币种结算仅作可选增强 |
| Sales Channel（多站点） | 不做多站点与多渠道商品分发；只保留第四节的国家/洲配送、运费模板与满额包邮能力（P5 极简版已建） |
| 完整税务引擎（多辖区申报/代扣） | P7 轻量固定税率 + Stripe Tax 桥接已覆盖当前范围（按国配置、含税/另加、数字订单保留 Stripe Tax）；完整申报/代扣代缴引擎不做，需要时用 Stripe Tax / Paddle 外包合规 |

---

## 四、建议优先级（价值 / 难度 排序）

| 优先级 | 模块 | 难度 | 工期 | 理由 | 状态 |
|---|---|---|---|---|---|
| **P0** | **i18n / 多语言** | 🟢 | 5~7 天 | 用户明确点名，国际化是跨境电商基础，路由层改造 | ✅ 已完成（2026-12-04） |
| **P1** | Customer Portal（可选增强） | 🟠 | 7~10 天 | 账号能力只用于历史订单与地址复用；Guest Checkout 优先，注册不作为购买前提 | 🟡 功能代码已完成（2026-12-04）：登录/订单历史/地址簿；线上开启 Accounts 与邮箱验收为可选增强 |
| **P2** | Multi-currency / Exchange | 🟠 | 3~5 天 | 基础价 + 当地币参考价；允许统一 USD 结算，Stripe 自动多币种结算为可选增强 | 🟡 展示与汇率刷新已完成（2026-12-04）：5 币种、显式价格优先、汇率兜底；按最新范围，按所选币种结账不再是必做项 |
| **P3** | API Keys | 🟢 | 3 天 | 简单表 + 中间件 | ✅ 已提交部署并完成线上迁移（2026-12-06）：commit `ebc0b76`，远程 D1 已应用 `0043`；未授权访问 service API 返回 401
| **P4** | **Guest Checkout（核心）** | 🟢 | — | 游客免注册，按“选规格 → 填海外收货地址 → 调起支付”验收，整条链路不超过 3 步 | 🟢 已完成并真实验证（2026-12-07 提交部署；2026-12-10 Stripe 接通并完成 4242 真实下单，见 §6.2 证据） |
| **P5** | **Sales Channel / Region（核心极简版）** | 🟠 | — | 日本、美国、欧洲、东南亚等国家/洲可有不同运费；支持配送区、运费模板与满额包邮，不做多站点/多仓 | ✅ 已完成（2026-12-07 五阶段执行闭环：洲级快捷目的地展开 + Admin 接入 + 结账/Stripe 回归全绿；托管页由 §6.2 真实下单覆盖） |
| **P6** | **Notification / Email（核心刚需）** | 🟠 | — | 订单、支付、发货、退款与数字下载通知必须可靠；需要真实 ESP 投递、模板与失败重试闭环 | ✅ 已完成（2026-12-10）：Resend 选型并验证域名，订单/退款/数字交付通知真实投递 sent+delivered（§6.3 证据）；发货/登录链接/重发链三类模板渲染已验、真实发送随真实单流转再验 |
| **P7** | **Tax Module（核心轻量版）** | 🟢 | — | 按国家配置固定税率与是否含税；商品页可明确标注 “Prices exclude import duties/taxes”；数字商品可选 Stripe Tax / Paddle 外包合规 | ✅ 已验收（2026-12-10），§10 第一次审批建议已修复并复审通过（2026-12-09）：固定税率文档 + Admin 税务页（含 Preview）+ 三轨道同口径 + Stripe TaxRate 桥接（含税快照经 metadata 回落库）+ 订单/CSV/邮件/展示贯通 + 迁移 0044；Vitest 1042/1042、`astro check` 0、build 通过；已提交部署（`83b95a1`，远程迁移 0044 已应用，线上冒烟通过）；Stripe 沙箱 T08b/T08c 已实发通过（§6.4），仅 live 缓存键隔离未实测 |
| **P8** | Inventory（单仓） | 🟢 | 已覆盖 | 单仓基础库存 + checkout reservation 即可 | ✅ 当前范围已满足；多级库存、多仓与库存转移不做 |
| **P9** | Pricing（基础） | 🟢 | 已覆盖 | 基础价 + P2 多币种展示；统一 USD 结算可先满足跨境销售 | ✅ 当前范围已覆盖；PriceSet、Tier 与客户专属价不做 |
| **P10** | Admin RBAC（单管理员） | 🟢 | 已覆盖 | 一人店只需要单管理员入口 | ✅ 沿用现有密码 / Cloudflare Access；多管理员与角色矩阵不做 |
| 暂停 | Promotion Engine | 🟠 | — | 保留现有单一 promo code，暂不支持满减、买赠、品类限定等规则组合 | ⬜ 暂缓，不进入近期排期 |

> **P6 待办附注（2026-12-08，稍后讨论）— ESP 选型与 Cloudflare Email Sending**
> - 有 Cloudflare 域名邮箱（Email Routing＝收信转发）≠ 可发信；发信需在同域名另行 onboard **Email Sending**。
> - Cloudflare 方案：Dashboard → Compute → Email Service → Email Sending → Onboard Domain（自动加 SPF/DKIM/DMARC，DNS 5–15 分钟生效）；或在 Cloudflare DNS 托管的域名上执行 `npx wrangler email sending enable <domain>` / `dns get`。
> - 绑定必须**同时**加到 `wrangler.jsonc` 和 `wrangler.template.jsonc`：`"send_email": [{ "name": "EMAIL" }]`；后者会被 `scripts/provision-cf.sh` 渲染覆盖，漏改则部署后绑定消失。本地真发可临时加 `"remote": true`，测完移除。
> - 套餐限制：Workers Free 只能发往账户内已验证的 Destination Addresses（Dashboard → Email Service → Email Routing → Destination Addresses，邮件验证）；发往真实顾客需 Workers Paid（含 3,000 封/月，超出 $0.35/千封）。免费方案可改用 Resend（Admin → Settings → Email 填 API key）。
> - Admin → Settings → Email：开启 + provider 选 `cloudflare`（无需 Resend key）+ `email_from` 必须是 onboard 域名下的地址（如 `orders@<domain>`）。两条 provider 路径代码均已就绪，切换无需改代码。
> - 验收顺序：先发已验证自有邮箱 → 真实订单/退款/数字交付触发 outbox 直至 `state='sent'` → 升级 Paid 后发真实顾客。
> - ✅ 决议（2026-12-10）：选定 **Resend**（已验证域名可发外部收件人，免费档 100 封/日），Cloudflare Email Sending 路线不采用；验收证据见 §6.3。本附注为选型期参考，保留备查。

---

## 五、本次新增文件

- UPDATE.md — 项目更新日志（每次部署追加）
- todolist.md — 本文件
- scripts/seed-images.mjs — demo 图片种子脚本（30 product slugs → picsum.photos → KV STORAGE → D1 image_key）

---

## 六、运营侧待办执行区（2026-12-09）

> 代码侧已交付并部署；以下全部是配置与真实验收，按顺序执行。字段名与密钥名以 Admin 页面为准。

### 6.1 一次性前置：Worker 密钥

- [x] 确认 `SECRETS_KEK` 已设置：`npx wrangler secret list`（未设置则 `npx wrangler secret put SECRETS_KEK`，值用 `openssl rand -base64 32` 生成；设置后不可随意更换，否则已存密钥全部失效）（2026-12-10 确认存在）
- [x] 确认 `AUTH_SECRET` 已设置（Admin 登录）（2026-12-10 确认存在，生产登录验证通过）
- [ ] 未设置 `SECRETS_KEK` 时密钥保险库休眠，商店只能跑 demo

### 6.2 支付轨道（解锁真实下单）

- [x] Stripe：Dashboard → Developers → API keys 取 `sk_test_…`；Webhooks 新增 `https://kovioshop.fanxiao.workers.dev/api/webhook/stripe`，订阅 `checkout.session.completed`、`checkout.session.async_payment_succeeded`、`checkout.session.expired`、`checkout.session.async_payment_failed`、`charge.refunded`，取 `whsec_…`（2026-12-10 Stripe API 只读复核：端点 enabled，4 个 checkout.session 事件已订阅）
- [x] **补订 `charge.refunded`**：当前端点未订阅该事件（Stripe API 实测），Stripe Dashboard 发起的退款不会通知 Worker；6.3 退款通知验收的前置（2026-12-10 已通过 Stripe API 补订，端点 22 个事件 enabled，退款实测链路见 6.3）
- [x] Admin → Settings → Payments → Card (Stripe)：粘贴 Secret key + Webhook signing secret → Save → 打开启用开关（2026-12-10 完成：密钥加密落库，区块状态 Live；曾因 purge bug 报 500，修复部署后 SAVE 显示 Saved ✓）
- [x] 默认轨道选择 Stripe（或其他已配置轨道）并 Save（2026-12-10 确认默认轨道 = Card (Stripe)）
- [x] 测试下单：test 卡 `4242 4242 4242 4242` → 订单落库 → 邮件出队（2026-12-10 通过：Buy now → Stripe 托管页 4242 付款 → 返回订单确认页；D1 只读核验 `ord_4acz3rdy4c` status=paid、$12 商品 + $5 Standard 运费 = $17、tax 0、payment_method=stripe；`customer-receipt`/`owner-notification` 已出队，state=skipped 因邮件未启用，待 6.3）
- [ ] 可选轨道：OpenNode（API key + `opennode_api_url` 置空为 live）；Lightning（phoenixd 或 LNbits 的 URL + 只读密钥）

### 6.3 P6 邮件闭环

- [x] 选型：Resend（免费可用，`re_…`）或 Cloudflare Email Sending（需 Workers Paid）（2026-12-10 选定 Resend，key 已加密落库）
- [x] Resend：注册 → API Keys 创建 key → Domains 添加域名并按提示在 Cloudflare DNS 配 SPF/DKIM → 验证；快速自测可用 `onboarding@resend.dev` 只发自己的账户邮箱（2026-12-10 验收通过：Resend API `shop.fanxiao.link` status=verified；DKIM TXT 与 rsend/send CNAME 均在公共 DNS 命中）
- [x] Cloudflare Email Sending：（不适用——已选 Resend，无需 `send_email` binding）
- [x] Admin → Settings → Email：开启、选 provider、填 from / from name / notify-to → Save → Send test（2026-12-10 完成：provider=Resend、from=orders@shop.fanxiao.link、notify-to 同址；Send test 至站长 Gmail，Resend API last_event=**delivered**。注：首次 Send test 报 unconfigured 系 P6 key 格式校验误杀真实 key（含 `_`/`-`），PR #20 修复并部署 Version `597b4ef1`）
- [x] 依次触发订单、退款、数字交付，确认 `order_notifications` 走到 `state='sent'`（2026-12-10 全过：测试单 `ord_vs0wvxgzpr` 的 customer-receipt / owner-notification / **order-refunded:2**（Stripe API 全额退款 → `charge.refunded` webhook → 订单 refunded）与纯数字单 `ord_jcnjrr7y8s` 的 **digital-delivery** 均 sent；Resend 侧 receipt/refund/downloads 三封 delivered。注意：Resend 拒绝发往 `example.com`（422），早期两行测试残留将按 MAX_ATTEMPTS=5 自动转 dead，属预期）
- [ ] 发真实顾客前确认套餐：Free 仅能发已验证 Destination Addresses（Cloudflare 方案）；Resend 免费档 100 封/日、已验证域名可发外部收件人（数字交付测试产物：`Digital Download Test` 商品仍 Active，正式营业前隐藏或删除）

### 6.4 P7 Stripe 沙箱实发

- [x] 沙箱 Tax 已激活（origin = Japan 〒1000014）；API 新增 **JP / Standard** 测试注册 `taxreg_1UkvvHICXUfDaKJjuEEZPwsB`
  - 说明：误入的 **live 账户** onboarding 已识别并退出（live `acct_1SIrbeIEJVXFebKo` ≠ 测试密钥所属 `acct_1SIrbsICXUfDaKJj`），未提交任何正式验证信息
- [x] T08b：exclusive 单行 2800→280、多行 6000→600、数量 3×2800→840；inclusive 单行 2800→255
  - 四条 `total_details.amount_tax` 与站内返回的 `tax_cents` 逐分一致；桥接 TaxRate 两个（10%，inclusive / exclusive 各一），`automatic_tax=false`
- [x] T08c：纯数字购物车 `automatic_tax=true`，JP 账单地址实付 $5.00 + 税 $0.50 = $5.50；会话 `amount_tax=50` 与订单 `tax_cents=50` 一致
- [x] 临界 0.5 分：现有 SKU 价格全为整百分，无法构造奇数分小计；由 `calculator.test.ts` 覆盖（82.5 → 83 half-up）
- [x] TaxRate 缓存 test ↔ live：无 live 密钥，线上不可实测；缓存键按 mode + 税率指纹隔离（阶段 E 实现），验收报告需标注此限制
- [x] 多行舍入差异：四条用例与 Stripe 实收精确相等（含 inclusive 的 255），无需按 D12 取舍
- [x] 测试后已回滚：`tax_enabled` / `tax_config` 两行删除，复测 `tax_cents=0`；4 个未支付会话已 expire 释放库存

### 6.5 可选增强（非必做）

- [ ] P1：线上开启 Accounts + 邮箱验证验收
- [ ] P2：按所选币种结账 / Stripe 自动多币种（当前范围明确不做）
- [ ] P5：Stripe 托管页 test mode 浏览器实拍复核（现由单测覆盖）

### 6.6 下一步计划与分工（2026-12-10）

> 配合模式：用户实施（控制台配置 / 代码改动），助手证据式验收（远程 D1 只读、Stripe API 只读、浏览器实操），通过后才勾掉对应项。
> 进展（2026-12-10）：步骤 1–4 已完成并验收（证据见 6.2/6.3 勾选项），剩余 5–7（Stripe Tax 配置与实发）。

| 顺序 | 事项 | 实施 | 验收 |
|---|---|---|---|
| 1 | Stripe Webhook 补订 `charge.refunded`（6.2 遗留） | 用户（Stripe Dashboard） | 助手 Stripe API 只读复核 enabled_events |
| 2 | Resend 域名验证：把 Domains 页列出的 DKIM/SPF 记录加到 Cloudflare DNS → Verify | 用户（Resend + Cloudflare DNS） | 助手 DNS 查询 `resend._domainkey.shop.fanxiao.link` TXT |
| 3 | Admin → Settings → Email：勾选 Send email、from=`orders@shop.fanxiao.link`、from name / notify-to 补齐 → Save → Send test | 用户（或授权助手浏览器操作） | 助手核 D1 `email_enabled` + 用户确认收到测试邮件 |
| 4 | 触发订单 / 退款 / 数字交付三类通知 | 助手（测试单 + Stripe 退款） | 助手 D1 只读核 `order_notifications` 全部 `state='sent'`；勾掉 6.3 |
| 5 | Stripe Dashboard → Tax：Origin address + **test 模式**税务注册 | 用户 | 助手 Stripe API 只读复核 |
| 6 | T08b（exclusive/inclusive × 单行/多行/数量/0.5 分临界）、T08c（纯数字 automatic_tax）、TaxRate 缓存 test↔live 隔离 | 助手逐单实发 | 核对 `total_details.amount_tax` 与站内计算器；差 1 分按 P7 D12 决策；勾掉 6.4 |
| 7 | 全部通过后：真实顾客投递前确认套餐与发信域名状态 | 用户 | 助手复核清单 |

---

## 七、展示层验收（真实业务测试前置门禁）

> 功能逻辑写完 ≠ 画面对齐。真实支付/邮件/税务验收前，先单独过展示层：**先冻结“看什么”，再让每个状态可复现，最后按基线逐项验收**。
> 全部产物落在 `docs/display-gate.md`（新建）；范围以 D0 冻结结果为准。

### 7.1 交付物（4 件）

- [ ] **路由清单**：所有可访问页面 + 预期状态码（200 / 303 登录 / 401 / 403 / 404）
- [ ] **状态矩阵**：每个动态区域必须覆盖的数据形态
- [ ] **夹具表**：`状态 → 复现命令`，保证任何人可重复造出同一画面
- [ ] **基线截图 + 检查单**：关键页基线进 git，逐项打勾

### 7.2 范围

| 分类 | 内容 |
|---|---|
| Storefront | 首页、商品列表、分类、商品详情（多规格/数字/缺重量/售罄）、购物车（空/多件/折扣）、结账（站内两步 / 纯数字 / 免运费 / 自提 / 不可配送 / 超重 / 缺重量）、Stripe 跳转与返回页、订单页、`/pay`、下载页（正常/过期/已退款）、账户（登录/订单/地址）、CMS 页、404 |
| Admin | 仪表盘、商品列表/编辑、订单列表/详情、退款、运费、税务（含 Preview）、Settings（Payments/Email）、API Keys、媒体、页面、菜单、翻译；**含异常态**：配置损坏横幅、表单校验错误回显、空列表、API Key 仅显示一次 |
| 邮件 | 订单回执、店主通知、退款、数字交付、重发链接；**只验模板渲染（HTML + 纯文本），真实发送留在 §6.3** |
| 站点文件 | `sitemap.xml`、`robots.txt`、`llms.txt` |
| Locale（全量） | `ja`（默认）、`en`（回退基准）、`de`（长词）、`pt-BR`（回退链）——仅关键页 |
| Locale（抽查） | `fr`、`it`、`es`：首页 + 商品页 + 结账，1280 |
| 视口 | 前台 360 / 768 / 1280；后台 1280 主测 + 768 抽查 |
| 主题 | 只测 `theme:sync` 后的 active 主题（当前 kovio）；其余 3 个主题不在本轮范围 |
| 边界 | Stripe 托管页属 Stripe 域名，不改不截；只验我方跳转参数与返回后页面 |

### 7.3 阶段与勾选

- [x] **D0 冻结范围**：确认下列决策并写入 `docs/display-gate.md`（2026-12-09 已冻结，见该文件冻结表）
  - [x] 首轮范围：Storefront 优先，Admin 与邮件随后
  - [x] Locale 全量/抽查口径（按 7.2）
  - [x] 视口分前台/后台（按 7.2）
  - [x] 主题仅 active
  - [x] 夹具方式：SQL seed 为主（隔离 state 目录），后台手工为辅
  - [x] 本地基线数据：复用现有 seed 为底，叠加展示专用夹具 SQL
  - [x] Admin 登录方式：本地密码（生产形态预览 + 夹具密码哈希）
  - [x] 邮件预览：模板渲染落盘后浏览器打开，不接 ESP
  - [x] 站内两步表单：D3 引入本地假 LNbits stub（固定 BOLT11），否则该页只能代码审查
  - [x] 截图工具：Playwright（仅 Chromium），D5 开始前单独安装
  - [x] 基线位置与体积上限（`test/display/baseline/`，≤10MB）
  - [x] 出口标准沿用 7.6
- [x] **D1 路由清单**：从 `src/pages` 导出路由，补预期状态码，写入 `docs/display-gate.md`（2026-12-09 完成：52 pattern，见 display-gate D1 节）
- [x] **D2 状态矩阵**：按 7.4 生成「页面 × 状态 × 视口 × 语言」格子，标注必测/抽查；**先给出预计截图数**，超过约 300 张先砍状态或 locale（2026-12-09 完成：预计 150 张，见 display-gate D2 节）
- [x] **D3 数据夹具**：为每个状态写复现命令（SQL / seed / 配置 stub），验证可达；DB 状态型夹具注明造行 SQL（2026-12-09 完成，见 display-gate D3 节）
- [x] **D4 API 契约（单一来源）**：
  - 对外契约直接作为 **OpenAPI 规范的唯一输入**（路径、参数、响应、错误码、webhook 事件与签名），不再写第二份散文契约（2026-12-09 完成：`docs/openapi.yaml`，redocly lint 通过）
  - 页面数据依赖独立附录：每页依赖的查询、影响显示的字段、缺省值；明确“不进入 OpenAPI”
  - 不写：Astro 内部 loader、纯展示组件 props
- [x] **D5 截图基线**：按矩阵批量截图，关键页基线入库，逐项检查（2026-12-09 首轮：135/150 通过，基线 50 张 PNG 1.73MB 入库；失败分级见 display-gate D5 节）
- [x] **D6 修复与回归**：按 P0/P1 收敛，重截差异页；修复单独提交（2026-12-09 完成：150/150，见 display-gate D6 节）
- [x] **D7 出口评审**：7.6 硬条件全部满足后，才进入第六节真实业务测试（2026-12-10 通过：D6 验收逐条核过 7.6，门禁收口；§六已启动，6.1/6.2 完成）

### 7.4 状态矩阵（最小集）

| 维度 | 取值 |
|---|---|
| 数据状态 | 空 / 1 条 / 多条 / 超长文案 / 缺翻译 / 售罄 / 缺重量 / 数字商品 / 折扣 / 不可配送 / 超重 / 自提 / 免运费门槛 ±1 分 / 支付失败或会话过期 / 下载链接过期 |
| 税务模式 | 含税（inclusive）/ 另加（exclusive）/ 0% / 未配置国家 / 纯数字——商品页、购物车、结账、订单页、邮件各取一格 |
| 语言 | 全量：`ja`、`en`、`de`、`pt-BR`（关键页）；抽查：`fr/it/es`（首页 + 商品页 + 结账，1280） |
| 视口 | 前台 360 / 768 / 1280；后台 1280 + 768 抽查 |
| 能力 | JS 开 / JS 关（账户页开启 Turnstile 时豁免） |
| DB 状态型夹具 | 令牌过期、邮件失败重试中、已退款订单：用 SQL 造行，不要求 UI 可达 |

控制成本：不做全组合；**每个状态至少 1 张，每个关键页至少 3 个前台视口**。

### 7.5 检查单

- [ ] 360px 无横向滚动；CTA 文案不截断、按钮不重叠
- [ ] 价格 / 税额 / 运费在商品页、购物车、结账、订单页、邮件五处一致
- [ ] 五种税务模式显示正确（含税 `Tax (included)` / 另加独立税额行 / 0% / 未配置 / 纯数字）
- [ ] 日期、货币、重量格式符合 locale
- [ ] 焦点态可见；正文对比度 ≥ 4.5:1，大字号 ≥ 3:1；可点区域 ≥ 44px
- [ ] 图片比例正确、懒加载有占位、缺图有兜底
- [ ] 邮件 HTML 与纯文本均含税额行、订单链接与下载链接
- [ ] 后台异常态：配置损坏横幅、校验错误回显、空列表、API Key 仅显示一次
- [ ] 清单内路由状态码全部符合预期

### 7.6 出口标准（硬条件）

- [ ] 路由状态码全部符合预期（含未登录 303、无权限 401/403、404）
- [ ] `node scripts/i18n-check.mjs` 输出 0 issues；长译文不撑破布局
- [ ] 360px 零横向滚动、零文字截断
- [ ] 各支付轨道金额/税额/运费展示一致，五种税务模式无错位
- [ ] 关闭 JS 可完成站内结账（结账表单无 Turnstile，不需豁免）
- [ ] 邮件 HTML 与纯文本模板均正确（不含真实发送）
- [ ] 关键页基线已入库，差异有记录

### 7.7 工具与成本

- 截图工具在 D0 冻结；推荐 **Playwright（仅 Chromium）** 作为 devDependency，先固定视口脚本化截图，**暂不做像素 diff**
- 若选人工截图：必须按固定「页面 × 状态 × 视口 × locale」清单执行，出口注明“不可批量复现”
- **基线**：`test/display/baseline/`（关键页、压缩 PNG、≤10MB，进 git）
- **运行产物**：`artifacts/display/runs/`（不进 git）
- 成本上限：关键页 = 首页、商品列表、商品详情、购物车、结账、订单页、`/pay`、后台订单详情；其余页只测 1280 × 2 个代表 locale

### 7.8 安全注记

- [x] 夹具脚本只允许本地 / 隔离 state 目录；检测到 `--remote` 或远程 D1 配置时直接拒绝执行
- [x] 造数 SQL 严禁对远程库执行；文档中明确标注

### 7.9 E2E 页面测试（2026-12-10 全部执行完毕）

> 方法与用例：`docs/e2e-matrix.md`（P01–P14，70 格）。执行记录与缺陷登记见该文档 §七。

- [x] P01–P14 全量执行：68 PASS + 3 BLOCKED（P09-C04 会话过期、P11-C02 免邮 Free 行、P11-C07 自提单；均已在本地夹具覆盖并写明理由）
- [x] 8 项缺陷全部关闭（P2-1～P2-7 + P14-C03）；仅 P2-4（属性内 `<` 未转义）与 P2-6（发票页无倒计时）为 P3 观察项
- [x] Accounts（P1 Customer Portal）生产已启用：`accounts_enabled='1'`，密码less 登录、订单历史、地址簿、登出全链路实测通过
- [x] 币种展示改为按 locale 默认（ja→JPY、en→USD、de/fr/it/es→EUR、pt-BR→BRL），双价仅在展示币种≠结算币种时出现，结算保持 USD
- [ ] 开业前清理：测试订单、`Digital Download Test` 商品、地址簿测试地址、demo pending 会话
