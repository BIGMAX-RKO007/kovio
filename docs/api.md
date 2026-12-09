# API 参考（Kovio）

所有金额都是**整数最小单位（分）**，货币代码为小写 ISO（如 `usd`）。页面路由带语言前缀（`/ja/...`、`/en/...`，共 7 种语言），API 路由不分语言。未特别说明的 POST 接口要求同源 `Origin` 头（浏览器表单自动携带；脚本调用时按示例带上）。

## 健康检查

`GET /api/health` → `200 {status:"ok", db:"ok", latency_ms, time}`；数据库不可用时 `503`。无鉴权，可公开给监控使用。

## 公共目录 API（只读）

### `GET /api/products`

查询参数：`q`（搜索词，走当前搜索后端）、`limit`（1–100，默认 24）、`offset`（默认 0）。

响应：`{products, total, limit, offset}`。每项包含 `slug`、`name`、`price: {amount, cents, currency}`、`image`、`url`（绝对链接，基于 canonical origin）、`categories`（分类名数组）等。仅返回在售商品。支持 CORS 预检（`OPTIONS`）。

### `GET /api/products/:slug`

单个商品详情（同上形状，含变体/附件价格）。不存在返回 404。

## 签名服务 API（只读，HMAC）

`GET /api/service/products` 与公共目录同形，但需 HMAC 签名（Admin → API Keys 签发密钥后，密钥只显示一次），且响应 `private, no-store`。请求头：

| 头 | 值 |
|---|---|
| `x-kovio-key-id` | 密钥 ID |
| `x-kovio-timestamp` | Unix 秒，±300s 窗口 |
| `x-kovio-nonce` | 16–128 字符随机串，15 分钟内不可重用 |
| `x-kovio-signature` | HMAC-SHA256（以密钥为 key，对规范化请求串签名，实现见 `src/features/apiKeys/hmac.ts`） |

未配置 `SECRETS_KEK` 时返回 `503`；签名/时间窗/nonce 不合法返回 `401`。

## 购物车

`POST /api/cart`（表单）：`_action=add|update|remove`。`add` 需 `product_id`（`prod_…` 公共 ID，可选 `variant_id`、`extra`）；`update`/`remove` 用行 `key`（`product[:variant][#extras]` 公共 ID 元组）与 `qty`。数字 row ID 一律不接受。带 `x-partial: 1` 头时返回 `204`（抽屉用），否则 `303` 跳转购物车页。购物车关闭时拒绝所有变更。购物车状态在 HttpOnly cookie 中。

显示货币：`POST /api/currency`（表单 `currency` + `redirect`）只记偏好 cookie；结算始终使用店铺基础货币回路。

## 结账

两种入口语义一致：页面表单（商城页面流）与 JSON（agent/脚本流）。

### JSON：`POST /api/checkout`

请求体示例：

```json
{
  "items": [{"slug": "sample-tee", "quantity": 1}],
  "method": "demo",
  "ship_to": {
    "email": "buyer@example.com", "name": "Buyer", "line1": "1 Test St",
    "city": "Testville", "postal": "12345", "country": "US"
  }
}
```

- `items[]`：`slug` + `quantity`（可选 `variant`/`extras` 选择器）；
- `method`：`stripe` | `lightning` | `opennode` | `demo`（仅已配置的轨道可用，响应含 `available_methods`）；
- `ship_to`：**含实物商品时必填**（含地址与 `country`，这是站内轨道唯一的计税/配送目的地）；纯数字购物车可省略——不收运费，卡轨道保留 Stripe Tax 设置，站内轨道固定税率为 0。

响应（`200`）：`checkout_url`（托管页或 Lightning 支付页）、`flow`（`redirect`|`invoice`）、`order_public_id`、`currency`、`subtotal_cents`、`tax_cents`、`tax_inclusive`、`tax_rate_bps`；站内选好运费时另含 `shipping_cents`、`shipping_label`、`total_cents`。Lightning 另含 `lightning: {invoice, amount_sat, payment_hash, expires_at}`。含订单生命周期时含 `order_status_url`（用 returned token 轮询，见下）。

错误语义：`400` 参数/缺目的地，`409` 库存刚售罄，`422` 目的地不可达（`reason: "destination"` / `"missing_weight"` 等，响应体带当前目录 `items` 供重试）。

> 金额一致性：站内三轨道共用同一公式（`totalWithTax`），税基为商品小计、运费不计税。含税模式下 `tax_cents` 已含在商品价内，不得再加一次。Stripe 轨道以 Stripe 实收 `amount_tax` 为权威，税模式经 Session metadata 回落库。

### 表单：`POST /api/checkout`（页面流）

商城页面把同样的选择以表单字段提交（商品公共 ID、轨道、地址字段）；或直接打开本地化结账页 `/ja/checkout`（站内轨道）走“地址 → 运费 → 支付”三段流。纯数字购物车在站内页面只收邮箱，不询地址、不收运费、0 税。

### 订单状态轮询

`GET /ja/order/:token/status`（token 来自 `order_status_url` 或确认页链接）返回 JSON：`status`（如 `confirming` → `paid`）、行项目（含 `item_public_id` 与数字交付的 `download_url`）。该 URL 是能力凭证，等同订单访问权，请勿外泄此 token。

## Webhooks

| 端点 | 事件 |
|---|---|
| `POST /api/webhook/stripe`（亦为默认 `/api/webhook`） | `checkout.session.completed`、`checkout.session.async_payment_succeeded`、`checkout.session.expired`、`charge.refunded` 等；用 `constructEventAsync` 验签（Workers 无 Node crypto） |
| `POST /api/webhook/lightning` | LNbits/Phoenixd 通知——仅作提示，权威状态由服务端向节点复查（`getIncoming`） |
| `POST /api/webhook/opennode` | OpenNode 回调 |

订阅清单与 test/live 切换见 [operations.md](operations.md)。

## MCP Server

独立 Worker（`mcp/`，自有 `package.json`，不要把它的依赖加回根包）。工具分两组：

- 店面（免鉴权）：`browse_products`、`get_product_details`、`payment_methods`、`create_checkout`、`check_order_status`；
- 运营（需鉴权）：`list_products`、`get_product`、`list_orders`、`get_order`、`order_stats`、`daily_totals`、`create_product`、`update_product`、`fulfill_order`。

部署与校验：`npm run mcp:deploy` / `npm run mcp:check`（渲染模板配置做 dry-run）。模板在 `mcp/wrangler.template.jsonc`，真实配置为每实例单独维护且不进仓库。
