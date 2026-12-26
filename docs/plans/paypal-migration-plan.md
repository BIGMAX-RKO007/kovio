# PayPal 迁移执行计划（Stripe → PayPal）

> 状态：**已审查定稿**（2026-12-18）；**B0 沙箱取证已执行并回写**（2026-12-23，fixtures 见 `test/fixtures/paypal/`）。本文件是执行计划书，审查意见已并入正文（webhook 错误分类与 capture 落点、对账双档清扫、sandbox 密钥上生产期间的禁用、金额字符串格式、退款累计口径、税务门控落点）；§12 确认点已全部拍板，代码按 §7 批次开工。
> 关联决策文档：[payment-provider-decision.md](../payment-provider-decision.md)。
> 证据等级：E1 = PayPal 官方文档；E3 = 需在沙箱/账户后台实测确认（文中已标出）。

---

## 0 已定决策（本次确认）

| 项 | 决定 |
|---|---|
| 支付渠道 | **PayPal**（Orders v2 + Payments v2 + Webhooks），替代 Stripe |
| 税务 | **只用固定税率**：沿用已有 `tax_config`（每国 bps + inclusive/exclusive），不再有自动计税 |
| 优惠券 | **放弃**：不提供券码入口；`allowPromotionCodes` 下线；`discount_cents` 列保留仅作历史订单兼容（现行后台并无手工折扣入口，新 PayPal 订单该列恒为 0），`discounts_enabled` 设置项在清理批次移除 |
| 过渡策略 | PayPal 先与 Stripe **并存**（Stripe 保留但不作为默认/可随时停用），灰度验证通过后清理 Stripe 代码 |

---

## 1 目标与范围

**做**：新增 PayPal adapter、接入 checkout/API/webhook/退款/后台配置、补测试、沙箱与线上灰度、清理旧 Stripe 代码。

**不做（本期）**：订阅/定期扣款、部分退款 UI（Kovio 仍是全额退款按钮）、拒付（dispute）自动入账（`PAYMENT.CAPTURE.REVERSED` 先落可检索告警——结构化日志加后台对账/复核队列信号，不自动改账）、第三方税务服务、多币种扩展（沿用 build-time 单币种 `config.currency`）。

**数据库**：**不需要新增 migration**。相关列都是自由文本（`orders.payment_method` / `provider_session_id` / `provider_payment_id`、`pending_payments.backend` / `payment_hash`、`checkout_reservations.payment_method`、`refund_sync_events.provider`），新配置走 `settings` 表的 key/value。

---

## 2 现状：Stripe 触点代码地图

| 文件 | 现状 | 迁移改动 |
|---|---|---|
| [provider.ts](../../src/features/payments/provider.ts) | `PaymentProvider` 端口 + `STRIPE_CHECKOUT_TTL_SECONDS` | 接口不变；新增 `PAYPAL_CHECKOUT_TTL_SECONDS`（清理期再把 STRIPE 常量改名/删除） |
| [index.ts](../../src/features/payments/index.ts) | `PaymentMethod`、`ALL_METHODS`、`OFFERED`、`isMethodAvailable`、`offeredMethods`、`getPaymentProvider` | 全部增加 `'paypal'`；`isMethodAvailable` 检查 `paypal_client_id` + `paypal_client_secret` + `paypal_webhook_id`；工厂读 vault 密钥 + `paypal_mode` 构造 adapter |
| 新文件 `payments/paypal.ts` | — | PayPal adapter（见 §3），纯逻辑拆出便于单测 |
| `payments/stripe.ts` / `stripeTax.ts` / `stripeTaxRates.ts` / `stripeCountries.ts` | Stripe 专属 | 过渡期保留；B6 清理（`stripeCountries` 同时被 `shipping/destination.ts` 使用，清理时一并简化） |
| `tax/checkoutIntent.ts` | 输出 `automaticTax` / `allowPromotionCodes` / `fixedTax` / `selectedTax` / `stripeTaxMetadata` | PayPal 只用 `fixedTax` + `selectedTax`；过渡期保留 Stripe 字段，B6 删除 `automaticTax` / `allowPromotionCodes` / `stripeTaxMetadata` |
| `pages/api/checkout.ts` | `IN_APP_SHIPPING_RAILS = ['lightning','opennode','demo']`；`IN_APP_JSON_RAILS` 同；Stripe 走 hosted 地址收集；`reservationTtlSeconds` | 两个数组加 `'paypal'`（PayPal 走站内地址步骤，固定税率才能按真实国家算）；`method === 'stripe'` 的分支保持给 Stripe；TTL 分支加 paypal；method 白名单加 paypal |
| `pages/[lang]/checkout.astro` | `finalizeCheckout` 处理 `rail !== 'lightning'`；TTL 分支 `rail === 'demo' ? ... : lightning 配置` | paypal 走 `finalizeCheckout`（同 OpenNode）；TTL 分支改为按 rail 取；付款方式标签 |
| `pages/api/webhook/[provider].ts` | `METHODS = ['stripe','lightning','opennode']`；`verifyWebhook` 任何抛错一律回 400（当前实现 L29-L35） | 加 `'paypal'`；**区分错误类型**：适配器抛类型化错误（签名无效 → 400；验签 API/capture 瞬时失败 → 5xx 让 PayPal 重试），路由按类型映射状态码。注意 capture 若放在 `verifyWebhook` 内执行，其网络/5xx 错误同样走这套映射，不能被笼统 400 吞掉（见 §3.3） |
| `features/orders/recordWebhook.ts` | 已支持 `order` / `pendingReservationId` / `releaseReservationId` / `refundSync` | 基本不用改；PayPal 走同一套幂等入账与退款同步 |
| `features/payments/lightning/pending.ts` | `pending_payments` 可存服务端快照（OpenNode 已在用） | PayPal 复用：`payment_hash = PayPal order id`，`backend = 'paypal'`；`pendingToPaidOrder()` 复用，补 `providerPaymentId = capture id` |
| `features/orders/reservations.ts` | `reserveInventory` 的 `paymentMethod` 联合类型；过期清扫只扫 `('lightning','demo')`（hosted 依赖 provider 过期 webhook） | 联合类型加 `'paypal'`；**PayPal 没有「订单过期」webhook** → 新增双档对账清扫（近期补救 + 到期释放，见 §5），接进 `worker.ts` cron |
| `features/secrets/store.ts` | `SecretName` / `SECRET_NAMES` | 加 `paypal_client_id`、`paypal_client_secret`、`paypal_webhook_id` |
| `features/settings/db.ts` | `SettingKey`、`StoreSettings.paymentProvider`（默认 `'stripe'`） | 加 `paypal_mode`（`'sandbox' | 'live'`，默认 `sandbox`），可加仅 sandbox 可用的 `paypal_api_base_url` 覆盖供本地桩测试（live 忽略该覆盖）；`paymentProvider` 联合类型加 `'paypal'`，解析分支加 paypal（默认值过渡期仍 `'stripe'`，B6 改 `'paypal'`；`save_default` 里 `prov === 'stripe' ? null : prov` 的存法在 B6 一并改） |
| `pages/admin/settings.astro` | Payments 卡片：`pmRows`、`save_stripe` / `save_lightning` 等 action、`payment_provider` 校验 | 新增 PayPal 卡片（3 个 SecretField + 模式选择 + Save）；`pmRows` 加 PayPal；`save_paypal` action；默认渠道校验加 paypal |
| `pages/api/admin/orders/[id].ts` | 退款调 `provider.refund(order.provider_session_id)`；退款事件 provider 字段；历史单 `payment_method ?? 'stripe'` 回落点 | 接口不变；PayPal adapter 内部把 order id 解析成 capture id。B6 删 stripe 后必须显式处理历史 stripe 单：不得让它落到 PayPal 工厂默认分支，改为直接提示去 Stripe Dashboard 退款 + 后台补录（或按 §10 方案 B 保留最小退款模块） |
| `features/refunds/RefundPanel.astro` / `api/admin/refunds.ts` | `canRefundViaProvider`、`canSyncProvider` 只认 `stripe` / null | 两处都加 `'paypal'`；B6 后历史 stripe 单的 provider 按钮同步下线（见上行） |
| `features/orders/filter.ts`、`email/orderConfirmation.ts`、`pages/[lang]/order/[token].astro`、`storefront/productDetail.ts`、`pages/[lang]/express.astro`、`shipping/destination.ts` | 多处 `method === 'stripe'` 分支 / 标签 | 增加 paypal 标签与分支；`stripeDestination` 仅服务 Stripe，PayPal 不需要；`productDetail.directCheckout = defaultMethod !== 'stripe'` 对 paypal 自动走 `/checkout`（符合预期） |
| `i18n/locales/*.ts`（7 语言） | `store.payment.card_label` 等 | 新增 `store.payment.paypal_label`（文案 "PayPal" 可各语言一致） |
| `scripts/check-stripe-countries.mjs`、`package.json` 的 `stripe` 依赖 | Stripe SDK | B6 清理 |

---

## 3 Adapter 映射设计（`src/features/payments/paypal.ts`）

工厂：`createPayPalProvider({ db, clientId, clientSecret, webhookId, mode, fetchImpl?, baseUrlOverride? })`；`mode` 决定 base URL：sandbox `https://api-m.sandbox.paypal.com`、live `https://api-m.paypal.com`。`fetchImpl` 可选（单测注入；默认 `fetch`）。`baseUrlOverride` 只用于本地/CI 夹具把请求指到本地桩服务——仅 `mode==='sandbox'` 时生效（由环境变量 `PAYPAL_SANDBOX_BASE_URL` 注入），live 模式忽略，写进 §8 的集成测试载具里（wrangler dev 进程里没法注入 fetch，必须靠这个口子）。

### 3.1 公共：OAuth token

- `POST {base}/v1/oauth2/token`，`Authorization: Basic base64(clientId:clientSecret)`，`Content-Type: application/x-www-form-urlencoded`，body `grant_type=client_credentials`。
- 模块级缓存 token + 过期时间（按响应 `expires_in`，提前 60s 刷新），按 `mode + clientId` 分键；401 时清缓存重试一次。token 拉取失败（网络/5xx/4xx）抛**瞬时错误**，由调用路径映射（下单失败提示重试、webhook 回 5xx）。

### 3.2 `createCheckout(params)`

| Kovio 入参 | PayPal Orders v2 字段 |
|---|---|
| `lineItems` | `purchase_units[0].items[]`：`name`（截断至 127 字符）、`quantity`（**字符串**）、`unit_amount: { currency_code, value }`；`item_total` = Σ amountCents×qty |
| 金额格式 | PayPal 金额全是**十进制字符串**。现有 `toMajorUnits()` 返回 number(`money.ts:36`) 不可直塞：新增整数分→字符串格式化助手，按 `minorUnitsPerMajor()` 的指数拼字符串整数部分，覆盖 JPY 零小数与大额浮点误差，禁止浮点乘除后序列化 |
| `selectedShipping` | 运费 >0 时 breakdown 加 `shipping`；为 0 则省略该键。地址**不上送**（已在站内收集），`shipping_preference: 'NO_SHIPPING'`（B0 实测：`item_total + shipping` + `NO_SHIPPING` 201 受理） |
| `selectedTax` | 固定税率：`taxInclusive=false` 且税额 >0 → breakdown 加 `tax_total = taxCents`；`taxInclusive=true` 或税额为 0 → **不加 `tax_total`**（税已含在 item 单价里，PayPal 校验 `item_total + tax_total + shipping - discount = total`，加了会双重计税导致校验失败；B0 实测 inclusive 形态 `total = item_total + shipping` 无 `tax_total` 201 受理） |
| 合计 | `amount.value` = 按上列格式化助手输出的 `totalWithTax(subtotal, shipping, taxSnapshot)` 字符串形式（`breakdown.discount` 恒省略，新单无折扣） |
| `successUrl` / `cancelUrl` | `application_context.return_url` / `cancel_url`；另带 `brand_name`（`store_name`，截断至 127 字符）与 `user_action: 'PAY_NOW'` |
| `metadata.public_id` | `purchase_units[0].custom_id`（≤127 字符）与 `invoice_id`（B0 实测带两字段 201 受理）；创建订单的幂等头 `PayPal-Request-Id` 只用于本次 POST 的内部重试，值为 `public_id` 字面量（B0 实测同 key 同请求重放 → 200 返回同一订单号） |
| `locale` | `application_context.locale`：显式映射表（Kovio locale → PayPal locale）：`en→en-US`、`ja→ja-JP`、`fr→fr-FR`、`de→de-DE`、`it→it-IT`、`es→es-ES`、`pt-BR→pt-BR`，无映射回落 `en-US`；不得直传站点 locale 字符串（B0 实测：下划线 `en_US` 等 7 个全部 400 `INVALID_PARAMETER_SYNTAX`；连字符 7 个全部 201） |
| `lineItems[].imageUrl` | PayPal Orders 不支持行项目图片，忽略 |

流程：

1. 计算金额（复用 `taxSnapshot` / `totalWithTax` / `toMajorUnits`）。
2. `POST /v2/checkout/orders`，`intent: 'CAPTURE'`。
3. 从响应 `links` 找跳转链接：优先 `rel === 'approve'`，其次 `rel === 'payer-action'`（APM/卡流程的动作链接）→ `url`；都没有则抛错。
4. **先写服务端快照**（`createPendingPayment`，`paymentHash = orderId`，`backend = 'paypal'`，字段含 `publicId`、`itemsJson = orderItemsJson`、`email`、`amountTotalCents`、`currency`、`shippingCents`、`taxCents`、`taxRateBps`、`taxInclusive`、`shippingLabel`、`shippingWeightGrams`、`deliveryMethod`、`shipAddressJson`、`reservationId`、`expiresAt = null`）再返回 `{ url }`。快照写失败 → 抛错（调用方释放库存预留；PayPal 侧订单成为未支付的孤儿单，无资金风险）。

### 3.3 `verifyWebhook(payload, headers)`

本适配器的验证步骤带有副作用（APPROVED 时 capture、COMPLETED 时查快照组装订单，与 OpenNode 在验证里查 pending 同一取向），因此必须用**类型化错误**与路由分工，不能靠错误消息字符串匹配：

- 定义 `PayPalWebhookError`（或等价的 kind 字段）：`signature`（签名无效/缺头/事件体不可解析）与 `transient`（验签 API 网络失败/5xx/429、capture 瞬时失败、必需快照缺失等完整性问题）。
- 路由按 kind 映射：`signature` → 400（不重试，伪造或配置错误）；`transient` → 5xx（PayPal 按其退避策略重投）。

步骤：

1. 解析事件 JSON（原始文本保留，验签 API 收解析后的对象）。
2. 读签名头：`paypal-transmission-id` / `paypal-transmission-sig` / `paypal-transmission-time` / `paypal-cert-url` / `paypal-auth-algo`；缺失 → `signature` 错误。
3. 调 `POST /v1/notifications/verify-webhook-signature`（带 `webhook_id` + `webhook_event`，用模块级 OAuth token）；仅 `verification_status === 'SUCCESS'` 放行。
   - `FAILURE` → `signature` 错误（路由回 400；含 webhook_id 配错的情况，靠日志+§8.3 的测试事件人工发现）。
   - 验签 API 网络失败/5xx/429 → `transient` 错误（路由回 5xx，让 PayPal 重试）。
4. 按 §4 事件表归一化为 `WebhookResult`。其中 APPROVED/COMPLETED 分支的**金额与快照校验**是入账前置条件（见 §4），校验不过抛 `transient` 类完整性错误并告警，不产生部分入账。
5. 共享入账助手：`settlePayPalPending(db, pending, captureId, capturedAmountCents, currency)` 统一做「金额/币种校验 → `pendingToPaidOrder` + `providerPaymentId` → 返回 `WebhookResult.order`」。APPROVED 分支 capture 成功且 capture 状态为 COMPLETED 时直接调用它入账（不等单独的 COMPLETED 事件，双保险）；webhook 的 COMPLETED 分支与 §5 对账清扫都走同一个助手，避免三处逻辑漂移。

### 3.4 `refund(sessionId)` 与 `findSessionIdForPayment(paymentId)`

- `refund(orderId)`：`GET /v2/checkout/orders/{orderId}` → 取 `purchase_units[0].payments.captures[0]`（状态 `COMPLETED` / `PARTIALLY_REFUNDED`）→ `POST /v2/payments/captures/{captureId}/refund`。**B0 实测（2026-12-23）**：退款响应 201 且 `status=COMPLETED`，响应体只有 `id,status,links`（不含 amount）；capture 已部分退款时，**省略金额（body `{}`）**与**传 capture 原始总额**都返回 201，且实际只退剩余金额（50 已退 5 后传 50 → 实退 45；110 已退 20 后省略金额 → 实退 90），不会重复退；已全额退款后再退 → 422 `UNPROCESSABLE_ENTITY` / issue `CAPTURE_FULLY_REFUNDED`。**定稿：Kovio 全额退款统一省略 amount（body `{}`）**；若响应非 `COMPLETED`（实测均 COMPLETED；PENDING 未观察），按现有约定抛错让管理员稍后同步。找不到 capture → 抛错。
- `findSessionIdForPayment(captureId)`：`GET /v2/payments/captures/{captureId}` → `supplementary_data.related_ids.order_id`（或 `links[rel=up]` 解析）→ 返回 order id；404 → `null`。
- 订单映射：`provider_session_id = PayPal order id`，`provider_payment_id = capture id`（入账时写入），因此正常退款事件直接按 capture id 命中订单，`findSessionIdForPayment` 只是兜底。

---

## 4 Webhook 事件清单

订阅（PayPal Developer Dashboard → Webhook URL `https://<canonical>/api/webhook/paypal`）：

| 事件 | 触发 | 适配器动作 | 返回 `WebhookResult` | 幂等 / 异常 |
|---|---|---|---|---|
| `CHECKOUT.ORDER.APPROVED` | 买家在 PayPal 页批准订单 | **先查快照再 capture**：按 order id 查 `pending_payments`，查不到 → `transient` 完整性错误（回 5xx 并告警，**不执行 capture**——没有快照就没法可靠入账）；查到才 `POST /v2/checkout/orders/{id}/capture`（`PayPal-Request-Id` 用 order id）；已捕获（B0 实测：换新 key 重复 capture → 422 `UNPROCESSABLE_ENTITY` issue `ORDER_ALREADY_CAPTURED`；同 `PayPal-Request-Id` 重放 → 200 同一 capture id `COMPLETED`）视为成功并回读订单确认 capture 状态；capture 结果 COMPLETED → 走共享入账助手直接返回订单（不等单独的 COMPLETED 事件），PENDING → 返回 `pendingReservationId` 保护库存 | `{ type, order?, settlePendingPaymentId?, pendingReservationId? }` | capture 重复调用幂等；capture 瞬时失败 → `transient` 回 5xx 让 PayPal 重试；capture 被拒（永久性 4xx/状态 DENIED）→ 返回释放预留（按 B0 实测的错误码表映射），不无限重试 |
| `PAYMENT.CAPTURE.COMPLETED` | 扣款成功 | 用事件里的 order id（`resource.supplementary_data.related_ids.order_id`，**B0 实测稳定存在**；缺失时解析 `links[rel=up]` 的订单 URL，再缺失才 GET 订单用 `custom_id` 兜底——B0 实测 capture 对象本身不带 `custom_id`/`invoice_id`）查 `pending_payments`；**校验 capture 金额/币种与快照总额一致**后走共享入账助手（`pendingToPaidOrder(p)` + `providerPaymentId = capture id`） | `{ type, order, settlePendingPaymentId: orderId }` | 订单以 `provider_session_id` 唯一幂等；金额/币种不符或找不到 pending → `transient` 完整性错误（回 5xx + 告警），**不得返回 200 吞掉已扣款事件**（与现有"缺预留时抛错重试"口径一致） |
| `PAYMENT.CAPTURE.PENDING` | 延迟到账（如 eCheck） | 保护预留 | `{ type, pendingReservationId }` | 幂等 |
| `PAYMENT.CAPTURE.DENIED` / `PAYMENT.CAPTURE.DECLINED` | 扣款被拒 | 查 pending → 释放预留 | `{ type, releaseReservationId }` | 两个事件名均经 Webhooks API 注册成功（B0，同时注册成功）；实际投递未观察；处理逻辑相同 |
| `CHECKOUT.PAYMENT-APPROVAL.REVERSED` | 批准后、扣款前出问题（PayPal 撤销批准） | 查 pending → 释放预留 | `{ type, releaseReservationId }` | 幂等；B0 实测可通过 Webhooks API 订阅成功，实际投递未观察 |
| `PAYMENT.CAPTURE.REFUNDED` | 退款（Kovio 后台或 PayPal 后台） | 解析 refund 对象：`resource.id` = refund id；`resource.amount` = **单次退款额**（实测 10/90/5/45/105/20/90）；capture id 取 `resource.links[rel=up]` URL 路径末段；`seller_payable_breakdown.total_refunded_amount` = 该 capture 截至事件投递时的**累计退款额**（连续两笔退款时两封事件都带最终累计值 100/50/110） | `{ type, refundSync: { eventId: event.id, providerPaymentId: captureId, cumulativeRefundedCents: total_refunded_amount, currency } }` | `event.id` 幂等（`refund_sync_events` 已有）；若事件缺 `total_refunded_amount`，降级用 GET `/v2/checkout/orders/{orderId}` → `purchase_units[].payments.refunds[]` Σ amount（实测逐笔列出；GET capture 不含退款列表） |
| `PAYMENT.CAPTURE.REVERSED` | 拒付/撤回 | v1 **不自动改账，但告警必须落可检索记录**（结构化日志 + 对账队列/后台复核信号，与退款冲突的 review_reason 同级入口），不只打一行 console | `{ type }` | 与现有 Stripe dispute 处理口径一致；事件名可订阅（B0），投递未观察；后续单独立项 |
| 其他（如 `CHECKOUT.ORDER.COMPLETED` 仅平台用） | — | 忽略 | `{ type }` | — |

**B0 实测结论（2026-12-23，E1；fixtures 见 `test/fixtures/paypal/`，原始日志未入库）**：
1. **`PAYMENT.CAPTURE.REFUNDED`**：`resource` 是 **refund 对象**；`resource.id` = refund id；`resource.amount` = **单次退款额**（实测 10/90/5/45/105/20/90）；capture id 在 `resource.links[rel=up]` URL 路径末段（不是 `resource.id`；`resource.payer.merchant_id` 是商家 id）；`resource.seller_payable_breakdown.total_refunded_amount` = 该 capture **截至事件投递时的累计退款额**（连续两笔退款时，部分退款事件与后续事件**都带最终累计值**，如 100.00/50.00/110.00——不是按事件顺序的增量）。累计推导定稿：优先用 `total_refunded_amount` 作 `cumulativeRefundedCents`（语义与 Stripe `charge.amount_refunded` 一致，单调）；缺失时降级为 GET order → Σ`purchase_units[].payments.refunds[].amount`（实测逐笔列出且可靠）；**不要**从 GET capture 找退款列表（实测不含）。**B3 门控已解除。**
2. **`PAYMENT.CAPTURE.COMPLETED`**：`resource.supplementary_data.related_ids.order_id` **稳定存在**；`links[rel=up]` 同指订单；`custom_id`/`invoice_id` 在 capture 对象上为空（不在 capture 上）。第 3 条兜底链按原设计保留（order_id → links[rel=up] → GET order custom_id）。
3. **重复 capture**：同 `PayPal-Request-Id` 重放 → **200** 返回同一 capture id `COMPLETED`；换新 key → **422 `UNPROCESSABLE_ENTITY`**，issue `ORDER_ALREADY_CAPTURED`。capture `PENDING`/`DENIED` 的响应字段与拒绝类错误码映射**未观察**（`DENIED`/`DECLINED` 事件名注册成功，投递未观察）。
4. **部分退款后再退款**：省略金额（body `{}`）→ 201 `COMPLETED`，实际退**剩余**；传原总额 → 201 `COMPLETED`，实际也只退**剩余**（50 已退 5 后传 50 → 实退 45）；已全额退款后再退 → 422 `CAPTURE_FULLY_REFUNDED`。退款响应体只有 `id,status,links`（无 amount）；实测全部同步 `COMPLETED`，`PENDING` 状态未观察。**定稿：Kovio 全额退款统一省略 amount（`{}`）**（见 §3.4）。
5. **locale 与金额校验**：下划线格式（`en_US`、`ja_JP`、`de_DE`、`fr_FR`、`it_IT`、`es_ES`、`pt_BR`）全部 400 `INVALID_PARAMETER_SYNTAX`；连字符格式（`en-US`、`ja-JP`、`de-DE`、`fr-FR`、`it-IT`、`es-ES`、`pt-BR`）全部 **201**。`NO_SHIPPING` + breakdown `item_total + shipping` 201 受理；inclusive（无 `tax_total`，`total = item_total + shipping`）201 受理；`items[]`（USD 与 JPY 零小数、quantity 字符串）201 受理；带 `custom_id` + `invoice_id` 201 受理。
6. **跳转链接 rel**：纯 PayPal 账户流 create 响应 links 为 `self / approve / update / capture`；`payer-action` **未观察**（非阻塞；B2 仍保留 approve 优先、payer-action 兜底与两者都缺才抛错）。
7. **事件名可用性**：Webhooks API 一次注册 8 个事件全部 201 受理，GET 回读一致：`CHECKOUT.ORDER.APPROVED`、`PAYMENT.CAPTURE.COMPLETED`、`PAYMENT.CAPTURE.PENDING`、`PAYMENT.CAPTURE.DENIED`、`PAYMENT.CAPTURE.DECLINED`、`PAYMENT.CAPTURE.REFUNDED`、`PAYMENT.CAPTURE.REVERSED`、`CHECKOUT.PAYMENT-APPROVAL.REVERSED`。实际投递观察到 `APPROVED`、`CAPTURE.COMPLETED`、`CAPTURE.REFUNDED`；其余未观察。
8. **订单/capture 状态组合**：实测 `CREATED → APPROVED → COMPLETED`（order）与 capture `COMPLETED → PARTIALLY_REFUNDED → REFUNDED`；`SAVED`/`PAYER_ACTION_REQUIRED` 与 capture `PENDING`/`DENIED` 未观察（清扫状态机仍按 §5 保守口径）。
9. **create 幂等与验签（补充探针）**：同 `PayPal-Request-Id` 重复 create → 首次 201、重放 **200 且同一订单号**；`verify-webhook-signature` 真实事件 `SUCCESS`（200），篡改 body/transmission_id/合法格式错误 webhook_id 均 200 `FAILURE`，非法格式 webhook_id → 400 `INVALID_REQUEST`（`^[a-zA-Z0-9]+$`）。
10. **未观察项（非阻塞）**：`PAYMENT.CAPTURE.PENDING` / `DENIED` / `DECLINED` 投递、`payer-action`、`CHECKOUT.PAYMENT-APPROVAL.REVERSED` 实际投递、capture `PENDING`/`DENIED` 响应 —— 后续沙箱/生产受控验证再确认；B0 结论已足以支撑 B1/B2/B3 开工。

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
   ├─ 批准 ──► CHECKOUT.ORDER.APPROVED ──► 先查快照 → 服务端 capture
   │              │                            ├─ capture COMPLETED → 共享入账助手直接入账（orders paid）+ pending=settled + 发邮件（COMPLETED 事件后到只做幂等重放）
   │              │                            ├─ capture PENDING → PAYMENT.CAPTURE.PENDING → 预留保持 payment_pending（不因到期释放，见 §5.2.4）
   │              │                            ├─ 拒绝 → DENIED/DECLINED → 释放预留（failed）
   │              │                            └─ 批准被撤销 → CHECKOUT.PAYMENT-APPROVAL.REVERSED → 释放预留
   │              └─ capture 请求超时/5xx → PayPal 重投 webhook；或近期对账补救（§5.2.4a）
   └─ 回调 return_url → /order/<token>：订单未落库时页面已显示「confirming」并轮询 /status（现有逻辑可直接复用）
```

### 5.2 关键规则

1. **入账依据只有三条等价路径**：`PAYMENT.CAPTURE.COMPLETED` 事件、APPROVED 处理中 capture 响应确认为 COMPLETED、近期/到期对账清扫确认 COMPLETED——三者都必须先过共享入账助手的金额校验，且都只由服务端凭据调 PayPal API 后判定，**不信任 `return_url` 回跳参数**（回跳只作"买家已返回"的体验信号，订单页轮询等 webhook/清扫落库）。
2. **capture 幂等**：`PayPal-Request-Id` = order id；收到「已捕获」错误按成功处理。B0 实测：同 key 重放 → 200 同一 capture id `COMPLETED`；换新 key → 422 `UNPROCESSABLE_ENTITY` issue `ORDER_ALREADY_CAPTURED`。
3. **重复/乱序**：`APPROVED` 晚于 `CAPTURE.COMPLETED` 到达 → capture 返回已捕获 → 回读订单确认 capture 状态后走共享入账助手（已 settled 时幂等无操作）；`PENDING` 类结果返回 `pendingReservationId`（对终态行是 no-op，代码已确认：`markInventoryReservationPaymentPending` 只更新 `status='active'`）；重复 `CAPTURE.COMPLETED` → `recordPaidOrder` 按 `provider_session_id` 幂等并补发未发邮件。
4. **无过期 webhook 的兜底（双档）**：`worker.ts` cron 新增 PayPal 对账清扫（与现有 `releaseExpiredReservations` 并列），主扫描源是 `pending_payments`（`backend='paypal' AND status='pending'`，按下单时间正序、限量并逐行兜错，保证一行失败不影响整轮）：
   - **(a) 近期补救档**：`created_at <= now - 120s` 的 pending 行 → GET 订单 → capture 状态 `COMPLETED` → 共享入账助手入账（金额校验同 §4）；订单状态 `APPROVED` → 补调 capture（结果 COMPLETED 同上入账、PENDING 则标记预留 `payment_pending` 后留待复查）；订单 `CREATED` / `SAVED` / `PAYER_ACTION_REQUIRED` → 本档不动（买家可能还在 PayPal 页上）；capture `PENDING` → 只保护不释放。判定入账一律以 **capture 的 `status`** 为准，不要只看订单 status（订单 COMPLETED 时 capture 仍可能 PENDING；B0 已观察状态组合见 §4 结论 8，未观察状态仍按保守口径）。
   - **(b) 到期释放档**：预留已过 `expires_at`（写入时已含 grace，扫描直接比较该列、不再叠加）的行重复 (a) 的核对；仍为 CREATED/SAVED/PAYER_ACTION_REQUIRED/不存在 → 释放预留并把 pending 标 expired（同一守卫批量里落两处状态，哪怕中途崩溃，下一轮按 pending 行重新扫到）；capture 为 PENDING 的**永不**在清扫里释放（eCheck 可延迟数日），只复查、留给 COMPLETED/DENIED 事件或人工。
5. **预留 TTL**：`PAYPAL_CHECKOUT_TTL_SECONDS = 30 * 60`，预留 TTL = 30 分钟 + `RESERVATION_EXPIRY_GRACE_SECONDS`（与 Stripe 同口径；到期时间只写进预留行一次，清扫比较该列）。
6. **买家晚付**：PayPal 订单实际可支付窗口可能长于本地 TTL；若清扫已释放预留但买家之后仍完成支付，沿用现有 `recordPaidOrder` 对过期预留的处理（记单 + 库存异常 `order_inventory_exceptions`），不静默超卖。

---

## 6 税务与优惠券的落地改动

**税务（固定税率）**
- `checkoutIntent.ts`：PayPal 走 `fixedTax` + `selectedTax`，`automaticTax` 恒为 `false`（适配器不读该字段；`selectedTax` 本身已含 destinations 判定后的税额快照）。数字商品（无地址）税 0。
- **数字单零税（已确认接受，见 §12 第 6 点）**：固定税路线下纯数字车（无收货地址）税为 0；数字+实物混合车因有地址，按目的地固定税率对整单（含数字行）计税。若后续需要对纯数字单计税，另立小批次在纯数字结账加账单国家采集走固定税率（PayPal adapter 无需改动）。
- **前置校验（审查结论：同意拦截，落点写死）**：条件是 **`tax_enabled=true`（Stripe 自动税遗留开关）但 `tax_config` 缺失/无效**——该状态表示"本想征税"，PayPal 静默 0 税是错误放行。落点三处：`save_paypal` 保存后、启用 PayPal 轨（toggle）、设默认渠道为 PayPal 时任一触发即拦截并提示先在 Tax 页配置或关闭 `tax_enabled`。`tax_enabled` 为假/缺省时无固定税配置是合法的"决定不征税"，不拦。
- **启用后的配置失效兜底**：若之后 `tax_config` 被删或写坏，Tax 页横幅告警照常（test-plan.md §六人工放行 #8「坏配置横幅」，已在测试批次 5 本地实测）；结账侧对 PayPal 实物单在该矛盾状态（`tax_enabled=true` 且无合法固定税）时 fail-closed 报错，而不是静默 0 税——守卫放在两个结账入口共用的一处判定（不要在适配器里各自发明规则）。
- `stripeTaxMetadata` 只服务 Stripe，PayPal 不需要（税模式已随 `pending_payments` 快照走）。
- 后台 Tax 页文案中「Stripe Tax / promo codes」说明同步改为固定税率口径（清理批次统一改）。

**优惠券（放弃）**
- 结账页不出现券码输入（Kovio 本来就没有自建券入口，Stripe 侧字段随 adapter 消失）。
- `discounts_enabled` 后台开关在清理批次移除；`discount_cents` 列与订单/邮件/CSV 的展示保留仅作历史兼容——现行后台并无手工折扣入口，该列只有 Stripe 会话自动带入的历史值，新 PayPal 订单恒为 0。
- `checkoutIntent` 的 `allowPromotionCodes` 在清理批次删除。

---

## 7 批次划分与验收

| 批次 | 内容 | 产出 / 验收 |
|---|---|---|
| **B0 沙箱取证** | 建 PayPal sandbox app + webhook；用 sandbox 走通 create → approve → capture → refund；录下 §4 的全部取证项（退款累计推导、COMPLETED 关联字段、已捕获错误码、locale 口径、approve/payer-action、NO_SHIPPING+运费 breakdown、事件名可用性、各状态下订单/capture 的 status 组合）与全部事件 payload（脱敏后入库） | `test/fixtures/paypal/*.json` 样例；本文件 §4 更新为实测结论；无代码改动。商务能力（guest 卡、币种、结算账户）沙箱证明不了，单列企业账户确认，不阻塞 B0 |
| **B1 配置层** | `PaymentMethod`/`isMethodAvailable`/`getPaymentProvider` 加 paypal；`SecretName` + `paypal_mode`；admin Settings PayPal 卡片 + `save_paypal`（保存时做一次 OAuth token 探活，模式/凭证不匹配直接报错不落库）；`RefundPanel`（`canRefundViaProvider` 与 `canSyncProvider` 两处）/订单筛选/标签/i18n；`/api/webhook/[provider]` 加 paypal 并按适配器类型化错误映射 400/5xx | 单测 + `test:admin-actions` 新用例（探活失败不落半成品）；后台可保存/清除 PayPal 密钥与模式；`npm run verify` 绿。B1 代码不单独上生产（适配器未完成前不要把 PayPal 暴露给买家） |
| **B2 Adapter + 站内 checkout** | 新 `payments/paypal.ts`（OAuth、createCheckout、快照、refund、findSessionIdForPayment）；金额字符串格式化助手、locale 显式映射、sandbox 本地桩 base 覆盖（仅 sandbox 模式）；`IN_APP_SHIPPING_RAILS` / `IN_APP_JSON_RAILS` 加 paypal；TTL；固定税率接入；优惠券对 PayPal 恒关 | 单测覆盖金额 breakdown（含 inclusive / JPY / 零运费省略）、请求体逐字段、approve+payer-action 提取、退款解析、locale 映射；`checkout.astro` 与 JSON API 两条路都能跳转 sandbox 收银台 |
| **B3 Webhook + 状态机 + 对账** | `verifyWebhook` 验签 + 类型化错误 + 事件归一化（§4）；capture 前查快照、金额/币种校验、共享入账助手；`pending_payments` 快照入账；退款同步（累计口径按 B0 定稿）；`worker.ts` cron 双档对账清扫（近期补救 + 到期释放，PENDING 不释放） | 集成测试：入账幂等、重复/乱序、DENIED/PENDING/REVERSED、金额不符拒绝入账、缺快照的 COMPLETED 回 5xx、退款同步、清扫全状态分支、验签失败 400 / 验签 API 与 capture 故障 5xx、PayPal API 500/超时补偿 |
| **B4 测试矩阵收口** | §8 全部用例 + `npm run verify` | 全绿；测试矩阵逐项勾选 |
| **B5 灰度上线** | 部署（Stripe 保持可用）→ 生产 Worker 配 sandbox 密钥但保持 PayPal **禁用**、仅在受控窗口短时启用跑通一笔 → 企业账户/实盘密钥原子切换（禁用轨 → 换三件+模式 → 注册 live webhook → 测试事件验证 → 启用）→ 真实小额订单 1 笔（含退款 1 笔）→ 观察 | 见 §9 步骤；线上 webhook 200、订单页、邮件链接、退款账本全部核对 |
| **B6 Stripe 清理** | 删除 Stripe adapter/税务桥/国家表/测试/依赖/后台卡片/设置项；`paymentProvider` 默认改 `'paypal'`；`STRIPE_CHECKOUT_TTL_SECONDS` 删除或改名；`stripeDestination` 简化；文档同步（README、AGENTS.md、go-live D4、operations.md、testing/test-plan） | `npm run verify` 绿；全仓 `stripe` 仅剩历史订单/迁移/日志的必要兼容；历史 Stripe 订单退款策略见 §10 |

---

## 8 测试矩阵

### 8.1 单元测试（`payments/paypal.test.ts`，纯逻辑 + 注入 fetch）

| 用例 | 断言 |
|---|---|
| 金额 breakdown：独占税 / 含税（inclusive 不加 `tax_total`）/ 无税 / 运费 / JPY 零小数；金额全为字符串且格式正确（整数分拼字符串，无浮点误差）、零运费/零税时对应键省略 | PayPal 请求体金额与 breakdown 和规则一致 |
| 含税 + 运费 + 折扣为 0 | `amount.value = item_total + tax_total + shipping` 恒成立 |
| 订单请求：`custom_id`/`invoice_id`、`shipping_preference=NO_SHIPPING`、`return_url`/`cancel_url`、`brand_name`、`user_action`、`PayPal-Request-Id`、approve 与 payer-action 链接提取（两者都缺才抛错） | 请求体逐字段断言 |
| locale 映射：7 个站点语言逐个映射、无映射回落默认、item 名超长截断 | 映射表逐项断言 |
| 事件归一化：7 类事件 fixture → `WebhookResult`（见 §4 表） | 与预期结构一致；未知事件返回 `{ type }` |
| 验签：缺头 / `verification_status=FAILURE` → 签名错误；验签 API 500 → 瞬时错误；成功放行 | 抛错类型区分 |
| capture：先查快照（缺快照抛完整性错误且不调 capture）；首次成功；`ORDER_ALREADY_CAPTURED` 视为成功并回读确认；金额/币种不符拒绝入账；PENDING 结果返回保护预留的结果；其他错误按类型上抛 | 幂等、校验与失败分支 |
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
| 对账清扫（双档）：近期档——COMPLETED 未入账补入账、APPROVED 补 capture、capture PENDING 只保护不释放、本档不动 CREATED；到期档——CREATED/SAVED 过期释放、APPROVED 过期补 capture、COMPLETED 过期补入账 | 每分支各 1 例；不误伤未过期行与 PENDING 行 |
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
2. **部署代码**：Stripe 配置保持原样；生产 Worker 配 **sandbox** 密钥 + `paypal_mode=sandbox`，并**立即把 PayPal 加入 `payment_methods_disabled`**（避免真实买家看到并点进 sandbox 收银台）；在 PayPal Dashboard 注册 webhook `https://shop.fanxiao.link/api/webhook/paypal`（按 §4 事件清单勾选）。默认渠道仍为 Stripe。
3. **生产 sandbox 验证**：在受控窗口短暂移除禁用、用 sandbox 买家号在生产站点走一笔（金额最小）→ 核对订单、邮件、webhook 200、后台退款；验完恢复禁用（或直接进入第 4 步的原子切换）。通过后清除 sandbox 订单（或按测试订单处理约定保留）；sandbox 未终结的 pending 在切换前排干（等清扫过期或受控结清），不要带着 sandbox pending 直接切模式。
4. **切 live（原子切换）**：先保持 PayPal 禁用 → 企业账户实盘 `client_id/secret/webhook_id` 三件套与 `paypal_mode=live` 一次保存（保存时 token 探活通过）→ 用 live app 重新注册 webhook（同 URL、订阅同清单）→ Dashboard 发一条测试事件确认投递 200 且验签 SUCCESS → 再移除禁用并把默认渠道切到 PayPal。**Stripe 仍保持配置与可用**作为回退。
5. **真实小额订单**：实付 1 笔最小金额 → 核对订单页/邮件/后台/退款 1 笔（全额退掉）；确认 `orders.payment_method='paypal'`、`provider_payment_id` 有值。
6. **观察期**（建议 1–2 周）：关注 Worker 日志中 PayPal 验签/捕获失败、对账清扫、unmatched 退款事件；期间后台可随时把默认渠道切回 Stripe 或停用 PayPal（`payment_methods_disabled`）。
7. **停用 Stripe**：观察期无问题后，后台关闭 Stripe 渠道（或直接进入 B6 清理）。

> **B5 执行记录（2026-12-26）**：生产已部署 B3+B4（部署时间晚于 `8ab32d4` 提交）；`shop.fanxiao.link/api/checkout` 仅暴露 `stripe` + `demo`，默认 Stripe。第 2 步已完成：`payment_methods_disabled` 已先行写入 `paypal`（三密钥尚未保存时即可禁用，后台 `toggle_payment` 同样放行此顺序）→ 买家端不会出现 sandbox 收银台按钮；且 webhook 路由只查 `isMethodAvailable`、不查禁用列表，受控窗口内在途单的 webhook 仍可达。剩余阻塞仅第 1 步三密钥 + sandbox webhook 注册（须由店主在后台/PayPal Dashboard 操作并触发保存时探活）。每道门禁前跑 `node scripts/paypal-b5-preflight.mjs`（`--phase live` 为切 live 前、`--allow-enabled` 为受控窗口），全绿才进下一步；预检只读、只报密钥存在性、不打印值。**Sandbox 受控验证已完成（2026-12-27 JST）**：sandbox 三件套+webhook（7 事件；`CHECKOUT.PAYMENT-APPROVAL.REVERSED` 新版后台已不上架，由 cron 到期释放兜底）已配置，短时窗口实付 $17.00 一笔全链路通过——APPROVED capture + CAPTURE.COMPLETED 双 webhook 200、订单 `paid`（`provider_payment_id` 有值）、后台全额退款单行账本 `succeeded`（无与 webhook 并发的重复行）、订单 `refunded`；商家号自付被 PayPal 拒（`CANNOT_PAY_YOURSELF`）的误操作单 pending 留待 cron 到期清扫。验证后 PayPal 已恢复禁用、默认仍 Stripe。切 live 前需：部署探活 `btoa` 防护修复（非 Latin1 粘贴输入不再 500，本地已修+单测，未部署）→ live 门禁预检 → 企业账户三件套原子切换 + live webhook 测试事件 → 再开窗口真实小额单+退款。**Live 切换已完成、实单验证延期（2026-12-27 JST）**：`btoa` 修复已提交部署（`61bab82` + 预检脚本 `e9f1f97`/`0e142d0`）；Live App「Kovio Live」已创建，live webhook 已注册（同 URL、订阅 7 事件——`PAYMENT-APPROVAL.REVERSED` 同 sandbox 不上架）；Admin 已原子切 `paypal_mode=live` + live 三件套（保存探活通过），live 门禁预检 PASS。Webhooks Simulator 发的 COMPLETED/REFUNDED 模拟事件到达 Worker 但回 **400**——模拟事件本身不可验签（页面明示），既不证明也不否定 Webhook ID 配对，真正的 200 证明必须来自真实订单事件。受控窗口短时开启后因无可用买家账号（商家本人账号会被 `CANNOT_PAY_YOURSELF` 拒）中止实单，开关已关回、`stripe+demo` 恢复暴露、无 live pending 滞留；改日备好买家账号后直接从「开窗 → 实付最小单 → 退款 → 关窗」续走。另：管理员密码曾在本次窗口中重置一次（原密码遗忘，部署未动哈希，重置经 `/admin/setup` 引导流完成）。

**回滚**：B1–B5 期间任一环节出问题，后台把默认渠道切回 Stripe / 停用 PayPal 即可，无需回滚代码；B6 清理前先确认无在途 Stripe 订单。

---

## 10 旧 Stripe 代码清理与历史订单策略（B6 细节）

**删除/简化清单**：
- 文件：`payments/stripe.ts`、`stripeTax.ts`、`stripeTaxRates.ts`、`stripeCountries.ts`、对应测试、`scripts/check-stripe-countries.mjs`（并从 `package.json` 的 `verify` 移除该检查、卸载 `stripe` 依赖）。
- 引用：`payments/index.ts`（PaymentMethod/工厂/可用性）、`provider.ts`（`STRIPE_CHECKOUT_TTL_SECONDS`、`automaticTax`、`allowPromotionCodes`、`stripeTaxMetadata`）、`tax/checkoutIntent.ts` 及其测试、`pages/api/webhook/[provider].ts`、`admin/settings.astro`（Stripe 卡片、`save_stripe`、`discounts_enabled` 开关，及 `save_default` 里 `prov === 'stripe' ? null : prov` 的存法）、`features/settings/db.ts`（`payment_provider` 默认值与解析）、`shipping/destination.ts` / `express.astro` / `productDetail.ts`（Stripe 专用目的地选择器）、`orders/filter.ts`（`payment_method = 'stripe'` 兼容分支需按历史数据保留查询能力——该文件下拉选项是自由字符串，可直接保留，不依赖 `PaymentMethod` 联合类型）、`orderConfirmation.ts` 中的 stripe 分支、`pages/api/admin/orders/[id].ts` 与 `RefundPanel.astro` 的历史单回落（现行 `order.payment_method ?? 'stripe'`：删适配器后必须改成显式拒绝并引导手工补录，绝不能落到新默认工厂拿 cs_ 去调 PayPal）。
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
| 固定税率配置缺失导致 0 税 | 启用前校验 + 结账矛盾状态 fail-closed（§6） |
| sandbox 密钥上生产后买家可见 PayPal 按钮 | 配置后立即禁用该轨，受控窗口才短时启用（§9 第 2–3 步） |
| 模式与凭证对不齐（live 密钥配 sandbox 模式） | 保存时 token 探活拦截；切换时三件套+模式原子保存、测试事件验证后再启用（§9 第 4 步） |
| 数字单在固定税路线下税恒为 0 | 列为明示政策决策（§12 第 6 点），接受零税或给数字结账补账单国采集，二选一写死 |
| capture 成功但 COMPLETED 事件丢失 | 近期档对账补扫（§5.2.4a），不靠到期档 |

---

## 12 审查结论与确认点

1. **固定税率前置校验 —— 同意拦截（fail-closed）**，条件精确化：仅当 `tax_enabled=true`（自动税遗留开关）且无合法 `tax_config` 时拦截；双双关闭是合法的免税营业放行。落点：`save_paypal` 保存、`toggle_payment` 启用、设默认渠道三处任一触发；启用后配置被删/写坏时，结账侧对 PayPal 实物单在同样矛盾状态下 fail-closed（§6）。（原 §6 的"推荐、待确认"按此定稿。）
2. **过渡期并存 —— 同意**，但附条件：sandbox 密钥上生产期间 PayPal 必须保持禁用（§9 第 2 步），只在受控窗口短时启用验证；默认渠道最后切 PayPal。
3. **历史 Stripe 订单退款 —— 方案 A 可行**，但先确认一个前提：B6 时点若已有真实 live 的 Stripe 订单且仍在退款/争议窗口内，改走方案 B 或推迟 B6（保留最小退款模块）。本店目前的 Stripe 订单全是 test 模式测试单，无真实资金，A 无额外风险。
4. **`PAYMENT.CAPTURE.REVERSED`（拒付）—— 同意 v1 不自动改账**，但告警必须落可检索记录（结构化日志 + 后台对账/复核信号），不接受只打 console 一行。
5. **品牌名/语言 —— 同意**，`brand_name` 取 `store_name` 并截断；`locale` 用显式映射表（§3.2），格式以 B0 实测为准。
6. **数字单零税 —— 接受（v1 明示决策）**：纯数字车（无收货地址）税为 0；数字+实物混合车因有地址，按目的地固定税率对整单（含数字行）计税。若后续需要对纯数字单计税，另立小批次：在纯数字结账加「账单国家」采集（`checkout.astro` 表单 + JSON API `billing_country`），让 `hasDestination` 成立并沿用现有 `fixedTax`；PayPal adapter 无需改动。
