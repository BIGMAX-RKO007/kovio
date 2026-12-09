# P6 通知 / 邮件实施方案（Kovio）

> 状态：代码侧已实施（2026-12-08）；真实 ESP 配置与线上端到端发送验收待运营侧执行。
> 使用分支：`feat/i18n-seven-locale`
> 栈：Astro 7 SSR + Cloudflare Workers + D1 + KV
> 实施方式：复用现有 outbox 架构做增量改动；不重构已通过的交付主干。

## 1. 目标与现状

### 1.1 P6 目标

订单、支付、发货、退款与数字下载通知必须**可靠**：

1. 支付成功后（customer receipt）与订单创建（owner notification）真实投递到 ESP；
2. 发货履约后（order-shipped）按承诺内容投递；
3. 退款发生后（order-refunded）真实投递；
4. 数字商品交付时（digital delivery）发出交付通知；
5. 失败时通过 outbox claim / sweep / retry 闭环，不丢失、不重复失控。

### 1.2 现状审计结论（已验证，2026-12-08）

| 模块 | 实现位置 | P6 状态 |
|---|---|---|
| Outbox 表 + 状态 | migration `0032`（`order_notifications`） | ✅ 已建，one row per email per order |
| Outbox claim / mark | `src/features/email/outboxStore.ts` | ✅ conditional UPDATE claim；pending → processing → sent/skipped/dead |
| 投递主干 | `src/features/email/outbox.ts`（`deliverOrderNotifications` / `sweepStaleNotifications`） | ✅ settlement / webhook redelivery / piggyback sweep / scheduled sweep |
| 幂等 | `emailer.send({ idempotencyKey })`；Resend `idempotency-key`（24h dedupe） | ✅ Resend；Cloudflare binding 无等价 → outbox sent-marker 作保护（at-least-once） |
| Provider 解析 | `src/features/email/index.ts`（`getEmailProvider`） | ✅ settings 驱动（enabled / provider / from / fromName / notifyTo），key 放 secrets vault |
| 策略 | `src/features/email/orderPolicy.ts` | ✅ demo 订单不发客户信；shipped 须 `fulfillment_status === 'fulfilled'` |
| 退款通知 | `src/features/refunds/notify.ts`（`queueRefundNotice`） | ✅ 已并入 Outbox：版本化 `order-refunded:<退款账本 id>` |
| 数字交付通知 | `src/features/email/digitalDelivery.ts` + `outbox.ts` | ✅ 已实现：结算批次原子入队 `digital-delivery`，仅 Token 下载链接 |
| 支付通知 | customer-receipt 即支付成功回执 | ✅ 已覆盖支付成功回执语义 |

P5 结论沿用：结账 / 包邮 / 支付全链路一致，无结账侧缺口。P6 的缺口全部在**通知可靠性与真实投递**这一层，不涉及 pricing / shipping 重构。

## 2. 架构与投递流程（现状）

### 2.1 Outbox 状态机

```
pending --(claim, conditional UPDATE)--> processing --send ok--> sent
                                            --send fail-->  processing(fail, attempts+1)
                                            --not applicable--> skipped
dead = attempts 超限后仍未成功
```

- `claim` 用条件 UPDATE 保证并发 deliverer（结算 / webhook redelivery / sweep / scheduled）互斥，不会双发。
- `sweep`：`SWEEP_MIN_AGE_SECONDS = 120`，`SWEEP_BATCH = 3`，顺带 reconcile abandoned guest access。
- delivery 为 **at-least-once** 为由：行只有在 send 成功后 mark sent；Resend idempotency-key 吸收 24h 内重复；Cloudflare binding 无幂等 → outbox marker 为唯一保护；at-least-once 允许 crash 后重复，比漏发更重要。

### 2.2 触发路径

- `recordPaidOrder`：order INSERT 与 notification rows 在**同一 batch** 提交 → 后续 deliverer 消费。
- 消费入口：结算路径、webhook redelivery（已记录订单则 deliver）、piggyback sweep、scheduled cron（`src/worker.ts`）。
- Guest link reissue：`guest-link-reissue:<generation>` 版本化 kind；旧 generation 的 stale event 判定为 skip（不会把旧 token 发给客户）。

### 2.3 Provider 与策略要点

- `getEmailProvider(settings?)`：未启用或未配 key → `null`（调用方 skip，不算失败）。
- Resend adapter：`POST https://api.resend.com/emails`，`Authorization: Bearer <key>`，`idempotency-key`；失败抛错。
- Cloudflare adapter：`env.EMAIL` binding（Workers Paid），无 idempotency。
- From：`emailFrom` → store name → build-time default；FromName：`emailFromName` → storeName → default。
- Owner alert：`emailNotifyTo` → store.config notifyTo。
- Demo 订单：`shouldSendCustomerOrderEmail` 为 false（demo 不发客户信，owner 仍可）。

## 3. 范围

### 3.1 本方案做

1. 真实 ESP 投递配置（运维动作）：Admin → Settings → Email 开启 + provider（resend / cloudflare）+ from + notifyTo；`resend_api_key` 经 admin vault 注入（Admin 页面不回显任何已存密钥；非法 key 快速 Fail-Fast 避免无效重试）。
2. 模板收口：customer receipt / owner notification / order-shipped / refund notice / guest reissue / digital delivery 的 text + html（双输出纯函数，确保兼容性）。
3. 失败重试闭环在真实 provider 下验证（fail → markFailed → sweep → retry → sent；dead 流转）。
4. 退款通知可靠性：彻底废弃 `sendRefundNotice` 直发逻辑，统一并入 Outbox (`order-refunded` kind)，享受相同的重试与幂等保障。
5. 数字交付通知：新增触点 `digital-delivery` kind（数字商品支付或履约完成后入队），邮件中仅包含带 Token 的安全下载链接，不附带原始文件。
6. 端到端验收：真实发送链路验证（支付成功 / 发货 / 退款 / 数字交付）。

### 3.2 本方案不做

- Newsletter / marketing automation / 多受众群发。
- 邮件模板设计系统（Designer UI）—— 本次只做内容与可靠性。
- i18n 邮件模板（P0 已完成 storefront i18n；邮件文案中文化属后续项，不阻塞 P6）。
- 新增 notification kind 之外的扩展（除非验收发现需要）。

## 4. 审计矩阵

| 模块 | 实现 | P6 缺什么 |
|---|---|---|
| Outbox/DB | `order_notifications`（0032） | ✅ |
| Kinds | `customer-receipt`, `owner-notification`, `order-shipped`, `guest-link-reissue:<gen>` | ✅ + 扩展数字交付 kind |
| Delivery | outbox claim/mark/send | ✅ |
| Sweep | scheduled + piggyback | ✅ |
| Provider config | settings + secrets vault | ✅ Fail-Fast 已实现；已存密钥从不回显（密码框 + “Encrypted in D1” 标记） |
| Templates | orderConfirmation / guestLinkReissue / orderRefunded / digitalDelivery | ✅ 全部纯函数，text + html 双输出 |
| Refund notice | `queueRefundNotice` → Outbox | ✅ 已落地版本化 `order-refunded:<退款账本 id>` |
| Digital delivery | `digital-delivery` kind | ✅ 已落地：结算原子入队 + Token 下载链接 |
| Payment notification | customer-receipt | ✅ 已涵盖支付回执语义 |

## 5. 数据与兼容策略

- 继续复用 D1 `settings` key `email_*`（`email_enabled` / `email_provider` / `email_from` / `email_from_name` / `email_notify_to`）；不新增 migration；outbox 表（0032）不改。
- 不新增表结构：`kind` 本就是 TEXT，`PK(order_id, kind)` 已足够。
- **决策 D1（退款）**：采用版本化 `order-refunded:<generation>`，generation = 退款账本自增 id（不是“第 N 次退款”计数）。并发部分退款不会撞同一 `(order_id, kind)`；累计金额按“截至该 generation”计算，延迟投递不会把后续退款算进旧通知。
- **决策 D2（数字交付）**：采用固定 kind `digital-delivery`（每单最多一次），无需版本化——链接失效由 guest access token 轮换与全额退款判断控制。
- **决策 D3（模板）**：所有邮件模板保持纯函数，必须同时产出 `text` 与 `html`。
- **决策 D4（密钥展示）**：Admin 不回显任何已存密钥，只显示“Encrypted in D1”标记与密码输入框（留空保留原值）。
- 迁移 `0032` 与 `settings` 的 `email_*` key 均不改。

## 6. 实现步骤

### 6.1 真实 ESP 投递配置（运维 + 代码配线）

- Admin → Settings → Email：开启 `email_enabled`；provider 选 `resend`（默认）/ `cloudflare`；设 `email_from`、`email_from_name`、`email_notify_to`。
- `resend_api_key` 经 admin secrets vault 写入（encrypted，key 名 `resend_api_key`）。
- **安全与防死锁规则（已实现）**：
  - Admin 设置页面**完全不回显**已存密钥：`SecretField` 只渲染密码输入框、`storedInD1` 标记与“留空保留”提示，比“显示掩码”更严格；
  - `getEmailProvider` 的 Fail-Fast：配置开启但 Key 缺失或不符合 `^re_[A-Za-z0-9]{10,}$` 时，`console.error` 并返回 `null`，避免 Outbox 对无效 key 盲重试。
- 运维验证：未配 key → provider null → skip；配 key → 真实发送。

### 6.2 模板与通知内容收口

- 所有邮件模板必须实现为**纯函数**（无 DB/Workers 绑定），并同时输出 `text` 与 `html` 两个格式，保障兼容性。
- customer receipt：`orderConfirmationEmail`（`src/features/email/orderConfirmation.ts`）— 确认 subject/html/text、金额、链接（tokenized guest link）。
- owner notification：`orderNotificationEmail` — 新订单告警收件人。
- shipped：`orderShippedEmail` — 发货承诺内容；仅 fulfillment fulfilled 时发。
- guest reissue：`guestLinkReissueEmail` — stale generation skip；credential 类邮件走 customer email。
- refund：废弃原直发逻辑，统一由 `queueRefundNotice` 写入 `order-refunded:<退款账本 id>`；模板 `orderRefundedEmail` 渲染本次退款额、累计退款额与剩余已付。

### 6.3 失败重试闭环（真实 provider 验证）

- 真实失败路径：send throw → markFailed（attempts+1, last_error）→ sweep/cron 重试 → 成功 markSent。
- dead 流转阈值在现有 MAX_ATTEMPTS 基础上验证；owner 可见失败原因（last_error）。
- 幂等 key：`{kind}/{order.public_id ?? orderId}`。

### 6.4 数字交付通知

- 结算批次内、当订单含 `file_key` 商品时原子插入固定 kind `digital-delivery`（`orders/db.ts`）；投递时再判定是否适用（客户邮件策略、存在 Token、未全额退款）。
- 邮件内容仅提供带 Token 的安全下载链接（使用现有 `order/[token]` 或下载 Endpoint），**严禁直接附带原始文件附件**。

### 6.5 端到端验收

- 用测试订单走完整链路：支付成功 → outbox deliver → ESP 真实发送 → sent；发货 → shipped 发送；退款 → refund 发送；数字交付 → 通知发送。
- 失败路径：provider 失败 → retry → 成功 → sent（或 dead）。

## 7. 验收标准

| # | 场景 | 期望 |
|---|---|---|
| E01 | 支付成功 → customer receipt | 真实 ESP 发送成功 → outbox `sent` |
| E02 | 订单创建 → owner notification | 真实 ESP 发送成功 → outbox `sent` |
| E03 | 发货（fulfilled）→ shipped | 真实发送；非 fulfilled 时 skip |
| E04 | 退款 → refund notice | 发送成功；可靠性路径验证 |
| E05 | 数字交付 → digital delivery notice | 触点存在且发送成功 |
| E06 | provider 失败 → retry | markFailed → sweep → retry → sent；dead 边界 |
| E07 | 未启用 / 未配 key | skip，不发（无失败噪声） |
| E08 | demo 订单 | 客户收件人策略：不发客户信 |

## 8. 质量门禁

```sh
npm test
npm run check
npm run build
node --experimental-strip-types test/integration/shipping.mjs
node --experimental-strip-types test/integration/guest-access.mjs
node --experimental-strip-types scripts/check-stripe-countries.mjs
npm run verify
```

- `npm run verify` 为唯一综合门禁；bash 类步骤（d1-integration.sh / mcp:check）在当前 Windows/WSL 环境存在既有载具阻塞，以 WSL/CI 复现为准。
- 通知逻辑保持纯函数可测；DB/env 逻辑不进单测模块（pass db/secrets as params）。

## 9. 风险与控

| 风险 | 控制 |
|---|---|
| ESP 故障（Resend outage） | outbox dead/retry；幂等 key；owner 可见 last_error |
| Cloudflare binding 无幂等 | at-least-once + outbox marker |
| 退款直发与 outbox 分裂 | 已解决：`sendRefundNotice` 已删除，五条退款路径统一 `queueRefundNotice` |
| 数字交付触点缺失 | 已解决：`digital-delivery` 结算原子入队 + Token 下载链接 |
| 模板缺失/字段错位 | send before mark sent（已有设计）；失败不污染 sent |

## 10. 执行结果（按原交接顺序）

1. ✅ provider 配置与 Fail-Fast + 模板收口（代码侧）；
2. ✅ 退款通知统一并入 Outbox（版本化 kind，generation = 退款账本 id）；
3. ✅ 数字交付通知触点（`digital-delivery` + Token 链接）；
4. ✅ 失败重试 / dead 流转与端到端路径在 mocked provider + 真实 D1 状态机下验证；真实 ESP 发送待运营配置 key；
5. ✅ 回归门禁 + `UPDATE.md` / `todolist.md` 同步。

## 11. 完成定义（DoD）

- [x] 支付成功链路真实投递并 verified（customer receipt + owner notification → sent）：代码路径已验证；真实 ESP 发送待配置 key 后验收
- [x] 发货通知按 fulfilled 策略真实投递：代码路径 + 策略单测已验证；真实 ESP 发送待配置 key
- [x] 退款通知真实投递且有可靠路径：统一并入 Outbox（`order-refunded:<gen>`），发送 / 累计金额 / 重试 / demo skip 全链路单测通过
- [x] 数字交付通知打通：`digital-delivery` kind + Token 化下载链接模板，结算原子入队，全额退款 / 无 Token skip
- [x] 失败重试 / dead 流转在真实 provider 下验证：mocked provider + 真实 D1 状态机验证；真实 ESP 侧待运营验收
- [x] 未启用 / 未配 key 路径 skip：`getEmailProvider` Fail-Fast + 单测
- [x] demo 客户收件策略生效：deliverer 统一 `shouldSendCustomerOrderEmail`
- [x] `UPDATE.md` / `todolist.md` / `P6plan.md` 状态同步
- [ ] 提交 + 部署（如改动进入）+ 线上冒烟（待明确指令）
