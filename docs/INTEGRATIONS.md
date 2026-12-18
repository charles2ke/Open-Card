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
| `OPEN_CARD_API_KEY` | Merchant API key for the payment and balance commands. |
| `OPEN_CARD_ISSUER_KEY` | Issuer key for the card commands (when the gateway has one). |

The client never follows redirects (so keys are not sent to another host) and
gives up on a request after 15 seconds.

> **Sandbox only.** `tokens create`, `cards issue` and the matching MCP tools
> handle full card numbers and CVCs. Use test cards only, never real card
> data — and never give real card data to an AI assistant.

## CLI

Run `node bin/open-card.js`, or run `npm link` once to put `open-card` on your
`PATH`.

```text
open-card health
open-card merchants create --name <name>
open-card cards issue --holder-name <name> [--credit-limit <n>] [--currency <code>]
open-card cards get|block|unblock <card_id>
open-card tokens create                    # card JSON is read from stdin
open-card payments create --amount <n> --currency <code> --token <tok_id>
                          [--no-capture] [--description <text>] [--idempotency-key <key>]
open-card payments list
open-card payments get|void <pay_id>
open-card payments capture <pay_id> [--amount <n>]
open-card payments refund <pay_id> [--amount <n>] [--reason <text>]
open-card balance
open-card mcp
```

Commands that send a body also accept `--data <json>` (or `--data -` to read
JSON from stdin); flags override fields in `--data`. Card details for
`tokens create` are only read from stdin, so they do not end up in your shell
history or in process listings.

Output is JSON on stdout. Errors are JSON on stderr. Exit codes: `0` success,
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
| `create_payment` | API key | Charge a token (`tok_…`). Raw card numbers are not accepted. |
| `list_payments`, `get_payment`, `capture_payment`, `void_payment`, `refund_payment`, `get_balance` | API key | Manage payments. |

Keys are read only from the environment: tools never accept keys as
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
