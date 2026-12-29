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

List commands accept --limit <n>, --starting-after <id> and --order asc|desc.
Commands that send a request body also accept --data <json> (or --data - to
read JSON from stdin); flags override fields in --data.

Environment:
  OPEN_CARD_URL          gateway URL (default http://127.0.0.1:3000; https is
                         required for hosts other than localhost)
  OPEN_CARD_API_KEY      merchant API key
  OPEN_CARD_ISSUER_KEY   issuer key for the card commands

Output is JSON, except for the CSV report. Exit codes: 0 success, 1 API error or declined payment,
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
const text = { type: 'string' };
const flag = { type: 'boolean' };
const texts = { type: 'string', multiple: true };

// Turns repeated key=value flags into an object.
function pairs(values) {
  if (values === undefined) return undefined;
  return Object.fromEntries(values.map((value) => {
    const at = value.indexOf('=');
    if (at < 1) throw new UsageError('--metadata must be <key=value>.');
    return [value.slice(0, at), value.slice(at + 1)];
  }));
}

// A list command with paging flags and the given filter flags.
const listCommand = (method, filters = [], idCount = 0) => [
  {
    limit: text, 'starting-after': text, order: text,
    ...Object.fromEntries(filters.map((name) => [name, name === 'metadata' ? texts : text])),
  },
  idCount,
  (client, v, ids) => client[method](...ids, clean({
    ...Object.fromEntries(filters.map((name) => [name, name === 'metadata' ? pairs(v.metadata) : v[name]])),
    limit: int(v.limit, '--limit'), startingAfter: v['starting-after'], order: v.order,
  })),
];

const idCommand = (method) => [{}, 1, (client, v, [id]) => client[method](id)];

const offerCommand = (method) => [
  { ...DATA, amount: text, currency: text, description: text, metadata: texts, 'success-url': text, 'cancel-url': text }, 0,
  (client, v, ids, body) => client[method]({
    ...body,
    ...clean({
      amount: int(v.amount, '--amount'), currency: v.currency, description: v.description, metadata: pairs(v.metadata),
      successUrl: v['success-url'], cancelUrl: v['cancel-url'],
    }),
  }),
];

// command -> [options, number of ids, handler(client, values, ids, body)]
const COMMANDS = {
  health: [{}, 0, (client) => client.health()],
  'merchants create': [{ ...DATA, name: { type: 'string' } }, 0,
    (client, v, ids, body) => client.createMerchant({ ...body, ...clean({ name: v.name }) })],
  'cards issue': [
    { ...DATA, 'holder-name': { type: 'string' }, 'credit-limit': { type: 'string' }, currency: { type: 'string' },
      country: text, international: flag }, 0,
    (client, v, ids, body) => client.issueCard({
      ...body,
      ...clean({
        holderName: v['holder-name'], creditLimit: int(v['credit-limit'], '--credit-limit'), currency: v.currency,
        country: v.country, internationalPayments: v.international,
      }),
    }),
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
      'payment-method': text,
      'off-session': flag,
      metadata: texts,
      'no-capture': { type: 'boolean' },
      description: { type: 'string' },
      'idempotency-key': { type: 'string' },
    },
    0,
    (client, v, ids, body) => client.createPayment({
      ...body,
      ...clean({
        amount: int(v.amount, '--amount'),
        currency: v.currency,
        token: v.token,
        paymentMethod: v['payment-method'],
        offSession: v['off-session'],
        metadata: pairs(v.metadata),
        capture: v['no-capture'] ? false : undefined,
        description: v.description,
      }),
    }, { idempotencyKey: v['idempotency-key'] }),
  ],
  'payments list': listCommand('listPayments', ['status', 'currency', 'customer', 'subscription', 'metadata']),
  'payments authenticate': [{ outcome: text }, 1,
    (client, v, [paymentId]) => client.authenticatePayment(paymentId, clean({ outcome: v.outcome }))],
  'payments get': [{}, 1, (client, v, [paymentId]) => client.getPayment(paymentId)],
  'payments void': [{}, 1, (client, v, [paymentId]) => client.voidPayment(paymentId)],
  'payments capture': [{ ...DATA, amount: { type: 'string' } }, 1,
    (client, v, [paymentId], body) => client.capturePayment(paymentId, { ...body, ...clean({ amount: int(v.amount, '--amount') }) })],
  'payments refund': [{ ...DATA, amount: { type: 'string' }, reason: { type: 'string' } }, 1,
    (client, v, [paymentId], body) => client.refundPayment(paymentId, {
      ...body, ...clean({ amount: int(v.amount, '--amount'), reason: v.reason }),
    })],
  balance: [{}, 0, (client) => client.getBalance()],
  'transactions list': listCommand('listTransactions', ['type', 'currency', 'payment']),
  report: [{ from: text, to: text, currency: text }, 0,
    (client, v) => client.reconciliationReport({ from: v.from, to: v.to, currency: v.currency })],
  'payouts create': [{ ...DATA, currency: text, amount: text }, 0,
    (client, v, ids, body) => client.createPayout({ ...body, ...clean({ currency: v.currency, amount: int(v.amount, '--amount') }) })],
  'payouts list': listCommand('listPayouts', ['currency']),
  'payouts schedule': [{ interval: text }, 0, (client, v) => client.setPayoutSchedule(clean({ interval: v.interval }))],
  fx: [{}, 0, (client) => client.getFxRates()],

  'customers create': [{ ...DATA, name: text, email: text, metadata: texts }, 0,
    (client, v, ids, body) => client.createCustomer({
      ...body, ...clean({ name: v.name, email: v.email, metadata: pairs(v.metadata) }),
    })],
  'customers list': listCommand('listCustomers', ['email', 'metadata']),
  'customers get': idCommand('getCustomer'),
  'payment-methods attach': [{ token: text }, 1,
    (client, v, [customerId]) => client.attachPaymentMethod(customerId, clean({ token: v.token }))],
  'payment-methods list': listCommand('listPaymentMethods', [], 1),
  'payment-methods detach': idCommand('detachPaymentMethod'),

  'subscriptions create': [
    {
      ...DATA, customer: text, 'payment-method': text, amount: text, currency: text, interval: text, 'interval-count': text,
      'trial-days': text, description: text, metadata: texts,
    },
    0,
    (client, v, ids, body) => client.createSubscription({
      ...body,
      ...clean({
        customer: v.customer,
        paymentMethod: v['payment-method'],
        amount: int(v.amount, '--amount'),
        currency: v.currency,
        interval: v.interval,
        intervalCount: int(v['interval-count'], '--interval-count'),
        trialDays: int(v['trial-days'], '--trial-days'),
        description: v.description,
        metadata: pairs(v.metadata),
      }),
    }),
  ],
  'subscriptions list': listCommand('listSubscriptions', ['status', 'customer', 'metadata']),
  'subscriptions get': idCommand('getSubscription'),
  'subscriptions update': [{ ...DATA, amount: text, 'payment-method': text, 'no-prorate': flag }, 1,
    (client, v, [subscriptionId], body) => client.updateSubscription(subscriptionId, {
      ...body,
      ...clean({
        amount: int(v.amount, '--amount'), paymentMethod: v['payment-method'], prorate: v['no-prorate'] ? false : undefined,
      }),
    })],
  'subscriptions pause': idCommand('pauseSubscription'),
  'subscriptions resume': idCommand('resumeSubscription'),
  'subscriptions cancel': [{ 'at-period-end': flag }, 1,
    (client, v, [subscriptionId]) => client.cancelSubscription(subscriptionId, clean({ atPeriodEnd: v['at-period-end'] }))],
  'invoices list': listCommand('listInvoices', ['status', 'subscription', 'customer']),

  'disputes open': [{ payment: text, amount: text, reason: text }, 0,
    (client, v) => client.createDispute(clean({ paymentId: v.payment, amount: int(v.amount, '--amount'), reason: v.reason }))],
  'disputes resolve': [{ outcome: text }, 1,
    (client, v, [disputeId]) => client.resolveDispute(disputeId, clean({ outcome: v.outcome }))],
  'disputes list': listCommand('listDisputes', ['status', 'payment']),
  'disputes get': idCommand('getDispute'),
  'disputes accept': idCommand('acceptDispute'),
  'disputes evidence': [{ ...DATA, text }, 1,
    (client, v, [disputeId], body) => client.submitEvidence(disputeId, { ...body, ...clean({ text: v.text }) })],

  'checkout create': offerCommand('createCheckoutSession'),
  'checkout list': listCommand('listCheckoutSessions', ['status', 'metadata']),
  'checkout get': idCommand('getCheckoutSession'),
  'links create': offerCommand('createPaymentLink'),
  'links list': listCommand('listPaymentLinks', ['metadata']),
  'links deactivate': idCommand('deactivatePaymentLink'),

  'webhooks create': [{ ...DATA, url: text, event: texts, description: text }, 0,
    (client, v, ids, body) => client.createWebhookEndpoint({
      ...body, ...clean({ url: v.url, events: v.event, description: v.description }),
    })],
  'webhooks list': listCommand('listWebhookEndpoints'),
  'webhooks delete': idCommand('deleteWebhookEndpoint'),
  'webhooks deliveries': listCommand('listWebhookDeliveries', ['status', 'endpoint', 'event']),
  'webhooks retry': idCommand('retryWebhookDelivery'),
  'events list': listCommand('listEvents', ['type']),

  'keys create': [{ ...DATA, name: text, scope: texts }, 0,
    (client, v, ids, body) => client.createApiKey({ ...body, ...clean({ name: v.name, scopes: v.scope }) })],
  'keys list': listCommand('listApiKeys'),
  'keys rotate': [{ 'grace-seconds': text }, 1,
    (client, v, [keyId]) => client.rotateApiKey(keyId, clean({ gracePeriodSeconds: int(v['grace-seconds'], '--grace-seconds') }))],
  'keys revoke': idCommand('revokeApiKey'),

  'risk-rules create': [DATA, 0, (client, v, ids, body) => client.createRiskRule(body)],
  'risk-rules list': listCommand('listRiskRules'),
  'risk-rules delete': idCommand('deleteRiskRule'),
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
    stdout.write(typeof result === 'string' ? result : `${JSON.stringify(result, null, 2)}\n`);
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
