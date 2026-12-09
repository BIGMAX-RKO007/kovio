# 运营与验收手册（真实业务测试）

代码侧已全部交付并部署（最新 Worker 版本见部署记录 `UPDATE.md`）。本文把 `todolist.md` §六的清单展开为可执行步骤：按顺序做完，即完成从 demo 形态到真实收单的切换。字段名以 Admin 页面为准。

## 0. 前置：Worker 密钥（已完成，复查一次即可）

```sh
npx wrangler secret list   # 应有 AUTH_SECRET、SECRETS_KEK
```

`SECRETS_KEK` 一旦设置不可随意更换（换了已存密钥全失效）。未设置时密钥保险库休眠，商店只能跑 demo 轨道。

## 1. Stripe（解锁真实下单）

1. Stripe Dashboard → Developers → API keys，取 **test** Secret key（`sk_test_…`）；
2. Developers → Webhooks 新增端点 `https://kovioshop.fanxiao.workers.dev/api/webhook/stripe`，订阅：`checkout.session.completed`、`checkout.session.async_payment_succeeded`、`checkout.session.expired`、`checkout.session.async_payment_failed`、`charge.refunded`，取 signing secret（`whsec_…`）；
3. Admin → Settings → Payments → Card (Stripe)：填两把密钥 → Save → 打开启用开关；默认支付轨道选 Stripe → Save；
4. **验收**：下单时用 test 卡 `4242 4242 4242 4242` 走完结账 → 订单出现在 Admin 订单列表且金额正确 → 确认邮件出队（第 3 节）。

可选轨道（按需）：OpenNode（API key，API URL 置空即 live）、Lightning（phoenixd 或 LNbits 地址 + 只读密钥，Admin → Settings → Payments）。

## 2. 税务（P7）

1. Admin → Tax：配置各国固定税率（国家 → 税率 → Included/Added）→ 先用 **Preview** 核对汇总 → 启用开关 → Save。未配置国家按 0%（且不会误关 Stripe Tax）；含税价已含税，不得重复加征。
2. Stripe Dashboard → Tax：填 Origin address，按要测的国家新增 **test 模式**税务注册（纯数字订单保留 Stripe Tax 靠它）;
3. **沙箱实发（T08b/T08c）**：exclusive/inclusive × 单行/多行/不同数量/临界 0.5 分下单，核对 `total_details.amount_tax` 与站内计算器；纯数字购物车确认 `automatic_tax` 仍开启；
4. test ↔ live 切换后确认 TaxRate 缓存按环境+key 指纹隔离（旧 TaxRate ID 不被复用）。多行舍入若差 1 分，以 Stripe 实收为准并回记 P7plan D12 的决策。

## 3. 邮件闭环（P6）

1. 选型：**Resend**（免费额度可先行，需在 Cloudflare DNS 按提示配 SPF/DKIM 并验证域名）或 **Cloudflare Email Sending**（需 Workers Paid；要把 `"send_email": [{ "name": "EMAIL" }]` 同时加进 `wrangler.jsonc` 与 `wrangler.template.jsonc` 后重新部署——模板漏改会在下次 provision 时把绑定冲掉）；
2. Admin → Settings → Email：开启、选 provider、填发件人与通知邮箱 → Save → **Send test**；
3. **验收**：依次真实触发一笔订单、一笔退款、一笔数字交付，在 Admin/DB 里确认 `order_notifications` 三类通知都走到 `state='sent'`（失败看 `last_error` 与 attempts）；
4. 发真实顾客前确认套餐限制（Cloudflare Free 的 Email Sending 只能发已验证的 Destination Addresses）。

## 4. 目录与商品数据

线上现为 30 个种子 demo 商品。真实测试前替换：真实商品、图片入媒体库、数字商品绑定文件（`dl/` 前缀）、运费商品补重量（克）否则重量运费无法定价。纯数字商品 `requires_shipping` 关闭后，站内结账只收邮箱、0 运费、0 固定税。

## 5. 上线切换顺序（建议）

1. §1 test 密钥 + 一笔完整 test 下单（含退款各一次）；
2. §2 税务沙箱 T08b/T08c 通过；
3. §3 邮件三类触发通过；
4. 替换真实目录（§4），后台抽查商品页含税提示、购物车、结账页三处展示；
5. Stripe 换 live 密钥（TaxRate 缓存会按 live 隔离，首单会新建）→ 小额真实订单验收 → 放量。

回滚：Worker 版本用 `wrangler rollback` 回退；迁移只增不删，新列对旧代码无害，先回滚代码再议数据。

## 6. 明确不在本期范围（做了也不算缺陷）

多币种结算（仅展示币种）、促销组合引擎、运费计税（P7 v1 限制，关税/州税不处理）、scaffold 包维护（`todolist.md` 待定项，与收单无关）。
