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
    'Charge a card token (merchant). Returns the payment; declined payments have status "declined".',
    object({
      amount: amount('Amount in minor units (e.g. 2500 = 25.00).'),
      currency: { type: 'string' },
      token: id('Token id (tok_…) from create_token.'),
      capture: { type: 'boolean', description: 'Capture immediately (default true).' },
      description: { type: 'string', maxLength: 255 },
      idempotencyKey: { type: 'string', minLength: 1, maxLength: 255 },
    }, ['amount', 'currency', 'token']),
    {},
    (client, { idempotencyKey, ...params }) => client.createPayment(params, { idempotencyKey }),
  ],
  ['list_payments', "List the merchant's payments.", object(), { readOnlyHint: true },
    (client) => client.listPayments()],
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
  ['get_balance', 'Captured, refunded and net totals per currency (merchant).', object(), { readOnlyHint: true },
    (client) => client.getBalance()],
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
    if (spec.type === 'integer' ? !Number.isInteger(value) : typeof value !== spec.type) {
      return `${name} must be of type ${spec.type}.`;
    }
    if (spec.pattern && !new RegExp(spec.pattern).test(value)) return `${name} is not a valid identifier.`;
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
