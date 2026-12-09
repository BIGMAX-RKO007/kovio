# P7 税务（轻量固定税率）实施方案（Kovio）

> 状态：已提交部署（2026-12-09，用户授权）：提交 `83b95a1` 已推送，远程迁移 0044 已应用，Worker Version `f7279075-a3e4-4a2e-901d-3bfa548117e7`，线上冒烟通过；Stripe 沙箱实发（T08b/T08c）待运营侧验收。
> 使用分支：`feat/i18n-seven-locale`
> 栈：Astro 7 SSR + Cloudflare Workers + D1 + KV
> 实施方式：复用 P5 `shipping_config` 的文档型配置模式与纯函数计算器；不自建全球税法引擎。

## 1. 目标与现状

### 1.1 P7 目标（来自 todolist P7）

1. 按**目的国家**配置固定税率，并声明该价格**含税（included）或另加（added）**；
2. 站内轨道（Lightning / OpenNode / Demo）与 Stripe 轨道共用同一套税率配置与计算规则；站内三轨道逐分一致，Stripe 订单以实收税额为权威，舍入差异按 D12 向 Stripe 对齐并通过多行舍入验收（T08b）；
3. 商品页 / 购物车 / 结账页明确标注“价格是否含税、进口关税/税费是否另计”；
4. 数字商品可继续选择 Stripe Tax / Paddle 外包合规（本期不做第三方集成，只保留开关与文案边界）；
5. 配置损坏、目的地未知、税率未配置时**不崩溃、不静默多收**。

### 1.2 现状审计（已验证，2026-12-08）

| 环节 | 现状 | 位置 |
|---|---|---|
| 全局税开关 | `config.tax.enabled` + `settings.tax_enabled` 覆盖，仅服务 Stripe | `src/config.ts`、`src/features/settings/db.ts` |
| Stripe 税 | `automatic_tax` + `tax_behavior: 'exclusive'`；结算回写 `total_details.amount_tax` | `src/features/payments/stripe.ts` |
| Stripe 目的地 | `stripeSessionDestination` 把**需配送会话**的 `allowed_countries` 锁定为单一国家（纯数字会话无目的地） | `src/features/payments/stripeCountries.ts` |
| 站内轨道 | 无税：total = subtotal + shipping | `lightning-provider.ts`、`demo.ts`、`opennode.ts` |
| 订单字段 | `orders.tax_cents` 已存在；`recordPaidOrder` 接受 `taxCents` | `src/features/orders/db.ts` |
| 待支付快照 | `pending_payments` **没有** tax 列 | `migrations/0014_pending_payments.sql`、`lightning/pending.ts` |
| 金额校验 | 后台按 `items + shipping − discount + tax = total` 校验（只成立 exclusive） | `src/pages/admin/orders/[id].astro` |
| 导出 | CSV 小计按 `total − shipping − tax + discount` 反推（只成立 exclusive） | `src/pages/admin/orders/export.csv.ts` |
| 邮件 | `Tax` 行只在 `tax_cents > 0` 时显示，无“含税”语义 | `src/features/email/orderConfirmation.ts` |
| Admin 配置 | 只有 “Automatic tax” 开关，无国家税率 | `src/pages/admin/settings.astro` |
| 商品页 | 无含税 / 不含税提示 | `src/features/storefront/productDetail.ts` |

**结论**：P7 的缺口 = 国家固定税率配置 + 站内轨道计税 + 含税/不含税口径贯通（订单、后台、导出、邮件）+ 展示文案。Stripe Tax 已有，但只覆盖托管页。

## 2. 范围

### 2.1 本方案做

1. 新增 `tax_config` 运行时文档（D1 `settings`，JSON，版本化 + revision 乐观并发），按国家配置 `rateBps` 与 `inclusive`；
2. 新增纯函数税务计算器，所有轨道共用同一套规则；
3. Admin 税务页（无 JS 可提交、错误保留输入、重复国家/非法码/超限阻断）；
4. 站内轨道接入：结账页展示、`api/checkout`、Lightning / OpenNode / Demo、`pending_payments` 快照、`recordPaidOrder`；
5. Stripe 轨道接入：按会话锁定国创建/复用 TaxRate，失败则阻断结账（不允许静默漏税）；**非零**固定税率命中时关闭该会话 promotion code；纯数字会话在 `tax_enabled=true` 时保留 Stripe Tax（由 Checkout 通过账单地址计税）；
6. 订单快照新增 `tax_rate_bps` / `tax_inclusive`，后台、CSV、邮件、退款视图按含税模式正确展示；
7. 7 语言（en / fr / de / es / it / ja / pt-BR）补齐税相关文案；
8. 回归与端到端验收。

### 2.2 本方案不做

- 不计算进口关税（duties）、不接 IOSS/OSS、不做 VAT 号校验与发票 PDF；
- 不做美国州/省/城市级税率表（只有国家级固定税率）；
- 不做多币种税额换算（税额始终以结算币种 `config.currency` 计）；
- 不改退款按金额退的既有语义（不做逐项税额分摊）；
- 不做 Paddle / Stripe Tax 的自动注册与合规托管（仅保留开关与提示）。

## 3. 税务模型与关键决策

### 3.1 配置文档

```jsonc
{
  "schema": 1,
  "revision": 3,
  "enabled": true,
  "countries": [
    { "country": "JP", "rateBps": 1000, "inclusive": true },
    { "country": "US", "rateBps": 825,  "inclusive": false }
  ]
}
```

- `rateBps`：整数基点（0–9999，即 0%–99.99%），**禁止浮点**，避免 0.1 + 0.2 类误差。
- `inclusive`：`true` = 标价已含税（EU/JP 常见）；`false` = 税额另加（US 常见）。
- 上限：`countries ≤ 250`、JSON ≤ 32 KiB、同一国家不得重复、必须为 ISO alpha-2；
- Admin 表单为**无 JS 可提交**：默认渲染 30 行，提供服务端“增加 10 行”按钮（只重渲染、不保存、不增加 revision，保留全部已填内容），空行忽略、删除用 checkbox——不做动态增删行，也避免 250 行 × 249 国 `<option>` 产生约 6 万个节点。
- **不设 `*` 通配**：错税是合规风险，未配置国家一律按 0 税处理，并在页面提示“可能产生进口税费”。
- 保存与读取走同一套校验；文档损坏时 **fail closed**：`enabled = false` + 全空税率 + Admin 横幅提示，结账不崩、按 0 税继续。

### 3.2 计算规则（`src/features/tax/calculator.ts`，纯函数）

输入：`subtotalCents`（商品小计）、`shippingCents`、`country`、`config`。

```
base = max(0, subtotalCents)            // 运费不计税（v1 明示限制）
added:     tax = round(base * bps / 10_000)          total = base + shipping + tax
included:  tax = round(base * bps / (10_000 + bps))  total = base + shipping
```

- 四舍五入默认采用**单次、总额级** half-up（`Math.round`），不逐行取整；Stripe 多行是否一致由 T08b 实测，必要时按 D12 调整；
- 输出 `{ enabled, rateBps, inclusive, taxCents, totalCents }`；
- 未配置国家 / `enabled=false` → `taxCents = 0`，`rateBps = 0`；
- **税基口径**：站内三条轨道的 `subtotalCents` 是商品小计毛额（`api/checkout.ts:273`、`checkout.astro:132`），站内**没有折扣逻辑**；`orders.discount_cents` 只来自 Stripe webhook 的 `amount_discount`（`stripe.ts:215`）。Stripe 托管页的 promo code 在会话创建后才生效，会让 TaxRate 按折后金额计税而计算器和站内轨道按毛额计税——因此**非零**固定税率命中时**关闭该会话的 promotion code**（D9），保证三轨道税基一致；0% / 未配置国家不关闭；

### 3.3 决策清单

| # | 决策 | 理由 |
|---|---|---|
| **D1** | 配置存 `settings` 单文档 `tax_config`（schema 1 + revision），不建表 | 与 `shipping_config` 同构，读取整份、原子替换、无需 join |
| **D2** | 固定税率与 Stripe Tax **不叠加**：某次会话能确定国家且该国有**非零**固定税率时，强制关闭 `automatic_tax`，改用 TaxRate 桥接 | 避免同一订单被两套系统重复计税 |
| **D3** | Stripe **需配送会话**已锁单国（`stripeSessionDestination`），因此税率确定；按 `(rateBps, inclusive)` 创建/复用 TaxRate 并挂到 `line_items[].tax_rates` | 托管页无法按地址动态改税率，锁单国是唯一可行前提；纯数字会话无目的地，走 D4 |
| **D4** | 纯数字 / 无收货地址的 Stripe 会话不走固定税率：`tax_enabled=true` 时**保留 `automatic_tax`**，由 Checkout 使用账单地址计税（`billing_address_collection` 默认 `auto`，需要时收集）；`tax_enabled=false` 时 0 税并提示 | “本站无目的地”不等于“Stripe 无法计税”；服务端不猜测 Stripe 是否能推断目的地，以 T08c 沙箱验证 |
| **D5** | 运费不计税（v1）；`taxShipping` 不进入数据模型 | 保持轻量；欧盟等需对运费计税的场景留给 Stripe Tax / 后续版本 |
| **D6** | 订单新增 `tax_rate_bps` + `tax_inclusive` 快照列；旧行默认 `0` | 邮件/后台/CSV 必须知道税是“含”还是“加”，否则总额口径会错 |
| **D7** | 含税模式下 `amount_total_cents` **不变**，`tax_cents` 只是其中一部分；不含税模式税额加到总额 | 与 Stripe `inclusive` / `exclusive` 语义对齐 |
| **D8** | 退款仍按金额退，不做税额分摊 | 与现有 provider 退款模型一致，避免引入税额账本 |
| **D9** | **非零**固定税率命中时对该 Stripe 会话关闭 promo code（`allowPromotionCodes:false`，`checkout.ts:401/912` 两条路径都要改）；0% / 未配置国家保持商家原 promo 开关；Admin 必须提示该行为 | 站内无 promo、Stripe 折扣在会话后生效；非零税率下不关则 `taxFor(毛额)` 与 Stripe TaxRate(折后) 必然不一致（T15）；0% 不应无故牺牲优惠功能 |
| **D10** | 固定税率模式下，已知国家但未配置或配置为 0%：明确按 0 税、关闭该会话 `automatic_tax`，不落入 Stripe Tax；promo 保持原开关 | 补齐阶段 E 的缺失分支，与“未配置国家一律 0 税”一致，避免不同实现者产生不同口径 |
| **D11** | TaxRate ID 缓存按 **Stripe 环境（test/live）+ rateBps + inclusive** 隔离；缓存条目同时保存 vault 中当前 Stripe key 的**非敏感指纹**（SHA-256 前 8 位），读取时比对，不一致即丢弃并重建；缓存 ID 失效时重建一次，仍失败则阻断 | test TaxRate ID 不能用于 live 会话，反之亦然；无指纹则“密钥更换时清理”不可检测，T09b 无法测试；防止切换密钥后出现不可解释的结账失败 |
| **D12** | Stripe 多行舍入必须实测：T08b 覆盖单行/多行/数量/临界 0.5 分；若与总额一次取整不一致，优先调整计算器匹配 Stripe；仍以 Stripe 实收 `amount_tax` 为 Stripe 订单权威 | 单行沙箱通过不能证明多行逐分一致；舍入差额必须在实施时显式决策。所引文档描述的是 **automatic tax** 的“同税率汇总取整再回摊”逻辑，本地固定税率走 **manual TaxRate**，T08b 必须以实际 manual 会话实测为准 |

> Stripe 官方依据：[Collect taxes with Checkout](https://docs.stripe.com/payments/checkout/taxes)（无收货地址时使用账单地址）、[Calculate tax](https://docs.stripe.com/tax/calculating)（half-up 与税额分配）。D4 / D12 仍以 T08b / T08c 的本店沙箱实测为最终验收。

## 4. 数据与兼容

- 新增 `migrations/0044_order_tax_mode.sql`：
  - `orders`：`ADD COLUMN tax_rate_bps INTEGER`、`ADD COLUMN tax_inclusive INTEGER NOT NULL DEFAULT 0`；
  - `pending_payments`：`ADD COLUMN tax_cents INTEGER NOT NULL DEFAULT 0`、`tax_rate_bps INTEGER`、`tax_inclusive INTEGER NOT NULL DEFAULT 0`。
- 存量 `orders.tax_cents` 全部来自 Stripe Tax（exclusive），新列默认值保持旧语义，**无需回填**。
- `settings` 无需迁移：`tax_config` 是新 key，缺失 = 未启用。
- 旧 `tax_enabled` / `config.tax.enabled` 继续保留，作为**纯数字 / 无目的地 Stripe 会话**的 Stripe Tax 开关；已知国家由固定税率模式接管（非零 = TaxRate，未配置 / 0% = 0 税且关闭 `automatic_tax`），Admin 文案需说明边界（D4 / D10）。

## 5. 实施阶段

### 阶段 A：纯函数税务计算器 + 单测

- 新建 `src/features/tax/calculator.ts`：`taxFor(config, {subtotalCents, shippingCents, country})`、`normalizeTaxConfig`。
- 新建 `src/features/tax/calculator.test.ts`：含税/不含税、0 税、未配置国家、边界（0、9999bps）、取整（1000 × 10% 含税 = 91）、毛额基数（站内无折扣，运费不计税）。

### 阶段 B：配置文档 + 校验 + 读取

- 新建 `src/features/tax/settings.ts`：`TAX_CONFIG_KEY='tax_config'`、`TAX_SCHEMA_VERSION=1`、`TAX_LIMITS`、`parseTaxConfig`、`validateTaxDocument`、`saveTaxConfig`（revision 乐观并发）、`fingerprintRawConfig`（对齐 shipping）。
- `src/features/settings/db.ts`：在 `StoreSettings` 增加 `taxConfig`（`absent | valid | invalid`），复用已有整表读取，不增加查询。
- 单测：损坏文档 fail closed、重复国家、非法码、超限、revision 冲突。

### 阶段 C：Admin 税务页

- 新建 `src/pages/admin/tax.astro`（沿用 `shipping.astro` 的形态）：
  - 启用开关、国家行（`countryOptions()` 选择 + 税率 % 输入 + 含税/另加选择 + 删除 checkbox）；
  - 无 JS 可提交：默认渲染 30 行（空行忽略），提供服务端 `intent=add_rows` 的“增加 10 行”按钮；该动作只重渲染、保留输入，不保存配置、不增加 revision；错误回显保留已填内容，`revision` 隐式字段防覆盖；
  - 无效文档横幅 + 指纹保护的“重建配置”入口；
  - 顶部固定文案：税率由商家自行配置，不构成税务建议。
- `AdminLayout` 导航加入 Tax。
- 表单解析单测：`% → bps` 转换、空行忽略、重复国家、非法输入、增加行后原输入不丢失且不触发保存。

### 阶段 D：站内轨道接入

- 结账页 `src/pages/[lang]/checkout.astro`：地址国家变化后服务端重算税，摘要增加 Tax 行（含税时标注 included）与合计。
- `src/pages/api/checkout.ts`：表单与 JSON 两条路径都调用同一 `taxFor`；请求体不传税额。
- JSON checkout 响应增加 `tax_cents`、`tax_inclusive`、`tax_rate_bps`，让 agent 能解释 `total_cents` 的税额构成；`api/checkout.ts` 的**两条成功分支**（`:813` Lightning invoice、`:933` 通用）都要加，避免只改一处（T16）。
- `CreateCheckoutParams` 增加 `selectedTax`（`{ taxCents, taxRateBps, taxInclusive }`）；`demo.ts`、`opennode.ts` 把它计入 charge/total 并写入 pending 快照。
- `mintLightningOrder` 增加 `taxCents` 等字段，`totalCents = subtotal + shipping + (inclusive ? 0 : tax)`。
- `pendingToPaidOrder` 透传 `taxCents` / `taxRateBps` / `taxInclusive` 给 `recordPaidOrder`。
- 单测：三条站内轨道的 total 计算一致；含税时 total 不加税。

### 阶段 E：Stripe 轨道桥接

- `createCheckout` 按 D4 / D9 / D10 行为矩阵实现：
  - **已知国家 + 非零固定税率**：关闭 `automatic_tax`，按 `(rateBps, inclusive)` 创建或复用 TaxRate，挂到 `line_items[].tax_rates`；`price_data.tax_behavior` 与模式一致；`allowPromotionCodes` 强制为 false；
  - **已知国家 + 未配置 / 0%**：明确 0 税、关闭 `automatic_tax`，promo 保持商家原开关；
  - **无目的地（纯数字）**：不走固定税率；`tax_enabled=true` 时保留 `automaticTax`，由 Stripe 使用账单地址计税，否则 0 税并提示；
- TaxRate ID 缓存键包含 Stripe 环境（test/live）、`rateBps`、`inclusive` 与当前 Stripe key 的非敏感指纹（SHA-256 前 8 位）；指纹不符即丢弃重建（D11）。缓存 ID 失效时允许重建一次，仍失败则**抛错阻断**，错误文案指向“卡片结账暂不可用，请改用站内支付”；
- SDK 已核对：实际安装 `stripe@22.4.0` 的 `esm/resources/Checkout/Sessions.d.ts:2573` 支持 `line_items[].tax_rates`，内联 `price_data.tax_behavior` 亦受支持，无需退回“税额行项目”方案；
- 沙箱验证 T08b：固定税率（**manual TaxRate** 路径，不是 automatic tax）的 inclusive / exclusive 均实建**单行与多行**会话，覆盖不同数量和临界 0.5 分金额，核对 `total_details.amount_tax` 与计算器；若多行存在舍入差，按 D12 决定计算器策略，Stripe 订单始终以实收为准。`tax_behavior` 一旦设为 inclusive/exclusive 不可改，内联 `price_data` 每次新建价格不受影响；
- 沙箱验证 T08c：纯数字会话在 `tax_enabled=true` 时保留 `automatic_tax`，确认 Checkout 通过账单地址完成计税；**前提**：test mode 已在账单地址所属国家完成税务注册（Stripe 仅对有注册的地区计税，否则 `amount_tax=0`，且 `config.ts` 注释要求先完成 Stripe Tax 配置）；未启用时确认 0 税提示；
- 单测：行为矩阵、无双计、仅非零固定税率关闭 promo、缓存 key 指纹（test/live + rateBps + inclusive + key 指纹）隔离与失效重建、无目的地保留 Stripe Tax、失败路径不产生 session。

### 阶段 F：展示口径与 i18n

- 邮件模板：`orderConfirmation.ts` 的 `totalRows`（receipt 与 owner notification 共用，`:44`）、receipt text（`:95`）、owner notification text（`:167`）三处都改为按 `tax_inclusive` 输出 “Tax (included)” 且不参与总额相加；exclusive 时保持现状。退款邮件本身无 Tax 行，不动。
- 后台订单页金额校验改为按模式分支：`inclusive → items − discount + shipping === total`；`exclusive → + tax`。
- CSV 小计反推同步分支。
- 商品页 / 购物车 / 结账：按目的地或店铺默认提示 “Prices exclude taxes and import duties” / “Prices include tax”。
- Admin 税务页与 Settings 的 Discount codes 开关旁注明：“非零固定税率生效的 Stripe 会话不显示优惠码”；0% / 未配置国家仍按原开关。
- 7 个 locale 文件补齐 key（en 为基准，其余 6 个同步）。

### 阶段 G：验收与收口

- 新增 `test/integration/tax.mjs`（纯函数 + settings 文档 + 订单快照一致性）。
- 按 §6 矩阵逐项验收。
- 更新 `UPDATE.md` / `todolist.md` / 本文件状态。

## 6. 验收矩阵

| # | 场景 | 期望 |
|---|---|---|
| T01 | JP 含税 10%，小计 1000 | `tax=91`，`total=1000`，订单 `tax_inclusive=1` |
| T02 | US 另加 8.25%，小计 1000 | `tax=83`，`total=1083`，`tax_inclusive=0` |
| T03 | 已知国家但未配置税率 | `tax=0`，Stripe 会话关闭 `automatic_tax`，页面提示可能产生进口税费 |
| T04 | 已知国家配置 0 bps | 不生成 Tax 行，`tax_cents=0`，Stripe 关闭 `automatic_tax`，promo 保持原开关 |
| T05 | 税基口径 | 站内无 promo，按商品小计毛额计税，运费不计税；仅非零固定税率的 Stripe 会话关闭 promo（D9） |
| T06 | 站内三条轨道 | Lightning / OpenNode / Demo 的 `total_cents` 完全一致 |
| T07 | 含税模式金额校验 | 后台不报 mismatch；CSV 小计正确 |
| T08 | Stripe 非零固定税率 | 会话关闭 `automatic_tax`，`tax_behavior` 与 TaxRate `inclusive` 一致，`allowPromotionCodes:false` |
| T08b | Stripe 沙箱实发与舍入 | 固定税率（manual TaxRate）路径：inclusive / exclusive、单行 / 多行、不同数量、临界 0.5 分均实建会话；核对 `amount_tax`，多行差异按 D12 处理 |
| T08c | 纯数字 Stripe Tax | `tax_enabled=true` 时保留 `automatic_tax`，Checkout 通过账单地址计税；**前提** test mode 已完成对应国家税务注册：`amount_tax>0`；无注册时为 0 税且会话创建成功；`tax_enabled=false` 时 0 税并提示 |
| T09 | Stripe TaxRate 失败 | 缓存失效可重建一次；仍失败则阻断并给出可操作错误，不生成漏税订单 |
| T09b | Stripe test/live 切换 | TaxRate 缓存不跨环境复用；密钥更换后不会引用旧环境 ID |
| T10 | 纯数字订单 | 不套固定税率；按 D4 保留或关闭 Stripe Tax，不猜测目的地 |
| T11 | 配置损坏 | fail closed：0 税、Admin 横幅、结账不崩 |
| T12 | Admin 校验 | 重复国家 / 非法码 / 超限 / 非法税率全部阻断且保留输入 |
| T13 | 无 JS Admin | 默认 30 行；增加 10 行保留输入且不保存；空行忽略、删除 checkbox、保存与错误回显可用 |
| T14 | 旧订单回归 | 存量 `tax_cents` 展示、导出、邮件不变 |
| T15 | 税额防篡改 | 请求体税额被忽略，服务端按配置重算；非零固定税率 Stripe 会话 promo 关闭，实际税基与计算器一致 |
| T16 | JSON checkout 响应 | **两条成功分支**（Lightning invoice / 通用）都返回 `tax_cents` / `tax_inclusive` / `tax_rate_bps`，且与 `total_cents`、订单快照一致 |

## 7. 质量门禁

```sh
npx vitest run
npm run check
npm run build
node --experimental-strip-types scripts/check-stripe-countries.mjs
npm run verify
```

- `npm run verify` 为唯一综合门禁；bash 类步骤（`d1-integration.sh` / `mcp:check`）在当前 Windows/WSL 环境存在既有载具阻塞，以 WSL/CI 复现为准。
- 税务计算保持纯函数可测；D1 / secrets 通过参数注入，不在单测模块内直接读 `cloudflare:workers`。

## 8. 风险与控制

| 风险 | 控制 |
|---|---|
| 税率配错（合规风险） | Admin 明示“商家自配、非税务建议”；保存前展示完整预览（国家 → 税率 → 含税/另加）；不改历史订单 |
| 含税 / 另加混用导致总额口径错 | `tax_inclusive` 快照列 + 后台/导出/邮件三处分支校验（T07/T14） |
| Stripe 与站内轨道税额不一致 | 同一 `taxFor` + 会话锁单国 + 明确行为矩阵（D4/D10）；非零固定税率时关闭 `automatic_tax` 与 promo，避免双计和折后税基漂移（D9 / T15） |
| Stripe TaxRate 实收与计算器不一致 | 沙箱实建单行/多行、不同数量与临界舍入会话（T08b）；必要时调整计算器，Stripe 订单以实收 `amount_tax` 为权威（D12） |
| 纯数字 Stripe Tax 被误关闭 | 无目的地不等于无法计税：`tax_enabled=true` 时保留 `automatic_tax`，以账单地址计税并做 T08c 沙箱验收；仅注册地计税，无注册时期望 0 税而非报错 |
| Stripe TaxRate API 不可用 / SDK 不支持 | SDK 已核对（`stripe@22.4.0` 支持 `line_items[].tax_rates`）；运行时失败即阻断，绝不静默漏税（T09） |
| TaxRate 缓存跨 test/live 失效 | 缓存键包含 Stripe 环境 + key 指纹，指纹不符即丢弃重建；失效仅允许重建一次（D11 / T09b） |
| 配置损坏导致乱收税 | fail closed → 0 税 + Admin 横幅（T11） |
| 运费未计税 | v1 明示限制；需要时改用 Stripe Tax（D5） |
| 四舍五入争议 | 默认单次总额级 half-up，单测覆盖 T01/T02；Stripe 多行舍入按 D12 / T08b 实测并显式决策 |

## 9. 完成定义（DoD）

- [x] `tax_config` 文档可保存、可读取、损坏 fail closed；
- [x] Admin 税务页无 JS 可用，校验完整（30 行 + 服务端增加 10 行）；
- [x] 站内三条轨道按国家固定税率计税，金额一致（共用 `totalWithTax`）；
- [x] Stripe 轨道行为矩阵代码就绪：非零固定税率用 TaxRate 且关闭 `automatic_tax` / promo；0% / 未配置 0 税；纯数字保留 Stripe Tax；缓存 test/live + key 指纹隔离；失效重建一次后阻断；沙箱实发待 T08b/T08c；
- [x] 订单新增 `tax_rate_bps` / `tax_inclusive` 并通过迁移 `0044`，远程 D1 已应用（2026-12-09）；
- [x] 后台校验、CSV 导出、订单邮件按含税模式正确展示；
- [x] 商品页 / 购物车 / 结账页含税提示，7 语言齐全；
- [x] T01–T07 / T09 / T09b / T11–T16 单测与 D1 集成通过；T08 / T08b / T08c / T10 的 Stripe 沙箱实发待配置真实 key；P5/P6 无回归；
- [x] `UPDATE.md` / `todolist.md` / `P7plan.md` 状态同步（提交与部署另行确认）。

## 10. 第一次审批建议（2026-12-09）

### 10.1 审批结论

**复审通过（代码侧）**：第一次审批提出的 3 个 P0/P1 与 3 个 P2 已全部修复并由单测/集成回归覆盖；本地门禁复跑全绿。Stripe 沙箱 T08b / T08c 仍需真实测试密钥与目标地区税务注册，通过前不提交、不部署。

| 门禁 | 复审结果（2026-12-09） |
|---|---|
| Vitest | 100 files / 1042 tests 全通过 |
| `astro check` | 0 errors / 0 warnings（19 hints） |
| `npm run build` | 通过 |

### 10.2 必须修复（P0 / P1）

#### 建议 1：Stripe 订单未落含税模式快照 —— ✅ 已修复

- **状态**：已修复。`checkoutTaxIntent` 在非零固定税率且存在真实目的地时产出 `stripeTaxMetadata`，两条 checkout 路径均写入 Session `metadata`（`checkout.ts:430` / `:964`）；`stripe.ts:252-258` 在 webhook 读回 `tax_inclusive` / `tax_rate_bps` 并传给 `recordPaidOrder`。
- **验证**：`src/features/payments/stripeTax.test.ts:70-91` 断言含税会话结算为 `taxCents: 91`、`taxRateBps: 1000`、`taxInclusive: true`；后台 mismatch、CSV 小计、邮件 `Tax (included)` 均按 `tax_inclusive` 分支。
- **残留**：老会话（无 metadata）保持 `tax_inclusive=0`，与历史 Stripe Tax（exclusive）语义一致。

#### 建议 2：关闭固定税率开关后未回落 Stripe Tax —— ✅ 已修复

- **状态**：已修复。`effective.ts:39-43` 将 `valid && enabled=false` 等价于 absent，返回 `fixedTaxMode=false`；`checkoutTaxIntent` 随之保留 `automaticTax = tax_enabled`。
- **验证**：`effective.test.ts:33-43` 断言关闭文档时 `fixedTaxMode=false`、`useFixedTax=false`；`test/integration/tax.mjs` 的“switched-off document falls back to legacy Stripe Tax”回归通过。

#### 建议 3：纯数字订单未按 D4 走“无固定税率”分支 —— ✅ 已修复

- **状态**：已修复。新增唯一决策点 `checkoutIntent.ts:38-78`：以 `hasDestination`（真实收集并定价的地址）为判据；无目的地时不传 `fixedTax`、不关闭 `automaticTax`、不改 promo，`selectedTax` 归零。两条 checkout 路径（表单/JSON）均改用它。
- **验证**：`checkoutIntent.test.ts` 覆盖“有目的地/无目的地/文档关闭/未配置国家”四种分支，其中数字购物车断言 `automaticTax=true`、`fixedTax` 与 `stripeTaxMetadata` 均未定义；`test/integration/tax.mjs` 的 §10 回归组同步覆盖。
- **残留**：站内 `/[lang]/checkout` 页面被直接输入 URL 访问数字购物车属边界场景，正常流量走 `checkout.ts` 的 intent 分支，不受影响。

### 10.3 建议修复（P2）

1. **启用但 0 国家可保存 —— ✅ 已修复**：`settings.ts:62-67` 与 `normalizeTaxConfig` 双重拒绝“启用但无国家规则”，Admin 表单回显错误。
2. **总额公式重复 —— ✅ 已修复**：`checkout.astro:485/580` 改用 `totalWithTax(...)`，与 `payments/tax.ts` 共用同一公式；修复时一并校正了 `rateBps/inclusive` → `taxRateBps/taxInclusive` 的字段映射错误。
3. **“保存前预览”未实现 —— ✅ 已修复**：`/admin/tax` 新增无 JS 的 Preview 动作（`tax.astro:53-56`），服务端回渲染“国家 → 税率 → Included/Added”汇总，不写库、不增加 revision。

### 10.4 复审前置条件

- [x] 建议 1–3 修复并各带单测（`checkoutIntent.test.ts`、`effective.test.ts`、`stripeTax.test.ts`）；
- [x] `enabled=false`、数字购物车、含税 Stripe 三个回归用例同时进入 `test/integration/tax.mjs`「review regressions (§10)」组；
- [x] 重跑 Vitest（1042/1042）/ `astro check`（0 errors）/ `build` 全绿；P2 三项（启用空规则拒绝、总额公式统一、Admin Preview 汇总）同步修复；
- [ ] 执行 T08b / T08c 沙箱实发（需真实测试密钥与税务注册）；
- [x] 提交、部署与远程迁移已由用户 2026-12-09 明确授权并执行（提交 `83b95a1`、远程迁移 0044 已应用、Worker Version `f7279075…`，线上冒烟通过）；沙箱 T08b/T08c 仍待运营侧。
