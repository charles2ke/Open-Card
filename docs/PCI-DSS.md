# PCI-DSS

**Open-Card is not PCI-DSS certified.** Code alone cannot make a project
PCI-DSS compliant. Compliance is checked for a specific *deployment*
(infrastructure, people and processes). A Qualified Security Assessor (QSA)
performs the assessment or, where permitted, the operator completes a
Self-Assessment Questionnaire (SAQ). The result is a Report on Compliance (ROC)
or an Attestation of Compliance (AOC). The v0 sandbox keeps everything in memory unless
`OPEN_CARD_DB` is set. Do not use it with real card data.

This document does three things:

- It maps the controls implemented in Open-Card's code to PCI-DSS v4.0
  requirements.
- It lists the known gaps.
- It describes the remaining steps for an operator who wants to get a
  deployment certified.

## Controls implemented in code

| PCI-DSS v4.0 | Control in Open-Card |
| --- | --- |
| 3.2.1 – keep stored account data to a minimum | Tokens are single use and expire after 15 minutes. Open-Card erases the encrypted card number and CVC as soon as a token is charged **or** expires. A timer runs `Gateway#purgeExpiredTokens` when the oldest token expires, so the data is erased even if no further requests arrive. The remaining token record (brand, last 4 digits, expiry and HMAC fingerprint) is deleted 24 hours after the token expires. Saved payment methods are the exception: their encrypted card number is kept until the merchant detaches them. |
| 3.3.1 – no sensitive authentication data after authorization | Open-Card does not keep the CVC of an external card after authorization, either as plain text or as a hash. The CVC is also left out of the `Idempotency-Key` request fingerprint. As the issuer of Open-Card cards, Open-Card keeps a keyed HMAC-SHA256 hash of each issued CVC so it can verify that CVC (see 3.3.3). Saved payment methods never include the CVC. |
| 3.4.1 – mask PAN when displayed | API responses, the checkout pages, webhook events and the audit trail show only the brand, the last 4 digits and the expiry date. |
| 3.5.1 – make PAN unreadable wherever it is stored | Token data, saved card numbers and webhook signing secrets are encrypted with AES-256-GCM, also in the SQLite file. Issued card numbers are stored as keyed HMAC-SHA256 fingerprints (`src/vault.js`). |
| 4.2.1 – use strong cryptography in transit | Every response includes a `Strict-Transport-Security` header. When `TLS_CERT_FILE` and `TLS_KEY_FILE` are set, the server speaks HTTPS and refuses protocol versions older than TLS 1.2. Otherwise TLS must be terminated by a proxy in front of the app. |
| 6.2.4 – prevent common software attacks | Strict input validation, a JSON body size limit (bodies whose `Content-Length` exceeds it are rejected before they are read), at most 100 request headers, header (10 s) and request (30 s) timeouts against slow clients, and a per-address limit of 300 API requests a minute (`OPEN_CARD_RATE_LIMIT`). Responses include `Content-Security-Policy`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy` and `Permissions-Policy`. |
| 7.2 – limit access to need to know | Merchants can read and change only their own data. Restricted API keys are limited to their scopes, and denied requests are audited (`auth.scope_denied`). When `OPEN_CARD_ISSUER_KEY` is set, the card administration endpoints (`POST /v1/cards`, `GET /v1/cards/:id`, `POST /v1/cards/:id/block\|unblock`) and the endpoints that open and decide disputes require the issuer key. |
| 8.3.1 / 8.6.3 – authenticate users | Merchant API keys are random 192-bit secrets. Each key is shown once and stored only as a keyed hash. Keys can be rotated and revoked. The issuer key must be at least 32 characters, is held only as a keyed hash and is compared in constant time. |
| 8.3.4 – lock out repeated failed authentication | Supplementary control only: after 10 failed authentication attempts (merchant or issuer) within 30 minutes, the client's source address is locked out for 30 minutes and receives `429 too_many_attempts`. The lockout is written to the audit trail (`auth.locked_out`). This does not lock the user ID across addresses. |
| 10.2.1 / 10.2.2 – keep audit logs | The audit trail (`Gateway#audit`) records security-relevant events (see the list below this table). Entries include the client's source address and never include full card numbers, CVCs or API keys. `npm start` writes each entry to stdout as a JSON line (`{"audit": {...}}`), so the entries can be sent to a central log store. |

The audit trail records these events:

- merchant creation
- failed API authentication and lockouts
- the first rate-limited request from an address in each one-minute window
- card issuing
- card blocking and unblocking, including the automatic block after 5 failed
  verifications (wrong CVCs and wrong expiry dates count together)
- tokenization
- every payment authorization, decline, capture, void and refund
- API key creation, rotation and revocation, and requests denied for a missing
  scope
- saved payment methods, webhook endpoints and risk rules being added or removed
- payouts, and failed database writes or background jobs

Each entry contains:

- an id
- the event type
- a UTC timestamp
- the source address of the request (behind a reverse proxy, set
  `OPEN_CARD_TRUST_PROXY=1` and configure `OPEN_CARD_TRUSTED_PROXIES` to use
  the final `X-Forwarded-For` entry if it is a valid IP from a configured proxy)
- the affected merchant, card or payment
- the outcome

## Known gaps

These gaps must be closed, either in the code or in the hosting environment,
before a production deployment could pass an assessment:

- **TLS and issuer authentication are opt-in (4.2.1, 7.2, 8.2, 8.3).** Without
  `TLS_CERT_FILE` / `TLS_KEY_FILE` the server speaks plain HTTP and must run
  behind a proxy that terminates TLS 1.2 or later. Without
  `OPEN_CARD_ISSUER_KEY` the card administration endpoints are open (sandbox
  mode). A production deployment must set both. There is a single shared
  issuer key, no MFA (8.4) and no role-based access.
- **Account-based lockout is missing (8.3.4).** Source-address throttling is
  supplementary: it affects everyone sharing an address and does not lock a
  user ID across addresses. Its state is held in memory per process, so it is
  lost on restart and not shared between instances.
- **Rate limiting is per address and in memory.** Each source address may
  make 300 API requests a minute by default. `POST /v1/merchants` and
  `POST /v1/tokens` still need no credentials, so a client that controls many
  addresses can keep creating merchants and tokens until the process runs out
  of memory. The limiter tracks at most 10,000 addresses (the oldest window is
  dropped first), its state is lost on restart and it is not shared between
  instances. A proxy or WAF in front of the gateway is still required.
- **Audit logs are kept only in memory (10.3, 10.5.1).** This also applies when
  `OPEN_CARD_DB` is set. Audit entries are
  held in an in-memory buffer limited to 10,000 entries and printed to stdout.
  The log pipeline must keep them for 12 months and protect them from tampering.
- **The database file is only partly encrypted (3.5, 8.6, 10.5).** Card numbers
  and secrets in it are encrypted, but names, emails, metadata, descriptions and
  event payloads are not. Only the file mode (`0600`) protects them. There are no
  backups, no retention policy for payments and customers, and erased records may
  remain in free database pages until they are overwritten.
- **Metadata and descriptions are free text (3.3, 3.5).** Card-like numbers are
  masked in webhook events, but the API stores and returns the text as sent.
- **Hosted checkout and 3-D Secure are simulations.** The checkout page is
  served by the gateway, which stays in scope for the card data entered there.
  The challenge authenticates nobody: whoever has the link chooses the result.
- **Key management is minimal (3.6, 3.7).** `OPEN_CARD_VAULT_KEY` is read from
  the environment. There is no HSM or KMS integration, no key rotation and no
  split knowledge or dual control.
- **Full card data reaches the server, which puts the whole deployment in
  scope.** The `card` payment source and the demo checkout page send full card
  numbers to the gateway. The deployment therefore falls under SAQ D or a full
  ROC. Script management for the payment page (6.4.3, 11.6.1) is not
  implemented.
- **The CLI and MCP server handle full card data.** `open-card tokens create`
  and the `issue_card` / `create_token` MCP tools pass full card numbers and
  CVCs through the user's terminal or AI assistant, which then fall in scope.
  They are meant for the sandbox and test cards only.

## Steps to certification for an operator

1. Close the gaps above. Run Open-Card only in a segmented cardholder data
   environment (1.x, 2.x) on hardened, patched hosts (5.x, 6.3).
2. Write and maintain the required policies, risk analyses, training and
   incident response plan (12.x).
3. Run quarterly internal vulnerability scans and external scans by an
   Approved Scanning Vendor (ASV) (11.3). Run penetration tests every year
   (11.4).
4. Confirm your service provider level with the card brands. Complete a ROC
   with a QSA, or SAQ D for Service Providers where allowed. Then submit the
   AOC to your acquirer or the card brands.
