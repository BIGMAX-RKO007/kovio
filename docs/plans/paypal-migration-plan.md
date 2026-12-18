# PayPal 迁移执行计划（Stripe → PayPal）

> 状态：**待审查**（2026-12-18）。本文件是执行计划书，审查通过后再按批次动手改代码。
> 关联决策文档：[payment-provider-decision.md](../payment-provider-decision.md)。
> 证据等级：E1 = PayPal 官方文档；E3 = 需在沙箱/账户后台实测确认（文中已标出）。

---

## 0 已定决策（本次确认）

| 项 | 决定 |
|---|---|
| 支付渠道 | **PayPal**（Orders v2 + Payments v2 + Webhooks），替代 Stripe |
| 税务 | **只用固定税率**：沿用已有 `tax_config`（每国 bps + inclusive/exclusive），不再有自动计税 |
| 优惠券 | **放弃**：不提供券码入口；`allowPromotionCodes` 下线；`discount_cents` 列保留（历史订单 + 后台手工折扣），`discounts_enabled` 设置项在清理批次移除 |
| 过渡策略 | PayPal 先与 Stripe **并存**（Stripe 保留但不作为默认/可随时停用），灰度验证通过后清理 Stripe 代码 |

---

## 1 目标与范围

**做**：新增 PayPal adapter、接入 checkout/API/webhook/退款/后台配置、补测试、沙箱与线上灰度、清理旧 Stripe 代码。

**不做（本期）**：订阅/定期扣款、部分退款 UI（Kovio 仍是全额退款按钮）、拒付（dispute）自动入账（`PAYMENT.CAPTURE.REVERSED` 先只记日志告警）、第三方税务服务、多币种扩展（沿用 build-time 单币种 `config.currency`）。

**数据库**：**不需要新增 migration**。相关列都是自由文本（`orders.payment_method` / `provider_session_id` / `provider_payment_id`、`pending_payments.backend` / `payment_hash`、`checkout_reservations.payment_method`、`refund_sync_events.provider`），新配置走 `settings` 表的 key/value。

---

## 2 现状：Stripe 触点代码地图

| 文件 | 现状 | 迁移改动 |
|---|---|---|
| [`payments/provider.ts`](../src/features/payments/provider.ts) | `PaymentProvider` 端口 + `STRIPE_CHECKOUT_TTL_SECONDS` | 接口不变；新增 `PAYPAL_CHECKOUT_TTL_SECONDS`（清理期再把 STRIPE 常量改名/删除） |
| [`payments/index.ts`](../src/features/payments/index.ts) | `PaymentMethod`、`ALL_METHODS`、`OFFERED`、`isMethodAvailable`、`offeredMethods`、`getPaymentProvider` | 全部增加 `'paypal'`；`isMethodAvailable` 检查 `paypal_client_id` + `paypal_client_secret` + `paypal_webhook_id`；工厂读 vault 密钥 + `paypal_mode` 构造 adapter |
| 新文件 `payments/paypal.ts` | — | PayPal adapter（见 §3），纯逻辑拆出便于单测 |
| `payments/stripe.ts` / `stripeTax.ts` / `stripeTaxRates.ts` / `stripeCountries.ts` | Stripe 专属 | 过渡期保留；B6 清理（`stripeCountries` 同时被 `shipping/destination.ts` 使用，清理时一并简化） |
| `tax/checkoutIntent.ts` | 输出 `automaticTax` / `allowPromotionCodes` / `fixedTax` / `selectedTax` / `stripeTaxMetadata` | PayPal 只用 `fixedTax` + `selectedTax`；过渡期保留 Stripe 字段，B6 删除 `automaticTax` / `allowPromotionCodes` / `stripeTaxMetadata` |
| `pages/api/checkout.ts` | `IN_APP_SHIPPING_RAILS = ['lightning','opennode','demo']`；`IN_APP_JSON_RAILS` 同；Stripe 走 hosted 地址收集；`reservationTtlSeconds` | 两个数组加 `'paypal'`（PayPal 走站内地址步骤，固定税率才能按真实国家算）；`method === 'stripe'` 的分支保持给 Stripe；TTL 分支加 paypal；method 白名单加 paypal |
| `pages/[lang]/checkout.astro` | `finalizeCheckout` 处理 `rail !== 'lightning'`；TTL 分支 `rail === 'demo' ? ... : lightning 配置` | paypal 走 `finalizeCheckout`（同 OpenNode）；TTL 分支改为按 rail 取；付款方式标签 |
| `pages/api/webhook/[provider].ts` | `METHODS = ['stripe','lightning','opennode']`；验签异常一律 400 | 加 `'paypal'`；**区分**：签名无效 → 400；PayPal 验签 API 瞬时失败 → 5xx（让 PayPal 重试） |
| `features/orders/recordWebhook.ts` | 已支持 `order` / `pendingReservationId` / `releaseReservationId` / `refundSync` | 基本不用改；PayPal 走同一套幂等入账与退款同步 |
| `features/payments/lightning/pending.ts` | `pending_payments` 可存服务端快照（OpenNode 已在用） | PayPal 复用：`payment_hash = PayPal order id`，`backend = 'paypal'`；`pendingToPaidOrder()` 复用，补 `providerPaymentId = capture id` |
| `features/orders/reservations.ts` | `reserveInventory` 的 `paymentMethod` 联合类型；过期清扫只扫 `('lightning','demo')`（hosted 依赖 provider 过期 webhook） | 联合类型加 `'paypal'`；**PayPal 没有「订单过期」webhook** → 新增对账清扫（见 §5），接进 `worker.ts` cron |
| `features/secrets/store.ts` | `SecretName` / `SECRET_NAMES` | 加 `paypal_client_id`、`paypal_client_secret`、`paypal_webhook_id` |
| `features/settings/db.ts` | `SettingKey`、`StoreSettings.paymentProvider`（默认 `'stripe'`） | 加 `paypal_mode`（`'sandbox' | 'live'`，默认 `sandbox`）；`paymentProvider` 联合类型加 `'paypal'`，解析分支加 paypal（默认值过渡期仍 `'stripe'`，B6 改 `'paypal'`） |
| `pages/admin/settings.astro` | Payments 卡片：`pmRows`、`save_stripe` / `save_lightning` 等 action、`payment_provider` 校验 | 新增 PayPal 卡片（3 个 SecretField + 模式选择 + Save）；`pmRows` 加 PayPal；`save_paypal` action；默认渠道校验加 paypal |
| `pages/api/admin/orders/[id].ts` | 退款调 `provider.refund(order.provider_session_id)`；退款事件 provider 字段 | 无需改接口；PayPal adapter 内部把 order id 解析成 capture id |
| `features/refunds/RefundPanel.astro` / `api/admin/refunds.ts` | `canSyncProvider` 只认 `stripe` / null | 加 `'paypal'` |
| `features/orders/filter.ts`、`email/orderConfirmation.ts`、`pages/[lang]/order/[token].astro`、`storefront/productDetail.ts`、`pages/[lang]/express.astro`、`shipping/destination.ts` | 多处 `method === 'stripe'` 分支 / 标签 | 增加 paypal 标签与分支；`stripeDestination` 仅服务 Stripe，PayPal 不需要；`productDetail.directCheckout = defaultMethod !== 'stripe'` 对 paypal 自动走 `/checkout`（符合预期） |
| `i18n/locales/*.ts`（7 语言） | `store.payment.card_label` 等 | 新增 `store.payment.paypal_label`（文案 "PayPal" 可各语言一致） |
| `scripts/check-stripe-countries.mjs`、`package.json` 的 `stripe` 依赖 | Stripe SDK | B6 清理 |

---

## 3 Adapter 映射设计（`src/features/payments/paypal.ts`）

工厂：`createPayPalProvider({ db, clientId, clientSecret, webhookId, mode, fetchImpl? })`；`mode` 决定 base URL：sandbox `https://api-m.sandbox.paypal.com`、live `https://api-m.paypal.com`。`fetchImpl` 可选（测试注入；默认 `fetch`）。

### 3.1 公共：OAuth token

- `POST {base}/v1/oauth2/token`，`Authorization: Basic base64(clientId:clientSecret)`，body `grant_type=client_credentials`。
- 模块级缓存 token + 过期时间（提前 60s 刷新），按 `mode + clientId` 分键；401 时清缓存重试一次。

### 3.2 `createCheckout(params)`

| Kovio 入参 | PayPal Orders v2 字段 |
|---|---|
| `lineItems` | `purchase_units[0].items[]`：`name`、`quantity`、`unit_amount: { currency_code, value: toMajorUnits(amountCents, currency) }`；`item_total` = Σ amountCents×qty |
| `selectedShipping` | `shipping` = `amountCents`（breakdown）；地址**不上送**（已在站内收集），`shipping_preference: 'NO_SHIPPING'` |
| `selectedTax` | 固定税率：`taxInclusive=false` → breakdown 加 `tax_total = taxCents`；`taxInclusive=true` → **不加 `tax_total`**（税已含在 item 单价里，PayPal 校验 `item_total + tax_total + shipping - discount = total`，加了会双重计税导致校验失败） |
| 合计 | `amount.value = toMajorUnits(totalWithTax(subtotal, shipping, taxSnapshot), currency)`；零小数币种（JPY 等）由 `toMajorUnits` 处理 |
| `successUrl` / `cancelUrl` | `application_context.return_url` / `cancel_url` |
| `metadata.public_id` | `purchase_units[0].custom_id`（≤127 字符）与 `invoice_id`；同时用于请求幂等头 `PayPal-Request-Id: public_id` |
| `locale` | `application_context.locale`（如 `ja-JP`、`en-US`，映射见 i18n config） |
| `lineItems[].imageUrl` | PayPal Orders 不支持行项目图片，忽略 |

流程：

1. 计算金额（复用 `taxSnapshot` / `totalWithTax` / `toMajorUnits`）。
2. `POST /v2/checkout/orders`，`intent: 'CAPTURE'`。
3. 从响应 `links` 找 `rel === 'approve'` → `url`；找不到则抛错。
4. **先写服务端快照**（`createPendingPayment`，`paymentHash = orderId`，`backend = 'paypal'`，字段含 `publicId`、`itemsJson = orderItemsJson`、`email`、`amountTotalCents`、`currency`、`shippingCents`、`taxCents`、`taxRateBps`、`taxInclusive`、`shippingLabel`、`shippingWeightGrams`、`deliveryMethod`、`shipAddressJson`、`reservationId`、`expiresAt = null`）再返回 `{ url }`。快照写失败 → 抛错（调用方释放库存预留；PayPal 侧订单成为未支付的孤儿单，无资金风险）。

### 3.3 `verifyWebhook(payload, headers)`

1. 解析事件 JSON。
2. 读签名头：`paypal-transmission-id` / `paypal-transmission-sig` / `paypal-transmission-time` / `paypal-cert-url` / `paypal-auth-algo`；缺失 → 抛签名错误。
3. 调 `POST /v1/notifications/verify-webhook-signature`（带 `webhook_id` + `webhook_event`）；仅 `verification_status === 'SUCCESS'` 放行。
   - 签名不通过 → 抛「签名无效」（路由回 400）。
   - PayPal 验签 API 不可达/5xx → 抛「瞬时错误」（路由回 5xx，PayPal 重试）。
4. 按 §4 事件表归一化为 `WebhookResult`。

### 3.4 `refund(sessionId)` 与 `findSessionIdForPayment(paymentId)`

- `refund(orderId)`：`GET /v2/checkout/orders/{orderId}` → 取 `purchase_units[0].payments.captures[0]`（状态 `COMPLETED` / `PARTIALLY_REFUNDED`）→ `POST /v2/payments/captures/{captureId}/refund`，金额用该 capture 的 `amount`（全额退款）。找不到 capture → 抛错。
- `findSessionIdForPayment(captureId)`：`GET /v2/payments/captures/{captureId}` → `supplementary_data.related_ids.order_id`（或 `links[rel=up]` 解析）→ 返回 order id；404 → `null`。
- 订单映射：`provider_session_id = PayPal order id`，`provider_payment_id = capture id`（入账时写入），因此正常退款事件直接按 capture id 命中订单，`findSessionIdForPayment` 只是兜底。

---

## 4 Webhook 事件清单

订阅（PayPal Developer Dashboard → Webhook URL `https://<canonical>/api/webhook/paypal`）：

| 事件 | 触发 | 适配器动作 | 返回 `WebhookResult` | 幂等 / 异常 |
|---|---|---|---|---|
| `CHECKOUT.ORDER.APPROVED` | 买家在 PayPal 页批准订单 | **服务端 capture**：`POST /v2/checkout/orders/{id}/capture`（`PayPal-Request-Id` 用 order id）；已捕获（`ORDER_ALREADY_CAPTURED`）视为成功；返回 `pendingReservationId = public_id` 保护库存 | `{ type, pendingReservationId }` | capture 重复调用幂等；capture 瞬时失败 → 5xx 让 PayPal 重试；capture 被拒 → 等 `DENIED/DECLINED` 或由对账清扫释放 |
| `PAYMENT.CAPTURE.COMPLETED` | 扣款成功 | 用事件里的 order id（`resource.supplementary_data.related_ids.order_id`，兜底 `custom_id`）查 `pending_payments`；`pendingToPaidOrder(p)` + `providerPaymentId = capture id` | `{ type, order, settlePendingPaymentId: orderId }` | 订单以 `provider_session_id` 唯一幂等；找不到 pending（异常）→ 只记日志告警、返回 `{ type }`（不 500，避免无限重试） |
| `PAYMENT.CAPTURE.PENDING` | 延迟到账（如 eCheck） | 保护预留 | `{ type, pendingReservationId }` | 幂等 |
| `PAYMENT.CAPTURE.DENIED` / `PAYMENT.CAPTURE.DECLINED` | 扣款被拒 | 查 pending → 释放预留 | `{ type, releaseReservationId }` | 两个事件名都订阅（v1/v2 口径），处理逻辑相同 |
| `CHECKOUT.PAYMENT-APPROVAL.REVERSED` | 批准后、扣款前出问题（PayPal 撤销批准） | 查 pending → 释放预留 | `{ type, releaseReservationId }` | 幂等 |
| `PAYMENT.CAPTURE.REFUNDED` | 退款（Kovio 后台或 PayPal 后台） | 解析 capture id + 退款金额/币种 → `refundSync` | `{ type, refundSync: { eventId: event.id, providerPaymentId: captureId, cumulativeRefundedCents, currency } }` | `event.id` 幂等（`refund_sync_events` 已有）；**退款对象字段与累计口径以 B0 沙箱实测为准**（见下） |
| `PAYMENT.CAPTURE.REVERSED` | 拒付/撤回 | v1 **只记日志 + 告警**，不改账 | `{ type }` | 与现有 Stripe dispute 处理口径一致；后续单独立项 |
| 其他（如 `CHECKOUT.ORDER.COMPLETED` 仅平台用） | — | 忽略 | `{ type }` | — |

**B0 必须取证的 3 件事（E3 → E1）**：
1. `PAYMENT.CAPTURE.REFUNDED` 的实际 `resource` 结构（是 refund 对象还是 capture 对象、capture id 在哪、金额是单次还是累计）。若只给单次退款额：Kovio 后台只做全额退款，可直接当累计；PayPal 后台部分退款需按实测结果决定用 capture 详情或逐事件累加。
2. `PAYMENT.CAPTURE.COMPLETED` 里 `supplementary_data.related_ids.order_id` 是否稳定存在。
3. 捕获接口已捕获时的确切 HTTP 状态码/错误码（计划按 `ORDER_ALREADY_CAPTURED` 处理，需实测确认）。

---

## 5 Capture 状态机与对账

### 5.1 状态流转

```
[站内 checkout]
  预留 inventory (checkout_reservations: active)
        │ createCheckout → PayPal Order (CREATED) + pending_payments(pending)
        ▼
  PayPal 页买家操作
   ├─ 买家放弃 ──────────────► PayPal Order 保持 CREATED（无过期 webhook）
   │                              └─ 本地对账清扫（cron）: GET order → 非 COMPLETED → 释放预留 + pending=expired
   ├─ 批准 ──► CHECKOUT.ORDER.APPROVED ──► 服务端 capture
   │              │                            ├─ 成功 → PAYMENT.CAPTURE.COMPLETED → 入账（orders paid）+ pending=settled + 发邮件
   │              │                            ├─ PENDING → PAYMENT.CAPTURE.PENDING → 预留保持 payment_pending
   │              │                            ├─ 拒绝 → DENIED/DECLINED → 释放预留（failed）
   │              │                            └─ 批准被撤销 → CHECKOUT.PAYMENT-APPROVAL.REVERSED → 释放预留
   │              └─ capture 请求超时/5xx → PayPal 重投 webhook；或对账清扫 GET order 补救
   └─ 回调 return_url → /order/<token>：订单未落库时页面已显示「confirming」并轮询 /status（现有逻辑可直接复用）
```

### 5.2 关键规则

1. **入账唯一依据是 `PAYMENT.CAPTURE.COMPLETED`**（或对账清扫确认 `COMPLETED` 后补入账），不信任 `return_url` 回跳。
2. **capture 幂等**：`PayPal-Request-Id` = order id；收到「已捕获」错误按成功处理。
3. **重复/乱序**：`APPROVED` 晚于 `CAPTURE.COMPLETED` 到达 → capture 返回已捕获 → 返回 `pendingReservationId`（预留已 settled，`markInventoryReservationPaymentPending` 对终态行是 no-op，需确认）；重复 `CAPTURE.COMPLETED` → `recordPaidOrder` 按 `provider_session_id` 幂等并补发未发邮件。
4. **无过期 webhook 的兜底**：`worker.ts` cron 新增 PayPal 对账清扫（与现有 `releaseExpiredReservations` 并列）：
   - 扫 `checkout_reservations` 中 `payment_method='paypal' AND status IN ('active','payment_pending') AND expires_at <= now`；
   - 对每行取 `pending_payments`（backend='paypal'）里的 order id → `GET /v2/checkout/orders/{id}`：
     - `COMPLETED` → 找到 capture id，按 `CAPTURE.COMPLETED` 同路径入账（幂等）；
     - `APPROVED` → 调 capture（等同 APPROVED webhook 的补救）；
     - `CREATED` / `PAYER_ACTION_REQUIRED` / 不存在 → 释放预留、`pending_payments.status='expired'`。
   - 清扫只处理超过 `expires_at`（TTL + grace）的行，避免与正常流程竞态。
5. **预留 TTL**：`PAYPAL_CHECKOUT_TTL_SECONDS = 30 * 60`，预留 TTL = 30 分钟 + `RESERVATION_EXPIRY_GRACE_SECONDS`（与 Stripe 同口径）。
6. **买家晚付**：PayPal 订单实际可支付窗口可能长于本地 TTL；若清扫已释放预留但买家之后仍完成支付，沿用现有 `recordPaidOrder` 对过期预留的处理（记单 + 库存异常 `order_inventory_exceptions`），不静默超卖。

---

## 6 税务与优惠券的落地改动

**税务（固定税率）**
- `checkoutIntent.ts`：PayPal 走 `fixedTax` + `selectedTax`，`automaticTax` 恒为 `false`；数字商品（无地址）税 0（现有规则）。
- **前置校验（推荐，需审查确认）**：后台启用 PayPal 时，若 `tax_enabled` 为真但 `tax_config` 缺失/无效，阻止启用并提示先去 Tax 页配置；否则实物订单会静默 0 税。
- `stripeTaxMetadata` 只服务 Stripe，PayPal 不需要（税模式已随 `pending_payments` 快照走）。
- 后台 Tax 页文案中「Stripe Tax / promo codes」说明同步改为固定税率口径（清理批次统一改）。

**优惠券（放弃）**
- 结账页不出现券码输入（Kovio 本来就没有自建券入口，Stripe 侧字段随 adapter 消失）。
- `discounts_enabled` 后台开关在清理批次移除；`discount_cents` 列与订单/邮件/CSV 的展示保留（历史订单兼容）。
- `checkoutIntent` 的 `allowPromotionCodes` 在清理批次删除。

---

## 7 批次划分与验收

| 批次 | 内容 | 产出 / 验收 |
|---|---|---|
| **B0 沙箱取证** | 建 PayPal sandbox app + webhook；用 sandbox 走通 create → approve → capture → refund；录下 §4 的 3 个待确认项与全部事件 payload | `test/fixtures/paypal/*.json` 样例；本文件 §4 更新为实测结论；无代码改动 |
| **B1 配置层** | `PaymentMethod`/`isMethodAvailable`/`getPaymentProvider` 加 paypal；`SecretName` + `paypal_mode`；admin Settings PayPal 卡片 + `save_paypal`；`RefundPanel`/订单筛选/标签/i18n；`/api/webhook/[provider]` 加 paypal 并把 400/5xx 区分开 | 单测 + `test:admin-actions` 新用例；后台可保存/清除 PayPal 密钥与模式；`npm run verify` 绿 |
| **B2 Adapter + 站内 checkout** | 新 `payments/paypal.ts`（OAuth、createCheckout、快照、refund、findSessionIdForPayment）；`IN_APP_SHIPPING_RAILS` / `IN_APP_JSON_RAILS` 加 paypal；TTL；固定税率接入；优惠券对 PayPal 恒关 | 单测覆盖金额 breakdown（含 inclusive / JPY）、请求体、approve 链接提取、退款解析；`checkout.astro` 与 JSON API 两条路都能跳转 sandbox 收银台 |
| **B3 Webhook + 状态机 + 对账** | `verifyWebhook` 验签 + 事件归一化（§4）；capture 幂等；`pending_payments` 快照入账；退款同步；`worker.ts` cron 对账清扫 | 集成测试：入账幂等、重复/乱序、DENIED/PENDING/REVERSED 释放、退款同步、清扫三种订单状态、验签失败 400 / 验签 API 故障 5xx、PayPal API 500/超时补偿 |
| **B4 测试矩阵收口** | §8 全部用例 + `npm run verify` | 全绿；测试矩阵逐项勾选 |
| **B5 灰度上线** | 部署（Stripe 保持可用）→ 生产 Worker 配 sandbox 密钥跑通一笔 → 企业账户/实盘密钥切 live → 真实小额订单 1 笔（含退款 1 笔）→ 观察 | 见 §9 步骤；线上 webhook 200、订单页、邮件链接、退款账本全部核对 |
| **B6 Stripe 清理** | 删除 Stripe adapter/税务桥/国家表/测试/依赖/后台卡片/设置项；`paymentProvider` 默认改 `'paypal'`；`STRIPE_CHECKOUT_TTL_SECONDS` 删除或改名；`stripeDestination` 简化；文档同步（README、AGENTS.md、go-live D4、operations.md、testing/test-plan） | `npm run verify` 绿；全仓 `stripe` 仅剩历史订单/迁移/日志的必要兼容；历史 Stripe 订单退款策略见 §10 |

---

## 8 测试矩阵

### 8.1 单元测试（`payments/paypal.test.ts`，纯逻辑 + 注入 fetch）

| 用例 | 断言 |
|---|---|
| 金额 breakdown：独占税 / 含税（inclusive 不加 `tax_total`）/ 无税 / 运费 / JPY 零小数 | PayPal 请求体金额与 breakdown 和规则一致 |
| 含税 + 运费 + 折扣为 0 | `amount.value = item_total + tax_total + shipping` 恒成立 |
| 订单请求：`custom_id`/`invoice_id`、`shipping_preference=NO_SHIPPING`、`return_url`/`cancel_url`、`PayPal-Request-Id`、approve 链接提取、缺 approve 抛错 | 请求体逐字段断言 |
| 事件归一化：7 类事件 fixture → `WebhookResult`（见 §4 表） | 与预期结构一致；未知事件返回 `{ type }` |
| 验签：缺头 / `verification_status=FAILURE` → 签名错误；验签 API 500 → 瞬时错误；成功放行 | 抛错类型区分 |
| capture：首次成功；`ORDER_ALREADY_CAPTURED` 视为成功；其他错误上抛 | 幂等与失败分支 |
| 退款：GET order → 找 capture → POST refund；无 capture 抛错 | 请求 URL/金额 |
| `findSessionIdForPayment`：capture → order id；404 → null | 映射正确 |
| OAuth token 缓存 / 401 重取 | fetch 调用次数 |

### 8.2 集成测试（`test/integration/paypal.mjs`，Miniflare + D1 + 注入 fetch stub）

| 用例 | 断言 |
|---|---|
| 正常链路：createCheckout（快照落库）→ APPROVED（触发 capture）→ CAPTURE.COMPLETED → 订单入账 | orders/order_items/outbox 各 1 份；`provider_session_id=orderId`、`provider_payment_id=captureId`；库存预留 settled |
| 重复 CAPTURE.COMPLETED / 乱序 APPROVED 后到 | 订单仅 1 条，邮件仅 1 份，不重复扣库存 |
| CAPTURE.PENDING → 再 COMPLETED | 预留 `payment_pending` → `settled` |
| DENIED / DECLINED / PAYMENT-APPROVAL.REVERSED | 预留 released，无订单 |
| 退款事件：`PAYMENT.CAPTURE.REFUNDED` 首次 / 重投 / 部分累计 / 币种不符 | 与现有 `refunds.mjs` 断言口径一致；后台退款按钮对 paypal 订单走 `provider.refund` |
| 对账清扫：CREATED 过期 → 释放；APPROVED 过期 → capture；COMPLETED 过期 → 补入账 | 三种分支各 1 例；不误伤未过期行 |
| 故障注入：create 时 PayPal 500 → 预留与 guest 凭证释放；验签 API 500 → 路由 5xx；capture 5xx → 路由 5xx（PayPal 会重试） | 无半提交状态 |
| 后台配置：`save_paypal` 加密写入 `enc:paypal_*`；无 KEK 时拒绝且不 5xx；`paypal_mode` 保存；`payment_methods_disabled` 开关 | 沿用 `admin-actions.mjs` / `faults.mjs` 写法 |
| 既有回归 | `npm run verify`（含 `test:admin-routes` 自动枚举、`test:admin-actions`、`test:faults`、`test:money-invariants`）全绿 |

### 8.3 沙箱手工验收（B5，逐项打勾）

1. Sandbox 个人号在收银台批准 → 订单页显示确认 → 收到确认邮件（链接指向 canonical 域名）。
2. Webhook 投递记录 200；重复投递不产生重复订单。
3. 后台退款 → PayPal 侧看到退款、Kovio 账本 `refunded_cents` 更新、退款邮件发出。
4. PayPal 后台发起的全额/部分退款 → Kovio 退款对账队列状态正确。
5. 放弃支付 → 超过 TTL 后 cron 清扫释放库存。
6. 含税（exclusive 与 inclusive 各一单）与运费订单金额在 PayPal 页显示正确。
7. JPY（零小数）与 USD 各跑一单。
8. 错误签名请求返回 400；模拟 PayPal 验签 API 故障返回 5xx。

---

## 9 灰度上线步骤

1. **前置**：B0–B4 完成，`npm run verify` 绿；PayPal 企业账户审核通过（个人账户仅用于 sandbox）。
2. **部署代码**：Stripe 配置保持原样；生产 Worker 先配 **sandbox** 密钥 + `paypal_mode=sandbox`，在 PayPal Dashboard 注册 webhook `https://shop.fanxiao.link/api/webhook/paypal`（按 §4 事件清单勾选）。默认渠道仍为 Stripe。
3. **生产 sandbox 验证**：用 sandbox 买家号在生产站点走一笔（金额最小）→ 核对订单、邮件、webhook 200、后台退款。通过后清除 sandbox 订单（或按测试订单处理约定保留）。
4. **切 live**：企业账户实盘 `client_id/secret/webhook_id` 写入 Admin（`paypal_mode=live`；webhook URL 用 live app 重新注册）。把默认渠道切到 PayPal，**Stripe 仍保持配置与可用**作为回退。
5. **真实小额订单**：实付 1 笔最小金额 → 核对订单页/邮件/后台/退款 1 笔（全额退掉）；确认 `orders.payment_method='paypal'`、`provider_payment_id` 有值。
6. **观察期**（建议 1–2 周）：关注 Worker 日志中 PayPal 验签/捕获失败、对账清扫、unmatched 退款事件；期间后台可随时把默认渠道切回 Stripe 或停用 PayPal（`payment_methods_disabled`）。
7. **停用 Stripe**：观察期无问题后，后台关闭 Stripe 渠道（或直接进入 B6 清理）。

**回滚**：B1–B5 期间任一环节出问题，后台把默认渠道切回 Stripe / 停用 PayPal 即可，无需回滚代码；B6 清理前先确认无在途 Stripe 订单。

---

## 10 旧 Stripe 代码清理与历史订单策略（B6 细节）

**删除/简化清单**：
- 文件：`payments/stripe.ts`、`stripeTax.ts`、`stripeTaxRates.ts`、`stripeCountries.ts`、对应测试、`scripts/check-stripe-countries.mjs`（并从 `package.json` 的 `verify` 移除该检查、卸载 `stripe` 依赖）。
- 引用：`payments/index.ts`（PaymentMethod/工厂/可用性）、`provider.ts`（`STRIPE_CHECKOUT_TTL_SECONDS`、`automaticTax`、`allowPromotionCodes`、`stripeTaxMetadata`）、`tax/checkoutIntent.ts` 及其测试、`pages/api/webhook/[provider].ts`、`admin/settings.astro`（Stripe 卡片、`save_stripe`、`discounts_enabled` 开关）、`features/settings/db.ts`（`payment_provider` 默认值与解析）、`shipping/destination.ts` / `express.astro` / `productDetail.ts`（Stripe 专用目的地选择器）、`orders/filter.ts`（`payment_method = 'stripe'` 兼容分支需按历史数据保留查询能力）、`orderConfirmation.ts` 中的 stripe 分支。
- 文案/文档：`config.ts` 注释、`admin/tax.astro` 文案、README、AGENTS.md（ports 表/架构）、`docs/go-live.md` D4（改成 PayPal webhook）、`docs/operations.md`、`docs/testing.md`、`docs/test-plan.md`、`docs/admin-test-matrix.md`。
- 历史数据：`enc:stripe_*` 设置行**不删**（无害、留痕）；已存在的 `orders.payment_method='stripe'` 订单保留，列表/筛选/导出兼容。

**历史 Stripe 订单退款策略（需审查确认）**：
- 方案 A（推荐）：B6 前在 `operations.md` 写明——清理后历史 Stripe 订单如需退款，去 Stripe Dashboard 手工退款（`charge.refunded` 不再有 webhook，账本用后台「记录线下退款」补录）；保留 Stripe 账户至少到退款窗口结束。
- 方案 B：清理时保留一个只读/只退款的最小 Stripe 模块（不参与新收款），等历史订单窗口结束后再删。

---

## 11 风险清单

| 风险 | 应对 |
|---|---|
| 大陆企业账户审核/卡收单权限不确定（E3） | B0/B5 前与 PayPal 确认；未通过前不切 live，Stripe 保持可用 |
| PayPal 无「订单过期」webhook | cron 对账清扫 + 过期前不释放的规则（§5） |
| 验签是远程 API 调用，多一次网络依赖 | token 缓存、失败返回 5xx 让 PayPal 重投、记录日志；必要时降级为证书本地校验（后续优化） |
| 含税（inclusive）与 PayPal breakdown 校验冲突 | 明确规则（inclusive 不加 `tax_total`）+ 单测/沙箱双验证 |
| capture 失败/延迟造成库存与订单不一致 | 状态机 + 幂等 + 对账清扫 + 既有过期预留入账兜底 |
| 退款事件累计口径不确定 | B0 沙箱取证后定稿；全额退款场景天然简单 |
| 清理 Stripe 后历史订单无法自助退款 | §10 方案 A/B 二选一，清理前写入运维手册 |
| 固定税率配置缺失导致 0 税 | 后台启用前校验 + 结账 fail-closed（§6，待确认） |

---

## 12 审查时需要你确认的点

1. **固定税率前置校验**：启用 PayPal 时若 `tax_enabled` 开但 `tax_config` 缺失/无效，是否阻止启用（推荐：阻止，fail-closed）？
2. **过渡期并存**：B1–B5 期间 Stripe 与 PayPal 同时可用、默认渠道最后切 PayPal，是否同意？
3. **历史 Stripe 订单退款**：B6 清理后走 Stripe Dashboard 手工退款 + Kovio 后台补录（方案 A），还是保留最小 Stripe 退款模块（方案 B）？
4. **`PAYMENT.CAPTURE.REVERSED`（拒付）**：本期只记日志告警、不改账，是否同意？
5. **PayPal 收银台品牌名/语言**：`brand_name` 用店铺名（`store_name`），`locale` 按站点语言映射，是否同意？
