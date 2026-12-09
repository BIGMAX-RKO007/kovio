# Kovio

[![Verify](https://github.com/BIGMAX-RKO007/kovio/actions/workflows/verify.yml/badge.svg)](https://github.com/BIGMAX-RKO007/kovio/actions/workflows/verify.yml)
[![License: MIT](https://img.shields.io/github/license/BIGMAX-RKO007/kovio)](LICENSE)

A small, full-Cloudflare ecommerce store — Astro 7 SSR on Workers + D1 + KV —
with a server-rendered storefront, a full admin, and Stripe / OpenNode /
Lightning (plus a demo rail) payments. Kovio grew out of the open-source
[minshop](https://github.com/ddyy/minshop) template and is customized for our
own store: seven-locale i18n, API-key service access, customer accounts and
addresses, zone/weight shipping, fixed-rate sales tax/VAT per country, refund
accounting with outbox notifications and digital delivery, navigation menus,
and an optional MCP server. Everything runs within Cloudflare free-tier
allowances to start.

**Live store:** https://kovioshop.fanxiao.workers.dev

## Quick start

Requires **Node ≥ 22.12** (`.nvmrc` pins 22; run `nvm use 22`).

```sh
npm install
npm run dev        # astro dev — local Explorer at /cdn-cgi/explorer
npm run verify     # the full gate: tests, type check, build, D1 integration
```

Local data (D1/KV) is available through Cloudflare's Local Explorer served by
the dev server — see `AGENTS.md` for the exact API. Migrations are numbered
and additive (`migrations/`); apply locally with `npm run db:migrate`.

## Commands

| Command | What it does |
|---|---|
| `npm run verify` | Full gate: theme sync, Vitest, `astro check`, theme contract, production build, built-CSS check, D1 integration suite, Stripe country check, MCP check |
| `npm test` | Vitest unit suite |
| `npm run check` | Astro type diagnostics |
| `npm run build` | Production build into `dist/` |
| `npm run deploy` | Build → remote D1 migrations → `wrangler deploy` → cache purge |
| `npm run db:migrate:remote` | Apply migrations to the remote D1 (do this before deploying schema changes) |
| `npm run preview` | Run the built Worker locally with persisted state |

## Payments & tax

- **Rails:** Stripe (hosted Checkout), OpenNode, Lightning (Phoenixd / LNbits
  backends), and an always-available demo rail. The core depends on ports
  (`PaymentProvider`, `LightningBackend`); vendor SDKs live in adapters only.
- **Tax (P7):** per-country fixed rates with included/added modes, configured
  in Admin → Tax. In-app rails share one calculation; on Stripe, non-zero
  fixed rates bridge to Stripe TaxRates while 0%/unconfigured countries stay
  at 0% and digital-only carts keep Stripe Tax. Shipping is not taxed (v1).

## Project docs

- [`docs/api.md`](docs/api.md) — API 参考（目录、服务签名、购物车、结账、webhooks、MCP 工具）。
- [`docs/development.md`](docs/development.md) — 开发指南（环境、本地运行、测试、迁移、部署流程）。
- [`docs/operations.md`](docs/operations.md) — 运营与验收手册（密钥配置、Stripe/邮件/税务沙箱、上线切换顺序）。
- [`AGENTS.md`](AGENTS.md) — 架构地图、不变量、配方与踩坑清单。开始改代码前先看它。
- [`UPDATE.md`](UPDATE.md) — chronological changelog of every change.
- [`todolist.md`](todolist.md) — roadmap (P1–P7 status) and the operations
  checklist for going live (secrets, provider setup, acceptance).
- `P6plan.md` / `P7plan.md` — implementation plans for notifications/refunds
  and the tax module, with decision records and acceptance matrices.

## Deployment notes

- Provider credentials live in the encrypted Admin → Settings vault
  (`SECRETS_KEK`); never commit secrets. See the operations checklist in
  `todolist.md` §6.
- Deploys go through `scripts/deploy.mjs` (theme preflight → build → remote
  migrations → deploy → cross-version cache purge). Don't bypass it with a
  bare `wrangler deploy` for production.

## License

MIT. Kovio is based on [minshop](https://github.com/ddyy/minshop) by
Daniel Yang; see [`LICENSE`](LICENSE).
