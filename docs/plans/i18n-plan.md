# i18n 实施方案（Kovio）

> 状态：草案，待确认后进入实施
> 生成日期：2026-12-03
> 目标：为 Kovio 店铺前台（storefront）提供多语言能力，后台（admin）保持英文。
> 方案基调：Astro 原生 i18n + 自建抽象层，避免未来扩展语言或更换翻译库时返工。

---

## 1. 范围

做：店铺前台的 7 种语言（`ja` / `en` / `fr` / `de` / `it` / `es` / `pt-BR`），包含路由、商品与分类内容、UI 文案、搜索、结账页、订单邮件、SEO。

不做：
- Admin 后台多语言（固定英文）
- 多币种（独立议题，本次不混入；currency 仍为构建期单一值）
- 商品内 Markdown 正文的分语言编辑（跟随当前语言录入即可）
- sitemap / robots / llms.txt 的语义本地化（仅做多语言 URL 枚举）

---

## 2. 已定决策

| 项 | 决策 | 说明 |
|---|---|---|
| 路由结构 | Locale 前缀 | `/{locale}/products`、`/{locale}/product/{slug}` |
| 默认语言前缀 | **全带前缀**（`prefixDefaultLocale: true`） | 7 语言平权，hreflang 一一对应，切换语言只替换第一段 |
| 默认语言 | `ja` | 依据：东京运营、聚焦日本客群。如判断有误，仅改 `src/i18n/config.ts` 一处 |
| 内容翻译存储 | 独立翻译表 + 主表回退 | 主表 `products.name/description` 保留为默认语言与兜底 |
| 翻译状态 | `status`（draft/reviewed）+ `source`（machine/manual） | 前台仅使用 `reviewed`；`draft` 视为"未翻译"走回退 |
| 回退链 | 当前语言 → 回退语言 → 默认语言 → 主表 | 任一层缺失即继续回退，不出现空白 |
| URL slug | 各语言共用同一 slug | 仅在路径加语言前缀，利于 hreflang |
| UI 文案 | 代码内 TS 字典，不放数据库 | `src/i18n/locales/*.ts` |
| 商家维护内容 | 放数据库翻译表 | 商品、分类、变体、Pages |
| 运费方案名 | 走语言文件 | 属构建期配置（`config.ts` 的 label），非 DB 数据 |
| 订单快照 | 下单时固化 | `order_items.name` 已是快照；`orders` 新增 `locale` 列 |

## 3. 待确认（不阻塞骨架搭建）

| 项 | 当前采用的默认值 | 影响 |
|---|---|---|
| 语言分批上线 | 首批 `ja + en`，其余 5 种后续补齐 | 决定翻译工作量与验收节奏 |
| 翻译生产工具 | DeepL API 生成 `draft` + 人工审核为 `reviewed` | 无 API key 时退化为纯人工录入 |
| 货币 | 维持构建期单一 currency | 若目标是日本市场，应设为 `jpy` |
| 日语搜索实现 | FTS5 `trigram` 分词器 | 若复杂度超预期，降级为 `LIKE`（商品 < 500 完全够用） |
| 法律页（Pages）语言范围 | 仅 `ja + en` | 其余语言回退默认 |

---

## 4. 架构总览：抽象层

原则：页面与组件**不直接**读 `Astro.currentLocale`、**不手拼** URL、**不直接** JOIN 翻译表。全部经由 `src/i18n/` 的出口。

```
src/i18n/
  config.ts       语言常量：LOCALES / DEFAULT_LOCALE / FALLBACKS / isLocale
  resolve.ts      请求语言解析：cookie > Accept-Language > 默认
  url.ts          多语言 URL 生成（内部封装 astro:i18n）
  ui.ts           t(locale, key) + 文案字典加载
  locales/
    ja.ts
    en.ts
    fr.ts         （后续）
    ...
  repository.ts   翻译数据访问：批量查询 + reviewed 过滤 + 回退合并
  format.ts       formatDate / formatPrice 接受 locale
  seo.ts          hreflang / canonical / og:locale
  middleware.ts   注入 locals.locale，处理无前缀重定向
```

反向约束：不加 DI 容器、不加 interface + 工厂。Kovio 规模不需要，直接导出纯函数。

### 4.1 关键接口签名

```ts
// config.ts
export const LOCALES = ['ja', 'en', 'fr', 'de', 'it', 'es', 'pt-BR'] as const;
export type Locale = (typeof LOCALES)[number];
export const DEFAULT_LOCALE: Locale = 'ja';
export const FALLBACKS: Partial<Record<Locale, Locale>> = {
  fr: 'en', de: 'en', it: 'en', es: 'en', 'pt-BR': 'en',
};
export function isLocale(value: unknown): value is Locale;

// resolve.ts
export function resolveLocale(request: Request, cookieLang?: string | null): Locale;

// url.ts（内部用 astro:i18n 的 getRelativeLocaleUrl，保证与 astro.config 一致）
export function localizedPath(locale: Locale, path: string): string;
export function switchLocalePath(pathname: string, target: Locale): string;

// ui.ts
export function t(locale: Locale, key: string, params?: Record<string, string | number>): string;

// repository.ts（唯一翻译数据入口）
export type TranslatableKind = 'product' | 'category' | 'variant' | 'page';
export function getTranslations(
  db: D1Database,
  kind: TranslatableKind,
  ids: number[],
  locale: Locale,
): Promise<Map<number, { name: string | null; description: string | null }>>;

// format.ts
export function formatDate(value: string | null, locale: Locale): string;
export function formatPrice(cents: number, locale: Locale, currency?: string): string;

// seo.ts
export function hreflangLinks(pathname: string): Array<{ hreflang: string; href: string }>;
```

---

## 5. 路由与目录变更

```
src/pages/[lang]/                    ← 新建，storefront 全部迁入
  index.astro                        /:lang/
  products/index.astro               /:lang/products
  products/[slug].astro              /:lang/products/:slug
  product/[slug].astro
  cart.astro
  checkout.astro
  search.astro
  express.astro
  payment-setup.astro
  categories/[slug].astro
  category/[slug].astro
  pages/[slug].astro
  order/[token].astro
  order/[token]/status.ts
  order/[token]/download/[itemPublicId].ts
  pay/[publicId].astro
  account/index.astro
  account/login.astro
  account/logout.astro
  account/verify.astro
  partials/*
  404 → 由全局 404 处理

src/pages/admin/**      不变
src/pages/api/**        不变（可选接受 ?locale= 或 Accept-Language）
src/pages/images/**     不变
src/pages/robots.txt.ts / sitemap.xml.ts / llms.txt.ts  不变（sitemap 输出多语言 URL）
```

### astro.config.mjs 增量

```js
i18n: {
  locales: ['ja', 'en', 'fr', 'de', 'it', 'es', 'pt-BR'],
  defaultLocale: 'ja',
  routing: {
    prefixDefaultLocale: true,
  },
},
```

### middleware 行为

1. 命中 `/admin`、`/api`、`/images`、`/robots.txt`、`/sitemap.xml`、`/llms.txt`、`/cdn-cgi` → 原逻辑不变。
2. 命中 `/[locale]/...` → 解析 `Astro.currentLocale`，注入 `locals.locale`，同时写/读 `lang` cookie。
3. 命中根路径或其他无前缀 storefront 路径 → 读 cookie → 读 `Accept-Language` → 302 到 `/{locale}/...`。
4. 非法 locale 段 → 404 或重定向默认语言（取其一，推荐 302 到默认语言）。

---

## 6. 数据模型

### 6.1 迁移文件

```
migrations/
  0040_i18n_translations.sql
  0041_i18n_order_locale.sql
  0042_i18n_fts.sql
```

### 6.2 0040_i18n_translations.sql

```sql
-- 商品翻译：主表 products.name/description 保留为默认语言与兜底
CREATE TABLE IF NOT EXISTS product_translations (
  product_id  INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  locale      TEXT    NOT NULL,
  name        TEXT,
  description TEXT,
  status      TEXT    NOT NULL DEFAULT 'draft',   -- draft | reviewed
  source      TEXT    NOT NULL DEFAULT 'machine', -- machine | manual
  updated_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (product_id, locale)
);
CREATE INDEX IF NOT EXISTS idx_product_translations_locale
  ON product_translations (locale, status);

-- 分类翻译
CREATE TABLE IF NOT EXISTS category_translations (
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  locale      TEXT    NOT NULL,
  name        TEXT,
  description TEXT,
  status      TEXT    NOT NULL DEFAULT 'draft',
  source      TEXT    NOT NULL DEFAULT 'machine',
  updated_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (category_id, locale)
);
CREATE INDEX IF NOT EXISTS idx_category_translations_locale
  ON category_translations (locale, status);

-- 变体翻译（表名以 migration 0017 实际结构为准，此处为占位）
-- 若变体表无独立 id，则并入 product_translations 的扩展列或单列 name_i18n
CREATE TABLE IF NOT EXISTS variant_translations (
  variant_id  INTEGER NOT NULL,
  locale      TEXT    NOT NULL,
  name        TEXT,
  status      TEXT    NOT NULL DEFAULT 'draft',
  source      TEXT    NOT NULL DEFAULT 'machine',
  updated_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (variant_id, locale)
);

-- Pages（CMS 静态页）翻译
CREATE TABLE IF NOT EXISTS page_translations (
  page_id     INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  locale      TEXT    NOT NULL,
  title       TEXT,
  content     TEXT,
  status      TEXT    NOT NULL DEFAULT 'draft',
  source      TEXT    NOT NULL DEFAULT 'machine',
  updated_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (page_id, locale)
);
```

> 注：`variant_translations` / `page_translations` 的外键与真实表名需在实施阶段核对 migration 0017 / 0026 的实际 schema 后修正。

### 6.3 0041_i18n_order_locale.sql

```sql
-- 记录下单语言，供订单邮件、客服、后续统计使用
ALTER TABLE orders ADD COLUMN locale TEXT NOT NULL DEFAULT 'ja';
```

> `order_items.name` 已存在于 0001，作为下单时的商品名快照，无需新增。翻译表后续变更不影响历史订单。

### 6.4 0042_i18n_fts.sql（日语搜索）

```sql
-- 日语无空格分词，unicode61 失效；用 trigram
CREATE VIRTUAL TABLE IF NOT EXISTS fts_product_i18n USING fts5(
  name,
  description,
  locale UNINDEXED,
  product_id UNINDEXED,
  tokenize='trigram'
);

-- 同步触发器：仅同步 reviewed 的翻译
CREATE TRIGGER IF NOT EXISTS trg_product_tr_ai AFTER INSERT ON product_translations
WHEN NEW.status = 'reviewed'
BEGIN
  INSERT INTO fts_product_i18n (name, description, locale, product_id)
  VALUES (NEW.name, NEW.description, NEW.locale, NEW.product_id);
END;

CREATE TRIGGER IF NOT EXISTS trg_product_tr_ad AFTER DELETE ON product_translations
BEGIN
  DELETE FROM fts_product_i18n
  WHERE product_id = OLD.product_id AND locale = OLD.locale;
END;

CREATE TRIGGER IF NOT EXISTS trg_product_tr_au AFTER UPDATE ON product_translations
BEGIN
  DELETE FROM fts_product_i18n
  WHERE product_id = OLD.product_id AND locale = OLD.locale;
  INSERT INTO fts_product_i18n (name, description, locale, product_id)
  SELECT NEW.name, NEW.description, NEW.locale, NEW.product_id
  WHERE NEW.status = 'reviewed';
END;
```

搜索流程：当前 locale 为 `ja` 时查 `fts_product_i18n WHERE locale='ja'`；其他语言可继续用现有 `fts`（默认语言）或同样走 trigram 表。

> 降级路径：若 trigram 索引体积或触发器复杂度不可接受，改为 `LIKE '%' || ? || '%'` 查询 `product_translations`（商品 < 500 时性能足够）。

---

## 7. 实施阶段

### 阶段 0 — 脚手架（不动业务）
- `astro.config.mjs` 增加 `i18n` 配置
- 新建 `src/i18n/config.ts` / `resolve.ts` / `url.ts` / `format.ts` / `seo.ts`
- 加一个临时验证页确认 `Astro.currentLocale` 可用

### 阶段 1 — 路由迁移
- `git mv` 约 20 个 storefront 页面到 `src/pages/[lang]/`
- 修正页面内相对 import 层级
- 扩展 `src/middleware.ts`：locale 注入 + 无前缀 302
- 全站内部链接改用 `localizedPath()`（含 Header/Footer/ProductCard 等主题组件）
- 验收：`/ja/products`、`/en/products` 均可渲染；根路径 `/` 正确重定向

### 阶段 2 — D1 迁移
- 应用 0040 / 0041 / 0042
- 核对 0017 / 0026 真实表名后修正翻译表外键
- 本地 + 远程各跑一次迁移

### 阶段 3 — 数据访问层
- 实现 `repository.ts`（批量查 + reviewed 过滤 + 三级回退）
- `src/features/catalog/serialize.ts` 增加 `locale` 入参并调用 repository
- `/api/products/*` 接受 `locale`（query 或 header）
- `productDetail.ts` / `productCard.ts` / `shell.ts` 接入
- 验收：同一商品在 `ja` 有翻译时显示日文，无翻译时回退英文，再回退主表

### 阶段 4 — UI 文案
- 建 `src/i18n/locales/ja.ts` + `en.ts`，按 `store.*` 命名空间组织
- 替换 273 处硬编码（优先 storefront 5 个核心页：首页/列表/详情/购物车/结账）
- 4 个主题（`themes/kovio`、`themes/market`、`themes/studio`、`themes/default`）的 Header/Footer/ProductCard/ProductDetail 同步替换
- 验收：切到 `/en/` 后核心路径无中文/日文残留

### 阶段 5 — 格式化与 SEO
- `formatDate` / `formatPrice` 改为接受 locale，替换 `config.ts` 中硬编码 `en-US`
- `Layout.astro` 注入 canonical + hreflang + og:locale
- `sitemap.xml.ts` 输出多语言 URL（每语言一组 `<url>` + `<xhtml:link rel="alternate">`）
- 验收：页源码含 7 条 hreflang（未上线的语言可先只输出已启用语言）

### 阶段 6 — 搜索 / Stripe / 邮件
- 搜索按 locale 选表（日语走 trigram）
- `/api/checkout.ts` 的 Stripe Session `locale` 与 line item 名称按当前 locale 取
- checkout 写入 `orders.locale`
- 邮件模板（`orderConfirmation.ts` / `loginLink.ts`）按 `orders.locale` 或用户语言渲染
- 验收：日语下单 → 邮件为日语 → 订单详情页显示日文商品名

### 阶段 7 — 验证与部署
- `npx astro build` 通过
- `npx wrangler deploy`（注意 Windows EBUSY，先清理 dist/.wrangler）
- 线上逐语言走核心链路：列表 → 详情 → 加购 → 结账 → 邮件
- 更新 `UPDATE.md` 与 `todolist.md`

---

## 8. 验收标准

1. `/{locale}/products` 等 7 条路径均 200；`/` 302 到 `/{DEFAULT_LOCALE}/`
2. 商品无翻译时显示默认语言，不出现空白或 `[object Object]`
3. 未审核（`draft`）的翻译不在前台出现
4. `<head>` 含 canonical + 全部已启用语言的 hreflang + `og:locale`
5. 日语搜索能命中日文商品名（trigram 或 LIKE）
6. 日语下单后，订单邮件与订单详情页商品名为日文
7. 修改某商品翻译后，历史订单的商品名不变（快照验证）
8. `tsc` 无新增错误；`deploy-plan.test.mjs` 全过

---

## 9. 风险与注意事项

| 风险 | 说明 | 应对 |
|---|---|---|
| Windows EBUSY | `astro build` 末尾清理 `.wrangler/tmp` 失败 | 构建前停 Node 进程、清 dist 与 .wrangler |
| import 层级断裂 | `git mv` 到 `[lang]/` 后相对路径需增一层 | 迁移后跑 `tsc` 与 `astro build` 兜底 |
| SSR 下 locale 失效 | `Astro.currentLocale` 依赖 `[lang]` 段正确 | middleware 兜底解析，未知 locale 重定向默认 |
| FTS5 trigram 体积 | CJK 索引膨胀 | 仅索引 reviewed 翻译；必要时降级 LIKE |
| 订单历史被改写 | 若订单靠 JOIN 取商品名 | 坚持 `order_items.name` 快照，禁止回查翻译表 |
| Stripe 名称语言 | line item 用错语言 | checkout 时显式传当前 locale 的翻译名称 |
| 主题遗漏 | 4 套主题各自硬编码文案 | 阶段 4 建立检查清单，逐主题核对 |

---

## 10. 后续（不在本次范围）

- 多币种 / 汇率（P2）
- 翻译管理总览页（翻译完成度看板）
- 顾客语言偏好持久化到账户
- 自动翻译流水线（DeepL 批量任务 + 定时同步）
