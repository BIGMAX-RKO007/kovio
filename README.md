# Kovio

[![Verify](https://github.com/BIGMAX-RKO007/kovio/actions/workflows/verify.yml/badge.svg)](https://github.com/BIGMAX-RKO007/kovio/actions/workflows/verify.yml)
[![License: MIT](https://img.shields.io/github/license/BIGMAX-RKO007/kovio)](LICENSE)

An open-source store an agent can pay for itself. Agents read the catalog and pay a Lightning invoice with no human in the loop — over plain JSON or over MCP; people check out the normal way with Stripe. Merchants can run the store over MCP too.

Kovio is a small, server-rendered store for Cloudflare Workers (D1 + KV storage) with a full admin, multiple payment rails, and an optional MCP server, within the free tier to start. It grew out of the open-source [minshop](https://github.com/ddyy/minshop) template and is customized for our own store: seven-locale i18n, per-country fixed-rate tax (inclusive/added modes, bridged to Stripe TaxRates), zone-and-weight shipping, API-key service access, passwordless customer accounts, refunds with outbox notifications and digital delivery, navigation menus, currency display, and a display-layer acceptance gate (D0–D7) that baselines every screen before real-business testing. Store name, time zone, and locale defaults are set at onboarding, so it still clones cleanly as a template.

**Live store:** https://kovioshop.fanxiao.workers.dev (agent API at `/api/products`, `/api/checkout`).

<table>
  <tr>
    <td><a href="docs/media/kovio-storefront.png"><img src="docs/media/kovio-storefront.png" alt="Kovio storefront (ja, desktop)"></a></td>
    <td><a href="docs/media/kovio-product.png"><img src="docs/media/kovio-product.png" alt="Kovio product detail"></a></td>
  </tr>
  <tr>
    <td align="center">Storefront (kovio theme, ja)</td>
    <td align="center">Product detail</td>
  </tr>
  <tr>
    <td><a href="docs/media/kovio-admin.png"><img src="docs/media/kovio-admin.png" alt="Kovio admin dashboard"></a></td>
    <td></td>
  </tr>
  <tr>
    <td align="center">Admin dashboard</td>
    <td></td>
  </tr>
</table>

It's intentionally lightweight and cheap to start. The default deployment uses Cloudflare Workers, D1, and KV storage and can fit within their free-plan allowances; payment providers and optional services have their own pricing.

## Clone & customize

> **Requires Node ≥ 22.12 and Git.**

```sh
git clone https://github.com/BIGMAX-RKO007/kovio.git my-store
cd my-store
npm install
npm run provision:local -- --seed
npm run dev
```

There is no scaffold package in this repository (the upstream `create-minshop` initializer was never imported). To make the clone yours, follow the customization steps in [AGENTS.md](AGENTS.md#customizing-a-cloned-shop): runtime settings in Admin → Settings, build-time overrides in `src/store.config.ts`, brand tokens in `src/themes/<theme>/tokens.css`, and your own content in Admin — never edit the upstream-owned defaults in `src/config.ts` directly.

## Features

- **Storefront** — server-rendered product list + product detail in **7 locales** (ja default, en/fr/de/it/es/pt-BR), near-zero client JS; unprefixed URLs 302 to the resolved locale
- **Cart** — HttpOnly cookie-based, with a progressively enhanced drawer plus no-JS form fallbacks
- **Search** — FTS5 full-text (bm25, prefix match, typo-correct), no JS — or optional **semantic search** via Workers AI + Vectorize (see [Search](#search))
- **Categories** — nested (arbitrary-depth tree), many-to-many with products; storefront category pages with breadcrumbs + sub-category drill-down (recursive descendant queries)
- **Admin** — products (variants, extras, images, per-locale translations), categories, pages, media, orders (+ CSV export), customers, shipping zones, tax rates, navigation menus, API keys, and runtime store settings
- **Payments** — Stripe Checkout, self-hosted Bitcoin Lightning (phoenixd or LNbits), hosted OpenNode, or a built-in demo rail; configure enabled methods and the default in Admin (see [Payments](#payments))
- **Shipping** — merchant-managed zones (by country, continent shortcut, or rest-of-world), flat **or weight-banded** rates, local pickup, and free-over-threshold rules, edited in Admin with no redeploy; supported flows capture the address, chosen service, and shipping cost on the order
- **Tax** — per-country **fixed rates** with inclusive/added modes, configured in **Admin → Tax** (goods subtotal only; shipping untaxed in v1). In-app rails share one calculation; on Stripe, non-zero fixed rates bridge to **TaxRates** while 0%/unconfigured stays 0% and digital-only carts keep **Stripe Tax** (see [Tax](#tax-fixed-rate-engine))
- **Discount codes** — promo-code field enabled from Admin; codes are created/managed in the Stripe Dashboard, disabled automatically on fixed-rate Stripe sessions so tax bases stay consistent, and the applied discount is captured onto the order
- **Order/refund/digital email** — a transactional **Outbox** (retry with backoff, dead-letter) behind an `EmailProvider` seam: **Resend** (HTTPS API, works on the Workers free plan — verified live in production) or **Cloudflare Email** (binding, paid plan); receipt, owner, shipped, refund, digital-delivery, guest reissue, and login-link templates, all rendered text+html
- **Refunds** — provider-synced (Stripe `charge.refunded`) plus manual external records against a two-component ledger (`provider_refunded_cents` absolute-synced, `external_refunded_cents` additive), with an admin reconciliation queue
- **Digital delivery** — attach a file to a product; paid orders expose token-protected downloads on the order page and by email; fully refunded orders lose access
- **Service API** — read-only catalog for integrations, authenticated by per-key HMAC signatures (Admin → API Keys) with timestamp window + nonce replay protection
- **Accounts** — passwordless magic-link customer login, order history, and address book (see [Accounts](#accounts-passwordless-customer-login))
- **Pages** — merchant-authored Markdown pages at `/pages/<slug>`, with a split-view editor, live preview, and layout presets (see [Pages](#pages))
- **Media library** — one place that owns every uploaded file; products, pages, and the logo record how each is used (see [Media library](#media-library))
- **Currency display** — multi-currency price display (cookie-persisted, explicit prices win, FX fallback); **settlement is always the store currency**
- **Images** — stored in KV (the `STORAGE` namespace, `img/` prefix), served through the app's `/images/*` route (no public bucket required)
- **Swappable seams** — payments, storage, email, search, and lightning backends sit behind interfaces (see [Architecture](#architecture))

## Engineering highlights

A few decisions in here are worth reading even if you never deploy a store:

- **Payments sit behind a port.** Checkout and webhook routes depend on a `PaymentProvider` interface rather than any one vendor. Stripe, Lightning (phoenixd or LNbits), OpenNode, and the demo rail are adapters, so adding a rail is one adapter plus its webhook route. Storage, search, and email work the same way.
- **One tax decision point.** Every rail resolves tax through a single `checkoutTaxIntent`: a cart-selected or fallback country is only a quote hint, never a tax jurisdiction — digital-only carts keep Stripe Tax, known destinations with a fixed rule bridge to a Stripe TaxRate (mode snapshot rides session metadata back into the order), and a switched-off document falls back to the legacy Stripe Tax switch instead of silently charging 0%.
- **Notifications are an outbox, not fire-and-forget.** Order/refund/digital events write `order_notifications` rows in the same transaction as the order; a cron-driven sender retries with backoff and dead-letters after exhausting attempts. Refund notifications carry the refund-ledger generation so repeat partial refunds notify once each.
- **HTML first, JS as enhancement.** Pages render on the server and ship near-zero client JavaScript. Cart, search, and checkout all work with JS disabled — verified by a dedicated JS-off screenshot cell in the display gate, not just by intention.
- **Search without a search service.** Full-text search runs on SQLite FTS5 inside D1, with bm25 ranking, prefix matching, and typo correction. Semantic search (Workers AI + Vectorize) is an optional flag, not a dependency.
- **Cache invalidation follows what shoppers can see.** Cached pages carry `shell`, `catalog`, and per-product tags. Admin writes purge only the affected tags, and stock changes purge a product only when it crosses In stock / Low stock / Sold out, not on every checkout reservation. The page shell stays shared even for cookied shoppers because the one personal detail, the cart count, loads from a small private fragment.
- **Provider keys are write-only.** Stripe, Lightning, and email credentials are entered in Admin, encrypted under a KEK before they reach D1, and never displayed again. The Worker itself needs exactly two secrets.
- **The display gate is a test, not a vibe check.** 150 screenshot cells (page × state × viewport × locale) are captured by a scripted Playwright runner against fixture state (SQL-seeded products/configs + a fake LNbits stub), baselined in git, and graded — the D5 pass caught a real mobile-header overflow and a missing order-page tax breakdown before any real-money test ran. Layout changes re-shoot affected pages and must keep the baseline green.
- **Refactors are gated by equivalence tests.** The Vitest suite (102 test files) renders `.astro` components through AstroContainer and includes contract tests plus rendering baselines, so template extractions have to prove they didn't change the output a customer sees.
- **The same store serves people and agents.** Catalog and checkout are exposed as HTML, as JSON (`/api/products`, `/api/checkout`), as a signed service API, and over MCP — all reaching the same checkout, so an agent can browse the catalog and settle a Lightning invoice with no human in the loop.

## Stack

| Piece | Choice |
|---|---|
| Framework | [Astro](https://astro.build) (SSR) on Cloudflare Workers via `@astrojs/cloudflare` |
| Styling | Tailwind CSS v4 (`@tailwindcss/vite`) |
| Data | Cloudflare D1 (SQLite) — products, orders, settings, outbox |
| Images/deliverables | Cloudflare KV (`STORAGE` namespace) — images under `img/`, private deliverables under `dl/` (25 MB per-key limit; uploads capped below it) |
| Payments | Stripe Checkout, Bitcoin Lightning (phoenixd / LNbits), OpenNode, or demo |
| Email | Resend (HTTPS API) or Cloudflare Email Sending binding, behind an `EmailProvider` port + D1 outbox |
| API contract | [OpenAPI 3.1](docs/openapi.yaml) (single source; `npx @redocly/cli lint` clean) |
| MCP | Standalone Worker in `mcp/` (own package; not part of the storefront build) |

## Quick start (local)

> **Requires Node ≥ 22.12** — use Node 22, the tested/supported release line.

```sh
npm install

# One shot: build, migrate + seed the local DB, and generate the two local
# secrets (SECRETS_KEK + AUTH_SECRET) into .dev.vars
npm run provision:local -- --seed

npm run dev                        # http://localhost:4321
```

Storefront is at `/` (302 → your locale, `ja` by default), admin at `/admin` — first visit lands on the **setup wizard**. There are no provider secrets to fill in by hand: payment/email/Turnstile keys are pasted in **Admin → Settings** and stored encrypted in D1 (see [Settings](#settings)). Local data can be inspected through Cloudflare's Local Explorer served by the dev server at `/cdn-cgi/explorer` (see [AGENTS.md](AGENTS.md)). Granular scripts also exist (`db:migrate`, `db:seed`), `npm run preview` runs the built worker in prod-mode (admin gate active), and `npm run destroy:local` resets the local store.

### Tests

```sh
npm test          # vitest run (unit tests for pure logic)
npm run test:watch
npm run test:d1   # fresh migrations + seed + built Worker against isolated D1
npm run verify    # the full gate: tests, astro check, theme contract, build,
                  # built-CSS check, D1 integration suite, Stripe country data, MCP check
```

Covers the pure functions — `slugify`, the FTS search sanitizer + edit-distance, `parseProductForm`, image validation, cart counting, reservation target aggregation, the order-number scheme, the Access-JWT verifier, pagination clamping, the tax calculator, and the whitelisted `orderByClause` sort builders (the SQL-injection boundary for sortable tables). `npm run test:d1` adds clean-room D1 gates for reservation concurrency/release/settlement/legacy compatibility, then boots the production Worker against an isolated database and runs a demo checkout through paid-order settlement and confirmation.

### Display gate (screenshot baselines)

```sh
npm run display:fixtures -- init   # isolated fixture DB (shared with preview:display)
npm run display:stub               # fake LNbits on 127.0.0.1:8793 (fixed BOLT11)
npm run preview:display            # prod-mode preview on the fixture state, :8792
npm run display:shoot              # capture the 150-cell matrix + non-screenshot checks
npm run display:email              # render email templates to artifacts/display/runs/email/
```

`display:shoot` boots its own worker+stub against `.wrangler/display-state`, walks the frozen matrix (page × state × viewport × locale, see `docs/display-gate.md`), writes run artifacts to `artifacts/display/runs/`, and keeps only passing key-page shots in `test/display/baseline/` (failed cells are diverted to `artifacts/display/failures/` and listed in `test/display/failures.json`). Fixture tooling is local-only by construction (hardcoded `--local`, refuses `--remote`).

### Testing payments locally

Paste your `sk_test_…` key in **Admin → Settings → Payments → Card (Stripe)**, then forward Stripe events to your dev server with the [Stripe CLI](https://docs.stripe.com/stripe-cli):

```sh
stripe listen --forward-to localhost:4321/api/webhook/stripe
# paste the printed whsec_… into Settings → Payments → Card (Stripe) → webhook signing secret
stripe trigger checkout.session.completed
```

The order shows up in `/admin` (and in D1: `npx wrangler d1 execute DB --local --command "SELECT * FROM orders"`). With no keys at all, the **demo rail** exercises the whole flow (stock holds, address/shipping capture, settlement) with a sample address. For Lightning, `npm run display:stub` provides a fake LNbits node for rendering/checkout-form testing.

## Deploy

### One-click (Deploy to Cloudflare)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/BIGMAX-RKO007/kovio)

Forks the repo, then provisions fresh resources and rewrites ids — the committed `wrangler.jsonc` is *this* instance's config (real D1/KV ids for `kovioshop`), so a fork should either let the button provision its own D1/KV namespaces or use `scripts/provision-cf.sh` (bash) which renders `wrangler.template.jsonc` with real ids and restores the committed file afterwards. Storage is KV (`SESSION` + `STORAGE` namespaces; uploads under `img/`, private deliverables under `dl/` in the same namespace) — no R2 buckets are provisioned. Then finish onboarding at `/admin/setup` (below). Cloudflare Images, semantic search, and Cloudflare Email are opt-in; their bindings are commented in `wrangler.jsonc`.

**Fields the deploy form shows:**

- **`SECRETS_KEK`, `AUTH_SECRET`** (masked, required) — the only two values you must supply. Paste a fresh random value into *each* (they must differ): run `openssl rand -base64 32` twice. The button can't generate them, and masked-field hints are hidden, so a leading label field named **`USE_A_LONG_RANDOM_STRING_FOR_SECRETS_KEK_AND_AUTH_SECRET`** carries the instruction above them; its value is unused.
- **Location hint** — Cloudflare's own field for where to place the D1 database; pick the region nearest your shoppers.
- **No store name / time zone / search fields** — those are runtime settings you configure in the setup wizard and **Admin → Settings** (stored in D1), not at deploy time. Defaults until then: `My Shop` / `UTC` / keyword (FTS) search.

> Note: the scaffold package (`create-minshop`) was never imported into this repository, so there is no npm initializer for Kovio — clone-and-customize (above) is the supported path.

### CLI (one shot)

```sh
npx wrangler login

# Provision real resources. The committed wrangler.jsonc is THIS instance's
# config (real D1/KV ids for kovioshop). For a fresh instance, either let
# `wrangler deploy` create the named resources and fill in the printed ids,
# or run scripts/provision-cf.sh, which renders wrangler.template.jsonc with
# real ids into a per-instance config and restores this file afterwards.
npx wrangler d1 create kovio-db
# KV namespaces SESSION/STORAGE are created by the provision script or by
# `wrangler deploy` when their entries are added with fresh ids.
npm run db:migrate:remote          # applies migrations/ to the production DB

# The only two REQUIRED Worker secrets. The optional cache-purge secret is
# covered under Caching below. Everything else (Stripe, OpenNode, Lightning,
# Resend, Turnstile keys + their config) is entered in Admin → Settings and
# stored encrypted in D1 under SECRETS_KEK.
openssl rand -base64 32 | npx wrangler secret put AUTH_SECRET   # signs sessions
openssl rand -base64 32 | npx wrangler secret put SECRETS_KEK   # encrypts the key vault

npm run deploy                     # build, migrate, deploy, then purge shared cache if enabled
```

Then open the site — it funnels to the **setup wizard**: set the admin password (required to finish; until then `/admin/setup` is open, so do it right away or front `/admin` with Access), then paste your payment keys in **Settings → Payments**. Finally point a **production Stripe webhook** at `https://<your-host>/api/webhook/stripe` (events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`, and `charge.refunded`; async success fulfils delayed methods, failure/expiry releases held inventory, and `charge.refunded` keeps refunds made in the Stripe Dashboard — including partial ones — in sync with your order totals) and paste its `whsec_…` signing secret in the same card. Production deploys go through `npm run deploy` (theme preflight → build → remote migrations → deploy → cross-version cache purge), never a bare `wrangler deploy`; rollback with `wrangler rollback` (migrations are additive, so old code tolerates new columns).

## Admin auth

Both `/admin` **and** `/api/admin/*` are gated by [`src/middleware.ts`](src/middleware.ts). You authenticate one of two ways:

- **Setup-wizard password (built-in).** On a fresh store the setup wizard at **`/admin/setup`** is reachable so you can create an admin password; it's stored as a PBKDF2 hash in D1 (there is **no `ADMIN_PASSWORD` env var**). The moment you save it the gate activates: `/admin` + `/api/admin` require sign-in at **`/admin/login`** (a form issuing an HMAC-signed, HttpOnly session cookie; `/api/admin` returns 401 instead of redirecting), and saving logs you in immediately. **First-run is open** — until a password exists, `/admin/setup` is publicly reachable, so set it promptly on a public deploy (or front `/admin` with Access, below).
  - **Optional Turnstile** on the login form: enable it in **Admin → Settings → Bot protection** (toggle + sitekey, with the secret stored in the encrypted vault) to add Cloudflare's bot challenge before the password is checked. The same toggle also gates the customer account sign-in. Cloudflare's documented always-pass test keys work for local trials.
- **Cloudflare Access (recommended for production).** Edge SSO/MFA, no app passwords, and it protects first-run setup too. In the Zero Trust dashboard add a **self-hosted application** covering **both** paths `your-host/admin` *and* `your-host/api/admin` (the API is a separate path — gating only `/admin` leaves the mutation endpoints open), add an identity provider (One-time PIN is enough), and an Allow policy for your email. Set both `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD` in `wrangler.jsonc` vars; they are **required for Access mode** so the middleware can verify every JWT signature (zero-dependency, Web Crypto — see [`src/features/auth/access.ts`](src/features/auth/access.ts)). With either variable present, requests fail closed unless both are set and a valid assertion is supplied—including direct `*.workers.dev` requests with no header. (Use Access *or* the wizard password; if a password is set, password login takes precedence.)

**Forgot the admin password?** The hash lives in your D1 database, so the store owner can always reset it — clearing it drops the store back into the open setup wizard:

```bash
npm run admin:reset:remote   # deployed store  (or: npm run admin:reset for local)
```

Then reload `/admin/setup` and set a new one. (Same effect as running `DELETE FROM settings WHERE key='admin_password_hash';` in the Cloudflare dashboard → D1 console.) It requires Cloudflare account access, so it isn't a public reset — and if you run Cloudflare Access you're never locked out in the first place.

Local dev (`astro dev`) bypasses the gate so you're never locked out. Don't make `/admin` a "secret" path — that's security-through-obscurity; the gate is what protects it.

The Worker also applies native edge rate limits to anonymous login POSTs (10/minute per store, route, and connecting client), checkout/invoice POSTs (20/minute), and cache-missing public searches (60/minute). Search input is normalized and capped at 200 characters before FTS or Workers AI sees it; instances that enable Workers Caching keep public catalog/search responses for up to 10 minutes. Webhooks and authenticated admin APIs are deliberately excluded; provider signatures and the admin gate protect those paths without disrupting legitimate retries or bulk administration. The limits are declared as `AUTH_RATE_LIMITER`, `CHECKOUT_RATE_LIMITER`, and `SEARCH_RATE_LIMITER` bindings in the provisioning template; existing manually maintained Wrangler configs need the same `ratelimits` block.

## Caching

Workers Caching uses its native entrypoint + path/query key, so tracking parameters
create separate entries; keep internal links canonical and measure fragmentation
before adding a gateway solely for key normalization. The shell remains shared
even when a shopper has cookies. Its only customer-specific header value, the
cart count, loads from a tiny private fragment; the complete cart stays on
private, `no-store` routes and is fetched only when opened.

Caching is deployment-controlled and disabled in the generic config. It is not
an Admin setting because cache lookup occurs before the Worker runs. Enable it
only for an instance with one public hostname: move the instance to a custom
domain, set `CANONICAL_ORIGIN` to its exact HTTPS origin, disable the
`workers.dev` ingress, and enable Workers Caching in the same rendered
`wrangler.jsonc`:

```jsonc
{
  "workers_dev": false,
  "vars": {
    "CANONICAL_ORIGIN": "https://shop.example.com"
  },
  "cache": {
    "enabled": true
  }
}
```

`CANONICAL_ORIGIN` stabilizes absolute URLs in shared HTML, catalog JSON,
sitemap, robots, and `llms.txt`; internal storefront links remain
root-relative.

### Invalidation

Cacheable responses carry `shell`, `catalog`, and public
`product:prod_…` tags. Low-frequency Admin changes purge the affected tags after
their D1 write; a failed tag purge falls back to purging the entrypoint cache.
Checkout reservations and releases purge only when the customer-visible stock
state changes: products cross `In stock` / `Low stock` / `Sold out`, or a variant
crosses available / sold out. Exact stock counts appear only on private cart and
checkout pages. Stock purges target the affected `product:prod_…` tags, are
best-effort, and never fall back to purging the whole cache; the bounded
10-minute shared TTL remains the safety net for rate limits or transient purge
failures. When Workers Cache is disabled entirely (no purge API at runtime),
tag purges degrade to a no-op instead of failing the admin save that triggered
them — a purge that exists but fails still errors loudly.

### Cross-version cache

By default, a deployment starts with a cold, version-keyed cache. An instance
that deploys frequently may add `"cross_version_cache": true` beside
`cache.enabled`, but only after setting the same `CACHE_PURGE_SECRET` in the
Worker and its deploy environment (an uncommitted `.dev.vars` is supported).
Use a dedicated random value so deploy access never requires distributing or
rotating `AUTH_SECRET`; the latter remains a compatibility fallback.
`npm run deploy` preflights that secret plus the single canonical hostname,
deploys, then calls a short-lived HMAC-authenticated Worker endpoint to purge
the shared cache. It retries transient purge failures. If all attempts fail,
the new Worker is already live: retry the deploy, then temporarily set
`cross_version_cache` to `false` and deploy again to recover with a cold
version-keyed cache.

Generate one random value, enter it at Wrangler's secure prompt, and put the
same value in the deploy machine's uncommitted `.dev.vars`:

```bash
openssl rand -base64 32
npx wrangler secret put CACHE_PURGE_SECRET
```

```dotenv
# .dev.vars — do not commit
CACHE_PURGE_SECRET=<the same random value>
```

Then enable the shared cache:

```jsonc
"cache": {
  "enabled": true,
  "cross_version_cache": true
}
```

### Smart Placement (optional)

[Smart Placement](https://developers.cloudflare.com/workers/configuration/placement/)
can reduce cache-miss and private-route latency by running the Worker closer to
D1 and other backends when Cloudflare determines that the extra network hop is
worthwhile. Cache hits and directly served static assets remain edge-local.
Enable it per instance and compare Workers request-duration analytics before
making it a default:

```jsonc
"placement": {
  "mode": "smart"
}
```

Cloudflare may take up to 15 minutes and traffic from multiple locations to
analyze the Worker. A `cf-placement` value such as `local-LAX` means execution
stayed near the incoming request; `remote-LHR` means Cloudflare forwarded
execution to another data center. Treat the header as diagnostic only because
it is currently a beta interface.

## Payments

Checkout and the webhook depend on a `PaymentProvider` port (`src/features/payments`). Every rail is configured in **Admin → Settings → Payments** — its keys go in the encrypted vault, its config (default rail, node URLs) in D1 settings; a rail's checkout button appears automatically once its key is set, and the always-on **Demo** checkout works with zero keys. Demo reserves and decreases inventory like a real checkout, but never charges the buyer. The "default rail" selector picks which one is offered first:

| Rail | What it is | Setup (all in Settings → Payments) |
|---|---|---|
| `stripe` *(default in production)* | Hosted card checkout | paste the secret key + webhook signing secret |
| `lightning` | Bitcoin Lightning via a **self-hosted** node — Kovio mints a BOLT11 invoice and renders its own `/pay` page (QR + `lightning:` link), then confirms settlement | run **phoenixd** or **LNbits** (below); enter its URL + key |
| `opennode` | **Hosted** Lightning checkout (custodial processor) — redirect + webhook, like Stripe | paste the OpenNode API key |

Two ports, nested: the outer `PaymentProvider` (stripe / lightning / opennode) and an inner `LightningBackend` (phoenixd / lnbits) shared by the self-rendered flow. Adding another node is one adapter file.

**How settlement is trusted.** Lightning webhooks are treated as an untrusted *nudge* — on receipt Kovio **re-polls the node** for the payment (the authority), so a forged webhook can't fake a sale. The `/pay` page also settles on load by polling, so it works even with no public webhook (e.g. local dev). Orders stay "paid-only": unpaid invoices live in a `pending_payments` table, never in `orders`.

**Shipping + tax (in-app rails).** When shipping is enabled, the Lightning, OpenNode, and Demo carts route through Kovio's own `/checkout` page — a server-rendered address + shipping-option step priced from the Admin-managed zones — so the invoice total includes shipping **and fixed-rate tax** (see [Tax](#tax-fixed-rate-engine)), and the address + email land on the order, same as Stripe. The Demo rail arrives with a sample address prefilled (it ships nowhere; the step exists to exercise the real rate configuration). Programmatic checkout accepts the same address as a `ship_to` object. (Stripe keeps its own hosted address/shipping collection, unchanged.)

**Limitations (Lightning).** Fixed-rate tax now applies on in-app rails (single shared calculator); promo codes are a Stripe-hosted-checkout feature and are automatically disabled for Stripe sessions priced with a non-zero fixed rate, so the tax base stays identical across rails. No automatic refunds (Lightning can't reverse in place). Invoices are priced in sats from a BTC spot rate fetched at checkout (`payments.lightning.rateUrl`, default Coinbase — no key).

### Running phoenixd (recommended self-hosted backend)

[phoenixd](https://phoenix.acinq.co/server) is ACINQ's self-custodial headless daemon — no full Bitcoin node, no manual channel management (ACINQ is the LSP), mainnet (real sats).

1. Run `phoenixd` on an always-on host (small VPS / Pi). First launch writes a **seed** to `~/.phoenix/` — back it up.
2. Expose its API (`127.0.0.1:9740`) to the Worker over HTTPS — a **Cloudflare Tunnel** (`cloudflared`) is the cleanest, no open ports.
3. In **Settings → Payments → Lightning**, pick the phoenixd node, enter its public URL, and paste the password — use the **`http-password-limited-access`** value (`~/.phoenix/phoenix.conf`): receive-only, can't spend.
4. Point phoenixd's `webhook-url` at `https://<your-host>/api/webhook/lightning`.

**LNbits** instead: pick LNbits in the same card and enter its URL + the wallet's *Invoice/read key*. **OpenNode**: paste the API key in its card and set the default rail to OpenNode.

For local display testing without a node, `npm run display:stub` serves a fake LNbits invoice API (fixed BOLT11) on `127.0.0.1:8793`.

## Tax (fixed-rate engine)

Per-country **fixed rates** configured in **Admin → Tax** (`tax_config` document: country → rate in basis points → Included/Added, 30 rows + add-rows, no-JS friendly, Preview before save). Key rules:

- **Tax base is the goods subtotal only** — shipping is not taxed (v1), and import duties/customs are never included.
- **Inclusive**: listed prices already contain the tax (shown as its own line on order pages/emails, never added twice). **Added**: charged on top.
- **One decision point** (`checkoutTaxIntent`): a cart-selected or fallback country is a quote hint, never a jurisdiction. Sessions **with a real destination** use the fixed rate; **digital-only** sessions keep the legacy Stripe Tax switch (billing-address based) on card rails and 0% on in-app rails.
- **Stripe bridge**: a non-zero fixed rate creates/caches a Stripe **TaxRate** (cache keyed by test/live + rate + inclusive + key fingerprint; stale IDs rebuild once, then block) and disables `automatic_tax` + promotion codes for that session. The tax mode rides in session metadata and is restored at webhook settlement, so inclusive card orders never mis-store as extra tax. 0%/unconfigured = explicit 0% with Stripe Tax off; a switched-off document restores the legacy `tax_enabled` behavior; an unreadable document fails closed to 0% with an admin banner (never guessed).
- Orders snapshot `tax_rate_bps` + `tax_inclusive` (migration 0044) so refunds, CSV exports, and emails describe the original amounts correctly after config changes. Acceptance evidence (sandbox T08b/T08c) lives in `docs/todolist.md` §6.4.

## Architecture

Organized as **feature folders** (vertical slices) — each owns its data access, types, and components. Deleting a folder still builds.

```
src/
  config.ts                  SCHEMA + DEFAULTS (upstream-owned); getConfig() is the source of truth
  store.config.ts            per-store build-time overrides (deep-merged)
  middleware.ts              admin auth gate (fail-closed), locale redirect, settings overlay
  layouts/                   Layout.astro (storefront), AdminLayout.astro
  features/
    products/ orders/ payments/ shipping/ storage/ email/ auth/ catalog/
    cart/ categories/ customers/ media/ pages/ account/ apiKeys/ currency/
    digitalDelivery/ http/ ids/ navigation/ refunds/ search/ secrets/ seed/
    settings/ cache/ storefront/ translations/ tax/
  pages/
    [lang]/                    locale-prefixed storefront (index, products, cart, checkout,
                               account, order, pay, express, CMS pages; /404 at root)
    admin/                     CRUD UI (incl. shipping, tax, api-keys, navigation, translations-in-edit)
    api/                       catalog, service (signed), cart, checkout, webhooks, admin mutations
    partials/ images/          cart fragments; media serving (rest route)
  themes/                      default, kovio (active), market, studio — tokens.css per theme
```

Two **ports-and-adapters seams** keep vendor code at the edges:

- **`PaymentProvider`** — checkout and webhook routes depend on the interface rather than a single provider. Adding another rail means implementing an adapter and wiring its settings and webhook route.
- **`StorageProvider` / `EmailProvider` / `SearchProvider` / `LightningBackend`** — same pattern for files, mail, search backends, and Lightning nodes.

Deliberately **no runtime plugin system** — Workers bundle at build time, so composition is just imports + a factory. The full architecture map, invariants, and recipes live in [AGENTS.md](AGENTS.md) — read it before editing.

## Database migrations

Schema lives in `migrations/` as numbered, additive SQL files (45 so far; D1 tracks which have run, so deploys only apply new ones). To evolve the schema, add a new file — never edit an applied one, never destructive DROP:

```sh
npx wrangler d1 migrations create kovio-db add_product_sku   # writes migrations/0046_…
# edit it (ALTER TABLE / CREATE TABLE — additive only)
npm run db:migrate            # local
npm run db:migrate:remote     # production (or just npm run deploy, which migrates first)
```

`seed.sql` is dev-only sample data (re-runnable), kept separate from schema.

## Settings

Most settings are **runtime** — changed in **`/admin/settings`**, stored in a D1 `settings` table, applied instantly, no redeploy. Secret keys are stored in the same table **AES-256-GCM-encrypted** under the `SECRETS_KEK` Worker secret (write-only from the UI, never echoed back), which is what makes an instance fully configurable — and clonable — from the dashboard:

- **General** — store name, time zone.
- **Features** — cart/checkout, "Buy now", discounts, fixed tax, customer accounts, shipping, and upload optimization.
- **Images** — original delivery or responsive Cloudflare on-demand transformations.
- **Payments** — one card per rail (Stripe / Lightning / OpenNode / Demo): its on/off toggle, config (node URLs, default rail), and keys.
- **Email** — on/off, provider (Resend / Cloudflare), from-address, key, send-test button.
- **Bot protection** — Turnstile toggle + sitekey + secret.
- **Search** — keyword (FTS5) vs semantic (Workers AI + Vectorize) + reindex.

Shipping zones/rates live at **Admin → Shipping** and fixed tax rates at **Admin → Tax** (see [Tax](#tax-fixed-rate-engine)); both are revision-guarded documents saved without redeploy.

A few **data-coupled** settings stay build-time (change + `npm run deploy`):

| Setting | Where | Effect |
|---|---|---|
| Currency | `currency` in `src/store.config.ts` | One store-wide **settlement** currency — prices are stored as integer minor-units bound to it, so it can't safely flip at runtime. Display conversion to other currencies is runtime (cookie + FX table) |
| Image width | `images.maxWidth` in `src/store.config.ts` | Maximum width used when image optimization is enabled in Admin |
| Order number | `orderNumber.{offset,step,randomStep}` in `src/store.config.ts` | Friendly customer-facing number derived from the internal id (e.g. `#1000`). `step` spaces them out; `randomStep` adds jitter to obscure the count (keep `step > randomStep`). The URL/security uses the random `public_id`, not this number |
| Favicon | replace `public/favicon.svg` and regenerate `public/favicon.ico` | Browser tab icon with a legacy-client fallback |

Change a value, then `npm run deploy`. Currency uses `Intl.NumberFormat`, so `usd → $`, `eur → €`, `gbp → £`, `jpy → ¥` (decimals handled per-currency).

### Optional upload optimization

The default deployment stores original uploads in KV and serves them through the Worker. Astro uses its `passthrough` image service, so deploying Kovio does **not** automatically provision an `IMAGES` binding.

To optimize new uploads:

1. Uncomment `"images": { "binding": "IMAGES" }` in `wrangler.jsonc` (or add the same binding to a provisioned instance config).
2. Run `npm run deploy`.
3. Enable **Optimize images on upload** in Admin → Settings. Optionally override `images.maxWidth` in `src/store.config.ts`.

[Cloudflare Images transformations](https://developers.cloudflare.com/images/pricing/) are available on Free and Paid plans. The Free plan currently includes 5,000 unique transformations per month; when the binding is missing or a transformation fails, Kovio stores the original upload instead. Existing stored objects are not retroactively transformed by this upload-time option.

### Image delivery

All uploads — product images, page images, and the logo — live in KV (`STORAGE` namespace under the `img/` prefix) and are served through the Worker's `/images/<key>` route (a rest route: keys may contain multiple path segments). Uploads store a 1-year `immutable` `Cache-Control` (keys are unique per file), so edge caching absorbs repeat views. This repository's committed config provisions **no R2 bucket**; the storage adapter also supports R2 when an `R2` binding is present, but the current instance runs KV-only.

If you mirror image objects to an external origin (e.g. an R2 custom domain you provision yourself), set the `IMAGE_BASE_URL` var (absolute, no trailing slash) and redeploy:

```jsonc
"vars": { "IMAGE_BASE_URL": "https://images.example.com" }
```

Every image URL — storefront, product galleries, `/api/products`, order emails, Stripe line items, page bodies, and the header logo — then points at that origin. Page bodies store the root-relative `/images/<key>` form and the origin is applied at render time, so changing `IMAGE_BASE_URL` never requires rewriting content. Unset, images keep serving through the Worker route (nothing else changes).

With `IMAGE_BASE_URL` pointing at a zone with Cloudflare Image Transformations enabled, the storefront can serve a responsive 128/384/768/1024 width ladder (AVIF/WebP by `Accept` header; email receipts use one fixed 96px JPEG thumbnail), selected in **Admin → Settings → Images**. Transformations are billed per unique source+parameter combination — review [Cloudflare Images pricing](https://developers.cloudflare.com/images/pricing/) before enabling paid usage.

### Shipping and order email

- **Shipping** — managed at **Admin → Shipping** (zones, rates, free-over thresholds, packaging weight, revision-guarded document saved without redeploy). Each zone has `countries` (ISO alpha-2, "Rest of world", or continent shortcuts that expand to country lists), one or more rates, and an optional free-shipping threshold. A rate is priced **flat**, **by order weight** (ordered bands: the shipment weight selects one band, they are not accumulated), or as **local pickup** (free or a flat fee; never disqualified by weight — the shopper carries it). `src/store.config.ts` supplies the defaults for a brand-new store and is ignored once shipping is saved in Admin.

  A zone offers at most **five** options including a synthesized "Free shipping" — Stripe Checkout's maximum, applied to every rail so all rails quote identically.

- **Product descriptions** — plain text or Markdown, rendered with the same sanitized renderer as Pages (raw HTML is escaped, dangerous URL schemes filtered) and each theme's prose styles. Meta/OpenGraph descriptions, JSON-LD, `llms.txt`, and search embeddings all use the stripped plain text; the catalog API returns the raw Markdown source.

- **Shipping labels (Shippo)** — optional: add a Shippo API token in **Admin → Settings** and a **Buy shipping label** card appears on unfulfilled paid delivery orders (never local-pickup ones), prefilled with the order's recorded address and shipment weight. Buying a label records the tracking number, marks the order fulfilled, notifies the customer when the order has an email (demo orders never email), and keeps the label PDF link on the order. Purchases are single-shot per order: concurrent clicks can't double-buy, an in-flight purchase locks out manual fulfillment (and vice versa), and a submitted purchase is never locally reopened — an ambiguous outcome parks the attempt until **Reconcile with Shippo** asks the provider what happened, either recording the found label durably (and fulfilling the order) or, on a confirmed no-purchase, reopening rate fetching. Transactions carry the order id as metadata. **Domestic labels only** for now — international shipments need a customs declaration this flow doesn't collect. A `shippo_test_…` token purchases fake labels for trying the flow. Rates at checkout still come from your configured zones — the carrier only enters at fulfillment.

- **Shipping weight** — set a product's packed weight (and a per-variant override; blank inherits) on the product form. Weights are stored in grams and entered in the store's unit, set in the **Admin → Settings** shipping card — it defaults from the store's time zone (lb for US stores, g elsewhere), and changing it only changes display: stored grams re-render converted. Uncheck **Requires shipping** for digital goods so they are excluded from the shipment weight instead of blocking checkout. An unknown weight is never treated as zero: weight-priced services are withheld and, if nothing else can carry the order, checkout is blocked and the products are named.

- **Digital delivery** — attach a PDF, ZIP, EPUB, MP3, M4A, or text file (up to 20 MB) on the product form. Checkout snapshots the exact object, so replacing or removing the product file never changes a paid or in-flight buyer's entitlement. Paid order pages expose token-protected downloads (`/<locale>/order/:token/download/:item`); fully refunded orders do not. Deliverables live in the private `dl/` prefix of the `STORAGE` KV namespace and never in the Media library's image set. Old objects are retained in v1; replacement and product deletion do not delete them.

- **Email** — configured in **Admin → Settings → Email** (on/off, provider, from-address; the key in the encrypted vault). Unconfigured it's a safe no-op — checkout still succeeds, and notifications queue as `skipped`. Sends go through a D1 **outbox** with retry/backoff and dead-lettering; a **Send test email** button verifies real delivery. Two providers:
  - **Resend** (default, **works on the Workers free plan** — a plain HTTPS call): get a free key at [resend.com](https://resend.com), paste it in Settings → Email, and set the from-address on a Resend-verified domain, or `onboarding@resend.dev` to test to your own address. Production-verified on Kovio (order/refund/digital notifications delivered, 2026-12-10).
  - **Cloudflare (Workers Paid plan)**: onboard a sender domain, add the commented `send_email` binding from `wrangler.jsonc`, redeploy, then pick Cloudflare in Settings → Email with a from-address on that domain. The section flags whether the binding is wired.

  Templates are fixed-language (English) and do not follow the storefront locale.

## Media library

Every upload lands in **Admin → Media**, whichever screen it came from — the product form, a product gallery, the page editor, or the logo picker. One file can then be reused anywhere without uploading it twice.

The library **owns the files**. Products, pages, and the logo only record *how* a file is used:

- Removing an image from a product gallery, deleting a product, replacing a photo, or deleting a page removes the **association only**. The file stays.
- **Only Admin → Media deletes an object**, and it refuses while anything still references it — the grid links straight to the product, page, or Settings that is holding it.
- That's why the file survives being removed from one product: it may be the logo, or in a page, or on another product.

Uploads accept JPEG, PNG, WebP, and GIF up to 5 MB. **SVG is not accepted** — uploads are served from the store's own origin, where an SVG is a script-execution vector.

Existing product images are adopted into the library by migration `0026` **without moving or renaming a single stored object**. Those rows predate the library, so they carry no file type or size and the grid shows them as *Legacy image*; everything else about them works normally.

Deleting a file is the one action with no undo. Removing an image from a product purges the affected storefront cache; if that purge is transiently unavailable and you immediately delete the file from Media, an older page can reference it until the bounded 10-minute TTL expires.

## Pages

Merchant-authored content — About, Shipping, Returns, Privacy — written in Markdown at **Admin → Pages** and served at `/<locale>/pages/<slug>`. The prefix keeps page slugs in their own namespace, so a page can never collide with a storefront route.

Nothing to enable: an empty table means the feature is simply unused, and no page links appear anywhere.

**Editing.** The editor has three views — *Markdown*, *Split*, *Preview* — remembered between pages. Split shows the source beside a live preview that renders through the **same server-side renderer the storefront uses**, so what you see is what will ship rather than an approximation. Clicking anywhere in the preview selects the word that produced it in the source; clicking an image selects its whole `![alt](src)` span. A toolbar inserts headings, bold, italic, links, lists, quotes, code, and images chosen from the media library.

**Safety.** Raw HTML in a page body is **escaped, not parsed** (`html: false`). A page cannot inject a `<script>`, an iframe, or an event handler — not even from a compromised admin session — and markdown-it refuses `javascript:` and `vbscript:` link targets. This is a property of the parser, not a filter that has to be kept correct.

**Layout presets.** Each page picks *Standard* (narrow, left title), *Editorial* (narrow, centred title), or *Wide* (full width, for size charts and image grids). Adding a preset is one entry in `src/features/pages/layouts.ts` — the dropdown, validation, storefront, and preview all derive from it, and no CSS is needed.

**Drafts and publishing.** A page is a draft until published. Drafts 404 on the storefront. Published pages appear in the footer (up to 50, ordered by title), the sitemap, and `llms.txt`.

**Missing images.** Your text always saves. What is blocked is a *draft going live* with images that would render broken — the save is kept and publishing is refused with a warning naming the count. An already-published page is never silently unpublished over a missing image; it stays live and the warning tells you to fix it.

**As the home page.** `/` shows the product list by default; **Admin → Settings → Home page** can point it at a published page or an active product instead. The catalog keeps its own URL at `/products`, and the header gains a **Shop** link to it whenever `/` has been taken over — otherwise the product list would be reachable only through search or a category. The chosen target is stored by id, so renaming it does not break the setting, and anything unresolvable — unpublished, deactivated, deleted — falls back to the product list rather than serving a 404 homepage. The content keeps one canonical URL (`/<locale>/pages/<slug>` or `/<locale>/products/<slug>`), so serving it at `/` does not create a second indexable copy.

**Caching.** Instances with Workers Caching enabled keep storefront HTML for up
to 10 minutes. Publishing or editing a page purges the affected cache
immediately; the TTL bounds staleness if a purge is rate-limited or transiently
fails. Draft and missing pages send `no-store`, so publishing is visible even
to someone who hit the URL beforehand.

## Theming

Kovio ships four selectable **themes** (`default`, `kovio` — production-active, `market`, `studio`) — as on other platforms, except a theme here is compiled source selected at build time, not a package installed at runtime. Brand color, accent, font, and corner radius are **design tokens** in your theme's `tokens.css` (`src/themes/<your-theme>/tokens.css`, a Tailwind v4 `@theme` block) — rebrand a clone by editing a few values, no component changes:

```css
@theme {
  --color-brand: #111827;        /* solid buttons, focus ring */
  --color-brand-hover: #374151;  /* its hover shade */
  --color-accent: #2563eb;       /* text links */
  --font-sans: ...;
}
```

These generate the `bg-brand` / `border-brand` / `text-accent` utilities used across the UI, so changing one value re-skins every button and link at once. (`src/styles/overrides.css` is a later, normally empty override layer applied after your theme's tokens.) There is no runtime templating or theme engine: the components are the template, and tokens are the knobs. The active theme is selected by `theme.config.json` + `npm run theme:sync` (the display gate baselines only the active theme). See [docs/customizing.md](docs/customizing.md) for the full store-owned surface and [AGENTS.md](AGENTS.md#customizing-a-cloned-shop) for the clone checklist.

## Gotchas

Collected while building (the kind of thing that costs an afternoon):

- **Node ≥ 22.12 required** — use Node 22, the tested/supported release line.
- **Bindings via `import { env } from 'cloudflare:workers'`** — `Astro.locals.runtime.env` was removed in Astro v6.
- **`main` points at `src/worker.ts`; don't add `assets`** — the custom entry re-exports Astro's fetch handler and adds the `scheduled` cron (expiry sweeps); the Cloudflare adapter supplies static assets itself, so an `assets` key here breaks the build.
- **CSRF is on by default** — Astro rejects cross-origin form POSTs (403). Real browsers send `Origin` and pass; only scripted requests need to set it.
- **Webhooks need `constructEventAsync`** — the sync verifier uses Node crypto, which isn't available on Workers.
- **One local dev server at a time** — two `astro dev` instances share the same `.wrangler` local-D1 state and race, surfacing as transient `no such table` errors. Use one server, or pass a separate persist dir.
- **Kill wrangler by process tree** — on Windows, killing only `workerd` leaves the parent wrangler/miniflare node alive respawning it (and the dev proxy wedges). Kill the tree root (`taskkill /PID <root> /T`) or let `display:shoot` manage lifecycle.
- **`wrangler d1 export` fails with FTS5 virtual tables** — D1 can't export a DB that has virtual tables. To back up: drop `products_fts`, export, then recreate it (re-run migration `0003`).
- **FTS5 `MATCH` throws on raw input** — special chars (`-`, `"`, `:`, `*`) cause `fts5: syntax error`. Sanitize to alphanumeric prefix tokens before querying (see `features/products/search.ts`).
- **Locale files are generated** — edit `i18n-messages.json` (+ `i18n-overrides.json` for overrides), then run `node scripts/i18n-gen-locales.mjs`. Keys that exist only in the generated `.ts` files will be dropped on regeneration (this bit the P7 tax keys once — keep the JSON as the single source).

## Search

Product search sits behind a `SearchProvider` seam (`features/search`). Choose the active backend in **Admin → Settings → Search** (or use the `SEARCH_PROVIDER` build-time fallback):

- **`fts`** *(default)* — SQLite **FTS5** keyword search: $0, fully local, exact-match + typo-correction ("did you mean"). Nothing to set up.
- **`vector`** — **semantic** search via **Workers AI** embeddings + **Vectorize**: matches by *meaning* ("something to drink coffee from" → mug), and powers similarity. Needs the AI + Vectorize bindings, so:

```sh
# 1. Create the index (dimensions must match the model — bge-base = 768)
wrangler vectorize create kovio-products --dimensions=768 --metric=cosine
# 2. Uncomment the "ai" + "vectorize" bindings in wrangler.jsonc
# 3. Select semantic search in Admin → Settings → Search
# 4. Use the Reindex button there to backfill existing products
```

The same embeddings also power **"you may also like"** on product pages — semantic similarity (the product's nearest neighbours in Vectorize), falling back to category-based related when vector search is off. After enabling, products are embedded automatically on create/update (and removed on delete). If `vector` is selected but the bindings are missing, it **falls back to FTS** rather than breaking. FTS stays available either way — keep it for exact/SKU lookups. Cost: Workers AI is pay-per-inference (cheap embeddings, free daily allocation) and Vectorize is usage-billed beyond a free tier — so semantic search trades the strict $0 for meaning-based matching.

## Accounts (passwordless customer login)

Optional customer accounts via **magic-link** sign-in — no passwords, so no hashing/reset/breach liability. Enable them in **Admin → Settings** (`accounts_enabled`); guest checkout is unaffected (login is only for order history). When on they need the `AUTH_SECRET` secret (signs the login token + session cookie) and email configured (to send the link — accounts stay disabled until both are present).

How it works: `/<locale>/account/login` emails a single-use, 15-min link → `/<locale>/account/verify` sets a 30-day signed session cookie → `/<locale>/account` lists the customer's orders (queried by their verified email — which orders already store, so there's barely any new schema). Reuses the Web-Crypto HMAC token primitive and the `EmailProvider` seam; swapping to OAuth = replacing `features/auth/customer.ts`.

```sh
# needs: the AUTH_SECRET worker secret (provision scripts set it automatically)
#        + email configured in Admin → Settings → Email
# enable: Admin → Settings → Customer accounts
```

In local dev the magic link is also logged to the server console, so you can test without email delivery.

## MCP server (shop it, or operate it, from an assistant)

`mcp/` is a **standalone Cloudflare Worker** exposing the store as MCP tools, in **two tiers decided by whether a token is presented**:

| Tier | Auth | What it can do |
|---|---|---|
| **Buyer** | none | Browse the catalog and complete a purchase |
| **Operator** | `Authorization: Bearer <MCP_TOKEN>` | The buyer tools, plus orders, revenue, and writes |

**Connecting.** Both tiers are the same URL; the tier follows the header.

```json
{
  "mcpServers": {
    "shop":  { "url": "https://your-mcp-host/mcp" },
    "store": { "url": "https://your-mcp-host/mcp",
               "headers": { "Authorization": "Bearer <MCP_TOKEN>" } }
  }
}
```

**Buyer tools:** `browse_products`, `get_product_details`, `payment_methods`, `create_checkout`, `check_order_status`. `create_checkout` returns an `order_status_url` and, on the Lightning rail, a payable BOLT11 invoice — so an agent with a wallet can complete a purchase and poll for its downloads with no human in the loop.

**Operator tools** (added by a valid token): `list_products`, `get_product`, `list_orders`, `get_order`, `order_stats`, `daily_totals` (reads) + `create_product`, `update_product`, `fulfill_order` (writes).

The tier is fixed when the session opens and carried into the Durable Object as props, so a session cannot escalate mid-flight. Unregistered tools are not merely refused — they are absent from `tools/list` and unreachable by name.

**Why a separate Worker** (own `mcp/package.json`, own `node_modules`): the Astro adapter owns the storefront Worker's entry, and the Agents SDK pulls in workerd/miniflare deps that perturb Astro's build if hoisted into the root tree. Keeping it a sibling Worker isolates both.

**Why buyer tools proxy the public JSON API** rather than querying D1: checkout needs reservations, provider adapters, and the secret vault, none of which this Worker has. Routing every buyer tool through the public API also bounds the tier by construction — it can only reach public URLs, so it cannot expose admin data even by mistake. Set `STOREFRONT_URL` to the storefront's origin.

**Rate limiting lives here, not downstream.** The buyer tier is unauthenticated, and this Worker is the only component that sees the real caller — buyer tools reach the storefront over public HTTPS without forwarding `cf-connecting-ip`, so the storefront's per-IP limiter would collapse every MCP buyer into a single bucket: no per-caller throttle, and one busy client 429ing all the others. The `MCP_RATE_LIMITER` binding (30 requests/60s by default) keys on the address this Worker actually sees. Operator sessions hold a secret and are not throttled.

**Discovery:** set `MCP_URL` on the *storefront* to this endpoint and it is advertised in `llms.txt`, so an agent that finds the store also finds the MCP server. Unset, nothing is advertised — the storefront cannot derive a separate Worker's hostname, and many instances never deploy one.

**Identifiers are prefixed public IDs** (server version 2.0.0, a breaking change from 1.x): every tool takes and returns public IDs, never database row IDs. `get_product`/`update_product` take a `prod_…` ID (a slug also works as a convenience); `get_order`/`fulfill_order` take an `ord_…` ID (legacy hex/UUID order public IDs are still accepted). Numeric IDs are rejected with a clear error. Results are projected DTOs: `id` is the public ID (refunds keep their preserved legacy UUIDs), orders carry a customer-facing `reference` (the token part of `ord_<token>`), and `create_product`/`update_product` return `{ id, slug }`.

The two list tools accept `limit` and `offset` and return the page alongside `total`, `limit`, and `offset`, so clients can walk large catalogs and order histories without one oversized response.

**Auth:** a bearer token gates the *operator* tier only. Set `MCP_TOKEN`; operator clients send `Authorization: Bearer <token>`. An invalid token is a 401, never a silent downgrade to buyer tools. With `MCP_TOKEN` unset the operator tier is unavailable (503 if a header is presented) while the buyer tier keeps working — a store with no token can still sell to agents. (Cloudflare's Workers OAuth Provider is the upgrade for scoped/multi-user operator access.

```sh
cd mcp && npm install && cd ..
# mcp/wrangler.jsonc is gitignored (per-instance): render it from the template,
# substituting this store's Worker name, KV/D1 names and the storefront's D1 id
# (database_id in the root wrangler.jsonc):
sed -e 's/__NAME__/kovio-mcp/g' -e 's/__DB_NAME__/kovio-db/g' \
    -e 's/__DB_ID__/<database_id from wrangler.jsonc>/g' \
    mcp/wrangler.template.jsonc > mcp/wrangler.jsonc
cp mcp/.dev.vars.example mcp/.dev.vars      # set MCP_TOKEN
npm run mcp:dev                              # local, shares the storefront's local D1
npm run mcp:check                            # dry-run build
# deploy: wrangler secret put MCP_TOKEN --config mcp/wrangler.jsonc ; npm run mcp:deploy
```

In production both Workers bind the same D1 (by `database_id`), so the MCP server operates the **real** store automatically. Connect any MCP client to `https://<your-mcp-host>/mcp` (streamable HTTP) with the bearer header. Note: write tools (create/fulfill) change live data — guard the token like a password.

## Agent API (catalog + checkout)

A small, **public**, machine-readable API so an AI agent can **browse and buy** without scraping HTML or driving a browser — the "agent *shops* the store" counterpart to the MCP server's "agent *operates* the store". Clean JSON, absolute URLs, open CORS. The full machine-readable contract (paths, parameters, responses, error codes, webhook events) lives in [`docs/openapi.yaml`](docs/openapi.yaml) — this section is the human-readable summary.

| Method & path | Purpose |
|---|---|
| `GET /api/products` | Active catalog. `?q=` (uses the active **search** backend — semantic when on), `?limit=` (1–100, default 24), `?offset=` |
| `GET /api/products/:slug` | One product as JSON (404 if missing/inactive) |
| `GET /api/service/products` | Signed read-only catalog for integrations (HMAC headers — see below) |
| `GET /api/checkout` | Available payment methods and the current default |
| `POST /api/checkout` | Programmatic checkout. Body `{ "items": [{ "product_id", "quantity" }] }` → `{ checkout_url, order_status_url, …, tax fields }` |
| `GET /{locale}/order/:token/status` | Poll checkout state (`confirming`, `expired`, `paid`, or `refunded`) and receive paid item download URLs |

Each product is self-describing — `id` is the prefixed public ID (`prod_…`; variants/extras on the detail route carry `var_…`/`xtra_…` IDs), price in both major + minor units:

```json
{ "id": "prod_k7m2qx8vn6",
  "slug": "merino-wool-beanie", "name": "Merino Wool Beanie",
  "price": { "amount": 32, "cents": 3200, "currency": "USD" },
  "in_stock": true, "categories": ["Apparel"],
  "image": "https://…/images/products/merino-wool-beanie.webp",
  "url": "https://…/products/merino-wool-beanie" }
```

`POST /api/checkout` recalculates price and stock from D1. Item selectors are the catalog's public IDs: `product_id` (`prod_…`) is canonical, with `slug` accepted as a documented convenience; `variant_id` (`var_…`) and `extra_ids` (`["xtra_…"]`) come from the product detail route. **Numeric IDs are rejected with 400** (including the legacy numeric `extras` array). Set `method` to one of the values returned by `GET /api/checkout`; omitting it uses the default. Stripe and OpenNode return `flow: "redirect"` with a hosted `checkout_url`. Lightning returns `flow: "invoice"`, a browser/QR fallback in `checkout_url`, and a directly payable BOLT11 invoice:

```json
{
  "method": "lightning",
  "items": [
    { "product_id": "prod_k7m2qx8vn6", "quantity": 1,
      "variant_id": "var_n9fx2km7qc", "extra_ids": ["xtra_q3vr8jm2np"] }
  ],
  "ship_to": {
    "email": "buyer@example.com",
    "name": "Example Buyer",
    "line1": "123 Main Street",
    "line2": null,
    "city": "Portland",
    "state": "OR",
    "postal": "97205",
    "country": "US"
  },
  "shipping_label": "Standard"
}
```

When shipping is enabled, `ship_to` is required for every rail that collects the address itself (Lightning, OpenNode, Demo); `shipping_label` is optional and defaults to the first rate for `ship_to.country`. For **Stripe**, pass an optional `ship_country` (ISO alpha-2) instead — the session is priced for that country and Stripe collects an address only there; without it the first Stripe-supported configured country is used. When shipping is off, omit these fields. Responses carry `subtotal_cents`, `tax_cents`, `tax_inclusive`, and `tax_rate_bps` (non-null whenever a fixed-tax rule priced the order). A successful Lightning response includes:

```json
{
  "flow": "invoice",
  "checkout_url": "https://shop.example/pay/…",
  "order_status_url": "https://shop.example/order/…/status",
  "lightning": {
    "invoice": "lnbc…",
    "amount_sat": 12345,
    "payment_hash": "…",
    "expires_at": "2026-07-23T20:30:00.000Z"
  },
  "shipping_cents": 500,
  "total_cents": 3700
}
```

The order is recorded only after the existing settlement verifier confirms payment. Poll `order_status_url` without an `Accept` header. A paid response includes stable `itm_…` item IDs and a `download_url` for each purchased deliverable; fetch that URL to save the artifact. If payment was submitted, keep polling through `expired` because a delayed verified settlement can still become `paid`; stop at `410 Gone`. If payment was never submitted, `expired` is terminal for the caller. Status and download responses are private/no-store and support cross-origin GET/OPTIONS. The browser form checkout is unchanged; the JSON path triggers only on `Content-Type: application/json`.

**Signed service API.** `GET /api/service/products` serves the same catalog shape for backend integrations, authenticated by HMAC: issue a key in **Admin → API Keys** (shown once), then send `x-kovio-key-id`, `x-kovio-timestamp` (±300s), a single-use `x-kovio-nonce`, and `x-kovio-signature` (see `src/features/apiKeys/hmac.ts`). Unsigned requests get 401; with no `SECRETS_KEK` configured the vault is dormant and the endpoint returns 503.

### Demo — an agent shops the store

```sh
node scripts/agent-demo.mjs https://<your-host> "warm hat" 40
# Search "warm hat" under 40: 3 in-stock candidate(s)
#   USD 32  Merino Wool Beanie  [merino-wool-beanie]   ← picked (most relevant in budget)
# → prints the full Stripe checkout URL
```

Or just ask any tool-using LLM:

> "Using `<host>/api/products`, find a warm hat under $40, then `POST /api/checkout` with `{items:[{product_id,quantity}]}` (the catalog's `prod_…` id) and give me the checkout URL."

Complete payment with the Stripe **test** card `4242 4242 4242 4242` (any future expiry/CVC/postal) while the store runs test keys — **nothing is charged**; the order then appears in `/admin → Orders`.

> **Gotcha:** the checkout URL's `#`-fragment carries the session token — copy/print it **whole**. A truncated link yields Stripe's "Something went wrong".

## Project documents

| Document | Contents |
|---|---|
| [`AGENTS.md`](AGENTS.md) | Architecture map, invariants, recipes, gotchas — read before editing |
| [`docs/openapi.yaml`](docs/openapi.yaml) | OpenAPI 3.1 contract (single source; lint with `npx @redocly/cli lint`) |
| [`docs/display-gate.md`](docs/display-gate.md) | Display-layer acceptance gate D0–D7 (routes, matrix, fixtures, baselines, exit criteria) |
| [`docs/testing.md`](docs/testing.md) | Test entry point — current phase, command cheat-sheet, roles, evidence locations |
| [`docs/test-plan.md`](docs/test-plan.md) | Backend/key-path test plan — five scripts (S1–S5), batches, assertions, release checklist |
| [`docs/operations.md`](docs/operations.md) | Operations runbook — env/bindings, config layers, release flow, post-deploy smoke, rollback, migrations, incidents, release ledger |
| [`docs/todolist.md`](docs/todolist.md) | Roadmap P0–P10, operations checklist §6 (keys → email/tax acceptance), display gate §7 |
| [`docs/UPDATE.md`](docs/UPDATE.md) | Chronological changelog (every deployment recorded) |
| [`docs/customizing.md`](docs/customizing.md) | Store customization surface — themes, tokens, config overrides |
| [`docs/plans/`](docs/plans/) | Implementation plans + decision records (P5 shipping, P6 notifications, P7 tax, i18n) |
| [`docs/go-live.md`](docs/go-live.md) | Pre-launch checklist — domain convergence, webhook/Turnstile alignment, cleanup |
| [`docs/payment-provider-decision.md`](docs/payment-provider-decision.md) | Payment provider migration research (Stripe → PingPong / LianLian) |

## Cost

The default Worker, D1 database, and KV storage can run within Cloudflare's free-plan allowances for a small store. Usage above those allowances is billed under Cloudflare's current pricing. Payment processors, email providers, semantic search, and optional image transformations may have separate free allowances or fees (e.g. Resend's free tier is 100 emails/day across verified domains), so review the services you enable before going live.

## License

MIT. Kovio is based on [minshop](https://github.com/ddyy/minshop) by Daniel Yang — see [`LICENSE`](LICENSE).
