# 支付渠道迁移决策（Stripe → PingPong / 连连）

> 状态：**调研完成，待决策**。本文记录事实 + 决策维度；选定后再出迁移批次计划。
> 证据等级：E1 = 官方文档；E2 = 官网/公开资料；E3 = 待商务/签约确认。不确定项一律标注，不写成事实。

---

## 1 背景

放弃 Stripe，改用 **PingPong** 或 **连连（LianLian Global）**。原因由业务方决定（费率/合规/收款主体等），本文只评估技术替换的可行性与代价。

## 2 代码现状：Stripe 在 Kovio 承担的四件事

| 职责 | 位置 | 迁移影响 |
|---|---|---|
| ① 卡收款 + 托管 Checkout 页 | [`stripe.ts`](../src/features/payments/stripe.ts)、`createCheckout` 返回 `url` → 跳转 | 新 provider 必须有**托管页**（不能在本站输卡号，PCI 合规）。两家都有。 |
| ② 自动计税（Stripe Tax） | [`provider.ts#L50-L53`](../src/features/payments/provider.ts) 的 `automaticTax`、`stripeTax.ts`、`stripeTaxRates.ts` | **最大冲击**。两家均无 Stripe Tax 对等物（见 §5）。 |
| ③ 优惠券 | [provider.ts#L48-L49](../src/features/payments/provider.ts) `allowPromotionCodes`，注释 "codes live in Stripe" | 券目前存 Stripe 侧；换后需自建或放弃（见 §6）。 |
| ④ 退款 + 国家可用性 | `provider.refund()`、`stripeCountries.ts` | 新 provider 要有退款 API 与支持国家清单。两家都有。 |

**硬编码点**（迁移时要改）：
- [`index.ts#L22-L26`](../src/features/payments/index.ts) `PaymentMethod` 类型与 `OFFERED` 数组写死 `'stripe'` → 改为 `'pingpong'` / `'lianlian'`（或做成可配置）。
- [`provider.ts#L5`](../src/features/payments/provider.ts) `STRIPE_CHECKOUT_TTL_SECONDS` → 改名为通用 TTL。
- 60 个文件含 `stripe` 字样，但真正有业务逻辑的集中在 `features/payments/`、`features/tax/`、`features/refunds/`、`features/email/`、`pages/api/webhook/`；其余多是文案/测试 fixture。

## 3 候选对比（E1 官方文档）

| 维度 | PingPong | 连连 LianLian Global |
|---|---|---|
| **托管收银台（无 PCI）** | ✅ 有「跳转收银台 / Hosted-Redirect」模式；`prePay` 返回 `paymentUrl`，可直接复用为跳转地址。还有内嵌 SDK / API Only（需 PCI） | ✅ 有「收银台模式」（托管页，开发量⭐⭐）；另有 iFrame / Direct API（需 PCI）/ 插件 |
| **回跳与回调** | `payResultUrl`（买家结果页）+ `notificationUrl`（异步 webhook），近 1:1 对应 Kovio 的 `successUrl` + webhook | webhook 事件订阅（`acquiring.payment.succeeded` 等）+ `notify_url`；退款成功推 `/webhook/refund-result` |
| **退款 API** | ✅ 退款接口 + 商户后台，支持 `PROCESSING` 异步结果通知 | ✅ 收单退款接口 + 退款结果 webhook |
| **webhook 签名** | ✅ MD5 / SHA256 签名规约 | ✅ 签名头 + 重试策略（200 即成功，无需二次签名） |
| **沙箱** | ✅ 有沙箱测试资源（含 Klarna 测试账号） | 通常有（待确认具体入口） |
| **支持币种** | 多币种 + 换汇（交易币/结算币分离） | 多币种账户（Visa/Master/AmEx/JCB/UnionPay/Discover 六卡组直连） |
| **本地支付** | ✅ Klarna（有测试资源），另有 APM | ✅ 100+ 本地支付（官网营销口径，待验实际覆盖） |
| **自动计税** | ❌ 标准收单无；AI 行业方案宣称"跨税区自动算税开票"但是否覆盖独立站 checkout 实时计税 **待验证** | ❌ 未见自动计税能力 |
| **前端集成复杂度** | Hosted-Redirect：低（跳走即可）；内嵌 SDK：中 | 托管页：低；iFrame：中 |

**结论**：两家在「能替换 Stripe 收款 + 退款 + 回调」这件事上**能力对等**，都能落地。差异不在技术可行性，而在 **税务、优惠券、合规主体、费率** 四个非代码维度。

## 4 无论选哪家都要做的共性改动

1. 新增一个 provider adapter（实现 [`PaymentProvider`](../src/features/payments/provider.ts) 接口：`createCheckout` / `verifyWebhook` / `refund`）。
2. `PaymentMethod` 枚举与 `OFFERED` / `isMethodAvailable` 增加新渠道；`getPaymentProvider` switch 增加分支。
3. Admin 设置页的支付配置：密钥项、默认渠道选择、可用性判定。
4. webhook 路由 `/api/webhook/[provider]` 增加新 provider 的验签与事件归一化（目前只认 stripe/lightning/opennode）。
5. 退款账本同步：把新 provider 的退款事件映射到现有 `refundSync`（`charge.refunded` 那套幂等逻辑可复用）。
6. 测试：新增 adapter 单测 + 集成测试覆盖 webhook 验签失败、重复事件幂等、退款同步。
7. 旧 Stripe 代码：先保留为「未配置即不展示」，迁移验证通过后再删除（避免一次改动过大）。

## 5 税务决策（必须拍板）

Kovio 现有**税务三轨道**：
- 站内轨（demo/lightning）：纯数字，税 0
- **卡轨 Stripe Tax**：`automatic_tax`，按账单地址实时算（P7-C09 实测 JP 10% → $5.00→$0.50）
- 固定税率：`fixedTax` → TaxRate 桥接，Kovio 自己算（P7-C06/C07/C08 已测）

换渠道后**卡轨自动计税会丢失**。可选方案：

| 方案 | 含义 | 代价 |
|---|---|---|
| A 只用固定税率 | 商家为每个目标国家/税区配置固定 bps 税率（inclusive/exclusive），Kovio 已有此能力 | 失去"按地址自动算"；需要商家手动维护税率表 |
| B 接入第三方税务服务 | 如 Avalara / TaxJar 实时算税 | 新增依赖、费用、开发量 |
| C 不收税 / 税 0 | 纯数字或商家自担税务合规 | 实物单不合规（多数法区要求代收销售税/VAT） |

**推荐 A**（Kovio 已有能力，迁移成本最低），但需要你确认：目标市场的税率是否能用固定表覆盖（如 JP 10%、EU 各国 VAT）。

## 6 优惠券决策（必须拍板）

Kovio 目前优惠券存在 **Stripe 侧**（`allowPromotionCodes`，Stripe Checkout 页输入券码）。换渠道后：

| 方案 | 含义 |
|---|---|
| A 自建优惠券 | 在 Kovio 内做 coupon 表 + 校验 + 扣减（前端输入、后端校验、写订单折扣行） |
| B 放弃优惠券 | 结账页移除券入口；`discount_cents` 列保留用于后台手工折扣 |

需要你确认：当前生产是否真的在用 Stripe 优惠券？若没用过，B 最省事。

## 7 待商务确认（E3，不阻塞开发但阻塞上线）

这些代码层查不到，必须签约/问客户经理：
- **结算币种与周期**：是否支持 USD 结算？T+几？
- **费率**：卡支付费率、本地支付费率、退款是否收费、汇损。
- **合规主体**：KYC 需要什么主体（个人/公司）？是否需要跨境电商资质/备案？
- **支持的买家市场**：目标市场（日/美/欧）的卡组织与本地方式覆盖是否够用。
- **资金回流路径**：结算到 PingPong/连连账户后如何提现到你的银行。

## 8 需要你现在拍板的三件事

1. **选 PingPong 还是连连？**（技术对等，建议按 §7 商务维度选）
2. **税务走哪个方案？**（推荐 A 固定税率）
3. **优惠券自建还是放弃？**（取决于是否在用）

拍板后，我出详细的迁移批次计划（含 adapter 接口映射、webhook 事件清单、测试矩阵、灰度步骤）。
