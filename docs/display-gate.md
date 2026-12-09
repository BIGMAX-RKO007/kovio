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

计数口径：按 `src/pages` 文件 pattern 计（不含 `*.test.ts`、不含 `/api/*`，API 契约归 D4/OpenAPI）；本地化 pattern 展开 ×7 locale。关键页按 §7.7 定义共 **8**：首页、商品列表、商品详情、购物车、结账、订单页、`/pay`、后台订单详情。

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
| `/images/:key` | 200（媒体存在）/ 404（不存在） | `img/` 前缀媒体服务 |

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

## 安全注记（§7.8）

- [ ] 夹具脚本只允许本地 / 隔离 state 目录；检测到 `--remote` 或远程 D1 配置时直接拒绝执行
- [ ] 造数 SQL 严禁对远程库执行；本文档内所有夹具命令均按本地隔离库书写

## 阶段状态

- [x] **D0 冻结范围**（本文，2026-12-09）
- [x] **D1 路由清单**：从 `src/pages` 导出路由 + 预期状态码，写入本文（2026-12-09：52 pattern，关键页 8，见 D1 节）
- [ ] **D2 状态矩阵**：页面 × 状态 × 视口 × 语言格子，标注必测/抽查，先给预计截图数
- [ ] **D3 数据夹具**：复现命令（SQL/seed/stub）验证可达；DB 状态型夹具注明造行 SQL（§7.4）
- [ ] **D4 API 契约（单一来源）**：对外契约作 OpenAPI 规范唯一输入；页面数据依赖独立附录（不进 OpenAPI）
- [ ] **D5 截图基线**：关键页基线入库 `test/display/baseline/`，逐项检查单（§7.5）
- [ ] **D6 修复与回归**：P0/P1 收敛（含 i18n 3 issues），重截差异页；修复单独提交
- [ ] **D7 出口评审**：§7.6 硬条件全满足后，进入 todolist §六真实业务测试
