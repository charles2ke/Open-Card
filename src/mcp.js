'use strict';

// Model Context Protocol (MCP) server for Open-Card. It speaks JSON-RPC 2.0
// over stdio (one message per line) and exposes the gateway API as tools, so
// any MCP-capable CLI or assistant can use Open-Card. Keys are read from the
// environment and are never accepted as tool arguments or returned in tool
// results.

const readline = require('readline');
const { clientFromEnv, OpenCardApiError } = require('./client');
const { version } = require('../package.json');

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_MESSAGE_BYTES = 1024 * 1024;

const id = (description) => ({ type: 'string', description, pattern: '^\\w{1,100}$' });
const amount = (description) => ({ type: 'integer', minimum: 1, description });
const object = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

const text = (description, maxLength = 255) => ({ type: 'string', maxLength, ...(description ? { description } : {}) });
const choice = (...values) => ({ type: 'string', enum: values });
const metadata = { type: 'object', description: 'String values by key, such as { "orderId": "42" }.' };
const paging = {
  limit: { type: 'integer', minimum: 1, maximum: 100 },
  startingAfter: id('Return items after this id.'),
  order: choice('asc', 'desc'),
};
const subscriptionId = id('Subscription id (sub_…).');
const disputeId = id('Dispute id (dp_…).');
const customerId = id('Customer id (cus_…).');
const paymentMethodId = id('Saved payment method id (pm_…).');

class InvalidArguments extends Error {}

// [name, description, inputSchema, annotations, run(client, args, session)]
const TOOLS = [
  ['health', 'Check that the Open-Card gateway is reachable.', object(), { readOnlyHint: true },
    (client) => client.health()],
  [
    'create_merchant',
    'Create a sandbox merchant. Its API key is kept by this MCP session and used for the payment tools; it is not returned.',
    object({ name: { type: 'string', maxLength: 100 } }, ['name']),
    {},
    async (client, { name }, session) => {
      const { merchant, apiKey } = await client.createMerchant({ name });
      session.client.apiKey = apiKey;
      return { merchant, note: 'The API key is stored for this MCP session and is not shown.' };
    },
  ],
  [
    'issue_card',
    'Issue an Open-Card card (issuer). The full card number and CVC are returned once. Sandbox only: never use real card data.',
    object({
      holderName: { type: 'string', maxLength: 100 },
      creditLimit: amount('Credit limit in minor units (default 100000).'),
      currency: { type: 'string', description: 'USD, EUR, GBP, KES, NGN or ZAR (default USD).' },
      country: { type: 'string', pattern: '^[A-Z]{2}$', description: 'Two-letter country code.' },
      internationalPayments: { type: 'boolean', description: 'Accept other currencies with conversion (default false).' },
    }, ['holderName']),
    {},
    (client, args) => client.issueCard(args),
  ],
  ['get_card', 'Get an Open-Card card status, balance and available credit (issuer).',
    object({ cardId: id('Card id (card_…).') }, ['cardId']), { readOnlyHint: true },
    (client, { cardId }) => client.getCard(cardId)],
  ['block_card', 'Block an Open-Card card (issuer).', object({ cardId: id('Card id (card_…).') }, ['cardId']),
    { idempotentHint: true }, (client, { cardId }) => client.blockCard(cardId)],
  ['unblock_card', 'Unblock an Open-Card card and reset its failed verification counter (issuer).',
    object({ cardId: id('Card id (card_…).') }, ['cardId']), { idempotentHint: true },
    (client, { cardId }) => client.unblockCard(cardId)],
  [
    'create_token',
    'Tokenize a card for a single payment within 15 minutes. Sandbox only: never pass real card data to an assistant.',
    object({
      number: { type: 'string', maxLength: 32 },
      expMonth: { type: 'integer', minimum: 1, maximum: 12 },
      expYear: { type: 'integer' },
      cvc: { type: 'string', maxLength: 4 },
    }, ['number', 'expMonth', 'expYear', 'cvc']),
    {},
    (client, args) => client.createToken(args),
  ],
  [
    'create_payment',
    'Charge a card token or a saved payment method (merchant). Returns the payment; declined payments have status "declined" and payments that need 3-D Secure have status "requires_action" (see authenticate_payment).',
    object({
      amount: amount('Amount in minor units (e.g. 2500 = 25.00).'),
      currency: { type: 'string' },
      token: id('Token id (tok_…) from create_token.'),
      paymentMethod: paymentMethodId,
      offSession: { type: 'boolean', description: 'The customer is not present (saved payment methods only).' },
      metadata,
      capture: { type: 'boolean', description: 'Capture immediately (default true).' },
      description: { type: 'string', maxLength: 255 },
      idempotencyKey: { type: 'string', minLength: 1, maxLength: 255 },
    }, ['amount', 'currency']),
    {},
    (client, { idempotencyKey, ...params }) => {
      if (Boolean(params.token) === Boolean(params.paymentMethod)) {
        throw new InvalidArguments('Provide either token or paymentMethod.');
      }
      return client.createPayment(params, { idempotencyKey });
    },
  ],
  [
    'list_payments',
    "List the merchant's payments, optionally filtered.",
    object({ ...paging, status: text(), currency: text(), customer: customerId, subscription: subscriptionId, metadata }),
    { readOnlyHint: true },
    (client, args) => client.listPayments(args),
  ],
  [
    'authenticate_payment',
    'Complete the simulated 3-D Secure challenge of a payment with status "requires_action" (merchant).',
    object({ paymentId: id('Payment id (pay_…).'), outcome: choice('succeeded', 'failed') }, ['paymentId', 'outcome']),
    {},
    (client, { paymentId, ...params }) => client.authenticatePayment(paymentId, params),
  ],
  ['get_payment', 'Retrieve a payment (merchant).', object({ paymentId: id('Payment id (pay_…).') }, ['paymentId']),
    { readOnlyHint: true }, (client, { paymentId }) => client.getPayment(paymentId)],
  [
    'capture_payment',
    'Capture an authorized payment, optionally for a smaller amount (merchant).',
    object({ paymentId: id('Payment id (pay_…).'), amount: amount('Amount to capture in minor units.') }, ['paymentId']),
    {},
    (client, { paymentId, ...params }) => client.capturePayment(paymentId, params),
  ],
  ['void_payment', 'Cancel an authorized payment and release the hold (merchant).',
    object({ paymentId: id('Payment id (pay_…).') }, ['paymentId']), { destructiveHint: true },
    (client, { paymentId }) => client.voidPayment(paymentId)],
  [
    'refund_payment',
    'Refund all or part of a captured payment (merchant).',
    object({
      paymentId: id('Payment id (pay_…).'),
      amount: amount('Amount to refund in minor units (default: the remaining amount).'),
      reason: { type: 'string', maxLength: 255 },
    }, ['paymentId']),
    { destructiveHint: true },
    (client, { paymentId, ...params }) => client.refundPayment(paymentId, params),
  ],
  ['get_balance', 'Captured, refunded and net totals, and pending, available and disputed funds, per currency (merchant).',
    object(), { readOnlyHint: true }, (client) => client.getBalance()],
  ['list_balance_transactions', 'List ledger entries: charges, fees, refunds, disputes and payouts (merchant).',
    object({ ...paging, type: text(), currency: text(), payment: id('Payment id (pay_…).') }), { readOnlyHint: true },
    (client, args) => client.listTransactions(args)],
  ['create_payout', 'Pay out available funds in one currency (merchant).',
    object({ currency: text(), amount: amount('Amount in minor units (default: everything available).') }, ['currency']), {},
    (client, args) => client.createPayout(args)],
  ['get_fx_rates', 'Exchange rates between the supported currencies, with their source.', object(), { readOnlyHint: true },
    (client) => client.getFxRates()],
  ['create_customer', 'Create a customer (merchant).',
    object({ name: text(undefined, 100), email: text(), metadata }), {},
    (client, args) => client.createCustomer(args)],
  ['list_customers', 'List customers (merchant).', object({ ...paging, email: text(), metadata }), { readOnlyHint: true },
    (client, args) => client.listCustomers(args)],
  ['attach_payment_method', 'Save the card behind a token for later payments by a customer (merchant).',
    object({ customerId, token: id('Token id (tok_…) from create_token.') }, ['customerId', 'token']), {},
    (client, { customerId: customer, ...params }) => client.attachPaymentMethod(customer, params)],
  ['list_payment_methods', 'List the saved payment methods of a customer (merchant).',
    object({ customerId, ...paging }, ['customerId']), { readOnlyHint: true },
    (client, { customerId: customer, ...query }) => client.listPaymentMethods(customer, query)],
  ['detach_payment_method', 'Remove a saved payment method (merchant).', object({ paymentMethodId }, ['paymentMethodId']),
    { destructiveHint: true }, (client, args) => client.detachPaymentMethod(args.paymentMethodId)],
  [
    'create_subscription',
    'Start recurring billing with a saved payment method (merchant). The first period is charged now or when the trial ends.',
    object({
      customer: customerId,
      paymentMethod: paymentMethodId,
      amount: amount('Price per period in minor units.'),
      currency: text(),
      interval: choice('day', 'week', 'month', 'year'),
      intervalCount: { type: 'integer', minimum: 1, maximum: 365 },
      trialDays: { type: 'integer', minimum: 0, maximum: 730 },
      description: text(),
      metadata,
    }, ['customer', 'paymentMethod', 'amount', 'currency', 'interval']),
    {},
    (client, args) => client.createSubscription(args),
  ],
  ['list_subscriptions', 'List subscriptions (merchant).',
    object({ ...paging, status: text(), customer: customerId, metadata }), { readOnlyHint: true },
    (client, args) => client.listSubscriptions(args)],
  ['get_subscription', 'Retrieve a subscription (merchant).', object({ subscriptionId }, ['subscriptionId']),
    { readOnlyHint: true }, (client, args) => client.getSubscription(args.subscriptionId)],
  [
    'update_subscription',
    'Change the price (prorated by default) or payment method of a subscription (merchant).',
    object({
      subscriptionId, amount: amount('New price per period in minor units.'), paymentMethod: paymentMethodId, prorate: { type: 'boolean' },
    }, ['subscriptionId']),
    {},
    (client, { subscriptionId: subscription, ...params }) => client.updateSubscription(subscription, params),
  ],
  ['pause_subscription', 'Pause billing of a subscription (merchant).', object({ subscriptionId }, ['subscriptionId']), {},
    (client, args) => client.pauseSubscription(args.subscriptionId)],
  ['resume_subscription', 'Resume billing of a paused subscription (merchant).', object({ subscriptionId }, ['subscriptionId']), {},
    (client, args) => client.resumeSubscription(args.subscriptionId)],
  ['cancel_subscription', 'Cancel a subscription now or at the end of the period (merchant).',
    object({ subscriptionId, atPeriodEnd: { type: 'boolean' } }, ['subscriptionId']), { destructiveHint: true },
    (client, { subscriptionId: subscription, ...params }) => client.cancelSubscription(subscription, params)],
  ['list_invoices', 'List subscription invoices with their payment attempts (merchant).',
    object({ ...paging, status: text(), subscription: subscriptionId, customer: customerId }), { readOnlyHint: true },
    (client, args) => client.listInvoices(args)],
  [
    'open_dispute',
    'Dispute a captured payment for the cardholder (issuer).',
    object({
      paymentId: id('Payment id (pay_…).'),
      amount: amount('Disputed amount in minor units (default: everything not refunded).'),
      reason: choice('fraudulent', 'product_not_received', 'product_unacceptable', 'duplicate', 'credit_not_processed', 'general'),
    }, ['paymentId']),
    {},
    (client, args) => client.createDispute(args),
  ],
  ['resolve_dispute', 'Decide a dispute: "won" returns the money to the merchant (issuer).',
    object({ disputeId, outcome: choice('won', 'lost') }, ['disputeId', 'outcome']), {},
    (client, { disputeId: dispute, ...params }) => client.resolveDispute(dispute, params)],
  ['list_disputes', 'List disputes (merchant).', object({ ...paging, status: text(), payment: id('Payment id (pay_…).') }),
    { readOnlyHint: true }, (client, args) => client.listDisputes(args)],
  ['get_dispute', 'Retrieve a dispute (merchant).', object({ disputeId }, ['disputeId']), { readOnlyHint: true },
    (client, args) => client.getDispute(args.disputeId)],
  ['submit_dispute_evidence', 'Submit evidence against a dispute, once (merchant).',
    object({ disputeId, text: text('The evidence.', 10000) }, ['disputeId', 'text']), {},
    (client, { disputeId: dispute, ...params }) => client.submitEvidence(dispute, params)],
  ['accept_dispute', 'Accept a dispute as lost (merchant).', object({ disputeId }, ['disputeId']), { destructiveHint: true },
    (client, args) => client.acceptDispute(args.disputeId)],
  [
    'create_checkout_session',
    'Create a hosted checkout page for one payment and return its URL (merchant).',
    object({
      amount: amount('Amount in minor units.'), currency: text(), description: text(), metadata,
      successUrl: text(undefined, 2048), cancelUrl: text(undefined, 2048),
    }, ['amount', 'currency']),
    {},
    (client, args) => client.createCheckoutSession(args),
  ],
  ['list_webhook_deliveries', 'Inspect webhook deliveries, their attempts and the responses (merchant).',
    object({ ...paging, status: text(), endpoint: id('Webhook endpoint id (we_…).'), event: id('Event id (evt_…).') }),
    { readOnlyHint: true }, (client, args) => client.listWebhookDeliveries(args)],
];

const TOOL_INDEX = new Map(TOOLS.map((tool) => [tool[0], tool]));

// Checks tool arguments against the (flat) input schema so that only known,
// correctly typed values are forwarded to the gateway.
function validateArguments(schema, args) {
  if (args === undefined) args = {};
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'arguments must be an object.';
  for (const name of schema.required) {
    if (args[name] === undefined) return `${name} is required.`;
  }
  for (const [name, value] of Object.entries(args)) {
    const spec = schema.properties[name];
    if (!spec) return `Unknown argument: ${name}.`;
    if (spec.type === 'integer' ? !Number.isInteger(value)
      : typeof value !== spec.type || value === null || Array.isArray(value)) {
      return `${name} must be of type ${spec.type}.`;
    }
    if (spec.enum && !spec.enum.includes(value)) return `${name} must be one of ${spec.enum.join(', ')}.`;
    if (spec.pattern && !new RegExp(spec.pattern).test(value)) return `${name} is not valid.`;
    if (spec.maxLength !== undefined && value.length > spec.maxLength) return `${name} is too long.`;
    if (spec.minLength !== undefined && value.length < spec.minLength) return `${name} is too short.`;
    if (spec.minimum !== undefined && value < spec.minimum) return `${name} must be at least ${spec.minimum}.`;
    if (spec.maximum !== undefined && value > spec.maximum) return `${name} must be at most ${spec.maximum}.`;
  }
  return null;
}

function toolResult(value, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], isError };
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } };
}

function createMcpServer({ client = clientFromEnv() } = {}) {
  const session = { client };

  async function callTool(params) {
    const tool = params && typeof params.name === 'string' ? TOOL_INDEX.get(params.name) : undefined;
    if (!tool) return null;
    const [, , schema, , run] = tool;
    const problem = validateArguments(schema, params.arguments);
    if (problem) return toolResult({ error: { code: 'invalid_arguments', message: problem } }, true);
    try {
      return toolResult(await run(session.client, { ...params.arguments }, session));
    } catch (err) {
      if (err instanceof InvalidArguments) {
        return toolResult({ error: { code: 'invalid_arguments', message: err.message } }, true);
      }
      if (err instanceof OpenCardApiError) {
        return toolResult({ error: { code: err.code, status: err.status, message: err.message } }, true);
      }
      return toolResult({ error: { code: 'internal_error', message: 'The tool failed unexpectedly.' } }, true);
    }
  }

  // Handles one JSON-RPC message and resolves to the response (or null for
  // notifications).
  async function handleMessage(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0'
      || typeof message.method !== 'string') {
      return rpcError(message && message.id, -32600, 'Invalid request.');
    }
    const { id: requestId, method, params } = message;
    const isNotification = requestId === undefined;
    const reply = (result) => (isNotification ? null : { jsonrpc: '2.0', id: requestId, result });
    switch (method) {
      case 'initialize': {
        const requested = params && params.protocolVersion;
        return reply({
          protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'open-card', version },
          instructions: 'Open-Card sandbox payment gateway. Never use real card data.',
        });
      }
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({
          tools: TOOLS.map(([name, description, inputSchema, annotations]) => ({ name, description, inputSchema, annotations })),
        });
      case 'tools/call': {
        const result = await callTool(params);
        if (!result) return isNotification ? null : rpcError(requestId, -32602, 'Unknown tool.');
        return reply(result);
      }
      default:
        if (isNotification || method.startsWith('notifications/')) return null;
        return rpcError(requestId, -32601, 'Method not found.');
    }
  }

  return { handleMessage };
}

// Serves MCP over newline-delimited JSON on the given streams.
async function runStdio({ input = process.stdin, output = process.stdout, client } = {}) {
  const server = createMcpServer(client ? { client } : undefined);
  const write = (message) => {
    if (message) output.write(`${JSON.stringify(message)}\n`);
  };
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  let queue = Promise.resolve();
  lines.on('line', (line) => {
    if (!line.trim()) return;
    queue = queue.then(async () => {
      if (Buffer.byteLength(line) > MAX_MESSAGE_BYTES) {
        write(rpcError(null, -32600, 'Message is too large.'));
        return;
      }
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        write(rpcError(null, -32700, 'Parse error.'));
        return;
      }
      if (Array.isArray(message)) {
        const responses = (await Promise.all(message.map((m) => server.handleMessage(m)))).filter(Boolean);
        if (message.length === 0) write(rpcError(null, -32600, 'Invalid request.'));
        else if (responses.length) write(responses);
        return;
      }
      write(await server.handleMessage(message));
    });
  });
  return new Promise((resolve) => lines.on('close', () => queue.then(resolve)));
}

if (require.main === module) {
  runStdio().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}

module.exports = { createMcpServer, runStdio, TOOLS: TOOLS.map(([name]) => name) };
