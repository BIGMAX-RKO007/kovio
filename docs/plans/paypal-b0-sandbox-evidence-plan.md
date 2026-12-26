# PayPal Sandbox B0 取证设计（已执行）

> 状态：**B0 已执行完成（2026-12-23）**。D1–D6 全部确认；隧道选用 webhook.site 临时捕获；`Kovio Sandbox` app 已创建、webhook 已注册并收取真实事件、阶段 1–4 探针已跑完；脱敏 fixtures 已落盘 `test/fixtures/paypal/`（含 README），实测结论已回写 [paypal-migration-plan.md](./paypal-migration-plan.md) §3.2/§3.4/§4/§5。未观察项见迁移计划 §4 结论 10。
> 上游依据：[paypal-migration-plan.md](./paypal-migration-plan.md) §3、§4、§7、§9；[payment-provider-decision.md](../payment-provider-decision.md) §3。
> 当前动作边界：仅动了沙箱 app/webhook 与 `test/fixtures/paypal/` fixtures、两份计划文档；无代码改动、无生产配置改动、未触 Live 区；临时 webhook 与原始捕获已清理。

---

## 1 目标与边界

### 1.1 目标

把迁移计划 §4 中 B0 的 8 项 E3 问题用沙箱实测降为 E1 证据，并形成可供 B2/B3 直接引用的结论与脱敏样例：

1. `PAYMENT.CAPTURE.REFUNDED` 的 `resource` 结构与退款累计口径——**B3 开工前必须有结论**。
2. `PAYMENT.CAPTURE.COMPLETED` 中 `supplementary_data.related_ids.order_id` 是否稳定存在及兜底路径。
3. capture 重复调用的 HTTP 状态码/错误码，以及 `PENDING`/`DENIED` 的状态字段与错误映射。
4. 已部分退款后再调全额退款接口的行为（省略金额 vs 传原总额）及退款响应状态。
5. `application_context.locale` 合法格式（7 个站点语言）与 `NO_SHIPPING` + 运费 breakdown 是否被受理。
6. 跳转链接 `rel` 全集：`approve` 与 `payer-action` 分别在何种流程出现。
7. 事件名可用性：`PAYMENT.CAPTURE.DENIED`、`PAYMENT.CAPTURE.DECLINED`、`CHECKOUT.PAYMENT-APPROVAL.REVERSED` 是否可订阅（Dashboard 标签只作线索，精确事件名以官方文档与阶段 4 API 回读为准）。
8. 订单各状态（CREATED/SAVED/APPROVED/PAYER_ACTION_REQUIRED/COMPLETED）下订单 `status` 与 capture `status` 的组合。

### 1.2 非目标

- 不写 adapter 代码，不进 B1/B2/B3，不部署，不改任何生产设置。
- 不验证沙箱证明不了的商务能力：guest 卡收单、真实结算账户、币种覆盖、企业账户审核通过与否（§9 前置条件另行确认）。
- 不触 Live：所有操作位于 Developer Dashboard 的 Sandbox 模式；若页面出现 Live 标识立即停止并回退。

---

## 2 控制台只读侦察基线（2026-12-22）

侦察全程只看不存：仅打开页面和弹窗，未创建 app、未添加 webhook、未保存任何设置。（侦察日期 2026-12-22，草案日期 2026-12-23，两处日期指代不同，不予统一，见 §10 R3 并入说明。）

| 区域 | 现状 |
|---|---|
| 模式 | Dashboard 处于 Sandbox 模式（顶部有 Sandbox/Live 切换与 "You're in sandbox mode" 提示） |
| 现有 app | 已有一个 **Default Application**（控制台显示 12/22/26 晚创建），REST API apps 列表共 1 个；Client ID 已存在，Secret 默认打码，本文不记录完整值 |
| Default app 绑定账户 | 沙箱商家账户 `sb-7yty…938@business.example.com`，区域 C2；其密码在 app 页打码显示 |
| Default app 功能 | 默认勾选较全（Expanded Checkout、Apple Pay/Google Pay、Subscriptions、Invoicing、Payouts、Payment links、JS SDK v6 等）；对 B0 的 Orders v2 调用而言这些开关不构成前置条件 |
| 沙箱账户 | 共 2 个自动生成账户：上述 Business（Default，绑 1 个 app）+ Personal 买家号 `sb-6bdi…444@personal.example.com`（C2，未绑 app） |
| Webhook | 该 app 下**尚未配置任何 webhook**（上限 10 个）；Add Webhook 弹窗为「Webhook URL + 事件大列表勾选」 |
| Webhook Simulator | 存在：填 URL、选事件类型、Send Test 发 mock payload。官方注明 mock 事件不能验签、不能重发、看不到明细，只能预览结构 |

侦察中对事件清单的初步核对（Dashboard 用人类可读标签展示选项，**标签不能当作精确事件名**；精确事件名以官方 Webhook event names 页与注册后 API 回读为准，见 §4 阶段 4）：

- capture 系列标签：completed / pending / **denied 与 declined 两者都出现** / refunded / reversed。
- Checkout 系列标签：order approved / completed / declined / saved / voided 等。
- 官方文档 Orders V2 小节可订阅的精确事件名只有 `CHECKOUT.ORDER.APPROVED`、`CHECKOUT.ORDER.COMPLETED`（仅 marketplace/platform 使用）、`CHECKOUT.PAYMENT-APPROVAL.REVERSED`（官方页现行版更新于 2026-11-30）；Dashboard 标签中的 declined / saved / voided 不能直接映射为 `CHECKOUT.ORDER.*` 事件名。
- `CHECKOUT.PAYMENT-APPROVAL.REVERSED`：官方页确实列有该事件，但按 `payment-approval` 在 Dashboard 搜索无结果，疑似标签不同名；是否可订阅、对应哪个标签，以阶段 4 API 回读定性，不预设不存在（见 D4）。

---

## 3 设计选择（确认结论）

### D1 用现成 Default Application，还是新建专用 app

| 方案 | 说明 |
|---|---|
| A. 直接用 Default Application | 零设置，立即可用；但名称通用、功能默认全开，凭证与 PayPal 默认演示流共用，后续不好单独停用/轮换 |
| B. 新建专用 app（已确认） | 名称定为 `Kovio Sandbox`，类型选 **Merchant**（Accept payments as a merchant），绑定现有 Business 沙箱账户；表单仅三项（App Name / Type / Sandbox Account）。符合迁移计划 §7「建 PayPal sandbox app」的字面要求，secret 与 webhook 可独立管理、独立回收 |

新建专用 app 本身仍在 Sandbox 内，不涉及 Live 商务审核。**已确认选 B**；不选 B 的代价是 Default app 被 B0 与未来 B5 生产沙箱验证共用，停用边界不干净。

### D2 真实 webhook payload 如何收集（影响第 1、2 项证据强度）

| 方案 | 说明 |
|---|---|
| A. 临时公网监听器收真实事件（已确认采用，隧道工具待定） | 在本机起一个只记录不验签、收到即回 200 的小接收器，用隧道暴露 HTTPS 公网地址，把该地址注册为沙箱 webhook；跑完真实交易后删除 webhook 并关闭隧道。payload 是真实交易产生的，最能回答第 1、2 项 |
| B. 只用 Webhook Simulator | mock payload 只能看结构，且无法验签/重发/看明细；第 1 项「单次额还是累计」的结论强度不足 |
| C. 推迟到 B5 | B0 只做 API 响应取证，真实事件 payload 等生产沙箱窗口才看；与计划「B3 前第 1 项必须有结论」冲突，需接受 B3 退款同步设计后置返工风险 |

**已确认采用 A**，不选 B/C（除非隧道方案最终无法落地，届时回议降级并在结论里标注证据等级）。前提：先定隧道工具——本机未安装 `cloudflared`、`ngrok`（2026-12-23 本地命令核查无结果）；候选为①用户授权安装 `cloudflared` 临时 quick tunnel（用完即关），②现成公网捕获服务（如 webhook.site，仅收沙箱测试流量、不填任何凭证、用完删除）。接收器只处理沙箱测试流量、只绑本机回环、收到即回 200 并在临时目录落原始 body + headers（headers 只在临时捕获中保留，入 fixtures 时只留名称）；原始捕获脱敏后再入 fixtures。

### D3 买家 approve 由谁操作

create 订单拿到 `approve` 链接后，需要用 Personal 沙箱买家号登录sandbox 收银台点批准。登录时可能出现验证码/风控页。**已确认**：agent 负责到「生成 approve 链接」为止，登录与点批准由**用户本人**完成（用户在场时 agent 可代操作页面，验证码由用户过）；agent 不代填密码。买家密码只在页面点显示输入，不经聊天明文传递、不落盘。

### D4 `CHECKOUT.PAYMENT-APPROVAL.REVERSED` 的可订阅性以 API 回读为准

官方 Webhook event names 页 Orders V2 小节列有该事件（见 §2），但侦察时按 `payment-approval` 搜索 Dashboard 无结果，疑似标签不同名。**已确认处理**：

1. 阶段 0 注册时先按目标清单订阅；若 Dashboard 找不到对应标签，用 Webhooks API 按官方精确事件名注册/核对。
2. 阶段 4 用 `GET /v1/notifications/webhooks` 回读精确 `event_types[].name` 定性，排除标签误判。
3. 若回读确认不可订阅：从订阅清单删除该假设，批准被撤销的兜底改由「APPROVED 后 capture 失败/拒绝事件（`PAYMENT.CAPTURE.DENIED` / `DECLINED`）」+ 对账清扫到期释放承担，不引入不存在的 `CHECKOUT.ORDER.DECLINED` 假设；迁移计划 §4 表格与 §8.2 用例相应改写，B3 不得假设该事件会到达。

### D5 卡支付 / APM 的 `payer-action` 是否纳入本轮 B0

第 6 项的完整回答可能需要 guest 卡或 APM 流程触发 `payer-action`，沙箱侧可用 Testing Tools 的测试卡（Developer Dashboard 首页有 Test credit cards 入口）。**已确认**：本轮先以 PayPal 账户流跑通并记录 `approve`；`payer-action` 作为**非阻塞加探**——若用测试卡能轻易诱发则记录，若诱发成本高则标注未观察、非阻塞。B2 提取逻辑保持 approve 优先、payer-action 兜底且「两者都缺才抛错」，不因 B0 未观察到而删该分支。

### D6 fixtures 目录与脱敏口径

按迁移计划 §7：产物落 `test/fixtures/paypal/*.json`。脱敏规则（§6 详述）已确认：金额/币种/状态/错误码保留原样；各类 PayPal ID 用保持交叉引用的占位符替换；邮箱、姓名、地址、电话全部剔除或占位；approve/payer-action URL 保留 host/path 形态、仅把 token 值替换为占位符（如 `https://www.sandbox.paypal.com/checkoutnow?token=ORDER_ID_1`，token 即订单号，供 B1/B2 提取逻辑断言）；Authorization 头、access token、client secret、webhook_id 永不入样例。

---

## 4 执行流程设计（确认结论已并入，待开工指令）

### 阶段 0 准备与护栏

- 确认页面处于 Sandbox 模式；所有 API 调用基地址固定为 `https://api-m.sandbox.paypal.com`，脚本显式拒绝非 sandbox 域名。
- 按 D1 新建 `Kovio Sandbox` 专用 app；按 D2 确认的隧道方案起临时监听器并注册 webhook，**注册时即按阶段 4 目标清单勾选订阅**（含 `CHECKOUT.PAYMENT-APPROVAL.REVERSED`：Dashboard 可选则勾选，找不到对应标签则用 Webhooks API 按精确名注册），否则阶段 1–3 的真实交易可能收不到对应事件。
- 凭证只从页面复制到本地进程环境变量，用完即弃：不写进仓库、不写进本文档、不在聊天中回显。access token 只存内存（数小时过期），同样不落盘。
- 原始响应先存临时目录（仓库外的本地临时路径），脱敏后再复制进 `test/fixtures/paypal/`。

### 阶段 1 OAuth 与创建订单探针（对应第 5、6 项前半）

- `POST /v1/oauth2/token`（client_credentials）取 sandbox token，验证 OAuth 通路。
- 依次创建订单并记录请求/响应（每种变体一张沙箱订单，互不干扰）：
  1. 基线单：USD、`intent: CAPTURE`、仅 `item_total`、`shipping_preference: NO_SHIPPING`。
  2. 行项目单（补充探针）：带 `items[]`（`name`、`quantity` 字符串、`unit_amount`），USD 与 JPY 各一，验证 `unit_amount × quantity = item_total` 的校验（含 JPY 零小数）。
  3. 运费单：breakdown 含 `shipping` 且仍用 `NO_SHIPPING`，验证「只有运费金额」组合是否被受理（第 5 项）。
  4. 税额单：`tax_total` 为正（exclusive 口径），验证 breakdown 校验与回显。
  5. inclusive 形态单（补充探针）：不传 `tax_total`、`total = item_total + shipping`（迁移计划 §3.2 对含税单的设计），确认被受理。
  6. JPY 单：无 `items[]` 的零小数金额字符串格式。
  7. locale 矩阵：7 个站点语言各一单，先用下划线口径（`en_US`、`ja_JP`、`de_DE`、`fr_FR`、`it_IT`、`es_ES`、`pt_BR`）；若被拒再试连字符口径，记录 PayPal 实际接受格式（第 5 项）。
  8. create 幂等探针（补充探针）：同一 `PayPal-Request-Id` + 同一请求体重复 `create`，记录是否返回同一 order id（B2 创建幂等设计依赖此行为）。
- 每单记录响应 `links` 的全部 `rel`（第 6 项前半：纯 PayPal 账户流应只有 `approve`）。

### 阶段 2 approve / capture 状态探针（对应第 2、3、6、8 项）

- 对基线单：批准前 `GET /v2/checkout/orders/{id}`（预期 CREATED），用 Personal 买家号打开 `approve` 链接完成批准（见 D3）；批准后立即 GET（预期 APPROVED），再 `POST .../capture`（`PayPal-Request-Id` = order id）。
- capture 完成后再 GET 订单 + GET capture，记录订单 `status` 与 capture `status` 组合（第 8 项）；重复 capture 拆两组记录（第 3 项）：① 同 `PayPal-Request-Id` + 同请求体重放，记录是回放原成功响应还是返回错误；② 换新 key（或不带 key）重复 capture，记录 HTTP 状态码与错误 `name`（验证计划假设的 `ORDER_ALREADY_CAPTURED`）。B2/B3 幂等设计以这两组实测为准，不得混为一谈。
- `PENDING`/`DENIED` 诱发（加探）：用测试卡 declined 场景或买家资金来源失败场景各试一次；诱发不出则标记未观察，不强行构造（第 3、8 项的 SAVED、PAYER_ACTION_REQUIRED 同理）。

### 阶段 3 退款探针（对应第 1、4 项，B0 核心）

在已捕获的沙箱订单上依次（**每笔部分退款后额外记录两份 GET 作为累计口径第二依据**：`GET /v2/checkout/orders/{id}` 观察 `purchase_units[].payments.refunds[]` 是否列出各笔退款；`GET /v2/payments/captures/{id}` 观察 capture 状态及是否含累计退款字段）：

1. 部分退款一笔小额，记录退款响应状态与结构。
2. 对另一笔已捕获订单：部分退款后，再分别试「省略金额退款」与「传原总额退款」，记录哪种被拒、拒绝码为何（第 4 项）。
3. 基线全额退款一笔。
4. 对照监听器收到的每次 `PAYMENT.CAPTURE.REFUNDED` 事件 `resource`：是 refund 对象还是 capture 对象、capture/order id 在哪个字段、金额是单次额还是累计额（第 1 项），并与每步 GET order/capture 回读互证。据此定稿累计推导算法：取 capture 的累计退款字段，或在同步层按事件金额累加。

阶段 3 结束若第 1、4 项仍无结论，**停止**，不进 B1/B2/B3，先回来沟通降级方案。

### 阶段 4 事件名与订阅回读（对应第 2、7 项）

- `GET /v1/notifications/webhooks` 回读该 app 的 webhook 列表，记录精确 `event_types[].name`，与 §4 计划清单逐个对齐；特别确认 `PAYMENT.CAPTURE.DENIED`/`DECLINED` 并存情况与 `CHECKOUT.PAYMENT-APPROVAL.REVERSED` 是否可订阅（D4）。阶段 0 注册时已按目标清单订阅，此处只做回读确认与增删。
- 目标订阅清单（以回读为准增删）：`CHECKOUT.ORDER.APPROVED`、`PAYMENT.CAPTURE.COMPLETED`、`PAYMENT.CAPTURE.PENDING`、`PAYMENT.CAPTURE.DENIED`、`PAYMENT.CAPTURE.DECLINED`、`PAYMENT.CAPTURE.REFUNDED`、`PAYMENT.CAPTURE.REVERSED`，以及 `CHECKOUT.PAYMENT-APPROVAL.REVERSED`（官方 Orders V2 有列；可订阅则订阅并记录对应标签/精确名，不可订阅则按 D4 删除假设）。
- 验签探针（补充探针，支撑 B1/B3 的 400/5xx 错误分类）：用真实事件的 headers + raw body 调 `POST /v1/notifications/verify-webhook-signature`，原样预期 `verification_status=SUCCESS`；再分别篡改 body、头（含 webhook_id 不匹配情形）预期 `FAILURE`，记录验签 API 的响应形态与错误码。webhook_id 只在运行时使用，不入样例。
- Simulator 的 mock payload 只作结构对照，样例文件中必须标注来源（真实事件 / simulator），不得混用。

### 阶段 5 收尾与回写

- 脱敏并落样例到 `test/fixtures/paypal/`（§6 文件清单）；删除临时监听 webhook、关闭接收器与隧道；本地临时原始捕获删除。
- 更新迁移计划 §4 八项结论，并同步 §3.2（locale 口径、NO_SHIPPING）、§3.4（退款金额口径、未落定策略）、§5（状态机组合依据）中被 B0 证据改写的部分。
- 沙箱 app 本身可保留供 B5 复用；若过程中出现 secret 回显，立即在控制台轮换（Add Second Key 流程）。

---

## 5 八项取证矩阵

| # | 问题 | 操作（阶段） | 证据样例 | 影响章节 |
|---|---|---|---|---|
| 1 | REFUNDED 事件结构与累计口径 | 部分退款→再退剩余，对照事件与每步 GET order（`payments.refunds[]`）/GET capture 回读（阶段 3） | `webhook-payment-capture-refunded-*.json` | §4 退款行、§3.4、B3 前置门控 |
| 2 | COMPLETED 关联字段稳定性 | capture 完成后看真实 COMPLETED 事件（阶段 2/3） | `webhook-payment-capture-completed.json` | §4 COMPLETED 行兜底链 |
| 3 | 重复 capture 错误码；PENDING/DENIED 字段 | 同 key 重放 vs 异 key 重复 capture；测试卡拒绝场景（阶段 2） | `capture-duplicate*.json` | §4、§5 状态机 |
| 4 | 部分退款后再全额退款行为 | 省略金额 / 传原总额两种试探（阶段 3） | `refund-*.json` | §3.4 退款金额口径 |
| 5 | locale 格式 ×7；NO_SHIPPING+运费 | locale 矩阵 7 单；运费单（阶段 1） | `order-create-*.json` | §3.2 locale 映射表 |
| 6 | approve / payer-action 何时出现 | 记录各单响应 links；加探测试卡流（阶段 1/2） | `order-create-*.json` | §3.2 步骤 3 |
| 7 | 事件名可用性 | Dashboard 清单 + API 回读（阶段 4） | 订阅清单回读记录 | §4 订阅清单、§8.2 用例 |
| 8 | 各状态 order/capture status 组合 | CREATED→APPROVED→COMPLETED 全程 GET（阶段 2） | `order-get-*.json` | §5 清扫状态机 |
| 9（补充） | `items[]` 校验、inclusive 形态、create/capture 幂等、验签探针 | 行项目单/inclusive 单/同 key 重复 create（阶段 1）；同 key capture 重放（阶段 2）；真实事件验签三态（阶段 4） | `order-create-items.json`、`order-create-inclusive.json`、`capture-duplicate-same-key.json`、`verify-webhook-signature.json` | §3.2、§3.3、B1/B3 错误分类 |

---

## 6 产物与脱敏规则

计划落盘文件（`test/fixtures/paypal/`）：

- `order-create-baseline.json`、`order-create-shipping-breakdown.json`、`order-create-locale-matrix.json`、`order-create-items.json`、`order-create-inclusive.json`
- `order-get-created.json`、`order-get-approved.json`、`order-get-completed.json`
- `capture-completed.json`、`capture-duplicate.json`、`capture-duplicate-same-key.json`、`verify-webhook-signature.json`
- `refund-partial.json`、`refund-remaining.json`、`refund-full.json`
- `webhook-checkout-order-approved.json`、`webhook-payment-capture-completed.json`、`webhook-payment-capture-refunded-partial.json`、`webhook-payment-capture-refunded-final.json`（诱发成功才有 pending/denied 样例）
- 可选 `README.md`：说明占位符映射与每份样例的来源（真实事件 / simulator / API 响应）。

脱敏规则：

- 金额、币种、状态、错误码、字段名结构**保留原样**（它们就是证据）。
- PayPal 订单号、capture 号、退款号、交易号用同一占位符体系替换并保持跨文件引用一致（如 `ORDER_ID_1`、`CAPTURE_ID_1`、`REFUND_ID_1`、`TXN_ID_1`）。
- 邮箱、姓名、地址、电话、`payer_id` 全部剔除或占位；approve/payer-action URL 保留 host/path 与参数形态、仅把 token 值替换为对应订单占位符（如 `https://www.sandbox.paypal.com/checkoutnow?token=ORDER_ID_1`，token 即订单号），不整段删除，供 B1/B2 断言链接提取逻辑；其余查询参数中的凭证值同样占位。
- `Authorization`、access token、client secret、webhook_id、签名头实际值永不入文件；webhook 样例只保留头**名称**。
- 每份样例注明证据等级：真实沙箱事件 / API 响应 / simulator mock / 未观察。

---

## 7 风险与降级

| 风险 | 应对 |
|---|---|
| 临时监听器公网暴露 | 只收沙箱测试流量、绑回环、用完删 webhook 关隧道；原始捕获不进 git |
| 隧道工具未定/未安装 | 本机无 `cloudflared`/`ngrok`；开工前先定工具（授权安装或现成捕获服务），未定前不进阶段 0 |
| 买家登录被验证码/风控拦住 | D3：用户在场完成登录步骤；agent 不代填密码 |
| PENDING/DENIED/SAVED/PAYER_ACTION_REQUIRED 诱发不出 | 标记未观察；B3 用故障注入测试覆盖逻辑，结论里注明证据缺口，不假装实测过 |
| 沙箱账户区域 C2 对 locale/卡流结果有偏 | 结论标注账户区域；如关键项受区域影响，再议是否另建其他区域买家号 |
| secret 在操作中回显 | 不进聊天与文档；如已回显立即轮换沙箱 secret |
| 误触 Live | 每阶段开头核对 Sandbox 标识；脚本域名白名单只允许 sandbox |

---

## 8 验收与退出条件

- 第 1、4 项必须有基于真实事件/响应的结论（B3 门控），第 2、3、5、7、8 项有结论或明确标注未观察与降级处理，第 6 项至少 PayPal 账户流的 `approve` 有实证、`payer-action` 有结论或加探记录；补充探针（`items[]`/inclusive/幂等/验签）有结论或明确标注未观察。
- `test/fixtures/paypal/` 样例脱敏完成且无任何凭证残留；迁移计划 §4 及受影响小节已按证据回写。
- 临时 webhook 已删除、隧道已关、临时原始捕获已清理；生产配置与代码零改动（B0 批次定义）。
- 未达标时回退路径：只交阶段性证据矩阵，停在 B0，不带未定稿口径进 B3。

---

## 9 确认状态与剩余待定项

以下结论已经确认并入正文：

1. D1 已定：新建 `Kovio Sandbox`（Merchant 型，绑现有 Business 沙箱账户），不用 Default Application。
2. D2 已定：采用 A（临时监听收真实事件），不选 simulator-only／推迟 B5；隧道已选 **webhook.site** 临时公网捕获（零安装；仅收沙箱流量、无凭证、已清理）。
3. D3 已定：买家号由用户本人登录批准（用户在场时 agent 可代操作页面，验证码由用户过），agent 不代填密码。
4. D4 已定：以阶段 4 API 回读为准；若确认不可订阅，删除该假设并改由 capture DENIED/DECLINED + 清扫兜底，不引入 `CHECKOUT.ORDER.DECLINED` 假设。
5. D5 已定：`payer-action` 为非阻塞加探，B2 保留 approve 优先、payer-action 兜底逻辑。
6. D6 已定：fixtures 放 `test/fixtures/paypal/`，按 §6 脱敏（含 R4 的 approve URL 占位形态）。

执行状态（2026-12-23 完成）：

- [x] 隧道工具：选用 **webhook.site** 临时公网捕获（零安装；无凭证；用完删除）。
- [x] 阶段 0：创建 `Kovio Sandbox`（Merchant，绑定 `sb-7yty354775938@business.example.com (C2)`），Webhooks API 注册 8 个目标事件全部受理。
- [x] 阶段 1–4：订单创建变体 / locale 矩阵 / approve→capture / 重复 capture / 部分与全额退款（含省略金额与传原总额）/ 验签三态 全部完成；订单、退款、权限等结论见迁移计划 §4 结论 1–10。
- [x] 阶段 5：脱敏 fixtures 落盘 `test/fixtures/paypal/` + README；原始临时捕获清理；临时 webhook 删除；迁移计划 §3.2/§3.4/§4/§5 已回写。
- [ ] 未观察项（非阻塞）：`PAYMENT.CAPTURE.PENDING/DENIED/DECLINED` 投递、`payer-action`、`CHECKOUT.PAYMENT-APPROVAL.REVERSED` 实际投递、capture `PENDING/DENIED` 响应——后续沙箱/生产受控验证补。

---

## 10 审查意见与建议（已确认并入）

> 本节由审查补充，**已于 2026-12-23 确认并入上文正文 §1–§9**；保留为审查记录。并入时的三处修正：① R1 引用日期更正为官方页现行版（2026-11-30）且范围限定 Orders V2；② R3 不统一日期数值，改为标注指代（头部=草案日期，§2=侦察日期）；③ R5 的 capture 幂等拆为同 key 重放与异 key 重复两组。R2 的隧道工具选择仍待定（见 §9）。

### 10.1 需修正 / 明确的事实问题

- **R1（§2、D4）Checkout 事件清单与官方事件页不符**
  官方 Webhook event names 页（2026-09-10 更新）中 Checkout 相关可订阅的精确事件名只有：`CHECKOUT.ORDER.APPROVED`、`CHECKOUT.ORDER.COMPLETED`（仅 marketplace/platform 使用）、`CHECKOUT.PAYMENT-APPROVAL.REVERSED`（Orders API v2 小节）；**没有** `CHECKOUT.ORDER.DECLINED` / `SAVED` / `VOIDED`。§2 看到的「order approved / completed / declined / saved / voided」应是 Dashboard 的人类可读标签，不能当作事件名。建议：
  1. §2 改为「Dashboard 标签显示 order approved / completed / declined / saved / voided 等；精确事件名以阶段 4 API 回读为准」；
  2. D4 方案 1 的兜底删除 `CHECKOUT.ORDER.DECLINED` 假设，改为「capture 失败/拒绝事件（`PAYMENT.CAPTURE.DENIED` / `DECLINED`）+ 对账清扫到期释放」，最终以回读结果为准；
  3. 官方页**确实列了** `CHECKOUT.PAYMENT-APPROVAL.REVERSED`，只是 Dashboard 搜索 `payment-approval` 可能匹配不到人类可读标签，属于「疑似标签不同名」，阶段 4 回读即可定性，不必先假设它不存在。

- **R2（D2、§4 阶段 0）公网监听器缺少隧道工具前提**
  检查本机：**未安装 `cloudflared`，也未安装 `ngrok`**。D2-A 需先定隧道方案：
  1. 允许安装 `cloudflared`（推荐，临时 quick tunnel，用完即关）；或
  2. 用现成公网捕获服务（如 webhook.site），仅收沙箱测试流量、不填任何凭证、用完删除；或
  3. 退回 D2-B/C。
  另：PayPal webhook URL 需 HTTPS（443），监听器只绑回环、收到即回 200 并落原始 body + headers。

- **R3（头部、§2）日期不一致**：头部状态写「2026-12-23」，§2 侦察写「2026-12-22」（当前日期也是 2026-12-22），建议统一。

- **R4（D6、§6）approve URL 的脱敏方式**
  `?token=` 的值就是订单号，建议不要整段删除，而是保留占位形态 `https://www.sandbox.paypal.com/checkoutnow?token=ORDER_ID_1`（只替换真实值）。原因：B1/B2 单测要断言「从 `links` 提取 `rel=approve` 的 URL」，整段删掉就没有断言素材；其余敏感字段按 §6 规则剔除。

### 10.2 建议补充的取证探针（成本低、可减少 B2/B3 返工）

- **R5（§4 阶段 1）订单创建变体补三组**
  1. 带 `items[]` 的订单：验证 PayPal 对 `unit_amount × quantity = item_total` 的校验（含 JPY 零小数）；
  2. **inclusive 形态**：不传 `tax_total`、`total = item_total + shipping`（迁移计划 §3.2 对含税单的设计，需确认被受理）；
  3. `PayPal-Request-Id` 幂等行为：同 key 重复 `create`（是否返回同一 order）、同 key 重复 `capture`（回放成功还是返回错误）——B2/B3 幂等设计直接依赖该行为。

- **R6（§4 阶段 4）加验签探针**
  用真实事件的 headers + raw body 调 `POST /v1/notifications/verify-webhook-signature`：原样预期 `verification_status=SUCCESS`，篡改 body/头预期 `FAILURE`；顺带记录 PayPal 验签 API 的错误响应形态。B1/B3 的 400/5xx 错误分类依赖此结论。

- **R7（§4 阶段 3）部分退款后补两份 GET**
  每步部分退款后额外记录 `GET /v2/checkout/orders/{id}`（观察 `purchase_units[].payments.refunds[]` 是否列出各笔退款）与 `GET /v2/payments/captures/{id}`（观察 capture 状态及是否含累计退款字段），作为「累计退款口径」除 webhook 事件外的第二依据。

- **R8（§4 阶段 0）webhook 订阅时机**
  阶段 0 注册 webhook 时就按阶段 4 的目标订阅清单勾选（含 `CHECKOUT.PAYMENT-APPROVAL.REVERSED`，如 Dashboard 可选），否则阶段 1–3 跑真实交易时可能收不到对应事件；阶段 4 只做 API 回读确认精确事件名与增删。

### 10.3 对 §9 六个确认项的审查答复

| 项 | 审查意见 |
|---|---|
| D1 | **同意 B**：新建 `Kovio Sandbox`（Merchant 型，绑现有 Business 沙箱账户），与 Default Application 隔离 |
| D2 | **同意 A**（真实事件），但先按 R2 定隧道工具；不选 B/C |
| D3 | **你亲自登录批准**（或你在场时由我操作、验证码由你过）；密码不经聊天、不落盘，设计同意 |
| D4 | 同意以 API 回读为准；若确认不可订阅再按方案 1 修订，但兜底不写 `CHECKOUT.ORDER.DECLINED`（见 R1） |
| D5 | 同意 `payer-action` 作为**非阻塞加探**；B2 提取逻辑保留 approve 优先、payer-action 兜底，不因未观察到而删分支 |
| D6 | 同意放 `test/fixtures/paypal/` 并按 §6 脱敏；仅按 R4 保留 approve URL 的占位形态 |
