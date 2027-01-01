# Integrations: CLI and MCP server

Open-Card ships with two zero-dependency integrations:

- **`open-card`**, a command-line client that any shell, script or CLI tool
  can run.
- **An MCP server** (`open-card mcp`, `npm run mcp` or `node src/mcp.js`) that
  speaks the [Model Context Protocol](https://modelcontextprotocol.io) over
  stdio. Any MCP-capable CLI or assistant can use it as a plugin.

Both talk to a running gateway (`npm start`) and are configured with the same
environment variables:

| Variable | Description |
| --- | --- |
| `OPEN_CARD_URL` | Gateway URL (default `http://127.0.0.1:3000`). Plain `http` is only accepted for `localhost`, `127.0.0.1` and `[::1]`; any other host must use `https`. |
| `OPEN_CARD_API_KEY` | Merchant API key for the merchant commands. A restricted key (`rk_test_…`) limits what the CLI or assistant can do. |
| `OPEN_CARD_ISSUER_KEY` | Issuer key for the card commands and for opening and resolving disputes (when the gateway has one). |

The client never follows redirects (so keys are not sent to another host) and
gives up on a request after 15 seconds.

> **Sandbox only.** `tokens create`, `cards issue` and the matching MCP tools
> handle full card numbers and CVCs. Use test cards only, never real card
> data — and never give real card data to an AI assistant.

## CLI

Run `node bin/open-card.js`, or run `npm link` once to put `open-card` on your
`PATH`.

```text
  health
  merchants create --name <name>
  cards issue --holder-name <name> [--credit-limit <n>] [--currency <code>]
              [--country <code>] [--international]
  cards get|block|unblock <card_id>
  tokens create                            card JSON is read from stdin
  payments create --amount <n> --currency <code>
                  (--token <tok_id> | --payment-method <pm_id> [--off-session])
                  [--no-capture] [--description <text>] [--metadata <key=value>]...
                  [--idempotency-key <key>]
  payments list [--status <s>] [--currency <code>] [--customer <cus_id>]
                [--subscription <sub_id>] [--metadata <key=value>]...
  payments authenticate <pay_id> --outcome succeeded|failed    3-D Secure
  payments get|void <pay_id>
  payments capture <pay_id> [--amount <n>]
  payments refund <pay_id> [--amount <n>] [--reason <text>]
  balance
  transactions list [--type <t>] [--currency <code>] [--payment <pay_id>]
  report [--from <date>] [--to <date>] [--currency <code>]     prints CSV
  payouts create --currency <code> [--amount <n>]
  payouts schedule --interval manual|daily|weekly
  payouts list
  customers create [--name <name>] [--email <email>] [--metadata <key=value>]...
  customers list | customers get <cus_id>
  payment-methods attach <cus_id> --token <tok_id>
  payment-methods list <cus_id> | payment-methods detach <pm_id>
  subscriptions create --customer <cus_id> --payment-method <pm_id>
                       --amount <n> --currency <code> --interval day|week|month|year
                       [--interval-count <n>] [--trial-days <n>]
                       [--description <text>] [--metadata <key=value>]...
  subscriptions list [--status <s>] [--customer <cus_id>]
  subscriptions get|pause|resume <sub_id>
  subscriptions update <sub_id> [--amount <n>] [--payment-method <pm_id>] [--no-prorate]
  subscriptions cancel <sub_id> [--at-period-end]
  invoices list [--status <s>] [--subscription <sub_id>] [--customer <cus_id>]
  disputes open --payment <pay_id> [--amount <n>] [--reason <r>]    (issuer)
  disputes resolve <dp_id> --outcome won|lost                       (issuer)
  disputes list [--status <s>] [--payment <pay_id>]
  disputes get|accept <dp_id> | disputes evidence <dp_id> --text <text>
  checkout create|list|get <cs_id>         create takes --amount, --currency,
  links create|list|deactivate <plink_id>  --description, --metadata,
                                           --success-url and --cancel-url
  webhooks create --url <url> [--event <type>]...
  webhooks list | webhooks delete <we_id>
  webhooks deliveries [--status <s>] [--endpoint <we_id>] [--event <evt_id>]
  webhooks retry <whd_id>
  events list [--type <type>]
  keys create [--name <name>] [--scope <scope>]...
  keys list | keys revoke <key_id>
  keys rotate <key_id> [--grace-seconds <n>]
  risk-rules create --data <json> | risk-rules list | risk-rules delete <rule_id>
  fx                                       exchange rates and their source
  mcp                                      run the MCP server on stdio
```

List commands accept `--limit <n>`, `--starting-after <id>` and
`--order asc|desc`. `keys create`, `keys rotate` and `webhooks create` print a
secret once.

Commands that send a body also accept `--data <json>` (or `--data -` to read
JSON from stdin); flags override fields in `--data`. Card details for
`tokens create` are only read from stdin, so they do not end up in your shell
history or in process listings.

Output is JSON on stdout, except for `report`, which prints CSV. Errors are JSON on stderr. Exit codes: `0` success,
`1` API error or declined payment, `2` usage error.

```bash
export OPEN_CARD_API_KEY=$(open-card merchants create --name "My Shop" \
  | node -pe 'JSON.parse(fs.readFileSync(0)).apiKey')
TOKEN=$(printf '%s' '{"number":"4242424242424242","expMonth":12,"expYear":2030,"cvc":"123"}' \
  | open-card tokens create | node -pe 'JSON.parse(fs.readFileSync(0)).id')
open-card payments create --amount 2500 --currency USD --token "$TOKEN" --idempotency-key order-42
```

## MCP server

Tools:

| Tool | Needs | Description |
| --- | --- | --- |
| `health` | – | Check that the gateway is reachable. |
| `create_merchant` | – | Create a merchant. Its API key is kept by the MCP session (and used by the merchant tools) but is **not** returned to the assistant. |
| `issue_card`, `get_card`, `block_card`, `unblock_card` | issuer key | Card administration. |
| `create_token` | – | Tokenize a card. |
| `create_payment` | API key | Charge a token (`tok_…`) or a saved payment method (`pm_…`). Raw card numbers are not accepted. |
| `list_payments`, `get_payment`, `capture_payment`, `void_payment`, `refund_payment`, `get_balance` | API key | Manage payments. |
| `authenticate_payment` | API key | Complete or fail the simulated 3-D Secure challenge. |
| `create_customer`, `list_customers`, `attach_payment_method`, `list_payment_methods`, `detach_payment_method` | API key | Customers and saved cards. |
| `create_subscription`, `list_subscriptions`, `get_subscription`, `update_subscription`, `pause_subscription`, `resume_subscription`, `cancel_subscription`, `list_invoices` | API key | Subscriptions and their invoices. |
| `open_dispute`, `resolve_dispute` | issuer key | Open or decide a dispute for the cardholder. |
| `list_disputes`, `get_dispute`, `submit_dispute_evidence`, `accept_dispute` | API key | Respond to disputes. |
| `list_balance_transactions`, `create_payout`, `get_fx_rates`, `create_checkout_session`, `list_webhook_deliveries` | API key, except `get_fx_rates` | Hosted checkout, ledger, payouts, delivery log and exchange rates. |

There are no tools for creating API keys or webhook endpoints, because those
return secrets; use the CLI. Keys are read only from the environment: tools never accept keys as
arguments, and tool arguments are checked against each tool's input schema
before they are sent to the gateway.

Replace `/path/to/Open-Card` below with the absolute path of your checkout.
Put keys only in user-level configuration files, never in files you commit.

### Claude Code

```bash
claude mcp add open-card \
  -e OPEN_CARD_URL=http://127.0.0.1:3000 -e OPEN_CARD_API_KEY=sk_test_… \
  -- node /path/to/Open-Card/src/mcp.js
```

### GitHub Copilot CLI

Run `/mcp add` in the CLI, or add the server to `~/.copilot/mcp-config.json`:

```json
{
  "mcpServers": {
    "open-card": {
      "type": "local",
      "command": "node",
      "args": ["/path/to/Open-Card/src/mcp.js"],
      "env": { "OPEN_CARD_URL": "http://127.0.0.1:3000", "OPEN_CARD_API_KEY": "sk_test_…" },
      "tools": ["*"]
    }
  }
}
```

### Gemini CLI

`~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "open-card": {
      "command": "node",
      "args": ["/path/to/Open-Card/src/mcp.js"],
      "env": { "OPEN_CARD_URL": "http://127.0.0.1:3000", "OPEN_CARD_API_KEY": "sk_test_…" }
    }
  }
}
```

### Codex CLI

`~/.codex/config.toml`:

```toml
[mcp_servers.open-card]
command = "node"
args = ["/path/to/Open-Card/src/mcp.js"]
env = { OPEN_CARD_URL = "http://127.0.0.1:3000", OPEN_CARD_API_KEY = "sk_test_…" }
```

### Other clients

Any client that can launch a stdio MCP server works: run
`node /path/to/Open-Card/src/mcp.js` with the environment variables above. The
server writes only newline-delimited JSON-RPC messages to stdout and supports
MCP protocol versions `2025-06-18`, `2025-03-26` and `2024-11-05`.
