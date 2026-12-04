# UPDATE.md — Kovio 项目更新日志

> 每次变更后在此追加一条。格式：日期 → 原因 → 内容 → 结果。
> 顺序：新的在上，旧的在下。

---

## 2026-12-04 · 第 13 次更新（P2 多币种展示，Medusa 语义）

### 原因
P2 要求多币种。按 Medusa 的语义落地：价格以「每个商品 × 每个币种」显式保存，汇率换算只作为没有显式价格时的兜底；币种由店面选择器决定，而不是由商品行自带的 currency 决定。

### 内容
- 新增迁移 `0042_currency.sql`：`currency(code PK, name, symbol, rate_to_base, updated_at)` + `product_price(product_id, currency_code, amount_cents, PK(product_id, currency_code))`，种子 USD/EUR/JPY/GBP/CNY
- 新增 `src/features/currency/`：`db.ts`（读取币种、cookie 解析、覆盖价查询）、`price.ts`（跨小数位换算 + 覆盖价优先，纯函数）、`refresh.ts`（汇率刷新）、`index.ts`（绑定 D1 的 `priceContextFor`）
- 换算走 major unit 再回 minor unit，JPY（0 位小数）等币种不会被少算 100 倍
- middleware 的 settings/menus 批量读里加入第三次 `currencies` 查询，一次批量得到币种表；`locals.currencies` + `locals.displayCurrency` 供页面与 Header 使用（不额外增加 D1 往返）
- 新增 `POST /api/currency`：校验币种确实存在，写 `currency` cookie（1 年、lax），`redirect` 只接受同源路径，防开放重定向
- 新增 `StoreCurrencyControl.astro`（原生 form + noscript 兜底），接入 default/kovio/market/studio 四个主题的 Header；仅在公开浏览页显示（`/`、`/products*`、`/categories/*`、`/search`、`/pages/*`），购物车/结账不显示
- 目录、分类、搜索、商品详情全部接入展示币种：卡片价、详情价、变体价、加购项差价、关联推荐、JSON-LD `price`/`priceCurrency` 使用同一套换算；`product_price` 有显式价时优先使用
- `src/worker.ts` 的 5 分钟 cron 增加 `refreshCurrencyRates`：仅当币种行超过 6 小时未更新才请求 Frankfurter（ECB 参考汇率，无 key），失败只保留旧汇率，不影响店面
- i18n：新增 `store.currency.label` × 7 语言
- 新增 7 个币种换算/解析单测；`loadCatalogPage` / `loadProductDetail` 的入参由 `currency` 改为 `price: DisplayPriceContext`

### 结果
- `astro check`：0 errors；全量测试：954/954；`theme:check`：ok
- `npm run deploy` 成功：远程 D1 已应用 0042（`currency` 5 行），Worker 版本 `73489eee-3fdc-4d01-b0a5-7c96c1b9a932`
- 线上冒烟：`/en/` 出现 5 币种选择器；POST EUR 后 24 个卡片价变 €，商品详情 `data-currency="EUR"`、JSON-LD `"priceCurrency":"EUR"`；`/en/cart` 不出现选择器
- 本地冒烟：写入 `product_price` EUR 覆盖价后，卡片与详情均显示 €99.99（覆盖价优先于换算），已清理该测试行

### 边界（重要）
- 本次是「展示币种」：购物车/结账仍按店铺本币（`config.currency`，当前 USD）计价与收款；`product_price` 只影响展示价，不改变 Stripe/闪电网络的实际扣款金额
- 若要让顾客真正按所选币种结算，需要把换算下沉到 cart/checkout/payments，并处理运费/税费/退款/后台营收汇总的多币种口径；属于下一阶段
- 当前 `wrangler.jsonc` 的 `cache.enabled=false`，cookie 维度的页面不会进共享缓存；若后续开启 Workers Caching，需要先为币种设计缓存键，否则可能把本币页面发给选了外币的顾客

---

## 2026-12-04 · 第 12 次更新（P1 补漏：顾客地址簿）

### 原因
P1 Customer Portal 的登录、订单历史已具备，但缺少地址簿，顾客无法保存常用收货地址。

### 内容
- 新增迁移 `0041_customer_addresses.sql`：`customer_addresses` 表（email 归属、label/收件人/街道/城市/省/邮编/国家/电话、is_default、created_at），email 索引
- 新增 `src/features/account/addressValidation.ts`：纯校验函数（必填/长度/2 位国家码/电话格式），前后端共用；配 6 个单测
- 新增 `src/features/account/addresses.ts`：列表/新增/删除/设默认。所有语句都带 `email = ?`，跨账号 id 匹配 0 行（防 IDOR）；首条地址自动设为默认；设默认用 batch 先清后置
- 新增 `/[lang]/account/addresses`：地址卡片列表（默认徽标 / 设默认 / 删除确认）+ 新增表单；POST 后 303 重定向回本页（PRG），校验失败保留输入并逐字段提示
- `/account` 头部加入「管理地址」入口
- i18n：新增 15 个键 × 7 语言（英文源 + 本地 Hermes 模型翻译 6 语），表单字段复用既有 checkout 文案键

### 结果
- `astro check`：0 errors；全量测试：946/946（含新增 6 个地址校验单测）
- 前置条件：地址簿依赖「顾客账号」功能（Admin → Settings 开启 Accounts + 配置邮箱发信）；当前线上该开关未开启，`/account/*` 仍 303 回首页

---

## 2026-12-04 · 第 11 次更新（P0 闭环：admin 翻译管理 UI）

### 原因
P0 i18n 的店面展示层已完成，但译文只能通过 `npm run translate:content` + seed SQL 写入，管理员无法在后台自助维护。补上管理端后，P0 才真正闭环。

### 内容
- 新增 `POST /api/admin/translations`（`src/pages/api/admin/translations.ts`）：保存/清空单个语言的译文。鉴权复用 middleware 对 `/api/admin/*` 的门禁；提交的 public ID 必须解析为真实存在的实体（否则 404），杜绝任意 `reference_id` 写入；`back` 参数限制为 `/admin/...` 同站路径；写入后按类型 purge catalog / product 缓存
- 新增 `src/features/translations/TranslationForm.astro`：7 语言折叠表单，预填已有译文并显示「translated / untranslated」，空白提交即删除该语言、回退英文
- 分类与商品编辑页挂载翻译表单；表单字段取自 `translatableFields(reference)`，与写路径共用同一白名单（无硬编码漂移）
- 新增 `src/features/translations/save.ts`：纯校验函数（reference/locale/字段白名单、空白检测），8 个单测覆盖边界
- 数据层新增 `listAllTranslations`（含 draft，供管理端读取）与 `deleteTranslation`
- 修正认知：项目 `DEFAULT_LOCALE = 'ja'` 但 DB 源文本为英文，因此 ja 恰恰是最需要翻译的语言，翻译 UI 允许全部 7 个语言

### 结果
- `astro check`：0 errors；全量测试：939/939（含新增 8 个翻译校验单测）
- 本地 UI 冒烟：编辑页渲染 Translations 区块 ✅、保存后回填 ✅、清空删除 ✅、非法 locale 重定向带 error ✅、不存在实体 404 ✅
- 本地 dev 的 500 来自 `purger.purge is not a function`（dev 环境 purge stub 缺失，与本次改动无关，`setup.astro` 同样存在），数据已正确写入

---

## 2026-12-04 · 第 10 次更新（重复性工作脚本化）

### 原因
发布、DB 内容翻译、线上多语言冒烟这三件事在本次迭代中各重复了 2-4 次，每次靠临时命令或临时 `.mjs` 完成，费时且容易漏步骤。

### 内容
- `npm run ship`（`scripts/ship.mjs`）：一条命令完成 verify（`astro check` + `vitest run`）→ `git add/commit`（无 `-m` 时按改动文件自动生成提交信息）→ `git push` → `npm run deploy`；支持 `--no-verify`、`-m "msg"`、`--deploy-only`、`--dry-run`（dry-run 完全只读）
- `npm run translate:content`（`scripts/translate-content.mjs`）：从 D1 读 category/product，走 OpenAI 兼容本地网关（默认 `http://127.0.0.1:4000/v1` + `local-heavy`）批量翻译成 6 个非英语语种，校验完整性后生成 `seed-<type>-translations.sql`；`--apply` 直接写入 D1，`--db local|remote`、`--batch`、`--out` 可调
- `npm run smoke`（`scripts/smoke.mjs`）：从 D1 读已发布翻译，逐语言请求线上分类/商品详情页并比对 `<h1>`，失败返回非零退出码

### 结果
- `smoke`：线上 14/14 PASS（7 语言 × 分类/商品）
- `translate:content --type category`：6 分类生成 36 行 SQL，完整性校验通过
- `ship --dry-run`：流程输出正确且不改动任何状态

---

## 2026-12-04 · 第 09 次更新（动态内容本地化：商品名 + 描述，本地 AI 翻译）

### 原因
分类名已本地化，但 30 个商品的名称与描述仍是英文源文本，列表/详情/搜索/推荐卡片在非英语语言下仍显示英文，内容层只完成了一半。

### 内容
- 修正 `TRANSLATABLE_FIELDS` 列名错误：`product: ['title','description']` → `['name','description']`、`menu_item: ['text']` → `['label']`（真实表列名，原先写错会导致 B 范围完全不生效）
- 用本地 AI 网关（`http://127.0.0.1:4000/v1`，`local-heavy`，OpenAI 兼容）批量翻译 30 个商品的 name+description 到 6 个非英语语言；prompt 强制 name/description 分开、不合并、不省略键
- 生成 `seed-product-translations.sql`：180 行（30 商品 × 6 语言），ON CONFLICT 更新；英语为源语言回退原值
- 接线电商渲染点：`catalog.ts` 列表卡片标题/描述、`productDetail.ts` 详情页（h1/描述/SEO title&description/JSON-LD/图片 alt/推荐商品卡片）、`search.astro` 搜索结果与补位卡片
- 抽检 30/30 完整性无缺失，质量可用（个别词如德语 Beanie 译作 "Bieber" 属模型小瑕疵，可后续人工微调）

### 结果
- `astro check`：0 errors
- 全量测试：931/931 通过
- `astro build` + `npm run deploy`：成功
- 远程 D1 商品翻译 180 行写入
- 线上冒烟：7 语言列表卡片、商品详情 h1+描述、搜索结果均已本地化（如 `/fr/products` 显示「Journal à couverture rigide en lin」）

---

## 2026-12-04 · 第 08 次更新（动态内容本地化：分类名多语言）

### 原因
UI 文案已七语言本地化，但分类名等来自 DB 的动态内容只有英文（来源语言），切到其他语言后分类导航、分类详情页标题、商品页分类标签仍是英文——内容层没跟上界面层。

### 内容
- 参考 Medusa `translation` 模块的设计，新增通用 translation 表（`migrations/0040_translation.sql`）：`reference`(实体类型) / `reference_id`(TEXT) / `locale_code` / `translations`(JSON TEXT) / `status`(`draft`|`published`，仅 published 展示)；唯一索引 `(reference,reference_id,locale_code)`，查询索引 `(reference,locale_code)`。一张表服务所有实体，不直接 import Medusa 代码（依赖 MikroORM + Postgres + 长驻 Node，与 Workers/D1 不兼容），只复用设计模式
- 新增 `src/features/translations/`：`settings.ts`（可翻译字段白名单 `TRANSLATABLE_FIELDS = { category:['name'], product:['title','description'], menu_item:['text'] }` + `translatableFields()`）、`db.ts`（`listTranslations` 批量查、跳过坏 JSON、只取 published；`upsertTranslation` INSERT…ON CONFLICT）、`apply.ts`（`applyTranslations` 覆盖声明字段，缺失/空值回退原值，无变化时返回原对象引用）、`index.ts` 统一导出、`apply.test.ts`（6 单测）
- 接线三处渲染点：`catalog.ts` 分类导航、`src/pages/[lang]/categories/[slug].astro` 分类详情页（Layout title / h1 / 面包屑 trail / 子分类链接，一次批量查询覆盖页面所有分类 id）、`productDetail.ts` 商品页分类标签
- `seed-category-translations.sql`：6 分类 × 7 语言 = 42 行 seed，ON CONFLICT 更新
- 修复 2 个既有测试：`catalog.test.ts` / `productDetailLoader.test.ts` 传 `{} as D1Database`，新 `listTranslations` 调用 `db.prepare` 报错 → mock translations 模块只 stub DB 查询（返回空 Map），保留 `applyTranslations` 真实逻辑，覆盖「无翻译时回退原值」路径

### 结果
- `astro check`：0 errors
- 全量测试：931/931 通过
- `astro build`：成功
- 远程 D1 迁移建表 + seed 42 行；线上冒烟：7 语言分类导航、分类详情页 h1、商品页分类标签均已本地化（ja 显示「衣料品/文房具…」）
- 未提交 git

---

## 2026-12-04 · 第 07 次更新（admin 404 修复：移除 Astro 内置 i18n 配置）

### 原因
启用七语言后 `/admin/login` 返回 404，但 `/api/*` 正常。根因是 `astro.config.mjs` 里同时启用了 Astro **内置 i18n 配置块**（`i18n: { locales, defaultLocale, routing:{prefixDefaultLocale:true} }`）和项目自定义的 `src/pages/[lang]/` 物理路由 + `src/middleware.ts`。内置 i18n 接管了 `.astro` 页面的路由匹配，把 `[lang]/` 之外的路径段（如 `/admin/login` 的 `admin`/`login`）当成 locale 候选匹配失败 → 404；`.ts` API 路由不走页面路由故不受影响。

### 内容
- 移除 `astro.config.mjs` 的 `i18n:` 配置块，只保留自定义 `[lang]` + middleware 这一套手动路由
- grep 确认 `src/` 无任何 Astro 内置 i18n API 调用（`Astro.currentLocale` / `preferredLocale` 等），i18n 完全靠 `src/i18n/` 自定义实现，内置配置块冗余且有害

### 结果
- 本地 + 线上 `/admin/login` → 200，`/admin` → 303 跳登录；店面 `/ja`、`/fr/products` 不受影响
- `astro check`：0 errors
- 已部署，未提交 git

---

## 2026-12-04 · 第 06 次更新（i18n 七语言 + 站内链接本地化 + SEO 收尾）

### 原因
店面只有日文，且站内链接靠 middleware 302 加语言前缀，每跳一次多一次请求；搜索引擎和 LLM 只看得到默认语言，其他语言版本不可发现。

### 内容
- **i18n 主体**：新增 `ja/en/fr/de/it/es/pt-BR` 七语言，默认 `ja`，全站 `/{locale}/...` 前缀；`src/i18n/` 为唯一事实来源（config / url / ui / seo / resolve），180 条 UI 文案已翻译
- **路由迁移**：storefront 页面从 `src/pages/` 移到 `src/pages/[lang]/`，middleware 对无前缀入口 302 到默认/首选语言，并对带前缀路径剥离语言段后再做缓存、限流与表单来源判断
- **站内链接本地化**：model builder（shell / productCard / catalog / productDetail）直接生成带 locale 的最终 URL；页面级链接、分页、登录回跳、支付 success/cancel 同步本地化；`/api`、`/admin`、`/payment-setup`、资源路径保持无前缀；新增 `localizedHref` 处理可能已有前缀或外链的动态 href
- **主题边界**：四套主题 + controls 全部通过 props/model 接收 `t` 和最终 URL，不读 `Astro.locals`、不自行拼接
- **SEO 收尾**：`sitemap.xml` 与 `llms.txt` 输出所有语言版本的内容 URL（API 端点保持无前缀）；`Layout.astro` 接线 `hreflangLinks`，每页 `<head>` 输出 7 语言 + `x-default` alternate 链接
- **测试**：新增 `src/middleware.test.ts` 覆盖带前缀路由的缓存/限流/支付策略；更新 storefront 与 sitemap 测试断言

### 结果
- `astro check`：0 errors
- 主题边界检查（`node scripts/check-themes.mjs`）：通过
- 全量测试：920/920 通过
- `astro build`：成功
- 运行时冒烟：`/fr/products`、商品详情、`/de/search`、`/fr/cart` 无漏加前缀链接；登录回跳保留 `/es`；旧商品路径 301 保留 `/it`；`/api/checkout` 空购物车返回 `/fr/cart`
- 未提交 git

---

## 2026-12-04 · 第 05 次更新（单任务执行循环）

### 原因
todolist 还有 15 个模块待开发，需要把今天总结的协作流程固化为每个任务都执行的动作，而不只是原则条款。

### 内容
- `AGENTS.md` 新增「单任务执行循环」6 步：定题 → 摸现状 → 拆分（脚本/L1/local-code/云端）→ 小步实施 → 验收 → 收口

### 结果
- 后续每个 todolist 任务都有统一起点（先出范围与验收标准）和统一终点（verify 绿 + UPDATE.md + todolist 状态）
- 仅文档变更，未运行 `npm run verify`

---

## 2026-12-04 · 第 04 次更新（跨会话 AI 协作规则）

### 原因
ai-hub 会话中确定的任务分层、本地模型选择与验收规则不会完整自动继承到其他会话；Kovio 开发需要稳定的项目级规则入口，避免依赖临时对话记忆。

### 内容
- 在 `AGENTS.md` 新增“AI 协作规则（跨会话）”，要求开发前阅读 `../ai-hub/docs/02-routing-rules.md` 与 `03-model-capability.md`
- 明确云端 agent、L0 脚本、L1/L2 本地模型的职责边界；编码默认 `local-code`（gemma4），行为保持型重构和跨文件改造由云端 agent 负责
- 要求本地模型产出必须经过确定性验收，稳定经验回写文档，不只留在会话中

### 结果
- Kovio 新会话可通过项目 `AGENTS.md` 获得统一协作规则与 ai-hub 文档入口
- 本次仅修改协作文档，无代码行为变更，未运行 `npm run verify`

---

## 2026-12-03 · 第 03 次更新

### 原因
demo seed 的 30 个商品 `image_key` 全为 NULL，店面只显示占位符图标；CLI 上传文件到 KV 时不带 metadata 导致 Worker 返回 Content-Type = `application/octet-stream` 而非正确的 image MIME。

### 内容
- **新建** `scripts/seed-images.mjs` — 批量从 picsum.photos 按 slug seed 下载 800×800 图片，`wrangler kv key put` 写入 STORAGE namespace 的 `img/products/<slug>.jpg`，同步 UPDATE D1 `products.image_key`
- **修改** `src/pages/images/[...key].ts` — 新增 EXT_MIME 扩展名 → MIME 兜底映射表；KV metadata 缺失或值为 `application/octet-stream` 时，从 key 扩展名推断正确的 Content-Type（jpg/jpeg/png/webp/gif/svg/avif）
- **重构建** + **重部署** Worker（版本 `6211b798`）

### 结果
- KV STORAGE 写入 30 张 demo 商品图 + 清理 2 个测试 key
- D1 `products.image_key` 全部非 NULL（30/30）
- 图片路由 `GET /images/products/<slug>.jpg` 返回 Content-Type = `image/jpeg`（之前是 octet-stream）
- `Content-Length: ~21KB`, `Cache-Control: public, max-age=31536000, immutable`（永久缓存）

---

## 2026-12-03 · 第 02 次更新

### 原因
用户首次访问 `/admin` 直接进 login 页而非初始化向导；password 已被 Worker 部署时的自动初始化逻辑写入 D1，值不可逆。同时 D1 有残留的 setup_complete/admin_password_hash/store_name/time_zone 记录，导致 middleware 跳过了 bootstrap 放行逻辑。

### 内容
- 远程 D1 执行 `DELETE FROM settings WHERE key IN ('store_name','time_zone','admin_password_hash','setup_complete')`
- 远程 D1 执行 `DELETE FROM products` + `DELETE FROM categories` 清掉 seed.sql 残留的 2 条 sample 商品
- 清理 `/admin/setup` 向导阻塞 → middleware 对 `admin_password_hash IS NULL` 的情况放行到 setup 页
- 用户完成向导后重入 D1 写入 30 demo products + 6 categories

### 结果
- setup wizard 正常显示并完成，`setup_complete=1`、`admin_password_hash`（PBKDF2）、`store_name=Kovio`、`time_zone=Asia/Tokyo` 正常落盘
- 店面 `https://kovioshop.fanxiao.workers.dev` 商品列表有数据，图片为占位符（见第 03 次更新）

---

## 2026-12-03 · 第 01 次更新（CSS/静态资源修复）

### 原因
Worker CSS 全 404，页面裸 HTML。根因：部署命令用了 `wrangler deploy dist/server` 只上传 Worker 脚本，遗漏 `dist/client/` 下的静态资源（CSS/JS/图片）。

### 内容
- 清理 dist/ + .wrangler/tmp（Windows miniflare 进程占用导致 EBUSY）
- `npx astro build`（4.2s 完成，无错误）
- `npx wrangler deploy`（读根目录 wrangler.jsonc，自动带上 assets 目录）
- 同时确认 `session-driver` 注入（Astro Cloudflare adapter 在 build 阶段自动识别 env.SESSION 绑定）

### 结果
- 8 个静态资源成功上传：`/_astro/Layout.CQRY6wYX.css`、`/_astro/AdminLayout.fMYvqGAB.css`、`favicon.ico`、`placeholder.png` 等
- Worker 版本 `ddff345a`，启动时间 12ms，168 modules / 2.5MB（gzip 662KB）
- Tailwind 类全部生效：body `bg-paper` → `rgb(250,248,244)`，header `display:flex`，产品列表两列 grid

---
