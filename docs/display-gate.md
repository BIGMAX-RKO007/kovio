# 展示层验收门禁（Display Gate）

> 规范来源：`todolist.md` §七（修订版，PR #10 合并）。本文是 D0 冻结结果与阶段执行记录；与 §七冲突时以 §七为准。
> 状态：**D0 已冻结（2026-12-09）**；下一步 D1 路由清单。

功能逻辑 ≠ 画面对齐。真实支付/邮件/税务验收（todolist §六）之前，先单独过展示层：先冻结“看什么”，再让每个状态可复现，最后按基线逐项验收。

## D0 冻结决策（逐项确认）

| # | 冻结项（todolist §7.3 D0） | 决策 |
|---|---|---|
| 1 | 首轮范围 | **Storefront 优先**（关键页先行），Admin 与邮件随后补齐；D7 出口评审在三者全部完成后进行 |
| 2 | Locale 全量/抽查口径 | 全量组：`ja`（默认）、`en`（回退基准）、`de`（长词）、`pt-BR`（回退链）——仅关键页；抽查组：`fr`、`it`、`es`——首页 + 商品页 + 结账，1280（§7.2/§7.4 修订版口径，en 归全量组） |
| 3 | 视口 | 前台 360 / 768 / 1280；后台 1280 主测 + 768 抽查（后台不进 360 门禁） |
| 4 | 主题 | 只测 active 主题（当前 `kovio`，以 `theme.config.json` 为准）；其余 3 个主题不在本轮 |
| 5 | 夹具方式 | **SQL 种子为主**：隔离 state 目录（migrations + `seed.sql` + 夹具 SQL，仿 `d1-integration.mjs`）；后台手工仅为辅（表单错误回显、API Key 明文展示等纯 UI 触发路径） |
| 6 | 本地基线数据 | 复用现有 `seed.sql` 为底，叠加**展示专用夹具 SQL**（D3 建立，方向：数字商品含文件、售罄、缺重量、超重、多规格、折扣、损坏的 tax/shipping 文档、令牌过期行、邮件重试行、已退款订单等），不另起独立种子体系 |
| 7 | Admin 登录方式 | **本地密码**：用生产形态预览（`npm run build && npm run preview` 的 wrangler dev）+ 夹具库预置管理员密码哈希，走真实登录流程；`astro dev` 免鉴权模式不作基线 |
| 8 | 邮件预览 | 模板渲染落盘（HTML + 纯文本）后浏览器打开截基线，**不接 ESP**；真实发送验收留在 todolist §6.3。落盘方式 D3 定（Node 脚本调用模板函数输出文件） |
| 9 | 站内两步表单 | D3 引入**本地假 LNbits stub**（固定 BOLT11/支付哈希，端点指到 127.0.0.1 stub，夹具密钥入隔离库保险库），使 Lightning 两步表单可达可截；stub 不可行时降级代码审查并在矩阵标注 |
| 10 | 截图工具 | **Playwright（仅 Chromium）** 作为 devDependency，脚本化批量截图 + 人工判读，暂不做像素 diff。安装（含浏览器下载）放到 D5 开始前单独执行，不在 D0 冻结内 |
| 11 | 基线位置与体积 | `test/display/baseline/`（关键页、压缩 PNG、**总量 ≤10MB**，进 git）；运行产物 `artifacts/display/runs/` 不进 git（已加入 `.gitignore`） |
| 12 | 出口标准 | 沿用 §7.6 硬条件（含 `node scripts/i18n-check.mjs` 0 issues；关闭 JS 结账项依 §7.6 注记——结账表单无 Turnstile；账户页 Turnstile 豁免依 §7.4） |

### 范围边界（与 §7.2 一致，冻结时复述确认）

- Stripe 托管页属 Stripe 域名：不改、不截基线，只验我方跳转参数与返回后页面；
- 邮件只验模板渲染，真实发送走 §6.3；
- 关键页定义（成本上限）：首页、商品列表、商品详情、购物车、结账、订单页、`/pay`、后台订单详情；其余页面只测 1280 × 2 个代表 locale（§7.7）。
- D2 先给出预计截图数，超过约 300 张先砍状态或 locale。

### 冻结时已知的基线问题（D6 修复范围）

- `node scripts/i18n-check.mjs` 当前 **3 issues**：`es` 的 `store.order.total_line`、`store.error.code` 未译，`pt-BR` 的 `store.order.total_line` 未译。出口标准要求 0，属 D6 修复项。

## D1 路由清单（2026-12-09 快照，夹具登录态：`setup_complete=1`、前台未登录、后台未登录）

计数口径：按 `src/pages` 文件 pattern 计（不含 `*.test.ts` 等测试文件——如 `sitemap.xml.test.ts` 不计入 pattern，防止后续统计漂移；不含 `/api/*`，API 契约归 D4/OpenAPI）；本地化 pattern 展开 ×7 locale。关键页按 §7.7 定义共 **8**：首页、商品列表、商品详情、购物车、结账、订单页、`/pay`、后台订单详情。

### Locale 前缀规则（`src/middleware.ts`）

- **需要前缀**：`[lang]` 路由未带语言前缀访问 → `302` 到 `/{locale}{原路径}{query}`（locale 由 cookie / Accept-Language / 默认 `ja` 解析）；带前缀访问时回写 `lang` cookie。
- **不需要前缀**：`/admin/*`、`/api/*`、`/images/*`、`/cdn-cgi/*`、`/_astro/*`、`/_image`、`/_server-islands`、`/payment-setup`、`/partials/*`、`robots.txt`、`sitemap.xml`、`llms.txt`、`favicon.ico`；末段含 `.` 的静态路径；`/404` 本身。

### Storefront（本地化，20 pattern；表中以 `/ja` 为例）

| 路由 | 期望状态 | 备注 |
|---|---|---|
| `/ja/` 首页 | 200 | 关键页 |
| `/ja/products` 商品列表 | 200 | 关键页 |
| `/ja/products/:slug` 商品详情 | 200 / 无效 slug 404 | 关键页；含税提示、规格、数字/缺重量/售罄态在 D2/D3 |
| `/ja/product/:slug`（旧） | 301 → `/ja/products/:slug` | 永久重定向 stub，带 query 透传 |
| `/ja/categories/:slug` 分类 | 200 / 无效 404 | |
| `/ja/category/:slug`（旧） | 301 → `/ja/categories/:slug` | 永久重定向 stub |
| `/ja/search` | 200 | 仅渲染搜索页壳 |
| `/ja/cart` 购物车 | 200（空车亦 200） | 关键页 |
| `/ja/checkout` 结账 | 200（有行项目）/ 空车 303 → `/ja/cart` / 轨道不可用 303 → `/ja/cart` | 关键页（站内两步前置面）；纯数字分支见 D3 stub |
| `/ja/express` 快捷购买 | 主要为 303 中间页：空车 → `/ja/cart`，商品无效 → `/ja/`，售罄 → 商品页 `?error=`，有效 → `/ja/checkout` | 不单独立基线页，随结账页一并验 |
| `/ja/account` 账户 | 303 → `/ja/account/login`（未登录）；功能关闭时 303 → `/ja/` | |
| `/ja/account/login` | 200（未登录）/ 已登录 303 → `/ja/account`；功能关闭 303 → `/ja/` | 含 Turnstile（豁免见 §7.4） |
| `/ja/account/addresses` | 303 → `/ja/account/login`（未登录）；功能关闭 303 → `/ja/` | |
| `/ja/account/verify` | 链接无效/过期 303 → `/ja/account/login?error=expired`；有效 303 → `/ja/account` 并种 cookie | |
| `/ja/account/logout` | 303 → `/ja/`（清 cookie） | |
| `/ja/order/:token` 订单页 | 200（有效 token）/ 404（无效 token、裸 public id） | 关键页 |
| `/ja/order/:token/status` | 200 JSON（有效）/ 404（无效） | 轮询端点 |
| `/ja/order/:token/download/:itemPublicId` | 200 文件（已付未过期）/ 403（未付、已退款）/ 404（token/行/文件无效） | OPTIONS 204 |
| `/ja/pay/:publicId` 支付页 | 200（待付）/ 404（无效/已终结） | 关键页（Lightning 发票页） |
| `/ja/pages/:slug` CMS 页 | 200（已发布）/ 404 + `no-store`（草稿/未知，纯文本响应） | |

### 根级 / 非本地化（5 pattern）

| 路由 | 期望状态 | 备注 |
|---|---|---|
| `/404` | 404 | 404 页本体；任意未知路径（本地化后）亦 404 |
| `/payment-setup` | 200 | 店主用页面，无语言前缀 |
| `/partials/cart` | 200（HTML 片段，依赖购物车 cookie） | 购物车抽屉片段，`private, no-store` |
| `/partials/cart-count` | 200 JSON `{count}` | `private, no-store` |
| `/images/*` | 200（媒体存在）/ 404（不存在） | rest 路由（`src/pages/images/[...key].ts`），匹配多级路径，如 `/images/media/x.svg`；`img/` 前缀媒体服务 |

### Admin（无语言前缀，24 pattern；夹具为已设置密码、未登录）

| 路由 | 期望状态 |
|---|---|
| `/admin/login` | 200（未登录）/ 已登录 303 → `/admin`；未设密码时 303 → `/admin/setup` |
| `/admin/setup` | 夹具（已设置密码）303 → `/admin/login`；未设密码时 200（初始化向导，本门禁不采用该态） |
| `/admin/logout` | 303 → `/admin/login`（清 session cookie） |
| 其余 20 个页面：`/admin`、`/admin/products`(+`/new`、`/:id/edit`)、`/admin/categories`(+`/new`、`/:id/edit`)、`/admin/customers`(+`/:email`)、`/admin/orders`(+`/:id` 关键页)、`/admin/media`、`/admin/pages`(+`/new`、`/:id/edit`)、`/admin/navigation`、`/admin/settings`、`/admin/shipping`、`/admin/tax`（含 Preview）、`/admin/api-keys` | 未登录 303 → `/admin/login`；登录后 200 |
| `/admin/orders/export.csv` | 未登录 303 → `/admin/login`；登录后 200（CSV 下载） |

补充：受保护 API（`/api/admin/*`）未登录返回 401、Access 拒绝为 403——属 D4 契约面，此处仅登记状态码口径。

### 邮件模板（7 个渲染函数；期望均为渲染成功、text+html 双份、非空）

| 模板 | 触发 | D5 检查要点 |
|---|---|---|
| `orderConfirmationEmail` 订单回执 | 订单落库 | 税额行（含税标注）、行项目、总计、订单链接 |
| `orderNotificationEmail` 店主通知 | 订单落库 | 同上 + 配送信息 |
| `orderShippedEmail` 发货通知 | 后台发货 | 物流标签/承运信息 |
| `orderRefundedEmail` 退款通知 | 退款入账 | 退款金额、原因 |
| `digitalDeliveryEmail` 数字交付 | 数字订单 settle | 下载链接、有效期说明 |
| `guestLinkReissueEmail` 重发订单链接 | 买家请求重发 | 新链接可用 |
| `loginLinkEmail` 账户登录链接 | 买家登录请求 | 链接与过期说明 |

### 站点文件（3 路由 + 6 静态资产）

`/robots.txt` 200、`/sitemap.xml` 200、`/llms.txt` 200（均无语言前缀）；静态：`favicon.ico`、`favicon.svg`、`apple-touch-icon.png`、`apple-touch-icon-precomposed.png`、`placeholder.png`、`placeholder.svg` 各 200。

### 总数

- **Pattern 总数 52**：Storefront 本地化 20 + 根级/片段 5 + Admin 24 + 站点文件路由 3（另静态资产 6 个单列）
- **关键页 8**
- 本地化展开后具体 URL 178 条（本地化 pattern 20×7=140 + 根级 5 + Admin 24 + 站点文件路由 3 + 静态 6；未含 query 变体与动态 slug 实例）

## D2 状态矩阵（2026-12-09）

计数口径：一张截图 = 一个「页面 × 状态 × 语言 × 视口」组合的 PNG。**预计截图总数 150**（上限约 300，不超）。非截图检查（状态码/内容校验）单列在末尾，不计入。

### A. 关键页基准面（必测；每页 9 张 = ja 三视口 + en/de/pt-BR 各 360/1280）

| 组 | 页面 × 状态 | 截图数 |
|---|---|---:|
| A1 | 首页（有在售商品） | 9 |
| A2 | 商品列表（基准） | 9 |
| A3 | 商品详情（多规格有货；JP 含税 fixture） | 9 |
| A4 | 购物车（1 件） | 9 |
| A5 | 结账（地址 + 运费列表，含税） | 9 |
| A6 | 订单页（含税订单，凭 token fixture） | 9 |
| A7 | `/pay` 待付页 | 9 |
| | **小计** | **63** |

### B. 状态面（必测，`ja`，除注明外 1280）

| 组 | 页面 × 状态 | 截图数 |
|---|---|---:|
| B1 | 商品详情 · 纯数字商品（1280+360） | 2 |
| B2 | 商品详情 · 缺重量实物 | 1 |
| B3 | 商品详情 · 售罄（express `?error=Sold+out` 同页状态，不重复截） | 1 |
| B4 | 商品详情 · 长文案（长名+长描述；ja+de）【抽查】 | 2 |
| B5 | 商品详情 · 缺图兜底 | 1 |
| B6 | 商品列表 · 长商品名行 | 1 |
| B7 | 商品列表 · 售罄标记 | 1 |
| B8 | 空目录（无在售商品 fixture）：首页 + 商品列表各 1 | 2 |
| B9 | 购物车 · 空车 | 1 |
| B10 | 购物车 · 多件（变体+附件+数量>1） | 1 |
| B11 | 购物车 · 折扣生效 | 1 |
| | **小计** | **14** |

### C. 税务五模式分布（必测；每模式在五面中落格，inclusive 以 A/H 基准覆盖）

| 组 | 页面 × 模式 | 截图数 |
|---|---|---:|
| C1 | 商品详情 · exclusive | 1 |
| C2 | 商品详情 · 0% 规则 | 1 |
| C3 | 商品详情 · 未配置国家 | 1 |
| C4 | 购物车 · exclusive 合计行 | 1 |
| C5 | 结账 · exclusive 独立税额行 | 1 |
| C6 | 订单页 · exclusive 订单 | 1 |
| C7 | 邮件回执 · exclusive 版 | 1 |
| | **小计** | **7** |

注：纯数字模式由 B1（商品页）+ D1（结账）+ H 数字交付邮件覆盖，不重复计数。

### D. 结账状态面（必测，`ja`@1280，除注明外）

| 组 | 页面 × 状态 | 截图数 |
|---|---|---:|
| D1 | 纯数字邮箱表单（1280+360；需 D3 LNbits stub） | 2 |
| D2 | 免运费门槛 −1 分（未达） | 1 |
| D3 | 免运费达标（≥门槛；+1 分同逻辑格，注记覆盖） | 1 |
| D4 | 不可配送国家 | 1 |
| D5 | 超重（超出最重波段） | 1 |
| D6 | 缺重量阻断提示 | 1 |
| D7 | 自提选项 | 1 |
| D8 | 支付失败回显（provider 创建失败错误列表） | 1 |
| D9 | 结账表单 · JS 关闭（`javascriptEnabled: false`，360+1280；检查点：地址输入、运费选项、提交按钮可用，不得出现空白或禁用态）【必测】 | 2 |
| | **小计** | **11** |

### E. 订单 / 支付终态

| 组 | 页面 × 状态 | 截图数 |
|---|---|---:|
| E1 | `/pay` 过期/终结态（**SQL 造行**：过期 pending） | 1 |
| E2 | 订单页已退款态（**SQL 造行**）【必测】 | 1 |
| E3 | 下载端点过期/已退款/未付 — 不截图，状态码+内容校验（404/403，D1 已登记） | 0 |
| | **小计** | **2** |

### F. 账户 / CMS / 404

| 组 | 页面 × 状态 | 级别 | 截图数 |
|---|---|---|---:|
| F1 | 登录页（ja+en@1280） | 必测 | 2 |
| F2 | 账户首页（已登录 fixture） | 抽查 | 1 |
| F3 | 地址簿（已登录） | 抽查 | 1 |
| F4 | 验证链接过期错误页（**SQL 造行**：过期令牌） | 必测 | 1 |
| F5 | CMS 已发布页（ja+de@1280） | 抽查 | 2 |
| F6 | CMS 草稿 404 | 必测 | 1 |
| F7 | 404 页（ja@1280+360） | 必测 | 2 |
| | **小计** | | **10** |

### G. Admin（@1280，UI 单语言不再乘 locale）

| 组 | 页面 × 状态 | 级别 | 截图数 |
|---|---|---|---:|
| G1 | 列表/主页基准 ×12：仪表盘、商品、分类、客户、订单、媒体、页面、导航、运费、税务、Settings、API Keys（空态） | 必测 | 12 |
| G2 | 编辑页基准 ×3：商品编辑、分类编辑、页面编辑 | 必测 | 3 |
| G3 | 订单详情基准（关键页，含通知状态区） | 必测 | 1 |
| G4 | 状态面 ×7：商品编辑校验错误、税务 Preview 结果、税务校验错误、API Key 新建明文一次、配置损坏横幅（仪表盘）、订单空列表、邮件失败重试中（订单详情通知区，**SQL 造行**） | 必测 | 7 |
| G5 | 768 抽查（固定两页，不扩大）：订单详情、商品编辑 | 抽查 | 2 |
| | **小计** | | **25** |

### H. 邮件模板（模板默认语言（英文）@1280，浏览器打开落盘 HTML；邮件不随前台 locale 切换）

| 组 | 内容 | 截图数 |
|---|---|---:|
| H1 | 7 模板基准（回执含税版、店主通知、发货、退款、数字交付、重发链接、登录链接） | 7 |

### I/J. 抽查面

| 组 | 内容 | 截图数 |
|---|---|---:|
| I | `fr/it/es` 抽查：首页 + 商品详情 + 结账 @1280（3 页 × 3 locale）【抽查】 | 9 |
| J | 长语言视口抽查：`de`@768 商品详情 + 结账 【抽查】 | 2 |

### 非截图检查（0 张，D5 时以状态码/内容断言执行）

站点文件（robots/sitemap/llms 内容）、`/partials/*` 片段 DOM、`/images/*` 多级路径状态码、下载端点三态、订单状态端点 JSON、**缺翻译运行时回退**（§7.4「缺翻译」状态落点：临时移除某 locale 的一个 key 构建后断言页面回退 en 文案、且不出现原始 key 文本；`i18n-check` 只证明键集合一致，运行时回退单独验，scratch 构建不入库）。

### 合计

| 组 | A | B | C | D | E | F | G | H | I | J | 总计 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 截图数 | 63 | 14 | 7 | 11 | 2 | 10 | 25 | 7 | 9 | 2 | **150** |

150 ≤ 约 300 上限，余量留给 D5 差异页重截与 D6 回归，不再扩组。

## D3 数据夹具与状态→命令表（2026-12-09）

共享状态目录：`.wrangler/display-state`——`preview:display` 与夹具脚本共用同一 `--persist-to`（可用 `DISPLAY_STATE_DIR` 覆盖，两边须一致）。启动顺序：

```sh
npm run display:fixtures -- init     # 建库+种子+夹具（LOCAL ONLY，含 --remote 守卫）
npm run display:stub                 # 假 LNbits（127.0.0.1:8793）
npm run preview:display              # 生产形态预览（8792，固定夹具密钥，CANONICAL_ORIGIN=https://canonical.example）
```

批量实证：`node test/display/evidence.mjs`（直启同参数 worker 后逐状态 curl，输出见本节末尾）。

生成命令（D0 遗留闭环）：

```sh
npm run display:fixtures -- admin-hash                                   # PBKDF2 哈希（默认夹具密码 display-fixture-password）
npm run display:fixtures -- vault-key                                    # gcm$… 密文（默认 lnbits_api_key / 夹具 key）
npm run display:fixtures -- customer-link buyer@example.com              # 打印 magic-link 验证 URL（F2/F3 登录用）
```

假 LNbits stub：`test/display/lnbits-stub.mjs`（`npm run display:stub`）。设置已写入隔离库：`lightning_backend=lnbits`、`lnbits_url=https://cloud.sandbox.v2.trae.cn:8793`、`enc:lnbits_api_key`（SECRETS_KEK 加密，夹具 KEK 与 `preview:display` 的 `--var` 一致）。固定发票：`payment_hash=displayfixturehash0001`，`payment_request` 为固定 BOLT11 字符串（见 stub 源码）。端点：`POST /api/v1/payments`（验 X-Api-Key 后返回固定发票）、`GET /api/v1/payments/:hash` → `{paid:false}`、`GET /healthz`。本地直连验证：`POST /api/v1/payments` 返回 `200 {payment_hash, payment_request}`（实测）。注意：worker 经 sandbox 域名回连本机 stub 的端到端 mint 未在本机环境实证（沙箱转发行为决定），渲染链路（settings+vault→轨道可用判定→两步表单）已证，D5 结账提交时再验 mint。

### 状态 → 命令表（B/C/D/E1/E2/F2–F4/G4）

前置均为 `init`（含 stub+preview 已启动，除注明）。命令简写：`F` = `npm run display:fixtures --`。

| 组 | 前置命令 | 目标 URL | 预期可见结果 |
|---|---|---|---|
| B1 | `init` | `/ja/products/disp-digital-guide` | 200；数字交付说明（无运费行），加购可用 |
| B2 | `init` | `/ja/products/sample-tee` | 200；商品名/价格正常（缺重量不在详情报错，阻断在结账 D6） |
| B3 | `init` | `/ja/products/disp-sold-out-tee` | 200；Sold Out/売り切れ，加购禁用 |
| B4 | `init` | `/ja/products/disp-long-name-item`（ja、de） | 200；长名不撑破布局 |
| B5 | `init` | `/ja/products/disp-no-image-item` | 200；占位图兜底 |
| B6 | `init` | `/ja/products` | 列表含长名商品行 |
| B7 | `init` | `/ja/products` | 售罄商品带售罄标记 |
| B8 | `F state empty-catalog` → 同上两页；后 `F state restore-catalog` | `/ja`、`/ja/products` | 空目录空态 |
| B9 | 新浏览器上下文（无 cookie） | `/ja/cart` | 空购物车提示 |
| B10 | 商品页加购（`disp-variant-tee` 选 Size L + Gift wrap）或 `POST /api/cart`（`x-partial:1`，product_id/variant_id/extra/qty） | `/ja/cart` | 两行合计正确 |
| B11 | **不可达（记录）**：站内购物车无折扣输入/展示面（折扣仅 Stripe 托管页、订单 `discount_cents`、邮件与后台详情）→ **替代格**：`F state order-discounted` 后在后台订单详情看 Discount 行（实证见下） | `/admin/orders/:id` | Discount −500 行（替代格计 1 张，矩阵张数不变） |
| C1 | `F tax exclusive` | `/ja/products/disp-variant-tee` | 另加税提示文案 |
| C2 | `F tax zero` | 同上 | 0% 时税额为 0 |
| C3 | `F tax unconfigured` | 同上 | 未配置国家 0 税（JP 无规则） |
| C4 | `F tax exclusive` | `/ja/cart`（先加购） | 合计含独立税额行 |
| C5 | `F tax exclusive` + 地址步 POST（JP） | `/ja/checkout` 运费步 | 独立税额行显示（实证见下） |
| C6 | `F tax exclusive` 后 demo 下单结算 | `/ja/order/:token` | 订单页税额行（exclusive） |
| C7 | `npm run display:email`（落盘 exclusive 回执断言已含） | `artifacts/display/runs/email/order-confirmation.html` | 税额行 + 订单链接 |
| D1 | stub + preview 就绪 | `/ja/checkout?method=lightning&product_id=prod_00000000d1` | 邮箱单字段表单，无地址/运费字段（实证见下） |
| D2 | `init`（JP 门槛 2501）| 买 `sample-tee`(2500) → JP 地址提交 | 运费行 500（未达免邮） |
| D3 | 同上，买 `disp-threshold-mug`(2501) | `/ja/checkout` 运费步 | 免邮行（0） |
| D4 | `F shipping limited` + 地址国家 BR 提交 | `/ja/checkout` | 不可配送错误文案 |
| D5 | 买 `disp-heavy-crate`(2000g) + US 地址提交 | `/ja/checkout` | 超重错误文案 |
| D6 | 买 `sample-tee`（无重量）+ US 地址提交 | `/ja/checkout` | 缺重量阻断提示 |
| D7 | JP 地址提交 | `/ja/checkout` 运费步 | Pickup in store 选项出现 |
| D8 | stub 停止（或返回错误）时提交运费步 | `/ja/checkout` | 支付不可用错误列表回显 |
| D9 | 无 JS：`curl` 取结账原始 HTML（D5 用 Playwright `javaScriptEnabled:false` 截图） | `/ja/checkout?method=lightning&product_id=prod_00000000d4` | 地址输入/运费选项/提交按钮在原始 HTML 中齐全可用，无空白禁用态 |
| E1 | `F state pay-expired`（打印 token URL） | `/ja/pay/:token` | 过期终态标题（expired_title） |
| E2 | `F state order-refunded`（SQL 造行：status+external_refunded_cents） | `/ja/order/:token`（命令打印） | 已退款横幅（返金） |
| F2 | `F customer-link buyer@example.com` → cookie 罐打开验证 URL | `/ja/account` | 已登录账户页（实证见下） |
| F3 | 同上登录后 | `/ja/account/addresses` | 地址簿页面 |
| F4 | 无 cookie 直接访问 | `/ja/account/verify` | 303 → `/ja/account/login?error=expired`（实证见下） |
| G4 | 分项：`F state corrupt-tax` 后登录看横幅（实证）；税务 Preview/校验错误/API Key 明文一次/空订单列表/邮件重试（`F state email-retry`）在 D5 按矩阵截 | `/admin/tax`、`/admin/orders/:id` 等 | 横幅文案 "could not be read"；Preview 汇总区；校验错误行；key 明文单次 |

### 可达性实证（2026-12-09，`node test/display/evidence.mjs` 实测输出）

```
STATE B3 sold-out PDP: HTTP 200 :: Sold Out
STATE B1 digital PDP: HTTP 200 :: Digital Guide
STATE D-rail two-step form: HTTP 200 :: line1Field=true countryField=true
STATE D1 digital form: HTTP 200 :: emailField=true line1Field=false
STATE C5 exclusive tax checkout: HTTP 200 :: 税
STATE G4 corrupt-tax banner: HTTP 200 :: could not be read
STATE B11-alt admin discount row: HTTP 200 :: Discount
STATE E2 refunded order page: HTTP 200 :: 返金
STATE F2 account home (logged in): HTTP 200 :: アカウント
STATE F3 addresses (logged in): HTTP 200 :: 住所
STATE F4 verify-expired: HTTP 303 :: location=http://127.0.0.1:8792/ja/account/login?error=expired
```

## 安全注记（§7.8）

- [ ] 夹具脚本只允许本地 / 隔离 state 目录；检测到 `--remote` 或远程 D1 配置时直接拒绝执行
- [ ] 造数 SQL 严禁对远程库执行；本文档内所有夹具命令均按本地隔离库书写

## 阶段状态

- [x] **D0 冻结范围**（本文，2026-12-09）
- [x] **D1 路由清单**：从 `src/pages` 导出路由 + 预期状态码，写入本文（2026-12-09：52 pattern，关键页 8，见 D1 节）
- [x] **D2 状态矩阵**：页面 × 状态 × 视口 × 语言格子，标注必测/抽查，先给预计截图数（2026-12-09 完成：预计 **150** 张，见 display-gate D2 节）
- [x] **D3 数据夹具**：复现命令（SQL/seed/stub）验证可达；DB 状态型夹具注明造行 SQL（§7.4）（2026-12-09 完成：11 条实证全通，见 display-gate D3 节；B11 不可达已记录替代格）
- [ ] **D4 API 契约（单一来源）**：对外契约作 OpenAPI 规范唯一输入；页面数据依赖独立附录（不进 OpenAPI）
- [ ] **D5 截图基线**：关键页基线入库 `test/display/baseline/`，逐项检查单（§7.5）
- [ ] **D6 修复与回归**：P0/P1 收敛（含 i18n 3 issues），重截差异页；修复单独提交
- [ ] **D7 出口评审**：§7.6 硬条件全满足后，进入 todolist §六真实业务测试
