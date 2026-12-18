#!/usr/bin/env node
'use strict';

// `open-card` command-line client. Works from any shell or CLI tool that can
// run a command; `open-card mcp` starts the MCP server for MCP-capable CLIs.

const fs = require('fs');
const { parseArgs } = require('util');
const { clientFromEnv, OpenCardApiError } = require('../src/client');

const USAGE = `Usage: open-card <command> [options]

Commands:
  health
  merchants create --name <name>
  cards issue --holder-name <name> [--credit-limit <n>] [--currency <code>]
  cards get|block|unblock <card_id>
  tokens create                            card JSON is read from stdin
  payments create --amount <n> --currency <code> --token <tok_id>
                  [--no-capture] [--description <text>] [--idempotency-key <key>]
  payments list
  payments get|void <pay_id>
  payments capture <pay_id> [--amount <n>]
  payments refund <pay_id> [--amount <n>] [--reason <text>]
  balance
  mcp                                      run the MCP server on stdio

Commands that send a request body also accept --data <json> (or --data - to
read JSON from stdin); flags override fields in --data.

Environment:
  OPEN_CARD_URL          gateway URL (default http://127.0.0.1:3000; https is
                         required for hosts other than localhost)
  OPEN_CARD_API_KEY      merchant API key
  OPEN_CARD_ISSUER_KEY   issuer key for the card commands

Output is JSON. Exit codes: 0 success, 1 API error or declined payment,
2 usage error.`;

class UsageError extends Error {}

const int = (value, flag) => {
  if (value === undefined) return undefined;
  if (!/^\d{1,15}$/.test(value)) throw new UsageError(`${flag} must be a whole number.`);
  return Number(value);
};

function readData(value, stdin) {
  if (value === undefined) return {};
  const text = value === '-' ? stdin() : value;
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new UsageError('The request body (--data or stdin) must be a JSON object.');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new UsageError('The request body (--data or stdin) must be a JSON object.');
  }
  return data;
}

const clean = (body) => Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined));
const DATA = { data: { type: 'string' } };

// command -> [options, number of ids, handler(client, values, ids, body)]
const COMMANDS = {
  health: [{}, 0, (client) => client.health()],
  'merchants create': [{ ...DATA, name: { type: 'string' } }, 0,
    (client, v, ids, body) => client.createMerchant(clean({ ...body, name: v.name }))],
  'cards issue': [
    { ...DATA, 'holder-name': { type: 'string' }, 'credit-limit': { type: 'string' }, currency: { type: 'string' } }, 0,
    (client, v, ids, body) => client.issueCard(clean({
      ...body, holderName: v['holder-name'], creditLimit: int(v['credit-limit'], '--credit-limit'), currency: v.currency,
    })),
  ],
  'cards get': [{}, 1, (client, v, [cardId]) => client.getCard(cardId)],
  'cards block': [{}, 1, (client, v, [cardId]) => client.blockCard(cardId)],
  'cards unblock': [{}, 1, (client, v, [cardId]) => client.unblockCard(cardId)],
  // Card details are only read from stdin so they do not end up in shell
  // history or process listings.
  'tokens create': [{}, 0, (client, v, ids, body) => client.createToken(body), true],
  'payments create': [
    {
      ...DATA,
      amount: { type: 'string' },
      currency: { type: 'string' },
      token: { type: 'string' },
      'no-capture': { type: 'boolean' },
      description: { type: 'string' },
      'idempotency-key': { type: 'string' },
    },
    0,
    (client, v, ids, body) => client.createPayment(clean({
      ...body,
      amount: int(v.amount, '--amount'),
      currency: v.currency,
      token: v.token,
      capture: v['no-capture'] ? false : undefined,
      description: v.description,
    }), { idempotencyKey: v['idempotency-key'] }),
  ],
  'payments list': [{}, 0, (client) => client.listPayments()],
  'payments get': [{}, 1, (client, v, [paymentId]) => client.getPayment(paymentId)],
  'payments void': [{}, 1, (client, v, [paymentId]) => client.voidPayment(paymentId)],
  'payments capture': [{ ...DATA, amount: { type: 'string' } }, 1,
    (client, v, [paymentId], body) => client.capturePayment(paymentId, clean({ ...body, amount: int(v.amount, '--amount') }))],
  'payments refund': [{ ...DATA, amount: { type: 'string' }, reason: { type: 'string' } }, 1,
    (client, v, [paymentId], body) => client.refundPayment(paymentId, clean({
      ...body, amount: int(v.amount, '--amount'), reason: v.reason,
    }))],
  balance: [{}, 0, (client) => client.getBalance()],
};

// Runs the CLI and resolves to the process exit code.
async function main(argv, {
  env = process.env, stdout = process.stdout, stderr = process.stderr, stdin = () => fs.readFileSync(0, 'utf8'),
} = {}) {
  try {
    if (argv.length === 0 || ['--help', '-h', 'help'].includes(argv[0])) {
      (argv.length === 0 ? stderr : stdout).write(`${USAGE}\n`);
      return argv.length === 0 ? 2 : 0;
    }
    if (argv[0] === 'mcp') {
      if (argv.length > 1) throw new UsageError('mcp takes no arguments.');
      await require('../src/mcp').runStdio({ client: clientFromEnv(env) });
      return 0;
    }
    const key = COMMANDS[argv[0]] ? argv[0] : `${argv[0]} ${argv[1]}`;
    const command = COMMANDS[key];
    if (!command) throw new UsageError(`Unknown command: ${argv.slice(0, 2).join(' ')}`);
    const [options, idCount, run, bodyFromStdin] = command;
    let parsed;
    try {
      parsed = parseArgs({ args: argv.slice(key.split(' ').length), options, allowPositionals: true, strict: true });
    } catch (err) {
      throw new UsageError(err.message);
    }
    const { values, positionals } = parsed;
    if (positionals.length !== idCount) {
      throw new UsageError(`${key} expects ${idCount ? 'an id' : 'no positional arguments'}.`);
    }
    const body = readData(bodyFromStdin ? '-' : values.data, stdin);
    const client = clientFromEnv(env);
    const result = await run(client, values, positionals, body);
    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result && result.object === 'payment' && result.status === 'declined' ? 1 : 0;
  } catch (err) {
    if (err instanceof UsageError) {
      stderr.write(`${err.message}\nRun "open-card --help" for usage.\n`);
      return 2;
    }
    if (err instanceof OpenCardApiError) {
      stderr.write(`${JSON.stringify({ error: { code: err.code, status: err.status, message: err.message } })}\n`);
      return 1;
    }
    stderr.write(`${err.message}\n`);
    return 1;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

module.exports = { main };
