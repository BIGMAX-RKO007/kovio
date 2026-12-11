# 后台与关键路径测试计划（v1）

> 入口：[testing.md](testing.md)（状态、命令、分工先看那页）。
> 定位：[admin-test-matrix.md](admin-test-matrix.md) 是**覆盖清单**（要保证什么），本文件是**执行计划**（怎么保证）。
> 分工：脚本与文档由助手写；命令由**用户执行**；结果由助手对照断言**验收**。
> 纪律：脚本只在**本地夹具库**运行；生产侧只做只读请求。不提交、不部署，除非用户明确要求。

---

## 一、结论先行

| 事项 | 处置 | 理由 |
|---|---|---|
| Admin 逐页点选 E2E | **放弃** | 23 条路由、约 60 格，单人后台、UI 改版频繁，维护成本高于收益 |
| 后台视觉基线 | **放弃** | 视觉规范以前台 D5/D6 为准，后台不建第二套基线 |
| 后台 AAA 无障碍 | **放弃** | 单人使用，不对外 |
| 覆盖清单（A01–A14 / AX） | **保留** | 作为自动化脚本的断言来源，不另立需求 |
| 后台自动化脚本 | **新增 4 个** | 换掉逐页点选，变成可回归的哨兵 |
| 上线后冒烟 | **新增 1 段** | 部署后 10 秒确认关键 URL 活着 |
| 发版前人工放行 | **保留 10 项** | 机器测不了"是不是真的对"的那部分 |

---

## 二、五个脚本

| 编号 | 文件 | 命令 | 环境 | 覆盖矩阵用例 |
|---|---|---|---|---|
| S1 | `test/integration/admin-routes.mjs` | `npm run test:admin-routes` | 本地夹具 / 生产只读 | AX-01、AX-04、AX-05、AX-06、AX-08、A14-C04 |
| S2 | `test/integration/admin-actions.mjs` | `npm run test:admin-actions` | 本地夹具 | A02-C02、A03-C02、A05-C03/C04/C05、A10-C02、A11-C04、A12-C03、A13-C01/C02/C03 |
| S3 | `test/unit/money-invariants.test.mjs` | `npm test`（随单测） | 纯函数，无 IO | A05-C02/C04/C05/C06/C08、A11-C03 || S4 | `test/integration/faults.mjs` | `npm run test:faults` | 本地夹具 + 桩 | A11-C02、A13-C06，另加"cache purge 不可用"回归 |
| S5 | 扩展 `scripts/smoke.mjs` | `npm run smoke:status` | 生产只读 | 上线闸门（矩阵外新增） |

---

## 三、断言明细

### S1 路由 × 认证矩阵

脚本用 `glob` 枚举 `src/pages/admin/**/*.astro`（当前 23 条：18 静态 + 5 参数化），参数化路由的占位符从夹具 D1 取真实值。

| 编号 | 请求 | 期望 |
|---|---|---|
| R-01 | 未登录 GET 全部 23 条 admin 页面 | **303**，`Location=/admin/login`；不得出现 200 或 500 |
| R-02 | 未登录 GET `/api/admin/*` | **401**（API 不重定向） |
| R-03 | 已登录 GET 全部 23 条 | **200**，且响应体不含 `kvo_sk_`、`sk_live_`、`whsec_`、`re_` 等密钥形态 |
| R-04 | GET `/admin/does-not-exist` | **404**，不落到前台首页 |
| R-05 | 已登录 GET `/admin/login` | **303 → `/admin`** |
| R-06 | 跨站 POST（刻意不带 `Origin`） | **403**，请求体不生效 |
| R-07 | 先登出再带旧 cookie 访问 | **303** 到登录页 |

### S2 Admin 写操作（真实表单 POST，断言 D1）

| 编号 | 动作 | 断言 |
|---|---|---|
| W-01 | 保存商店名称/描述 | 303；`settings` 落库；前台标题跟随 |
| W-02 | 保存支付密钥 | 非 5xx；密文入库；**响应体不含明文** |
| W-03 | 启停支付轨 | 结账页支付方式随之变化 |
| W-04 | 改免邮门槛 | 运费段：门槛未达时**无** Free shipping 选项；门槛下调后出现（全仓无「还差 X 免邮」文案，见 §八） |
| W-05 | 改税率 + inclusive 开关 | 结账税额符合 `base×bps/(10000+bps)` |
| W-06 | 标记发货 | `fulfilled_at` 写入 + 追踪号落库 + `order-shipped` 通知入队（`orders.status` 保持 `paid`） |
| W-07 | 部分退款 | 账本新增一行，累计退款 ≤ 总额 |
| W-08 | 撤销 API key | 该 key 立即 401，无缓存残留 |

**实现要求（批次 3，已由用户实现并验收：37/37 PASS）**

- 文件 `test/integration/admin-actions.mjs`，命令 `npm run test:admin-actions`，需先 `npm run build`。
- 复用 S1 的载具：隔离 state 目录 + `wrangler d1 migrations apply --local` + `seed.sql` + 夹具行 + `wrangler dev`，跑完删目录；不得连生产。
- 登录：POST `/admin/setup` 建密码 → POST `/admin/login` 拿 `admin_session` cookie；带 `Origin` 头，否则被 403 拦掉。
- 每条动作断言三件套：响应码（303/204，不得 5xx）、D1 实际值、受影响的公开页面（前台标题/结账税额/支付方式）。
- W-02 额外断言响应体不含明文密钥；W-07 额外断言超额退款被拒且 `refunded_cents` 不为负、同一 `idempotencyKey` 只产出一行账本（从 S3 移入）。
- 验收时接受的一处实现适配：W-04 公开面取「运费段 Free shipping 选项」而非提示文案。
- W-06 已按建议收紧：去掉 `status` 的 `fulfilled || paid` 放行，钉住现行语义（`status='paid'` + `fulfilled_at` + 追踪号）。

### S3 金额不变量（纯函数，最快、最值钱）

已交付 `test/unit/money-invariants.test.mjs`，208 条断言，随 `npm test`。

- **税（组合矩阵 7 税率 × 7 小计 × 2 运费 × 2 模式）**：inclusive 不改合计、exclusive 合计 = 小计 + 运费 + 税、税 ≤ 小计且为非负整数、税率单调不减、运费不参与计税、未知国家 / 关闭文档 / 无目的地一律 0
- **反推取整**：inclusive `base×bps/(10000+bps)` 四舍五入（3200 @ 1000bps → 291）
- **配置失败关闭**：`normalizeTaxConfig` 对 16 类畸形输入返回 null（schema 不符、启用但 0 国家、税率越界/小数、重复国家、超上限等），显式 0% 规则保留
- **退款余额**：`refundable = max(0, 总价 − 已退)`，合法历史下 `已退 + 可退 = 总价`，连续部分退款恰好归零，超额只钳到 0 不为负

**范围调整（明示，不是遗漏）**：

- 账本幂等（同 `idempotencyKey` 只一行）与超额退款被拒需要 D1，归入 **S2 W-07**；
- 折扣钳制与「approx 不参与合计」属结构保证（`TaxInput` 只收分），由 S2 W-05/W-07 的真实订单金额断言兜底。

### S4 故障注入

| 编号 | 注入 | 期望 |
|---|---|---|
| F-01 | Stripe 退款返回 500 | 带错误提示的 303，**不 500** |
| F-02 | Resend 端点不可用（本地为坏密钥 → 鉴权失败，非 422） | outbox 行 `attempts≥1`、`state` 非 sent、`last_error` 有记录；订单状态不变，fulfill 不阻塞 |
| F-03 | KEK 缺失时保存密钥 | 明确错误，不写入半成品 |
| F-04 | Workers Cache 未启用（`cache.purge` 不存在） | 保存设置仍 2xx（上次线上 500 的回归） |

**实现要求（批次 4，已由用户实现并验收：17/17 PASS）**

- 文件 `test/integration/faults.mjs`，命令 `npm run test:faults`，需先 `npm run build`。
- 复用 S2 的载具与登录（隔离 state、setup + login、带 `Origin` 的 POST）。
- 注入方式只有三种，不得改产品代码：**不设环境变量**（F-03 不注入 `SECRETS_KEK`，另起一个 `wrangler dev` 实例）、**桩**（把 provider 的 `refund` 换成抛 500；把 Resend 端点指到本地 stub 返回 422）、**配置**（F-04 直接不启用 Cache，用 `cache.purge` 缺失的形态）。
- 每条断言的固定三件套：响应**不得 5xx**、响应体含可定位的错误文案（非空壳 500 页）、D1 不留半成品（`settings` 无该 `enc:` 行；`outbox` 行状态明确为 pending/failed 而非缺失）。
- F-04 的回归点具体是 `purgeCacheTags()` 在 `cache.purge` 不存在时无操作而非抛错；断言保存后 `settings` 已写入且响应 2xx/303。
- 实现中踩到的两个坑（后续维护者注意）：`wrangler dev` 会**自动加载 `dist/server/.dev.vars`**，省略 `--var` 并不等于无 KEK，F-03 需显式注入空值覆盖；本地没有真实 Resend 密钥，F-02 只能制造鉴权失败而非 422，断言口径为「失败被记录」（outbox 的 attempts/state/last_error），与 422 走同一条 outbox 路径。

### S5 生产冒烟

`npm run smoke:status -- --base <URL>`，12 个 URL、状态码 + 一句关键文案：

`/ja`、`/en`、`/ja/products`、`/ja/cart`、`/ja/checkout`、`/ja/search?q=test`、`/ja/account`、`/admin/login`、`/api/products`、`/robots.txt`、`/sitemap.xml`、`/ja/does-not-exist`（期望 404）

额外断言：响应体不含堆栈（`at Object.` / `TypeError:`）。总耗时目标 < 10 秒。

---

## 四、分工与回报格式

**用户**：逐批执行命令，回报 4 行。

```
命令：npm run test:admin-routes
退出码：0 / 1
stdout 末 20 行：（粘贴）
失败时：完整报错（含栈）
```

**助手**：对照本文断言表判定，给出 `PASS` / `FAIL（定位到文件:行）` / `BLOCKED（不可达原因）`。断言本身写错时，助手改脚本，用户重跑该批次。

---

## 五、批次与出口条件

| 批次 | 内容 | 前置 | 出口 |
|---|---|---|---|
| 1 | S1 + S5 | 仅需一次 `npm run build`（夹具自动生成） | S1 79 条 + S5 12 条全部 PASS —— **已验收** |
| 2 | S3 | 无 | 208 条全绿，接入 `npm test` —— **脚本已交付，待执行** |
| 3 | S2 | 本地夹具库（迁移 + 种子） | **已验收**：37/37 PASS |
| 4 | S4 | 本地夹具 + 桩 | **已验收**：17/17 PASS |
| 5 | 发版前人工放行 | 前三批绿 | **已验收**：10/10 PASS（P5-1/P5-2 已修并复验，见 §6.1/§6.2） |

每批流程固定：**助手给断言规格 → 用户实现脚本并执行 → 助手验收 + 更新本表与 `testing.md` → 过关才进下一批**（脚本代码由用户维护）。批次 1 完成即把 `test:admin-routes` 与 `smoke --status` 接进 `npm run verify` / 发版流程。

---

## 六、发版前人工放行清单（10 项，一次到底）

环境约定：**破坏性项（#3、#8）只在本地夹具做**；其余可在生产只读做，需要真实数据时用现有测试订单，不新下真实单。已被 S1/S2/S4 覆盖的项，人工只做一次视觉/语义抽查。

| # | 操作 | 通过标准 | 自动化覆盖 |
|---|---|---|---|
| 1 | 依次打开设置 / 商品 / 分类 / 运费 / 税务 / 导航 / 内容页，各点一次保存 | 全部 303 或 200，无 500 | S2 W-01～W-05 已覆盖主路径 |
| 2 | 设置页填入一个假 Stripe key 保存，回来查看页面与页面源代码 | 只显示掩码 / Remove，HTML 搜不到明文 | S2 W-02 已覆盖，人工核视觉态 |
| 3 | 删除一个测试商品、对一笔测试单点退款、撤销一个测试 key | 三者都先弹确认，点取消则不生效 | 无（交互语义） |
| 4 | 打开 `/admin`，对照订单 / 商品 / 客户列表 | 卡片数字 = 列表条数 | 无 |
| 5 | 打开一笔含运费 + 税 + 折扣的订单详情 | 小计 − 折扣 + 运费 + 税 = 合计 | S3 只覆盖税/退款恒等式，组合靠这里 |
| 6 | 后台各页在 360px 视口过一遍 | 无横向溢出（表格自身可横滚） | 无（后台不进 D5 基线） |
| 7 | 禁用 JS 后保存任一表单 | 仍能保存 | 无 |
| 8 | 本地夹具造一份坏 tax 文档，或生产临时改非法值后改回 | 后台出现 Invalid config 横幅 | S4 F-03 只覆盖 KEK 缺失告警 |
| 9 | 已登录访问 `/admin/does-not-exist` | 404，不跳前台 | S1 R-04 已覆盖 |
| 10 | 用错误密码登录一次 | 提示不区分「密码错 / 用户不存在」 | S1 只验登录成功，文案靠这里 |

### 6.1 执行记录（2026-12-11，本地夹具；#3/#8 按约定只在本地）

| # | 结果 | 证据 / 现象 |
|---|---|---|
| 1 | PASS | 七页均 200；settings / tax（→ `?saved=1`）/ shipping 三处保存无 500；商品、分类、导航、内容页的写入路径由 S2 覆盖 |
| 2 | PASS | 假 Stripe key 保存后，页面与源码均无明文 sentinel，显示已保存/掩码态 |
| 3 | **PASS（修复后）** | 撤销确认已补（PR #33）：`Revoke the API key "B5 Recheck Key"? …`，取消后仍 Active；商品删除与 provider 退款的确认本就有 |
| 4 | PASS | Dashboard ORDERS 6 / PRODUCTS 9 / CUSTOMERS 1 与只读 SQL 计数逐项一致 |
| 5 | PASS | $22.00 − $2.00 + $5.00 = $25.00；TAX $1.82 = (2200−200)×1000/11000 含税反推，行间自洽 |
| 6 | **PASS（修复后）** | 首版补 `max-w-full` 无效（shrink-to-fit 的 label 不受 select 约束）；真凶是同行 announcement label 的 flex min-content。PR #35 给 label 加 `min-w-0`、select 改 `w-full max-w-80` 后，360 视口 scrollWidth == clientWidth == 360，其余五页本就 0 |
| 7 | PASS | 关闭 JS 后原生登录 + 设置保存完成（303 落回设置页，值已落库） |
| 8 | PASS | 坏 tax 文档出现横幅「Fixed tax rates are inactive (0%)…」，测后已恢复并回读确认 |
| 9 | PASS | 已登录访问 `/admin/does-not-exist` → 404，不落前台 |
| 10 | PASS | 错误密码原文「Incorrect password.」——单密码体系无「用户不存在」分支 |

### 6.2 缺陷登记

| 编号 | 描述 | 级别 | 处置 |
|---|---|---|---|
| P5-1 | API key 撤销无二次确认（点即撤销） | P2 | **已修（PR #33）**：照 `RefundPanel.astro` 的 `onsubmit="return confirm(…)"` 模式，文案带 key 名 |
| P5-2 | settings 首页下拉 `w-80` 在 360 视口溢出 1px | P3 | **已修（PR #33 + #35）**：label `min-w-0` + select `w-full max-w-80`（含同行 announcement 两个 label） |

---

## 七、覆盖对照（矩阵 → 手段）
| 矩阵 | 手段 |
|---|---|
| AX-01/04/05/06/08、A14-C04 | S1 自动 |
| AX-02/03/07 | 人工 #10 + S1 R-05 |
| A01 | S1（登录页/登出）+ 人工 #10 |
| A02 | S2 W-01 间接 + 人工 #4 |
| A03 | 人工 #1（新建/编辑只做冒烟） |
| A04 | 人工 #1 |
| A05 | S2 W-06/W-07 + S3 + 人工 #5 |
| A06 | 人工 #4 |
| A07 | 放弃（媒体库为薄封装，随 A03 冒烟） |
| A08 | 放弃（导航为文案编辑，前台已由 e2e 覆盖） |
| A09 | 放弃（内容页前台已由 P13 覆盖） |
| A10 | S2 W-04 |
| A11 | S2 W-05 + S3 + S4 F-03 |
| A12 | S2 W-08 |
| A13 | S2 W-01/W-02/W-03 + S4 F-03/F-04 + 人工 #1/#2 |
| A14 | S1（404）+ 人工 #6/#7/#8/#9 |

---

## 八、已知口径（避免误判为缺陷）

- **登出**只删除 `admin_session` cookie；签名的 token 本身在 7 天 TTL 内仍然有效（无服务端吊销）。所以"登出后拿旧 cookie 重放仍能进"是设计，不是越权。
- **未登录**访问不存在的 admin 路径返回 `303 → /admin/login`，而不是 404——鉴权门在路由解析之前，顺带避免路径枚举；带会话才是 404。
- `test:admin-routes` 依赖生产构建产物，先跑 `npm run build`（否则脚本会直接报缺失 `dist/server/wrangler.json`）。
- 本地模式下 `wrangler dev` 的 proxy 在 Windows 上会在请求爆发后崩溃（`ProxyController.emitErrorEvent`）；脚本会自动重启 Worker 并重放该请求，D1/KV 状态在磁盘上，不受影响。
- **免邮门槛的公开面是运费段的 `Free shipping` 选项**，全仓不存在「还差 X 免邮」的提示文案；断言只能按选项有无来写。
- `record_refund`（不动钱的手工记账）无确认是设计；带确认的是 `refund`（provider 退款）与 `void_refund`。
- 关闭 JS 时所有 `confirm()` 都不出现、表单仍可直接提交——既有模式，不算回归；人工放行 #3 是 JS 开启前提下的检查。

## 九、当前状态

- **批次 1 已验收**：S1 79/79 PASS、S5 12/12 PASS（生产只读，9.5s）。待把 `test:admin-routes` 与 `smoke:status` 接进 `npm run verify` 与发版流程。
- **批次 2 已验收**：`npm test` 103 文件 / 1263 用例全绿（含 S3 的 208 条）。
- **批次 3 已验收**：S2 37/37 PASS（`npm run build && npm run test:admin-actions`），助手已独立复跑确认。
- **批次 4 已验收**：S4 17/17 PASS（`npm run test:faults`），助手已独立复跑确认；W-06 断言已收紧并复跑 37/37。
- **五个批次全部完成**：S1 79/79、S5 12/12、S3 随 `npm test` 1263/1263、S2 37/37、S4 17/17、人工放行 10/10。
- 部署版本 `f75daaad`（PR #33/#35），文档 PR #36 在其上；`UPDATE.md` 第 39 条已记录。
- **接线已完成（PR #38，main `81604ba`）**：`npm run verify` 在 `test:integration` 之后依次跑 `test:admin-routes`、`test:admin-actions`、`test:faults`（本地完整跑绿，CI verify 3m59s）；`deploy.mjs` 计划末尾新增 `smoke` 步（`deploy → purge → smoke`，warn-only），base 取 `SMOKE_BASE_URL` 或 `CANONICAL_ORIGIN`，两者皆无则打印跳过，失败只告警不改部署退出码，plan 测试已钉住新顺序。
- 下次部署想启用冒烟：带 `SMOKE_BASE_URL=https://kovioshop.fanxiao.workers.dev`。
- `docs/admin-test-matrix.md` 保留为覆盖清单，不再作为执行计划使用。
