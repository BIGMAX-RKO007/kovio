# 上线前收敛清单（Go-Live）

> 用法：**一次只做一项**，做完在进度表打勾并记下证据；全部完成后把结论并入 [`operations.md`](operations.md) §3「上线切换」，本文可删。
> 起因：`shop.fanxiao.link` 与 `kovioshop.fanxiao.workers.dev` 同时服务同一个 Worker，收款本身不受影响，但**链接、会话、SEO、白名单**四处会错位。

---

## 0 现状盘点（2026-12-12 实测）

| 检查 | 结果 |
|---|---|
| `https://shop.fanxiao.link/ja` | 200；`<link rel="canonical">` 指向 `shop.fanxiao.link`（**自己**） |
| `https://kovioshop.fanxiao.workers.dev/ja` | 200；canonical 指向 `workers.dev`（**自己**）→ 两套 self-canonical，属重复内容 |
| `CANONICAL_ORIGIN` | 未设置（`wrangler.jsonc` 无 `vars`） |
| `store_url`（settings 行） | **2026-12-12 只读确认：`https://kovioshop.fanxiao.workers.dev`**——邮件/通知链接目前指向 workers.dev |
| `https://shop.fanxiao.link/api/products` | 返回的 `url` 跟随请求 origin |

结论：两个域名都“正常”，问题不是配置错误，而是**没有收敛到一个业务域名**。一个具体后果：购物车与登录会话 cookie 按 host 隔离，买家在一个域名加购/登录、被链接（邮件里的订单链接走 `store_url`）带到另一域名时会发现购物车为空、未登录——支付本身（金额、签名、webhook 对账）不受影响，错位的是链接、会话与 SEO。

## 进度

| # | 项 | 状态 |
|---|---|---|
| D0 | 现状盘点：`store_url` / Stripe endpoint / Turnstile 白名单 | **库内已读**（2026-12-12）：`store_url=https://kovioshop.fanxiao.workers.dev`；`turnstile_enabled`/`turnstile_site_key`/`payment_provider` 均无行 → Turnstile 未启用、默认轨走 config 缺省（stripe）。**待补**：Stripe endpoint URL + secret 末四位、Turnstile 控制台确认无 widget |
| D1 | 设置 `CANONICAL_ORIGIN` 并部署 | **已备妥，未部署**：PR #42（main 73a9e8e）写入 `wrangler.jsonc` vars（fail-closed 注释）+ deploy smoke 改读 built config 的 `CANONICAL_ORIGIN`（缓存关闭时也不再跳过）；verify + CI 全绿。等部署指令 |
| D2 | 复核 canonical / API / robots 三处收敛 | 待办（D1 部署后执行） |
| D3 | 决定 `workers.dev` 去留，纠正 `store_url` | 待办 |
| D4 | Stripe webhook endpoint 与签名密钥对齐 | 待办（依赖 D0 的 Stripe 读数） |
| D5 | Turnstile hostname 白名单 | **N/A**：库内未启用，按 D0 第 3 条规则跳过（控制台侧待用户瞄一眼最终确认） |
| D6 | 真实小额单闭环（邮件链接域名） | 待办 |

> 顺序理由：D0 只读、零风险，先拿事实；D1 一条配置解决 80% 的错位；D2 验证 D1；D3–D5 依赖 D0 的读数；D6 是最后的总验收。

---

## D0 现状盘点（只读）

要拿到三样事实，全部只读，不改任何东西。

**1. 库内现状**（不回显 `enc:*` 原文）

```
npx wrangler d1 execute kovio-db --remote --command "SELECT key, value FROM settings WHERE key IN ('store_url','turnstile_enabled','turnstile_site_key','payment_provider')"
```

重点看 `store_url`：它是**最近一次结算的 origin**，决定 cron 发信时拼的订单链接域名。若现在指向 `workers.dev`，说明已有真实/测试单从该域名完成结算。

**2. Stripe 侧**

Stripe Dashboard → Developers → Webhooks：记下 endpoint URL 与 signing secret 的**末四位**（不抄全文）。
- URL 应指向 `/api/webhook/stripe`（路由：[`[provider].ts`](../src/pages/api/webhook/%5Bprovider%5D.ts)）。
- 若指向 `workers.dev`，D4 需要改。
- 事件订阅应含适配器实际处理的 5 类：`checkout.session.completed`、`checkout.session.async_payment_succeeded`、`checkout.session.async_payment_failed`、`checkout.session.expired`、`charge.refunded`（依据 `src/features/payments/stripe.ts` 的 verifyWebhook 分支）。少订阅 `async_payment_*` 时延迟支付方式（银行转账等）会卡在未支付态；少 `expired` 时库存预留要等本地 TTL 才释放。

**3. Turnstile 侧**

Cloudflare Dashboard → Turnstile：若存在 widget，记下 hostname 列表；若 `turnstile_enabled` 非 `1`，本项记为“未启用”并跳过后面的 D5。

---

## D1 设置 `CANONICAL_ORIGIN`

- **值**：`https://shop.fanxiao.link`
- **必须原样**：不带路径、不带尾斜杠、必须 `https`。写错会 **fail-closed 整站 500**（[`origin.ts`](../src/features/http/origin.ts) 会抛错，不给兜底）。
- **位置**：以仓库为准——写进 `wrangler.jsonc` 的 `vars` 并重新部署（入 git、可复核、CI 与现网同源）；Dashboard 的 Variables and Secrets 只作临时手段，两处不要各设一个值。
- **生效方式**：变量变更本身要一次部署才进生产。
- **附带好处**：`deploy` 末尾的 smoke 步会自动启用（base 取它），不用再传 `SMOKE_BASE_URL`。
- **它影响什么**：所有共享 HTML/JSON 的绝对地址——canonical、hreflang、og:url、`sitemap.xml`、`robots.txt`、`/api/products`、`llms.txt`。

## D2 复核三处收敛

```
curl -s https://shop.fanxiao.link/ja | grep -o 'rel="canonical" href="[^"]*"'
curl -s https://kovioshop.fanxiao.workers.dev/ja | grep -o 'rel="canonical" href="[^"]*"'
curl -s https://shop.fanxiao.link/api/products | grep -o '"url": "[^"]*"' | head -1
curl -s https://shop.fanxiao.link/robots.txt | grep -i sitemap
```

**通过标准**：四条全部输出 `shop.fanxiao.link`（包括第二条——访问 workers.dev 也应指向正式域名，这才是“收敛”）。

## D3 `workers.dev` 去留与 `store_url`

二选一，写进本表后执行：

| 选项 | 做法 | 代价 |
|---|---|---|
| A 保留作冒烟入口（推荐） | 不动。S5 继续打它；`store_url` 可能被它的单子覆盖 | 需接受订单邮件链接偶尔指向 workers.dev（机制：`rememberStoreUrl` 在**每次结算完成时**按当次请求 origin 覆写 `store_url`，故最后一笔的入口域名决定后续通知链接域名） |
| B 关闭 | 先在 Stripe 与 Turnstile 移除该域，再移除 workers.dev 路由 | 失去一个独立于正式域名的健康检查点 |

无论哪个选项，若 D0 发现 `store_url` 指向 `workers.dev`，用以下任一方式纠正：
- 从 `shop.fanxiao.link` 完成一笔结算（会自动覆盖）；
- 或只读确认后手工置值（改的是运行时配置，需复核）。

## D4 Stripe webhook 对齐

**这是唯一真会碰钱的一项。**

1. Dashboard 里 endpoint 应指向 `https://shop.fanxiao.link/api/webhook/stripe`。
2. **改 URL 等于换 endpoint**：每个 endpoint 有独立的 signing secret，改完必须把新 secret 写进 Admin 保险库的 `stripe_webhook_secret`，否则验签全失败、订单永远不进 paid。
3. **不要两个 endpoint 并存**（同一事件双投递）。
4. 验证：Stripe 发一条测试事件 → 看 Worker 日志 200，并在后台确认无未处理事件。

## D5 Turnstile 白名单

- 若启用：widget 的 hostname 列表必须包含 `shop.fanxiao.link`（选项 A 保留时再加 `kovioshop.fanxiao.workers.dev`）。
- 不加的后果：该域名下登录/结账的人机验证直接失败——**上线当天才会暴露**。
- 若未启用：本项记“N/A”。

## D6 真实小额单闭环

在 `shop.fanxiao.link` 上用 test 卡走一笔实物单 + 全额退款，逐项核对：

1. 支付回跳后的订单页 URL 是 `shop.fanxiao.link`；
2. 订单确认邮件里的订单链接同域；
3. Stripe Dashboard 的 webhook 投递显示 200，订单状态进 `paid`；
4. 后台退款成功，订单页显示已退款；
5. 复核 `store_url` 已变为 `https://shop.fanxiao.link`。

---

## 不变量（做完后仍要守）

- 只有一个业务域名对外发布；`workers.dev` 只是运维入口。
- `CANONICAL_ORIGIN` 与 Stripe endpoint、Turnstile 白名单、`store_url` 四者永远指向同一个 origin。
- 若将来启用 Workers Caching：必须已有 `CANONICAL_ORIGIN` 且备用 ingress 已关闭（[`wrangler.jsonc`](../wrangler.jsonc) 的注释是硬前提）。
