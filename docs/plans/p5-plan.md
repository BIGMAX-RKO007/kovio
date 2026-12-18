# P5 国家/洲运费模板与满额包邮实施方案（Kovio）

> 状态：已批准，待实施  
> 批准日期：2026-12-07  
> 适用分支：`feat/i18n-seven-locale`  
> 技术栈：Astro 7 SSR + Cloudflare Workers + D1 + KV  
> 实施原则：复用现有运费引擎，只做可验证的增量修改；先补回归测试，再增加洲级快捷目的地，最后完成全链路验收。

---

## 1. 背景与结论

P5 的产品目标是：一人公司 / 个人独立站可以向日本、美国、欧洲、东南亚等不同国家或地区销售少量精选 SKU，并为不同目的地配置不同运费和满额包邮门槛。

现状审计结论是：**配送区、运费模板、重量计费、自提、满额包邮、Admin 编辑、结账服务端重报价以及 Stripe 国家约束均已有完整基础实现。P5 不需要重写运费引擎，也不需要新增数据库表。**

本轮真正需要补齐的内容是：

1. Admin 目的地选择器缺少 Asia、Europe、Southeast Asia 等洲级快捷选项。
2. 现有正确行为还需要更完整的回归测试锁定，避免接入洲级选项时破坏旧配置。
3. 站内结账与 Stripe 结账需要按同一套业务规则完成端到端验收。
4. 不可配送、缺重量、超重、请求篡改、门槛边界等安全行为需要形成明确验收证据。

因此，P5 采用“**现有配送区即运费模板，洲级选项仅在 Admin 表单层展开**”的最小方案。

---

## 2. 目标与非目标

### 2.1 本轮目标

- 商家可以按单个国家、洲级快捷目的地或 Rest of world 配置配送区。
- 每个配送区可以配置一个或多个运费服务：
  - 固定价 `flat`；
  - 按重量分段 `weight`；
  - 到店 / 现场自提 `pickup`。
- 每个配送区可以配置一个满额包邮门槛。
- 同一订单在购物车、站内地址页、JSON checkout、Stripe / OpenNode / Lightning / Demo 等支付轨道中使用同一运费计算结果。
- 运费、重量、包邮资格和最终支付金额全部由服务端根据当前商品与配置重新计算。
- 旧版构建期配置与现有 `settings.shipping_config` 文档保持兼容。
- 配置损坏、目的地不可配送、必需重量缺失或超过所有承运区间时，实物订单不得进入支付。
- Admin 在无 JavaScript 时仍可完成目的地、配送区、费率和重量分段编辑。

### 2.2 本轮不做

- 不做多站点、多渠道商品分发或 Sales Channel 实体。
- 不做多仓、库存地点、分仓履约或按仓库计算运费。
- 不接入 EasyPost、Shippo、Sendle 等实时承运商报价。
- 不做每个商品独立运费模板、运费叠加或复杂包裹装箱算法。
- 不做多个国家 / 洲的税费、关税或进口税计算；这些属于 P7。
- 不扩展促销引擎，不支持满减、买赠、品类限定等组合规则。
- 不改变构建期单一结算币种，不在 P5 混入多币种结算。
- 不新增 D1 表、不新增迁移、不升级 shipping schema。
- 不把 Stripe 不支持的国家的运费规则从 Kovio 核心模型中删除；仅在 Stripe 提供商边界拒绝创建会话。

---

## 3. 现状审计

| 能力 | 当前实现 | P5 处理方式 |
|---|---|---|
| 国家目录 | `src/features/shipping/countries.ts` 提供 ISO alpha-2、`CATCH_ALL='*'`、国家名称与选项 | 保持唯一国家事实源，洲级展开结果必须来自该目录 |
| 配送区匹配 | `shippingZoneFor` 按国家匹配，找不到显式国家时回退 `*` | 保留现有语义并补边界测试 |
| 运费模板 | 配送区内的 `rates` 已承担模板职责，支持 flat / weight / pickup | 不新增“模板”表或第二套模型 |
| 重量 | `lines.ts` 从当前 D1 商品 / 变体行计算；包装重量只加一次 | 禁止从请求体接受重量，补服务端一致性验收 |
| 满额包邮 | 配送区级 `freeOverCents`，达标后合成 `Free shipping` | 明确折前小计口径并锁定边界 |
| 配置存储 | D1 `settings` 表中的单个 `shipping_config` JSON 文档 | 继续使用 schema 3，不迁移 |
| 配置安全 | 上限校验、revision 乐观并发、损坏配置 fail closed | 保持不变并纳入回归 |
| Admin | `src/pages/admin/shipping.astro` + `parseShippingForm`，支持无 JS 行操作和错误回显 | 只增加洲级快捷目的地接入 |
| 站内结账 | 地址页按国家报价并选择配送；落单前服务端重算 | 仅发现缺口时修改，不重写流程 |
| Stripe | 预报价后锁定单一 `allowed_countries`，不支持集合在提供商边界排除 | 验证报价国与 Stripe 收货国不能漂移 |
| 数字商品 | 全数字订单绕过配送；混合订单只计算需要配送的行 | 纳入端到端回归 |

### 3.1 当前数据模型

现有核心结构保持原样：

- `ShippingConfig`
  - `enabled`
  - `packageWeightGrams`
  - `zones`
- `ShippingZone`
  - `name`
  - `countries: string[]`
  - `rates`
  - `freeOverCents`
- `RatePricing`
  - `{ type: 'flat', amountCents }`
  - `{ type: 'weight', bands }`
  - `{ type: 'pickup', amountCents }`

洲级选项不会成为 `countries` 中的持久化值。保存后的文档仍只包含 ISO alpha-2 或唯一的 `*`。

---

## 4. 已定业务规则

### 4.1 配送区与国家匹配

1. 国家代码统一使用大写 ISO 3166-1 alpha-2。
2. 配送区按数组顺序求值，显式国家匹配优先；未命中时使用 `*` catch-all 配送区。
3. 一个具体国家只能属于一个配送区；跨区重复必须在保存时被拒绝。
4. `*` 表示 Rest of world：
   - 只能单独出现，不能与具体国家或洲级选项混合；
   - 全配置最多一个 catch-all 配送区；
   - 必须位于最后一个配送区。
5. 未命中任何配送区且没有 catch-all 时，该目的地不可配送，实物订单不能进入支付。
6. 洲级快捷选项只是在 Admin 中批量选择国家的手段，不改变上述匹配顺序和优先级。

### 4.2 洲级快捷目的地

首批提供以下固定选项：

| 选项 | 含义 |
|---|---|
| Asia | 亚洲国家与代码表中明确归入亚洲的属地 |
| Europe | 地理欧洲，不等同于欧盟、欧元区或申根区 |
| Africa | 非洲国家与代码表中明确归入非洲的属地 |
| North America | 北美洲，包含中美洲和加勒比地区；不包含南美洲 |
| South America | 南美洲 |
| Oceania | 大洋洲 |
| Southeast Asia | 东南亚快捷子集，可与 Asia 在概念上重叠，但保存时必须去重 |

映射规则：

- 在独立纯函数模块中使用显式 ISO 代码表，不在运行时根据名称、语言、货币或 Stripe 能力推断。
- 跨洲国家与海外属地必须在代码表中固定归类，并通过测试防止无意漂移。
- Southeast Asia 是 Asia 的快捷子集，不是额外配送优先级。
- 同时选择洲与其中的单个国家时，按国家代码取并集并去重。
- 同时选择多个洲时同样取并集并去重；若展开后与其他配送区冲突，沿用现有跨区重复校验。
- 原始表单输入先做数量限制，防止恶意大载荷；最终展开结果不得被静默截断，超过 `countriesPerZone` 必须显示校验错误。
- 保存后不回推“该配送区是否等于某个洲”；再次编辑时显示展开后的国家，避免部分修改后仍误显示为整个洲。

### 4.3 运费服务与重量

1. 固定价服务不依赖重量；商品重量未知时，固定价服务仍可报价。
2. 重量服务按整单发货重量选择一个分段，不累计多个分段价格。
3. 发货重量 = 商品 / 变体有效重量 × 数量之和 + 一次包装重量。
4. 变体重量的覆盖规则继续由现有重量模块决定，不在 P5 改口径。
5. 每个分段覆盖到 `upToGrams`（含边界）；后一分段从前一分段上限 + 1 克开始。
6. 最后一个分段可以无上限；有限最后一个分段之外为超重。
7. 必需重量未知时：
   - 重量服务进入 `omitted`，原因为 `missing_weight`；
   - 不得凭空按 0 克报价；
   - 若没有其他可配送服务，实物订单被阻断。
8. 超过所有重量分段时：
   - 对应服务进入 `omitted`，原因为 `overweight`；
   - 若没有其他可配送服务，实物订单被阻断。
9. 自提不受重量限制，不计入承运配送是否 resolved 的判断。
10. 商品与变体重量只能由服务端从当前 D1 行读取；浏览器或 JSON 请求体提交的重量一律无效。

### 4.4 满额包邮口径

1. 门槛属于单个配送区，每个配送区最多一个 `freeOverCents`。
2. 资格判断使用**折前订单商品小计**：
   - 不包含运费；
   - 不包含税费或关税；
   - 不因 Stripe 优惠码、其他折扣或支付端金额变化而反算门槛。
3. 判断公式为 `subtotalCents >= freeOverCents`，达到门槛即包邮。
4. 门槛为空表示不启用；运行时配置中的门槛必须大于 0。
5. 达标后合成 `{ label: 'Free shipping', amountCents: 0 }`，并放在配送选项首位。
6. `FREE_SHIPPING_LABEL` 是唯一标签常量；配置费率不能在启用门槛时占用同名标签。
7. 包邮是 delivery 承诺，不得绕过重量安全规则：
   - pickup-only 配送区不生成免费 delivery；
   - 只有重量服务且缺重量时不生成；
   - 只有重量服务且全部超重时不生成。
8. 如果另有可 resolved 的固定价或其他 delivery 服务，则可以按现有规则生成包邮选项。
9. 保留旧版“没有任何 rates、只有门槛”的构建期配置兼容行为；不得因此放宽新的运行时文档校验。
10. 包邮选项数量计入每个配送区最多 5 个已解析选项的限制。

### 4.5 结账与支付一致性

1. 国家先决定配送区和可用服务，再由商家配置的费率计算运费。
2. 浏览器提交的国家、费率标签、金额、重量和订单总额都不是可信定价依据。
3. 服务端在创建支付前必须根据当前 D1 商品、变体、数量和运行时运费配置重新报价。
4. 客户端提交的配送选择必须能对应服务端当前报价；篡改 label、金额、配送方式或国家组合时不得按篡改值落单。
5. 报价后商品重量、运费配置或订单内容发生变化时，以最新服务端结果为准；无法安全匹配则拒绝并要求重新选择。
6. 所有支付轨道使用相同商品小计、运费与总额，不允许 Stripe 与站内轨道出现不同的核心运费规则。
7. 全数字购物车不需要配送；混合购物车仍按其中的实物行报价。
8. 不可配送、无可用配送服务或配置 fail closed 时，不得创建支付会话，也不得留下库存预留。

### 4.6 Stripe 专用边界

1. Stripe 保持现有三步流程：商品 / express 选择国家 → Kovio 预报价 → Stripe 托管页收集地址并支付。
2. 创建 Stripe Session 时，`allowed_countries` 必须只包含已经用于报价的单一国家。
3. 不得向 Stripe 传入整个洲、整个配送区或全球国家集合，否则买家可在支付页切换到更贵目的地而沿用低价运费。
4. `stripeSessionDestination` 必须拒绝：
   - 非 ISO 国家代码；
   - 当前配置不覆盖的国家；
   - Stripe 不支持的国家。
5. Stripe 不支持集合继续由安装版 SDK 类型校验脚本守护，当前为：`AS CC CU CX FM HM IR KP MH MP NF PW SY UM VI`。
6. catch-all 只在 Stripe 提供商边界展开，并过滤不支持集合；核心 calculator 不感知 Stripe 限制。

---

## 5. 数据与兼容方案

### 5.1 存储格式

继续使用 D1 `settings` 表中的：

```text
key   = shipping_config
value = RuntimeShippingConfig JSON
```

约束保持不变：

- `SHIPPING_SCHEMA_VERSION = 3`；
- 最多 20 个配送区；
- 每区最多 100 个国家；
- 每区最多 5 个已解析配送选项；
- 每个重量服务最多 20 个分段；
- JSON 最大 64 KiB；
- revision 乐观并发保存。

### 5.2 兼容策略

| 场景 | 行为 |
|---|---|
| 没有运行时文档 | 继续继承构建期 `store.config.ts` 运费配置 |
| 旧版 `{ label, amountCents }` 费率 | 继续通过 `normalizeRate` 归一化为 flat |
| 已保存 schema 3 文档 | 无需迁移，洲级功能上线前后含义不变 |
| 损坏或无法理解的文档 | fail closed；实物订单不进入支付 |
| 损坏文档修复 | 沿用 raw value fingerprint 的受保护替换，不绕过并发保护 |
| 两个 Admin 标签页同时保存 | revision 不匹配时冲突，不覆盖另一标签页的新值 |
| 功能回滚 | 已保存文档仍只是 ISO 国家列表，旧代码可以继续读取 |

### 5.3 明确不变更

- 不新增 `regions`、`shipping_templates` 或 `shipping_zone_countries` 表。
- 不把 `region:asia` 等表单 token 写入 D1。
- 不增加 `schema = 4`。
- 不操作远程 D1。

---

## 6. 目标实现结构

计划新增：

```text
src/features/shipping/regions.ts
src/features/shipping/regions.test.ts
```

`regions.ts` 只承担静态映射和表单目的地展开，不依赖 D1、Astro、Cloudflare 或支付 SDK。建议出口：

```ts
export interface RegionOption {
  token: string;
  label: string;
  codes: readonly string[];
}

export const REGION_OPTIONS: readonly RegionOption[];

export function isRegionToken(value: string): boolean;
export function expandDestinationTokens(values: string[]): string[];
```

最终函数签名可按现有代码风格微调，但必须满足：

- 输出仅包含大写 ISO alpha-2 和单独存在的 `*`；
- 展开顺序稳定、结果去重；
- 未知 token 原样交给现有校验报错，不被静默忽略；
- 纯函数、可单测、无运行时外部请求。

计划修改：

- `src/features/shipping/settings.ts`
  - 在 `parseShippingForm` 的目的地解析边界展开洲级 token；
  - 保留现有 model、校验、错误路径和 revision 语义。
- `src/pages/admin/shipping.astro`
  - 在国家多选框中增加洲级快捷选项及简短说明；
  - 保持无 JavaScript 可用。
- 现有 calculator / checkout / Stripe 文件
  - 仅当回归测试或验收发现明确缺口时做最小修改。

数据流：

```text
Admin 选择国家 / 洲 / Rest of world
  → parseShippingForm 展开并去重
  → validateShippingDocument 校验全部不变量
  → 保存为 ISO 国家数组
  → effective shipping config
  → quoteShipping 服务端报价
  → 站内支付或 Stripe 单国锁定
```

---

## 7. 分阶段实施步骤

### 阶段 A：先补回归测试，锁定现有正确行为

目标：在增加洲级映射前，先为核心计费与结账安全建立可重复执行的行为基线。

主要文件：

- `src/features/shipping/calculator.test.ts`
- `src/features/shipping/settings.test.ts`
- `src/features/payments/stripeCountries.test.ts`
- `test/integration/shipping.mjs`
- 必要时补充 checkout 相关现有测试文件

测试内容：

1. 显式国家命中、大小写归一化、catch-all 回退、无配送区返回空选项。
2. 固定价、重量分段、包装重量只加一次、分段边界与超重。
3. 缺重量时固定价仍可报价，重量服务被省略。
4. 门槛 -1、等于门槛、门槛 +1 三种最小货币单位边界。
5. pickup-only 不生成免费配送；缺重量 / 超重不能借包邮绕过。
6. `FREE_SHIPPING_LABEL` 冲突、重复国家、重复标签、catch-all 位置与排他性。
7. 配置 absent / valid / invalid、schema 兼容、revision 冲突和 JSON 上限。
8. Stripe 单国锁定、大小写、非配置国家、非法代码和不支持国家。
9. 结账请求篡改国家、label、金额或配送方式时，服务端不得接受伪造报价。
10. 不可配送、无可用服务、数字购物车和混合购物车的行为一致。

阶段出口：已有行为有测试保护；若测试暴露真实 bug，先记录并做最小修复，不带着未知基线进入洲级开发。

### 阶段 B：实现洲级映射纯函数模块

目标：提供显式、稳定、可测试的地区代码表和展开函数。

工作项：

1. 新建 `regions.ts`，定义首批 7 个地区选项。
2. 所有代码通过 `countries.ts` 的 ISO 目录校验。
3. 明确 Southeast Asia 列表以及跨洲国家、属地的固定归类。
4. 实现展开、去重、大小写归一化、catch-all 与未知 token 处理。
5. 新增 `regions.test.ts`：
   - 每个地区非空；
   - 地区内无重复代码；
   - 所有代码均在 `COUNTRY_CODES` 中；
   - Southeast Asia 与预期列表一致；
   - 多地区、地区 + 单国、重复输入正确去重；
   - 展开不修改输入数组；
   - `*` 和非法 token 不被伪装成真实国家。

阶段出口：纯函数测试通过，不改变任何已保存文档。

### 阶段 C：接入 Admin 与表单解析

目标：商家可在现有目的地选择器中使用洲级快捷选项，并安全保存。

工作项：

1. 在 `shipping.astro` 的目的地多选框中渲染地区选项，与 Rest of world、具体国家形成清晰分组。
2. 在 `parseShippingForm` 中于校验前展开地区 token。
3. 保留具体国家与地区混合选择的并集语义。
4. 展开后执行跨区重复、国家上限和 catch-all 排他校验。
5. 校验失败时保留已输入的配送区名称、国家、费率、门槛和重量分段，不清空表单。
6. 保持 add / remove / move zone、add / remove rate、add / remove band 在无 JavaScript 时可用。
7. 保持 revision 冲突、损坏配置 fingerprint 替换和缺重量商品阻断逻辑不变。
8. 增加 form parser 测试：地区展开、重复、上限、非法 token、错误回显模型与旧国家数组兼容。

阶段出口：保存到 D1 的仍是纯 ISO 代码；重新打开页面后报价结果与保存前一致。

### 阶段 D：核查并修复结账 / Stripe 缺口

目标：所有购买入口共享同一报价，不因支付轨道不同而漂移。

工作项：

1. 对比购物车、Buy now、站内地址页和 JSON checkout 的 quote 输入。
2. 确认商品小计采用折前口径，支付优惠不反向影响包邮。
3. 确认所有重量均来自 `shipmentWeightFor` 的 D1 行解析。
4. 确认地址页按国家预报价只是展示，最终提交仍由服务端重算。
5. 确认伪造 label / amount / delivery method 不会进入订单快照或支付金额。
6. 确认无选项时实物订单在库存预留和支付会话创建之前被阻断。
7. 确认 Stripe Session 只锁定报价国，且 Stripe 不支持国家在创建会话前失败。
8. 只有发现可复现缺口时才修改生产代码；每个修复必须附带先失败、后通过的测试。

阶段出口：站内轨道与 Stripe 对同一国家、同一购物车得到相同运费与包邮资格。

### 阶段 E：浏览器验收、质量门禁与文档

目标：用本地真实页面覆盖关键商家和买家路径，并留下可复核结果。

工作项：

1. 准备仅用于本地 D1 的测试商品、重量、配送区和模拟支付设置。
2. 验收 Admin：国家、洲、catch-all、无 JS 行操作、错误保留、重复国家和并发冲突。
3. 验收买家：国家切换、运费选择、门槛边界、不可配送、缺重量、超重、自提、数字商品。
4. 验收站内 Demo / 模拟 OpenNode 链路，不发生真实扣款。
5. Stripe 国家约束必须通过纯函数与集成测试验收；如具备 Stripe test keys，再补托管页测试模式浏览器验收，不使用真实卡或生产密钥。
6. 运行 targeted tests、全量单测、类型检查、构建和相关集成测试。
7. 更新 `UPDATE.md` 与 `todolist.md`，记录实际结果、未执行项和已知环境限制。
8. 不提交、不部署、不操作远程 D1，除非用户另行明确要求。

---

## 8. 验收测试矩阵

| 编号 | 场景 | 操作 | 预期结果 |
|---|---|---|---|
| A01 | 日本单国区 | JP 地址报价 | 只使用日本区费率，不匹配其他国家区 |
| A02 | 美国 / 北美洲 | US 地址报价 | 洲级展开后命中包含 US 的配送区 |
| A03 | 欧洲非单一国家 | 分别使用 DE、FR | 两国命中同一 Europe 区并得到相同配置规则 |
| A04 | 东南亚 | 分别使用 SG、MY | 两国命中 Southeast Asia 展开后的国家集合 |
| A05 | 地区 + 单国重复 | 同时选择 Europe 与 DE | 保存后 DE 去重，不产生重复国家错误 |
| A06 | 跨区重复 | 两个区最终都包含 JP | 保存被拒绝，并指出重复国家 |
| A07 | Rest of world | 使用未被显式区覆盖的可配送国家 | 回退到最后一个 `*` 区 |
| A08 | catch-all 混选 | `*` 与国家或洲同时选择 | 保存被拒绝 |
| A09 | 不可配送 | 无显式匹配且无 catch-all | 实物订单无配送选项，支付被阻断 |
| A10 | Stripe 不支持国家 | 对不支持集合中的国家发起 Stripe | Session 创建前失败，不留下预留 |
| B01 | 包邮门槛 -1 | 小计比门槛少 1 个最小货币单位 | 不出现 Free shipping |
| B02 | 包邮门槛等于 | 小计等于门槛 | 出现 0 元 Free shipping |
| B03 | 包邮门槛 +1 | 小计比门槛多 1 个最小货币单位 | 出现 Free shipping |
| B04 | 支付优惠 | 使用优惠码改变支付端折扣 | 包邮资格仍按折前商品小计，不反算 |
| B05 | 篡改包邮标签 | 请求伪造 `Free shipping` 或金额 | 服务端重报价，不接受伪造值 |
| C01 | 重量分段下边界 | 重量恰好等于分段上限 | 命中该分段 |
| C02 | 重量分段上边界 | 比分段上限多 1 克 | 命中下一分段；无下一分段则超重 |
| C03 | 包装重量 | 多商品、多数量订单 | 包装重量只加一次 |
| C04 | 缺重量 + 固定价 | 实物行无重量但区中有 flat | flat 可报价，weight 服务标记 missing_weight |
| C05 | 缺重量 + 仅重量费率 | 实物行无重量 | 无可配送服务，支付阻断，不生成包邮 |
| C06 | 超重 + 仅重量费率 | 超过最后有限分段 | 服务标记 overweight，支付阻断，不生成包邮 |
| C07 | pickup-only | 达标订单只有自提服务 | 可提供自提，但不生成免费 delivery |
| C08 | 数字商品 | 全数字购物车 | 绕过配送，不因无重量被阻断 |
| C09 | 混合购物车 | 数字 + 实物商品 | 只对实物行计算重量和配送 |
| D01 | 国家切换 | 地址页从低价国家切换到高价国家 | 展示对应国家报价，提交按新国家重算 |
| D02 | 错国家费率 | 提交另一国家的运费选项 | 拒绝或要求重新选择，不按低价扣款 |
| D03 | Stripe 地址漂移 | 报价国与 Stripe 收货国尝试不同 | Session 仅允许报价国，无法漂移 |
| D04 | 支付轨道一致性 | 同一购物车站内 / Stripe 报价 | 商品小计、运费和包邮资格一致 |
| E01 | Admin 无 JS | 增删配送区、费率、分段并使用洲选项 | 所有结构操作可用，输入不丢失 |
| E02 | 表单错误 | 提交缺名称、重复国家等错误 | 显示具体错误并保留其他输入 |
| E03 | revision 冲突 | 两个标签页先后保存 | 后保存者收到冲突，不覆盖新配置 |
| E04 | 损坏配置 | 写入无效运行时文档后访问 checkout | fail closed，实物支付阻断 |
| E05 | 旧配置 | 无运行时文档或旧 flat rate 形状 | 继续按兼容逻辑工作 |

---

## 9. 质量门禁

按实施进度执行，不以单个 happy path 代替全量验证：

```powershell
npm test
npm run check
npm run build
node --experimental-strip-types test/integration/shipping.mjs
node --experimental-strip-types test/integration/guest-access.mjs
node --experimental-strip-types scripts/check-stripe-countries.mjs
npm run verify
```

门禁记录要求：

- 报告实际执行命令与通过 / 失败结果，不把“未运行”写成“通过”。
- `npm run verify` 中的 `test/integration/d1-integration.sh` 在当前 Windows / BusyBox 环境存在既有测试载具阻塞：本地 Worker 可能未在就绪窗口内监听。
- 若该既有阻塞复现，应明确区分代码失败与环境失败，并在 WSL 或 CI 补跑；不得宣称全量 verify 全绿。
- 浏览器验收必须记录使用的本地轨道和测试数据，不能把本地模拟支付描述成真实支付成功。
- 本地测试配置不得写入生产 D1。

---

## 10. 风险与控制

| 风险 | 控制方式 |
|---|---|
| 地区归属存在争议 | 使用显式静态表；Europe 明确不是 EU；跨洲与属地归类集中在单一模块并测试 |
| 地区展开后超过国家上限 | 原始输入限流，展开后校验；超限报错而非静默截断 |
| 地区与单国或其他区重复 | 先展开去重，再运行现有跨区唯一性校验 |
| 洲级 token 泄露到存储或结账 | parser 边界全部展开；保存文档和 calculator 只接受 ISO / `*` |
| 包邮绕过缺重量或超重 | 只有真实 delivery resolved 才合成包邮；pickup 不计入 |
| Stripe 地址切换造成低价运费 | Session 仅允许报价国，非法或不支持国家在创建前拒绝 |
| 客户端篡改报价 | 服务端从 D1 和运行时配置重算，标签与金额不可信 |
| 新 UI 破坏无 JS 工作流 | 使用原生多选和表单 action，不依赖客户端脚本 |
| 旧配置回归 | schema 不变，旧 flat rate 与 absent / invalid 状态均有测试 |
| 为“完整性”过度重构 | 只有测试证明存在缺口才改 checkout / Stripe；不引入新模板引擎 |
| 验证结果被环境问题混淆 | 分开记录 targeted、integration、build 与已知 D1 载具限制 |

---

## 11. 交付物

1. 洲级映射纯函数模块及单元测试。
2. Admin 洲级快捷目的地和 form parser 接入。
3. calculator / settings / Stripe / checkout 的回归测试补强。
4. 仅在发现缺口时产生的最小结账修复及对应测试。
5. 本地浏览器验收矩阵结果。
6. 测试、类型检查、构建和集成测试的实际结果。
7. 更新后的 `UPDATE.md` 与 `todolist.md`。

---

## 12. 完成定义（Definition of Done）

只有同时满足以下条件，P5 才能标记完成：

- [ ] 商家可以按国家、洲级快捷目的地和 Rest of world 配置配送区。
- [ ] 地区在保存时展开为 ISO 代码，存储中没有地区 token。
- [ ] 旧构建期配置和现有 schema 3 文档无需迁移即可继续使用。
- [ ] 固定价、重量、自提和包装重量的既有行为无回归。
- [ ] 满额包邮按折前商品小计判断，门槛 -1 / 等于 / +1 均正确。
- [ ] 包邮不会因 Stripe 优惠码反算，也不会绕过缺重量、超重或 pickup-only 限制。
- [ ] 不可配送目的地和无可用配送服务的实物订单被安全阻断。
- [ ] 客户端篡改国家、label、金额、重量或配送方式不能改变服务端定价。
- [ ] 站内轨道与 Stripe 使用一致的运费和包邮资格。
- [ ] Stripe Session 锁定报价国，不支持国家在创建会话前被拒绝。
- [ ] Admin 无 JavaScript 流程、错误输入保留、重复国家和 revision 冲突均通过验收。
- [ ] 全数字与混合购物车行为正确，P4 Guest Checkout 不回归。
- [ ] 相关单测、类型检查、构建和可运行的集成测试通过；环境阻塞已明确记录。
- [ ] `UPDATE.md` 与 `todolist.md` 已按实际结果同步。
- [ ] 未经用户明确要求，不提交、不部署、不操作远程 D1。

---

## 13. 后续顺序

P5 完成后，核心开发顺序保持：

1. **P6 Notification / Email**：真实 ESP 投递、订单 / 支付 / 发货 / 退款 / 数字下载通知、失败重试闭环。
2. **P7 Tax Module（轻量版）**：按国家配置固定税率与是否含税，并明确进口关税提示。
3. 生产真实支付密钥和默认支付轨道配置属于上线运营任务，不是 P5 的开发前置条件。
