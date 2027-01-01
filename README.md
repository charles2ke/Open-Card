# Open-Card

[![Sponsor](https://img.shields.io/badge/Sponsor-charles2ke-ea4aaa?logo=githubsponsors)](https://github.com/sponsors/charles2ke)
Payment Gateway

Open-Card is an open-source payment gateway and card network, modelled on
how networks such as Visa and Mastercard work. **v0 is a sandbox**: no real
money moves, and it is not PCI-DSS certified — do not use it with real card
details. Data is held in memory unless you turn on
[persistence](#persistence). See [docs/PCI-DSS.md](docs/PCI-DSS.md) for
the PCI-DSS controls that are implemented, the known gaps and the path to
certification.

It plays every role in a card payment:

| Role | What Open-Card does |
| --- | --- |
| **Gateway / acquirer** | Merchants authenticate with an API key and create, capture, void and refund payments. It also covers webhooks, disputes, subscriptions, payouts, hosted checkout and risk rules. |
| **Card network** | Validates cards (Luhn, brand, expiry, CVC) and routes authorizations to the right issuer. |
| **Issuer** | Issues Open-Card cards (`99xx xxxx xxxx xxxx`) with a credit limit, places authorization holds and posts transactions. |
| **External networks (simulated)** | Visa, Mastercard, Amex and Discover numbers are approved, except for the [test decline cards](#test-cards). |

## Quick start

Requires Node.js 18+ — there are no dependencies to install.

```bash
npm start   # http://127.0.0.1:3000 (override with PORT / HOST)
npm test
```

Open http://127.0.0.1:3000 for a demo checkout page: click **Create merchant
& issue card**, then **Pay**.

The documentation (this README, [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md)
and [docs/PCI-DSS.md](docs/PCI-DSS.md)) is published to GitHub Pages at
https://charles2ke.github.io/Open-Card/ by the
[Pages workflow](https://github.com/charles2ke/Open-Card/blob/main/.github/workflows/pages.yml)
on every push to `main`. The demo checkout needs the Node.js server, so it is
not available on Pages.

### Screenshots

Sandbox setup: a demo merchant is created and an Open-Card test card is
issued and filled into the checkout form.

![Sandbox setup with an issued Open-Card test card](docs/screenshots/setup.png)

Approved payment with the issued Open-Card card (available credit drops from
1000.00 to 975.00 USD):

![Approved and captured payment](docs/screenshots/approved.png)

Declined payment with the `4000 0000 0000 0002` [test card](#test-cards):

![Declined payment](docs/screenshots/declined.png)

Hosted checkout page and the simulated 3-D Secure challenge:

![Hosted checkout page](docs/screenshots/hosted-checkout.png)

![Simulated 3-D Secure challenge](docs/screenshots/three-d-secure.png)

### Configuration

| Variable | Description |
| --- | --- |
| `PORT` / `HOST` | Listen address (default `127.0.0.1:3000`). |
| `OPEN_CARD_VAULT_KEY` | 64 hex characters (32 bytes) used to encrypt card data and hash secrets. If unset, a random key is generated on every start. Required with `OPEN_CARD_DB`. |
| `OPEN_CARD_DB` | Path of a SQLite file to keep data in (see [Persistence](#persistence)). If unset, data is held in memory. |
| `OPEN_CARD_PUBLIC_URL` | Base URL used in hosted checkout and 3-D Secure links (default: the listen address). |
| `OPEN_CARD_AUTH_HOLD_HOURS` | Hours before an uncaptured authorization is voided (default `168`, 7 days). |
| `OPEN_CARD_FEES` | JSON object overriding the [default fees](#settlement-fees-and-payouts), e.g. `{"percentBps":150,"fixed":10}`. |
| `OPEN_CARD_FX_RATES` | JSON object overriding the illustrative exchange rates (units per 1 USD), e.g. `{"EUR":0.92}`. |
| `OPEN_CARD_WEBHOOK_ALLOW_PRIVATE` | Set to `1` to allow webhooks to `http` URLs and private addresses such as `localhost`. For local development only. |
| `OPEN_CARD_ISSUER_KEY` | Issuer key (at least 32 characters) required as `Authorization: Bearer <issuer_key>` on the card administration endpoints. If unset (sandbox mode), those endpoints are open and a warning is printed. |
| `TLS_CERT_FILE` / `TLS_KEY_FILE` | PEM certificate and private key. When both are set, the server speaks HTTPS (TLS 1.2 or later) instead of plain HTTP. |
| `OPEN_CARD_TRUST_PROXY` | Set to `1` to accept a valid final `X-Forwarded-For` address only from a configured trusted proxy. |
| `OPEN_CARD_RATE_LIMIT` | API requests (`/v1/…`) allowed per client address per minute (default `300`; `0` disables the limit). |
| `OPEN_CARD_TRUSTED_PROXIES` | Comma-separated exact proxy IP addresses. Only these socket peers may supply `X-Forwarded-For`; IPv4-mapped IPv6 peers match their IPv4 address. |

Issuer keys must use printable, non-space ASCII characters.
Only the proxy should be able to reach the backend, and it must append or
replace `X-Forwarded-For` with the client address it observed.

### Persistence

```bash
export OPEN_CARD_VAULT_KEY=$(openssl rand -hex 32)   # keep this key: the data is unusable without it
OPEN_CARD_DB=./open-card.db npm start
```

Merchants, cards, payments and every other record then survive a restart.
SQLite persistence uses Node's built-in driver, so it needs Node.js 22.13 or
later; in-memory mode still runs on Node.js 18.

- Changes are written in one transaction before the API responds.
- One process at a time can open the file. The working set also stays in
  memory, so the data must fit there.
- Tokens, rate limits and the failed-authentication lockout are not stored.
  Tokens created before a restart must be created again.
- The vault key cannot be rotated. Starting with a different key fails.
- Never commit the database file. Saved cards in it are encrypted, but names,
  emails, metadata and webhook payloads are not.
- To use another database, pass `new Gateway({ store })` an object with the
  three methods described in `src/store.js`.

## Security model

- Card numbers in tokens are encrypted with AES-256-GCM and are erased as soon
  as the (single-use, 15-minute) token is charged or expires.
- Saved payment methods keep the card number encrypted with the same vault key
  until they are detached. The CVC is never saved with them.
- Issued card numbers, CVCs and merchant API keys are stored only as keyed
  HMAC-SHA256 hashes; the full number, CVC and API key are returned **once**,
  at creation.
- API responses never contain full card numbers — only brand, last 4 digits and
  expiry.
- Merchants can only access their own data, and restricted API keys only the
  [scopes](#api-keys) they were given.
- Webhook signing secrets are encrypted and returned **once**, at creation.
  Webhooks go only to public `https` addresses and never follow redirects.
- An Open-Card card is blocked after 5 consecutive failed verifications —
  incorrect CVCs and wrong expiry dates count together (unblock it with
  `POST /v1/cards/:id/unblock`). This also means anyone who knows a card
  number can get that card blocked.
- Clients that take longer than 10 seconds to send request headers, or 30
  seconds to send a whole request, are disconnected. Node.js checks these
  timeouts periodically, so a connection may stay open somewhat longer.
- A client address is locked out for 30 minutes (`429 too_many_attempts`)
  after 10 failed authentication attempts. At the 10,000-source tracking
  limit, expired or unlocked records are evicted first. If all records are
  actively locked, authentication from untracked addresses is rejected until
  a lock expires.
- Each client address may make 300 API requests a minute
  (`OPEN_CARD_RATE_LIMIT`); further requests get `429 rate_limited` with a
  `Retry-After` header. Request bodies whose `Content-Length` exceeds 64 KB
  are rejected before they are read, and at most 100 request headers are
  parsed.
- Card administration endpoints require the issuer key when
  `OPEN_CARD_ISSUER_KEY` is set.
- Security-relevant events (failed authentication, card blocks, payment
  authorizations, declines, captures, voids and refunds, API key and webhook
  endpoint changes, risk rule changes, payouts) are written to an
  audit trail, printed as JSON lines on stdout by `npm start`. Entries include
  the client's source address and never contain card numbers, CVCs or API keys.
- Token records are deleted 24 hours after they expire.
- Responses include `Strict-Transport-Security`; serve HTTPS directly with
  `TLS_CERT_FILE` / `TLS_KEY_FILE`, or run the gateway behind a TLS
  terminating proxy.

## CLI and MCP server

`bin/open-card.js` is a command-line client for the API, and `src/mcp.js` is a
[Model Context Protocol](https://modelcontextprotocol.io) server (stdio) that
exposes the API as tools. Together they plug Open-Card into any shell script
or MCP-capable CLI (Claude Code, GitHub Copilot CLI, Gemini CLI, Codex, …).
Both read `OPEN_CARD_URL`, `OPEN_CARD_API_KEY` and `OPEN_CARD_ISSUER_KEY` and
refuse to send keys over plain HTTP to hosts other than localhost.

```bash
npm link                       # optional: puts `open-card` on your PATH
open-card merchants create --name "My Shop"
OPEN_CARD_API_KEY=sk_test_… open-card payments list
open-card mcp                  # or: npm run mcp
```

See [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md) for every command and for
MCP configuration snippets.

## API

All request and response bodies are JSON. Amounts are integers in minor units
(e.g. `2500` = 25.00). Supported currencies: `USD`, `EUR`, `GBP`, `KES`,
`NGN`, `ZAR`. Merchant endpoints require `Authorization: Bearer <api_key>`.
Issuer endpoints require `Authorization: Bearer <issuer_key>` when
`OPEN_CARD_ISSUER_KEY` is set and are open otherwise (sandbox mode).

The running server describes every endpoint as OpenAPI 3.1 at
[`/openapi.json`](http://127.0.0.1:3000/openapi.json). Request bodies are
described in detail, responses only loosely. No generated SDKs are shipped; you
can run a client generator on the document.

In the tables below, *Auth* is the [scope](#api-keys) a restricted key needs;
full-access keys can do everything a merchant can.

**Payments**

| Method & path | Auth | Description |
| --- | --- | --- |
| `POST /v1/payments` | `payments:write` | `{ amount, currency, token \| card \| paymentMethod, offSession?, capture?, description?, metadata? }`. Optional `Idempotency-Key` header. Returns `201`, or `402` if declined. |
| `GET /v1/payments` | `payments:read` | List payments. Filters: `status`, `currency`, `customer`, `subscription`, `createdFrom`, `createdTo`, `metadata.<key>`. |
| `GET /v1/payments/:id` | `payments:read` | Retrieve a payment. |
| `POST /v1/payments/:id/authenticate` | `payments:write` | Finish the 3-D Secure challenge: `{ outcome: "succeeded" \| "failed" }`. |
| `POST /v1/payments/:id/capture` | `payments:write` | Capture an authorized payment: `{ amount? }` (partial capture releases the rest). |
| `POST /v1/payments/:id/void` | `payments:write` | Cancel an authorization and release the hold. |
| `POST /v1/payments/:id/refunds` | `refunds:write` | Refund all or part of a captured payment: `{ amount?, reason? }`. |
| `POST /v1/tokens` | – | Tokenize a card: `{ number, expMonth, expYear, cvc }` → `{ id: "tok_…" }`. |

**Merchants, keys and cards**

| Method & path | Auth | Description |
| --- | --- | --- |
| `GET /health` | – | Health check. |
| `POST /v1/merchants` | – | `{ name }` → `{ merchant, apiKey }`. |
| `POST`, `GET /v1/api_keys` | full access | Create `{ name?, scopes? }` or list API keys. |
| `POST /v1/api_keys/:id/rotate`, `/revoke` | full access | Replace a key `{ gracePeriodSeconds? }` or revoke it. |
| `POST /v1/cards` | issuer | Issue an Open-Card: `{ holderName, creditLimit?, currency?, country?, internationalPayments? }` → card incl. `number` and `cvc` (shown once). |
| `GET /v1/cards/:id` | issuer | Card status, balance, holds and available credit. |
| `POST /v1/cards/:id/block`, `/unblock` | issuer | Block or unblock a card. |

**Customers and subscriptions**

| Method & path | Auth | Description |
| --- | --- | --- |
| `POST`, `GET /v1/customers`; `GET /v1/customers/:id` | `customers:*` | `{ name?, email?, metadata? }`. |
| `POST`, `GET /v1/customers/:id/payment_methods` | `customers:*` | Save the card behind a token `{ token }`, or list saved cards. |
| `DELETE /v1/payment_methods/:id` | `customers:write` | Erase a saved card. Fails with `409` while a live subscription uses it. |
| `POST`, `GET /v1/subscriptions`; `GET /v1/subscriptions/:id` | `subscriptions:*` | `{ customer, paymentMethod, amount, currency, interval, intervalCount?, trialDays?, description?, metadata? }`. |
| `POST /v1/subscriptions/:id` | `subscriptions:write` | Update: `{ amount?, paymentMethod?, prorate?, cancelAtPeriodEnd? }`. |
| `POST /v1/subscriptions/:id/pause`, `/resume`, `/cancel` | `subscriptions:write` | `cancel` accepts `{ atPeriodEnd? }`. |
| `GET /v1/invoices` | `subscriptions:read` | Invoices with their payment attempts. |

**Balance, payouts and disputes**

| Method & path | Auth | Description |
| --- | --- | --- |
| `GET /v1/balance` | `balance:read` | `balances`: captured, refunded and net (captured − refunded, before fees and disputes). `funds`: pending, available, disputed, fees and paid out. |
| `GET /v1/balance/transactions` | `balance:read` | Ledger entries. |
| `GET /v1/reports/reconciliation` | `balance:read` | The ledger as CSV, filtered by `createdFrom`, `createdTo` and `currency`. |
| `POST`, `GET /v1/payouts` | `payouts:write`, `balance:read` | Pay out `{ currency, amount? }`, or list payouts. |
| `POST /v1/payouts/schedule` | `payouts:write` | `{ interval: "manual" \| "daily" \| "weekly" }`. |
| `GET /v1/fx/rates` | – | Exchange rates and their source. |
| `POST /v1/disputes`; `POST /v1/disputes/:id/resolve` | issuer | Open `{ paymentId, amount?, reason? }` or decide `{ outcome: "won" \| "lost" }` a dispute. |
| `GET /v1/disputes`, `/v1/disputes/:id` | `disputes:read` | List or retrieve disputes. |
| `POST /v1/disputes/:id/evidence`, `/accept` | `disputes:write` | Submit `{ text }`, or accept the loss. |

**Checkout, webhooks and risk rules**

| Method & path | Auth | Description |
| --- | --- | --- |
| `POST`, `GET /v1/checkout/sessions`; `GET /v1/checkout/sessions/:id` | `checkout:*` | `{ amount, currency, description?, metadata?, successUrl?, cancelUrl?, capture? }` → `url` of the hosted page. |
| `POST`, `GET /v1/payment_links`; `POST /v1/payment_links/:id/deactivate` | `checkout:*` | A reusable link that takes the same fields. |
| `POST`, `GET /v1/webhook_endpoints`; `DELETE /v1/webhook_endpoints/:id` | `webhooks:*` | `{ url, events?, description? }` → endpoint incl. `secret` (shown once). |
| `GET /v1/webhook_deliveries`, `/:id`; `POST /v1/webhook_deliveries/:id/retry` | `webhooks:*` | Inspect attempts and responses, or send again. |
| `GET /v1/events`, `/v1/events/:id` | `webhooks:read` | Events of the last 30 days. |
| `POST`, `GET /v1/risk_rules`; `DELETE /v1/risk_rules/:id` | `risk:*` | `{ name?, action, conditions }`. |

The hosted pages themselves use the public `/v1/hosted/:id` and
`/v1/challenges/:id` endpoints; anyone who has the link can use them.

Payment statuses: `requires_action`, `authorized`, `captured`,
`partially_refunded`, `refunded`, `voided`, `declined`. Decline codes:
`card_declined`, `insufficient_funds`, `incorrect_cvc`, `incorrect_zip`,
`expired_card`, `issuer_unavailable`, `card_blocked`,
`currency_not_supported`, `authentication_required`, `authentication_failed`,
`authentication_expired`, `risk_blocked`.

Errors use the format `{ "error": { "code": "...", "message": "..." } }`.

### Lists and metadata

List endpoints return `{ object: "list", data, hasMore }`, oldest first.
Page with `limit` (1–100, default 100) and `startingAfter=<id of the last item>`,
and use `order=desc` for newest first. Unknown query parameters are rejected
with `400`.

`metadata` holds up to 20 strings, for example `{"orderId":"42"}`. Keys are 1–40
letters, digits, `_` or `-`; values have up to 500 characters. Do not put card
data in metadata or descriptions: they are stored and returned as sent.

### API keys

New merchants get one full-access key (`sk_test_…`). Create more with
`POST /v1/api_keys`; keys with `scopes` are restricted (`rk_test_…`). A write
scope includes reading the same resource. `:*` in the tables stands for
`:read` or `:write`.

> `payments:read` `payments:write` `refunds:write` `balance:read`
> `payouts:write` `customers:read` `customers:write` `subscriptions:read`
> `subscriptions:write` `disputes:read` `disputes:write` `checkout:read`
> `checkout:write` `webhooks:read` `webhooks:write` `risk:read` `risk:write`

If a key leaks, rotate it: the old key stops working at once, or after
`gracePeriodSeconds` (up to 7 days). The last full-access key can be rotated
but not revoked.

### Authorization holds

An authorization that is not captured within 7 days
(`OPEN_CARD_AUTH_HOLD_HOURS`) is voided with `voidReason: "expired"`, and the
hold on the card is released.

### 3-D Secure

A payment that needs authentication returns `201` with
`status: "requires_action"` and `nextAction.url`, a simulated challenge page for
the cardholder. Nothing is held or captured until the challenge succeeds.
Finish it on that page or, in automated tests, with
`POST /v1/payments/:id/authenticate`. A failed challenge declines the payment
with `authentication_failed`; one that is not answered within 15 minutes
declines it with `authentication_expired`. Charges with `offSession: true` that
need a challenge are declined with `authentication_required`.
For hosted checkout sessions, authentication must also finish before the
session's 24-hour expiry; an expired session cannot be completed by a challenge.

### Webhooks

Events: `payment.requires_action`, `payment.authorized`, `payment.captured`,
`payment.declined`, `payment.voided`, `payment.refunded`, `dispute.created`,
`dispute.updated`, `dispute.closed`, `subscription.created`,
`subscription.updated`, `subscription.canceled`, `invoice.paid`,
`invoice.payment_failed`, `payout.paid` and `checkout.session.completed`.

Every delivery is signed with the endpoint's `whsec_…` secret:

```text
Open-Card-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">
```

Verify the raw body before parsing it, and reject old timestamps:

```js
const crypto = require('node:crypto');

function verify(rawBody, header, secret) {
  const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header) || [];
  if (!t || Math.abs(Date.now() / 1000 - t) > 300) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  return crypto.timingSafeEqual(expected, Buffer.from(v1, 'hex'));
}
```

Any `2xx` response counts as delivered. Otherwise the delivery is retried after
10, 40, 160, 640 and 2560 seconds, then marked as failed. Deliveries can arrive
more than once or out of order, so ignore event ids you have already handled.
Events never contain the card numbers or CVCs sent to the gateway. Card-like
numbers in descriptions and metadata are masked too, but a CVC written there on
its own cannot be recognised.

### Subscriptions and dunning

A subscription charges a saved payment method off-session at the start of each
period, after an optional trial. If a charge fails, the subscription becomes
`past_due` and the invoice is retried **1 day** after the first failure, **3
days** after the second and **5 days** after the third. If the last retry fails,
the invoice is `uncollectible` and the subscription is canceled.

Pausing stops both billing and retries; resuming retries an open invoice at
once. Periods that started before the pause are still billed; paused time is
not. A price change is prorated on the next invoice unless `prorate` is
`false`. Pausing and changes to price or period-end cancellation first process
what is already due; if that takes more than one run, the request returns `409`
and can be repeated. A price change also returns `409` if an unpaid invoice
blocks a renewal that started before the change or before a pause.
Immediate cancellation also processes due billing first and returns `409` if
an unpaid invoice or the per-run limit blocks an already-started renewal.
Paused billing and retries remain stopped; resume to process a pre-pause backlog.
An open invoice is otherwise voided on cancellation.

### Settlement, fees and payouts

Each capture costs 2.9% + 0.30 and each dispute 15.00, in the payment's
currency. Funds become available 2 days after capture. Payouts are manual
unless a daily or weekly schedule is set. These are simulated figures, not a
quote; change the fees with `OPEN_CARD_FEES`.

### Disputes

Disputes are opened and decided by the issuer, or opened automatically by a
[test card](#test-cards). Opening one takes the disputed amount and the fee from
the merchant's funds. A won dispute returns both, a lost one neither. The
merchant has 7 days to respond, or the dispute is lost. The evidence texts
`winning_evidence` and `losing_evidence` decide it at once.

### Risk rules

Every payment gets a deterministic risk score from 0 to 100. The heuristics are
illustrative, not a real fraud model. Rules add an action (`block`,
`require_3ds` or `review`) when **all** their conditions match. If several
rules match, the strictest action wins:

```json
{ "action": "require_3ds", "conditions": { "amountAtLeast": 50000, "currency": "EUR" } }
{ "action": "block", "conditions": { "countries": ["FR"] } }
{ "action": "block", "conditions": { "velocity": { "count": 5, "windowSeconds": 3600 } } }
```

`scoreAtLeast` is also supported.

### Currency conversion

An Open-Card card issued with `internationalPayments: true` can pay in any
supported currency; other cards still decline with `currency_not_supported`.
The built-in rates are fixed and illustrative, **not market rates**.
`GET /v1/fx/rates` states the rates and their source.

### Example

```bash
KEY=$(curl -s localhost:3000/v1/merchants -H 'Content-Type: application/json' \
  -d '{"name":"My Shop"}' | node -pe 'JSON.parse(fs.readFileSync(0)).apiKey')

curl -s localhost:3000/v1/payments -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: order-42' \
  -d '{"amount":2500,"currency":"USD","card":{"number":"4242424242424242","expMonth":12,"expYear":2030,"cvc":"123"}}'
```

### Test cards

| Number | Result on the simulated external networks |
| --- | --- |
| `4242 4242 4242 4242`, `5555 5555 5555 4444` | Approved |
| `4000 0000 0000 0002` | `card_declined` |
| `4000 0000 0000 9995` | `insufficient_funds` |
| `4000 0000 0000 0127` | `incorrect_cvc` |
| `5100 0000 0000 0016` | `card_declined` |
| `4000 0000 0000 0069` | `expired_card` |
| `4000 0000 0000 0036` | `incorrect_zip` (simulated; the API takes no postal code) |
| `4000 0000 0000 0119` | `issuer_unavailable` |
| `4000 0000 0000 3220` | 3-D Secure required |
| `4000 0084 0000 1280` | 3-D Secure required, always fails |
| `4000 0082 6000 3178` | 3-D Secure required, then `insufficient_funds` |
| `4000 0000 0000 0259` | Approved, then disputed as fraudulent on capture |
| `4000 0000 0000 9235` | Approved with an elevated risk score (75) |
| `4100 0000 0000 0019` | `risk_blocked` (risk score 95) |
| `4000 0082 6000 0000`, `4000 0027 6000 0016`, `4000 0025 0000 0003` | Approved; issued in GB, DE, FR |
| `4000 0040 4000 0006`, `4000 0056 6000 0002`, `4000 0071 0000 0006` | Approved; issued in KE, NG, ZA |

Open-Card (`99…`) numbers are authorized by the built-in issuer against the
card's real CVC, expiry, status, currency and available credit.

## License

AGPL-3.0 — see [LICENSE](LICENSE).
