# Open-Card

[![Sponsor](https://img.shields.io/badge/Sponsor-charles2ke-ea4aaa?logo=githubsponsors)](https://github.com/sponsors/charles2ke)
Payment Gateway

Open-Card is an open-source payment gateway and card network, modelled on
how networks such as Visa and Mastercard work. **v0 is a sandbox**: all data
is held in memory, no real money moves, and it is not PCI-DSS certified — do
not use it with real card details. See [docs/PCI-DSS.md](docs/PCI-DSS.md) for
the PCI-DSS controls that are implemented, the known gaps and the path to
certification.

It plays every role in a card payment:

| Role | What Open-Card does |
| --- | --- |
| **Gateway / acquirer** | Merchants authenticate with an API key and create, capture, void and refund payments. |
| **Card network** | Validates cards (Luhn, brand, expiry, CVC) and routes authorizations to the right issuer. |
| **Issuer** | Issues Open-Card cards (`99xx xxxx xxxx xxxx`) with a credit limit, places authorization holds and posts transactions. |
| **External networks (simulated)** | Visa, Mastercard, Amex and Discover numbers are approved, except for the [test decline cards](#test-cards). |

## Quick start

Requires Node.js 22+ — there are no dependencies to install.
Running `npm test` also requires the OpenSSL command-line tool to generate
the HTTPS test certificate; certificate-generation failures fail the test.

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

Contributors: see [CONTRIBUTING.md](CONTRIBUTING.md). Report vulnerabilities
privately as described in [SECURITY.md](SECURITY.md). See the
[production-readiness assessment](docs/PRODUCTION_READINESS.md) for CI,
dependency, release, and operational scope. Open-Card remains a sandbox and
must not be deployed with real card data.

### Screenshots

Sandbox setup: a demo merchant is created and an Open-Card test card is
issued and filled into the checkout form.

![Sandbox setup with an issued Open-Card test card](docs/screenshots/setup.png)

Approved payment with the issued Open-Card card (available credit drops from
1000.00 to 975.00 USD):

![Approved and captured payment](docs/screenshots/approved.png)

Declined payment with the `4000 0000 0000 0002` [test card](#test-cards):

![Declined payment](docs/screenshots/declined.png)

### Configuration

| Variable | Description |
| --- | --- |
| `PORT` / `HOST` | Listen address (default `127.0.0.1:3000`). |
| `OPEN_CARD_VAULT_KEY` | 64 hex characters (32 bytes) used to encrypt card data and hash secrets. If unset, a random key is generated on every start. |
| `OPEN_CARD_ISSUER_KEY` | Issuer key (at least 32 characters) required as `Authorization: Bearer <issuer_key>` on the card administration endpoints. If unset (sandbox mode), those endpoints are open and a warning is printed. |
| `TLS_CERT_FILE` / `TLS_KEY_FILE` | PEM certificate and private key. When both are set, the server speaks HTTPS (TLS 1.2 or later) instead of plain HTTP. |
| `OPEN_CARD_TRUST_PROXY` | Set to `1` to accept a valid final `X-Forwarded-For` address only from a configured trusted proxy. |
| `OPEN_CARD_RATE_LIMIT` | API requests (`/v1/…`) allowed per client address per minute (default `300`; `0` disables the limit). |
| `OPEN_CARD_TRUSTED_PROXIES` | Comma-separated exact proxy IP addresses. Only these socket peers may supply `X-Forwarded-For`; IPv4-mapped IPv6 peers match their IPv4 address. |

Issuer keys must use printable, non-space ASCII characters.
Only the proxy should be able to reach the backend, and it must append or
replace `X-Forwarded-For` with the client address it observed.

## Security model

- Card numbers in tokens are encrypted with AES-256-GCM and are erased as soon
  as the (single-use, 15-minute) token is charged or expires.
- Issued card numbers, CVCs and merchant API keys are stored only as keyed
  HMAC-SHA256 hashes; the full number, CVC and API key are returned **once**,
  at creation.
- API responses never contain full card numbers — only brand, last 4 digits and
  expiry.
- Merchants can only access their own payments.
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
  authorizations, declines, captures, voids and refunds) are written to an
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

| Method & path | Auth | Description |
| --- | --- | --- |
| `GET /health` | – | Health check. |
| `POST /v1/merchants` | – | `{ name }` → `{ merchant, apiKey }`. |
| `POST /v1/cards` | issuer | Issue an Open-Card: `{ holderName, creditLimit?, currency? }` → card incl. `number` and `cvc` (shown once). |
| `GET /v1/cards/:id` | issuer | Card status, balance, holds and available credit. |
| `POST /v1/cards/:id/block` / `unblock` | issuer | Block or unblock a card. |
| `POST /v1/tokens` | – | Tokenize a card: `{ number, expMonth, expYear, cvc }` → `{ id: "tok_…" }`. |
| `POST /v1/payments` | merchant | `{ amount, currency, token \| card, capture?, description? }`. Optional `Idempotency-Key` header. Returns `201`, or `402` if declined. |
| `GET /v1/payments` | merchant | List the merchant's payments. |
| `GET /v1/payments/:id` | merchant | Retrieve a payment. |
| `POST /v1/payments/:id/capture` | merchant | Capture an authorized payment: `{ amount? }` (partial capture releases the rest). |
| `POST /v1/payments/:id/void` | merchant | Cancel an authorization and release the hold. |
| `POST /v1/payments/:id/refunds` | merchant | Refund all or part of a captured payment: `{ amount?, reason? }`. |
| `GET /v1/balance` | merchant | Captured, refunded and net totals per currency. |

`Idempotency-Key` applies only to payment creation, per merchant and within
the same gateway instance. Its records are held in memory: they are lost on
restart and are not shared across processes.

Refunds do not support idempotency keys. Retrying a partial refund can create
another refund if enough captured funds remain. After a lost response, retrieve
the payment and reconcile its refunds before deciding whether to submit another
refund; do not blindly retry it.

Payment statuses: `authorized`, `captured`, `partially_refunded`, `refunded`,
`voided`, `declined`. Decline codes: `card_declined`, `insufficient_funds`,
`incorrect_cvc`, `card_blocked`, `currency_not_supported`.

Errors use the format `{ "error": { "code": "...", "message": "..." } }`.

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

Open-Card (`99…`) numbers are authorized by the built-in issuer against the
card's real CVC, expiry, status, currency and available credit.

## License

AGPL-3.0 — see [LICENSE](LICENSE).
