# 支付渠道迁移决策（Stripe → PayPal）

> 状态：**已选定 PayPal**（2026-12-18）。大陆个人账户已注册，企业账户申请中。
> 本文记录决策、PayPal 技术映射与仍需拍板的事项；选定迁移批次后另出实施计划。
> 证据等级：E1 = 官方文档；E2 = 官网/公开资料；E3 = 待商务/账户确认。不确定项一律标注，不写成事实。

---

## 1 决策经过

1. 放弃 Stripe（原因由业务方决定）。
2. 评估过 **PingPong** 与 **连连 LianLian Global**：技术上均能替换（托管收银台 + 退款 API + 签名 webhook + 沙箱），但最终因接入/商务原因放弃。
3. **选定 PayPal**：业务方已注册 PayPal 大陆个人账户，正在申请企业账户。

## 2 代码现状：Stripe 在 Kovio 承担的四件事

| 职责 | 位置 | 迁移影响 |
|---|---|---|
| ① 卡收款 + 托管 Checkout 页 | [`stripe.ts`](../src/features/payments/stripe.ts)、`createCheckout` 返回 `url` → 跳转 | PayPal 用 Orders v2 托管页（跳转 paypal.com），买家在 PayPal 页完成付款，无 PCI。 |
| ② 自动计税（Stripe Tax） | [`provider.ts#L50-L53`](../src/features/payments/provider.ts) 的 `automaticTax`、`stripeTax.ts`、`stripeTaxRates.ts` | **最大冲击**。PayPal 无 Stripe Tax 对等物（见 §5）。 |
| ③ 优惠券 | [provider.ts#L48-L49](../src/features/payments/provider.ts) `allowPromotionCodes`，注释 "codes live in Stripe" | 券目前存 Stripe 侧；PayPal 无同类 promotion code，换后需自建或放弃（见 §6）。 |
| ④ 退款 + 国家可用性 | `provider.refund()`、`stripeCountries.ts` | PayPal 有退款 API 与 webhook；支持国家/币种需按账户确认。 |

**硬编码点**（迁移时要改）：
- [`index.ts#L22-L26`](../src/features/payments/index.ts) `PaymentMethod` 类型与 `OFFERED` 数组写死 `'stripe'` → 增加 `'paypal'`（或替换 `'stripe'`）。
- [`provider.ts#L5`](../src/features/payments/provider.ts) `STRIPE_CHECKOUT_TTL_SECONDS` → 改名为通用 TTL。
- 订单表已经泛化：`orders.provider_session_id`（迁移 0022 已从 `stripe_session_id` 改名）、`orders.provider_payment_id` → 可直接存 PayPal 的 order id / capture id。
- 60 个文件含 `stripe` 字样，但真正有业务逻辑的集中在 `features/payments/`、`features/tax/`、`features/refunds/`、`features/email/`、`pages/api/webhook/`；其余多是文案/测试 fixture。

## 3 PayPal 技术映射（E1：PayPal Orders v2 / Payments v2 / Webhooks）

| Kovio 接口/需求 | PayPal 对应 | 说明 |
|---|---|---|
| `createCheckout()` 返回托管页 `url` | **Orders v2** `POST /v2/checkout/orders`（`intent: CAPTURE`），从响应 `links` 里取 `rel: "approve"` 的 URL 返回 | `application_context.return_url` = `successUrl`，`cancel_url` = `cancelUrl`，`user_action: PAY_NOW`；金额明细放 `purchase_units[].amount.breakdown`（`item_total` / `tax_total` / `discount` / `shipping`） |
| 支付成功入账 | **两步：approve 之后必须 `POST /v2/checkout/orders/{id}/capture` 才真正扣款** | 可靠做法：`CHECKOUT.ORDER.APPROVED` webhook 触发服务端 capture（不依赖买家回跳）；`return_url` 回跳也尝试 capture（幂等）。`PAYMENT.CAPTURE.COMPLETED` 才是入账依据 |
| `verifyWebhook()` | 事件通知 + `POST /v1/notifications/verify-webhook-signature` 在线校验（headers：`paypal-transmission-id` / `paypal-transmission-sig` / `paypal-transmission-time` / `paypal-cert-url` / `paypal-auth-algo`） | **不是本地 HMAC**：每次 webhook 都要调一次 PayPal API 验签（需 OAuth token 缓存），验签失败必须拒绝；`event.id` 作幂等键 |
| 关键事件 | `CHECKOUT.ORDER.APPROVED`（触发 capture）、`PAYMENT.CAPTURE.COMPLETED`（入账）、`PAYMENT.CAPTURE.DENIED`、`PAYMENT.CAPTURE.PENDING`、`PAYMENT.CAPTURE.REFUNDED`（退款同步）、`PAYMENT.CAPTURE.REVERSED`（拒付/撤回） | 需在 PayPal Developer Dashboard 注册 webhook 并拿到 `webhook_id` |
| `refund(providerSessionId)` | `POST /v2/payments/captures/{capture_id}/refund`（金额 + 币种） | 需要 **capture id**：建议 `provider_session_id` 存 order id、`provider_payment_id` 存 capture id；退款事件通过 capture id 关联订单（`findSessionIdForPayment`） |
| `RefundSyncInput` | `PAYMENT.CAPTURE.REFUNDED` 事件（累计退款额可由此推导） | 复用现有幂等同步逻辑；`providerChargeId` 可留空或填 capture id |
| 沙箱 | PayPal Developer Dashboard → Sandbox（business + personal 测试账号） | 可完整走通 create → approve → capture → webhook → refund |
| 密钥 | `client_id` + `client_secret` + `webhook_id`，另需 **环境开关（sandbox / live）** | Stripe 靠密钥本身区分模式；PayPal 的 client id 不编码模式，需在 Admin 设置里显式选 sandbox/live（或分别存两套密钥） |

**PayPal 特有注意点**：
- `createCheckout` 的返回仍是「一个跳转 URL」，与 Kovio 现有模型一致；但**扣款动作（capture）要额外一步**，且 capture 可能失败/延迟，库存 hold 与订单状态机要按 `PAYMENT.CAPTURE.PENDING` / `DENIED` 处理。
- PayPal 的金额是字符串十进制（如 `"12.34"`），零小数币种（JPY 等）不能带小数——必须用 `minorUnitsPerMajor()` 换算，不能硬编码 `/100`。
- `allowPromotionCodes` 在 PayPal 无对应物；若要保留券，折扣由 Kovio 计算后通过 `breakdown.discount` 传入。

## 4 无论选哪家都要做的共性改动

1. 新增一个 provider adapter（实现 [`PaymentProvider`](../src/features/payments/provider.ts) 接口：`createCheckout` / `verifyWebhook` / `refund` / `findSessionIdForPayment`）。
2. `PaymentMethod` 枚举与 `OFFERED` / `isMethodAvailable` / `offeredMethods` 增加 `paypal`；`getPaymentProvider` switch 增加分支。
3. Admin 设置页的支付配置：密钥项（`paypal_client_id` / `paypal_client_secret` / `paypal_webhook_id`）+ 环境开关、默认渠道选择、可用性判定；`SecretName` 增加对应项（`features/secrets/store.ts`）。
4. webhook 路由 `/api/webhook/[provider]` 增加 `paypal` 的验签与事件归一化（目前只认 stripe/lightning/opennode）。
5. 退款账本同步：把 PayPal 退款事件映射到现有 `refundSync` 幂等逻辑。
6. 测试：新增 adapter 单测 + 集成测试覆盖 webhook 验签失败、重复事件幂等、退款同步、capture 失败/延迟。
7. 旧 Stripe 代码：先保留为「未配置即不展示」，迁移验证通过后再删除（避免一次改动过大）。

## 5 税务决策（仍须拍板）

Kovio 现有**税务三轨道**：
- 站内轨（demo/lightning）：纯数字，税 0
- **卡轨 Stripe Tax**：`automatic_tax`，按账单地址实时算（P7-C09 实测 JP 10% → $5.00→$0.50）
- 固定税率：`fixedTax` → TaxRate 桥接，Kovio 自己算（P7-C06/C07/C08 已测）

换 PayPal 后**卡轨自动计税会丢失**。可选方案：

| 方案 | 含义 | 代价 |
|---|---|---|
| A 只用固定税率 | 商家为每个目标国家/税区配置固定 bps 税率（inclusive/exclusive），Kovio 已有此能力 | 失去"按地址自动算"；需要商家手动维护税率表 |
| B 接入第三方税务服务 | 如 Avalara / TaxJar 实时算税 | 新增依赖、费用、开发量 |
| C 不收税 / 税 0 | 纯数字或商家自担税务合规 | 实物单不合规（多数法区要求代收销售税/VAT） |

**推荐 A**（Kovio 已有能力，迁移成本最低；PayPal 订单 breakdown 支持 `tax_total`，Kovio 算好税额传过去即可），但需要你确认：目标市场的税率是否能用固定表覆盖（如 JP 10%、EU 各国 VAT）。

## 6 优惠券决策（仍须拍板）

Kovio 目前优惠券存在 **Stripe 侧**（`allowPromotionCodes`，Stripe Checkout 页输入券码）。换 PayPal 后：

| 方案 | 含义 |
|---|---|
| A 自建优惠券 | 在 Kovio 内做 coupon 表 + 校验 + 扣减（前端输入、后端校验、写订单折扣行，PayPal 侧通过 `breakdown.discount` 体现） |
| B 放弃优惠券 | 结账页移除券入口；`discount_cents` 列保留用于后台手工折扣 |

需要你确认：当前生产是否真的在用 Stripe 优惠券？若没用过，B 最省事。

## 7 待商务/账户确认（E3，不阻塞开发但阻塞上线）

这些代码层查不到，必须问 PayPal / 看账户后台：
- **企业账户审核进度**：个人账户可用于沙箱/测试，正式收款建议用已认证的企业账户。
- **可收款币种与结算/提现**：大陆账户跨境收款的币种限制、提现到国内银行账户的路径与周期。
- **银行卡收单**：托管页上「无 PayPal 账户直接用卡支付」是否可用、支持哪些卡组织（需账户确认）。
- **费率**：跨境交易费率、退款是否退费、货币转换费。
- **买家地区限制**：目标市场（日/美/欧）的覆盖是否满足。
- **Webhook 配置**：PayPal Developer Dashboard 创建应用并注册 webhook，拿到 `client_id` / `client_secret` / `webhook_id`。

## 8 已拍板与下一步

- **税务**：**A 固定税率**（只用 `tax_config`，不再有自动计税）。
- **优惠券**：**B 放弃**（无券码入口，`discount_cents` 列保留用于历史/手工折扣）。
- **迁移执行计划**：见 [plans/paypal-migration-plan.md](plans/paypal-migration-plan.md)（待审查）。
