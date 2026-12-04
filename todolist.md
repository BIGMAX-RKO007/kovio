# todo.md — Kovio vs Medusa 功能差距清单

> 生成日期 2026-12-03。基线：Medusa 24 Commerce Modules（Headless Commerce Platform，Express.js + Postgres + Redis）。
> Kovio 架构约束：Cloudflare Workers + D1 SQLite + KV（无长驻进程、无 Redis、无 PostgreSQL JSONB）。

---

## 一、Kovio 已覆盖或有基础的 Medusa 模块（9/24）

| Medusa Module | Kovio 现状 | 完成度 |
|---|---|---|
| Product | 完整 + variants + 图片 + related_products + digital_file | ★★★★☆ |
| Cart | KV session 购物车 + checkout reservation | ★★★☆☆ |
| Order | 完整状态机（pending/paid/fulfilled/refunded）+ refunds + 通知时间戳 | ★★★★☆ |
| Payment | Stripe + Demo + Lightning + OpenNode（build-time 选 provider） | ★★★☆☆ |
| Fulfillment | tracking_carrier + tracking_number + shipping_labels（migrations 0034-0038） | ★★★☆☆ |
| Inventory | products.stock 单字段 + checkout reservation | ★★☆☆☆ |
| Promotion | 单一 promo code 字段 orders.discount_cents | ★☆☆☆☆ |
| Settings | settings 表（store_name / timezone / admin_password_hash / setup_complete） | ★★★☆☆ |
| Store / Currency | config.ts build-time 单一 currency | ★☆☆☆☆ |

---

## 二、Medusa 有、Kovio 完全缺失的模块（15/24）

### 🔴 高难度（2~4 周 · 架构层面新增）

| # | 模块 | 做什么 | Kovio 缺什么 | 为什么难 |
|---|---|---|---|---|
| 1 | Sales Channel / Region / Stock Location | 多站点、多 region、多仓库、多币种自动定价 | 单一 store、单一仓库、单一 currency | 新 Region 表 + 定价引擎 + 每个 region 独立库存池，完全重构 catalog/checkout 层 |
| 2 | Inventory（多级） | 多仓库库存、预留库存、库存转移、安全库存 | 仅 products.stock 单数字 | 新 InventoryLevel / StockItem 表 + 原子性 reservation（SQLite 下无 SKIP LOCKED） |
| 3 | Pricing Module | Volume 定价、Tier 定价、Customer-specific 定价 | 仅 Stripe coupon 级别 | 新 PriceRule / PriceSet 表 + 每次商品展示动态匹配 + 缓存策略 |
| 4 | Notification Module | 订单邮件、密码重置、shipping 通知（SendGrid / SES / Webhook） | 无任何邮件发送能力 | Worker 无 SMTP，必须集成 MailChannels（Workers 邮件）或外部 ESP API；需要 email queue + 模板系统 |
| 5 | Workflow Engine + Event Bus | Pub/Sub、异步任务重试、长流程编排 | 仅 cron 触发的 payment sweep（每 5 分钟） | Worker 无长驻、无 pub/sub。需在 KV/D1 自建事件队列或迁 Cloudflare Queues |

### 🟠 中难度（1~2 周 · 现有表扩展 + 新路由）

| # | 模块 | 做什么 | Kovio 缺什么 | 难度点 |
|---|---|---|---|---|
| 6 | **Multi-currency / Exchange** | 多币种定价 + 汇率自动刷新 | 单一 usd（config.ts build-time） | 新 currency_rates 表 + Worker cron 拉汇率 + storefront price display 切换 |
| 7 | **Customer Portal** | 注册/登录/订单历史/地址簿/密码重置 | config.ts 有 features.accounts 开关，未实现完整路由 | KV session（可复用）+ 密码哈希（可复用）+ 顾客邮箱验证 |
| 8 | **Admin RBAC** | 多管理员、角色（owner/staff/editor/viewer）、细粒度权限 | 单密码入口，无多管理员 | 新 admins 表 + 角色枚举 + middleware 细粒度检查 |
| 9 | **Promotion Engine** | 满减、买 A 送 B、品类限定、时间窗口 | 仅单一 promo code 字段 | 新 promotion_rules 表 + 规则表达式引擎（SQLite 下比 Postgres 难） |
| 10 | **Tax Module** | 本地税 / VAT / Sales Tax 计算 | 仅 orders.tax_cents 占位，未实现 | Stripe Tax 绑定 + 地址→税率 lookup 接口 |
| 11 | **API Keys / Service Access** | 商家 API key、Webhook 签名 | 无任何程序化访问能力 | 新 api_keys 表 + HMAC 签名中间件 |

### 🟢 低难度（< 1 周 · 改现有文件 + 加几个路由）

| # | 模块 | 做什么 | Kovio 缺什么 | 怎么做 |
|---|---|---|---|---|
| 12 | **i18n / Translation Module** | 多语言路由 + 产品描述翻译 + storefront UI 本地化 | 完全缺失，单语言硬编码 | Astro getStaticPaths + locale 路由段 + 新 translations 表 + i18next 替换硬编码文案；storefront URL 变为 /:locale/... |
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

---

## 四、建议优先级（价值 / 难度 排序）

| 优先级 | 模块 | 难度 | 工期 | 理由 | 状态 |
|---|---|---|---|---|---|
| **P0** | **i18n / 多语言** | 🟢 | 5~7 天 | 用户明确点名，国际化是跨境电商基础，路由层改造 | ✅ 已完成（2026-12-04） |
| **P1** | Customer Portal | 🟠 | 7~10 天 | 已有 accounts 开关 + KV session + password hash 全部可复用 | 🟡 功能代码已完成（2026-12-04）：登录/订单历史/地址簿；线上待开启 Accounts 并配置邮箱后验收 |
| **P2** | Multi-currency / Exchange | 🟠 | 3~5 天 | build-time currency 可扩展 + 新表 + cron 拉汇率 | 🟡 展示与汇率刷新已完成（2026-12-04）：5 币种、显式价格优先、汇率兜底；按所选币种结账尚未实现 |
| **P3** | API Keys | 🟢 | 3 天 | 简单表 + 中间件 | ⬜ 未开始 |
| **P4** | Admin RBAC | 🟠 | 5 天 | admins 表 + 角色枚举 + middleware | ⬜ 未开始 |
| P5 | Promotion Engine | 🟠 | 5~7 天 | promotion_rules 表 + 规则引擎 | ⬜ 未开始 |
| P6 | Tax Module | 🟠 | 3~5 天 | Stripe Tax 绑定 + lookup 接口 | ⬜ 未开始 |
| P7 | Notification / Email | 🔴 | 7~10 天 | MailChannels 集成 + 模板系统 | ⬜ 未开始 |
| P8 | Inventory（多级） | 🔴 | 2~3 周 | 新表 + 原子性 reservation 重构 checkout | ⬜ 未开始 |
| P9 | Pricing Module | 🔴 | 2~3 周 | PriceSet + 规则匹配 + 缓存 | ⬜ 未开始 |
| P10 | Sales Channel / Region | 🔴 | 3~4 周 | 架构级重构，最后再做 | ⬜ 未开始 |

---

## 五、本次新增文件

- UPDATE.md — 项目更新日志（每次部署追加）
- todolist.md — 本文件
- scripts/seed-images.mjs — demo 图片种子脚本（30 product slugs → picsum.photos → KV STORAGE → D1 image_key）
