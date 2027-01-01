'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { PassThrough } = require('node:stream');
const { createServer } = require('../src/server');
const { Gateway } = require('../src/gateway');
const { OpenCardClient, OpenCardApiError } = require('../src/client');
const { createMcpServer, runStdio } = require('../src/mcp');
const { main } = require('../bin/open-card');

const ISSUER_KEY = 'ik_test_' + 'c'.repeat(32);
let server;
let baseUrl;

test.before(async () => {
  server = createServer({ gateway: new Gateway({ issuerKey: ISSUER_KEY }) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => new Promise((resolve) => server.close(resolve)));

function capture() {
  let text = '';
  return { write: (chunk) => { text += chunk; }, get text() { return text; } };
}

async function cli(argv, { env = {}, stdin = '' } = {}) {
  const stdout = capture();
  const stderr = capture();
  const code = await main(argv, { env: { OPEN_CARD_URL: baseUrl, ...env }, stdout, stderr, stdin: () => stdin });
  return { code, stdout: stdout.text, stderr: stderr.text, json: stdout.text.startsWith('{') ? JSON.parse(stdout.text) : undefined };
}

test('client only sends keys over https or to localhost', () => {
  for (const url of ['https://pay.example.com', 'http://localhost:3000', 'http://127.0.0.1:1', 'http://[::1]:3000/']) {
    assert.ok(new OpenCardClient({ baseUrl: url }));
  }
  assert.throws(() => new OpenCardClient({ baseUrl: 'http://pay.example.com' }), /must use https/);
  assert.throws(() => new OpenCardClient({ baseUrl: 'ftp://localhost' }), /http or https/);
  assert.throws(() => new OpenCardClient({ baseUrl: ['https://user', 'pw@pay.example.com'].join(':') }), /credentials/);
  assert.throws(() => new OpenCardClient({ baseUrl: 'https://pay.example.com/?a=1' }), /query/);
  assert.throws(() => new OpenCardClient({ baseUrl: 'not a url' }), /not a valid URL/);
});

test('client rejects path traversal in ids and reports API errors', async () => {
  const client = new OpenCardClient({ baseUrl, apiKey: 'sk_test_x' });
  await assert.rejects(client.getPayment('../balance'), (err) => err instanceof OpenCardApiError && err.code === 'invalid_request');
  await assert.rejects(new OpenCardClient({ baseUrl }).getBalance(), { code: 'missing_api_key' });
  await assert.rejects(client.getBalance(), { status: 401, code: 'unauthorized' });
  const unreachable = new OpenCardClient({ baseUrl: 'http://127.0.0.1:1' });
  await assert.rejects(unreachable.health(), { code: 'connection_failed' });
});

test('CLI runs a full payment flow', async () => {
  const merchant = await cli(['merchants', 'create', '--name', 'CLI Shop']);
  assert.equal(merchant.code, 0);
  const env = { OPEN_CARD_API_KEY: merchant.json.apiKey, OPEN_CARD_ISSUER_KEY: ISSUER_KEY };

  assert.equal((await cli(['cards', 'issue', '--holder-name', 'Jane'])).code, 1);
  const card = (await cli(['cards', 'issue', '--holder-name', 'Jane', '--credit-limit', '5000'], { env })).json;
  assert.equal(card.creditLimit, 5000);
  const { number, expMonth, expYear, cvc } = card;

  // Card details are read from stdin only.
  const token = await cli(['tokens', 'create'], { stdin: JSON.stringify({ number, expMonth, expYear, cvc }) });
  assert.equal(token.code, 0);
  assert.equal((await cli(['tokens', 'create', '--data', '{}'])).code, 2);

  const payment = await cli(
    ['payments', 'create', '--amount', '1500', '--currency', 'USD', '--token', token.json.id, '--no-capture',
      '--idempotency-key', 'order-1'],
    { env },
  );
  assert.equal(payment.code, 0);
  assert.equal(payment.json.status, 'authorized');
  const captured = await cli(['payments', 'capture', payment.json.id, '--amount', '1000'], { env });
  assert.equal(captured.json.status, 'captured');
  const refunded = await cli(['payments', 'refund', payment.json.id, '--amount', '400', '--reason', 'damaged'], { env });
  assert.equal(refunded.json.status, 'partially_refunded');
  assert.equal((await cli(['payments', 'list'], { env })).json.data.length, 1);
  assert.deepEqual((await cli(['balance'], { env })).json.balances, [{ currency: 'USD', captured: 1000, refunded: 400, net: 600 }]);
  assert.equal((await cli(['cards', 'get', card.id], { env })).json.balance, 600);
  assert.equal((await cli(['cards', 'block', card.id], { env })).json.status, 'blocked');
});

test('CLI exit codes for declines, API errors and usage errors', async () => {
  const { apiKey } = (await cli(['merchants', 'create', '--name', 'Shop'])).json;
  const env = { OPEN_CARD_API_KEY: apiKey };
  const token = (await cli(['tokens', 'create'], {
    stdin: JSON.stringify({ number: '4000000000000002', expMonth: 12, expYear: 2099, cvc: '123' }),
  })).json;
  const declined = await cli(['payments', 'create', '--amount', '100', '--currency', 'USD', '--token', token.id], { env });
  assert.equal(declined.code, 1);
  assert.equal(declined.json.failureCode, 'card_declined');

  const missing = await cli(['payments', 'get', 'pay_missing'], { env });
  assert.equal(missing.code, 1);
  assert.equal(JSON.parse(missing.stderr).error.code, 'not_found');

  assert.equal((await cli([])).code, 2);
  assert.equal((await cli(['--help'])).code, 0);
  assert.equal((await cli(['payments', 'bogus'])).code, 2);
  assert.equal((await cli(['payments', 'get'])).code, 2);
  assert.equal((await cli(['payments', 'create', '--amount', '1.5'])).code, 2);
  assert.equal((await cli(['balance', '--unknown'])).code, 2);
  assert.equal((await cli(['health'], { env: { OPEN_CARD_URL: 'http://pay.example.com' } })).code, 1);
  assert.equal(apiKey.length > 0 && !missing.stderr.includes(apiKey), true);
});

async function rpc(mcp, method, params, id = 1) {
  return mcp.handleMessage({ jsonrpc: '2.0', id, method, params });
}

async function callTool(mcp, name, args) {
  const { result } = await rpc(mcp, 'tools/call', { name, arguments: args });
  return { isError: result.isError, data: JSON.parse(result.content[0].text) };
}

test('MCP server negotiates the protocol and lists tools', async () => {
  const mcp = createMcpServer({ client: new OpenCardClient({ baseUrl }) });
  const init = await rpc(mcp, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't' } });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
  assert.equal((await rpc(mcp, 'initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion, '2025-06-18');
  assert.equal(await mcp.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.deepEqual((await rpc(mcp, 'ping')).result, {});

  const { tools } = (await rpc(mcp, 'tools/list')).result;
  const names = tools.map((t) => t.name);
  for (const name of ['create_merchant', 'issue_card', 'create_token', 'create_payment', 'refund_payment', 'get_balance']) {
    assert.ok(names.includes(name), name);
  }
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, 'object');
    for (const forbidden of ['apiKey', 'issuerKey']) assert.ok(!(forbidden in tool.inputSchema.properties));
  }

  assert.equal((await rpc(mcp, 'nope')).error.code, -32601);
  assert.equal((await rpc(mcp, 'tools/call', { name: 'nope' })).error.code, -32602);
  assert.equal((await mcp.handleMessage({ id: 1, method: 'ping' })).error.code, -32600);
});

test('MCP tools run a payment flow without exposing the merchant API key', async () => {
  const client = new OpenCardClient({ baseUrl, issuerKey: ISSUER_KEY });
  const mcp = createMcpServer({ client });

  const noKey = await callTool(mcp, 'get_balance', {});
  assert.equal(noKey.isError, true);
  assert.equal(noKey.data.error.code, 'missing_api_key');

  const merchant = await callTool(mcp, 'create_merchant', { name: 'MCP Shop' });
  assert.equal(merchant.isError, false);
  assert.equal(merchant.data.merchant.name, 'MCP Shop');
  assert.equal(merchant.data.apiKey, undefined);
  assert.doesNotMatch(JSON.stringify(merchant.data), /sk_test_/);

  const card = (await callTool(mcp, 'issue_card', { holderName: 'Jane', currency: 'EUR' })).data;
  const { number, expMonth, expYear, cvc } = card;
  const token = (await callTool(mcp, 'create_token', { number, expMonth, expYear, cvc })).data;
  const payment = await callTool(mcp, 'create_payment', { amount: 2500, currency: 'EUR', token: token.id, capture: false });
  assert.equal(payment.isError, false);
  assert.equal(payment.data.status, 'authorized');
  assert.equal((await callTool(mcp, 'void_payment', { paymentId: payment.data.id })).data.status, 'voided');
  assert.equal((await callTool(mcp, 'get_payment', { paymentId: payment.data.id })).data.status, 'voided');
  assert.equal((await callTool(mcp, 'list_payments', {})).data.data.length, 1);
  assert.equal((await callTool(mcp, 'get_card', { cardId: card.id })).data.available, 100000);

  const invalid = [
    ['create_payment', { amount: 2500, currency: 'EUR' }],
    ['create_payment', { amount: '2500', currency: 'EUR', token: token.id }],
    ['get_payment', { paymentId: '../balance' }],
    ['get_balance', { apiKey: 'sk_test_x' }],
    ['get_balance', []],
  ];
  for (const [name, args] of invalid) {
    const result = await callTool(mcp, name, args);
    assert.equal(result.isError, true, name);
    assert.equal(result.data.error.code, 'invalid_arguments');
  }
  const conflict = await callTool(mcp, 'capture_payment', { paymentId: payment.data.id });
  assert.equal(conflict.isError, true);
  assert.equal(conflict.data.error.code, 'invalid_state');
});

test('MCP server speaks newline-delimited JSON-RPC on stdio', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', (chunk) => { text += chunk; });
  const done = runStdio({ input, output, client: new OpenCardClient({ baseUrl }) });
  input.write('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"health","arguments":{}}}\n');
  input.write('not json\n');
  input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  input.write('[{"jsonrpc":"2.0","id":2,"method":"ping"},{"jsonrpc":"2.0","id":3,"method":"ping"}]\n');
  input.end();
  await done;
  const lines = text.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 3);
  assert.deepEqual(JSON.parse(lines[0].result.content[0].text), { status: 'ok' });
  assert.equal(lines[1].error.code, -32700);
  assert.deepEqual(lines[2].map((r) => r.id), [2, 3]);
});

test('CLI manages subscriptions, disputes, keys and lists', async () => {
  const { apiKey } = (await cli(['merchants', 'create', '--name', 'Billing Shop'])).json;
  const env = { OPEN_CARD_API_KEY: apiKey, OPEN_CARD_ISSUER_KEY: ISSUER_KEY };
  const run = async (...argv) => {
    const result = await cli(argv, { env });
    assert.equal(result.code, 0, `${argv.join(' ')}: ${result.stderr}`);
    return result.json;
  };
  const tokenize = async (number) => (await cli(['tokens', 'create'], {
    env, stdin: JSON.stringify({ number, expMonth: 12, expYear: 2040, cvc: '123' }),
  })).json.id;
  const customer = await run('customers', 'create', '--name', 'Jane', '--metadata', 'crm=7');
  assert.deepEqual(customer.metadata, { crm: '7' });
  const method = await run('payment-methods', 'attach', customer.id, '--token', await tokenize('4242424242424242'));
  assert.equal((await run('payment-methods', 'list', customer.id)).data.length, 1);

  const sub = await run('subscriptions', 'create', '--customer', customer.id, '--payment-method', method.id,
    '--amount', '900', '--currency', 'USD', '--interval', 'month');
  assert.equal(sub.status, 'active');
  assert.equal((await run('subscriptions', 'update', sub.id, '--amount', '1000', '--no-prorate')).amount, 1000);
  assert.equal((await run('subscriptions', 'pause', sub.id)).status, 'paused');
  assert.equal((await run('subscriptions', 'resume', sub.id)).status, 'active');
  assert.equal((await run('subscriptions', 'cancel', sub.id, '--at-period-end')).cancelAtPeriodEnd, true);
  assert.equal((await run('subscriptions', 'cancel', sub.id)).status, 'canceled');
  assert.equal((await run('subscriptions', 'list', '--status', 'canceled')).data.length, 1);
  assert.equal((await run('invoices', 'list', '--subscription', sub.id)).data[0].status, 'paid');

  const payment = await run('payments', 'create', '--amount', '700', '--currency', 'USD', '--payment-method', method.id,
    '--off-session', '--metadata', 'orderId=a=b');
  assert.equal((await run('payments', 'list', '--metadata', 'orderId=a=b', '--limit', '1')).data[0].id, payment.id);
  const dispute = await run('disputes', 'open', '--payment', payment.id, '--reason', 'duplicate');
  assert.equal((await run('disputes', 'evidence', dispute.id, '--text', 'Two orders.')).status, 'under_review');
  assert.equal((await run('disputes', 'resolve', dispute.id, '--outcome', 'won')).status, 'won');
  const secured = await run('payments', 'create', '--amount', '100', '--currency', 'USD', '--token', await tokenize('4000000000003220'));
  assert.equal((await run('payments', 'authenticate', secured.id, '--outcome', 'succeeded')).status, 'captured');

  const session = await run('checkout', 'create', '--amount', '100', '--currency', 'EUR');
  assert.equal((await run('checkout', 'get', session.id)).status, 'open');
  const link = await run('links', 'create', '--amount', '100', '--currency', 'EUR');
  assert.equal((await run('links', 'deactivate', link.id)).active, false);
  const hook = await run('webhooks', 'create', '--url', 'https://hooks.example.com/', '--event', 'payment.captured');
  assert.match(hook.secret, /^whsec_/);
  assert.equal((await run('webhooks', 'delete', hook.id)).deleted, true);
  const rule = await run('risk-rules', 'create', '--data', '{"action":"block","conditions":{"countries":["FR"]}}');
  assert.equal((await run('risk-rules', 'delete', rule.id)).deleted, true);
  const key = await run('keys', 'create', '--scope', 'balance:read');
  const rotated = await run('keys', 'rotate', key.id, '--grace-seconds', '60');
  assert.equal((await run('keys', 'revoke', rotated.id)).active, false);
  assert.equal((await run('payouts', 'schedule', '--interval', 'weekly')).interval, 'weekly');
  for (const command of ['transactions', 'payouts', 'customers', 'disputes', 'checkout', 'links', 'webhooks', 'events', 'keys', 'risk-rules']) {
    assert.equal((await run(command, 'list', '--limit', '1')).object, 'list', command);
  }
  await run('webhooks', 'deliveries');
  assert.equal((await run('fx')).base, 'USD');
  assert.match((await cli(['report', '--currency', 'USD'], { env })).stdout, /^id,type,.*\r\ntxn_/);
  await run('payment-methods', 'detach', method.id);
  assert.equal((await cli(['payments', 'list', '--metadata', 'x'], { env })).code, 2);
});

test('MCP tools manage subscriptions, disputes and 3-D Secure', async () => {
  const mcp = createMcpServer({ client: new OpenCardClient({ baseUrl, issuerKey: ISSUER_KEY }) });
  const run = async (name, args) => {
    const { isError, data } = await callTool(mcp, name, args);
    assert.equal(isError, false, `${name}: ${JSON.stringify(data)}`);
    return data;
  };
  const tokenize = async (number) => (await run('create_token', { number, expMonth: 12, expYear: 2040, cvc: '123' })).id;
  await run('create_merchant', { name: 'MCP Billing' });
  const customer = await run('create_customer', { email: 'jane@example.com', metadata: { crm: '7' } });
  const method = await run('attach_payment_method', { customerId: customer.id, token: await tokenize('4242424242424242') });
  assert.equal((await run('list_payment_methods', { customerId: customer.id })).data[0].id, method.id);
  const sub = await run('create_subscription', {
    customer: customer.id, paymentMethod: method.id, amount: 900, currency: 'USD', interval: 'week',
  });
  const subscriptionId = sub.id;
  assert.equal((await run('update_subscription', { subscriptionId, amount: 1000, prorate: false })).amount, 1000);
  assert.equal((await run('pause_subscription', { subscriptionId })).status, 'paused');
  assert.equal((await run('resume_subscription', { subscriptionId })).status, 'active');
  assert.equal((await run('cancel_subscription', { subscriptionId })).status, 'canceled');
  assert.equal((await run('get_subscription', { subscriptionId })).status, 'canceled');
  assert.equal((await run('list_subscriptions', { status: 'canceled', limit: 1 })).data.length, 1);
  const [invoice] = (await run('list_invoices', { subscription: subscriptionId })).data;
  const dispute = await run('open_dispute', { paymentId: invoice.attempts[0].paymentId });
  await run('submit_dispute_evidence', { disputeId: dispute.id, text: 'Delivered.' });
  assert.equal((await run('resolve_dispute', { disputeId: dispute.id, outcome: 'lost' })).status, 'lost');
  assert.equal((await run('get_dispute', { disputeId: dispute.id })).status, 'lost');
  assert.equal((await run('list_disputes', {})).data.length, 1);

  const pending = await run('create_payment', { amount: 100, currency: 'USD', token: await tokenize('4000000000003220') });
  assert.equal(pending.status, 'requires_action');
  assert.equal((await run('authenticate_payment', { paymentId: pending.id, outcome: 'succeeded' })).status, 'captured');
  assert.equal((await run('create_checkout_session', { amount: 100, currency: 'USD' })).status, 'open');
  for (const name of ['list_balance_transactions', 'list_customers', 'list_webhook_deliveries', 'get_fx_rates']) await run(name, {});
  await run('detach_payment_method', { paymentMethodId: method.id });
  for (const args of [
    { amount: 1, currency: 'USD', token: 'tok_1', metadata: [] },
    { amount: 1, currency: 'USD', token: 'tok_1', paymentMethod: 'pm_1' },
  ]) assert.equal((await callTool(mcp, 'create_payment', args)).data.error.code, 'invalid_arguments');
  assert.equal((await callTool(mcp, 'resolve_dispute', { disputeId: dispute.id, outcome: 'x' })).data.error.code, 'invalid_arguments');
});

test('CLI keeps --data fields whose flags are not given', async () => {
  const { apiKey } = (await cli(['merchants', 'create', '--data', '{"name":"Data Shop"}'])).json;
  const env = { OPEN_CARD_API_KEY: apiKey };
  const token = (await cli(['tokens', 'create'], { env, stdin: '{"number":"4242424242424242","expMonth":12,"expYear":2040,"cvc":"123"}' })).json.id;
  const payment = (await cli(['payments', 'create', '--amount', '1000', '--data',
    JSON.stringify({ amount: 5, currency: 'USD', token, capture: false })], { env })).json;
  assert.deepEqual([payment.amount, payment.status], [1000, 'authorized']);
  const captured = (await cli(['payments', 'capture', payment.id, '--data', '{"amount":600}'], { env })).json;
  assert.equal(captured.amountCaptured, 600);
  const refunded = (await cli(['payments', 'refund', payment.id, '--data', '{"amount":100}'], { env })).json;
  assert.equal(refunded.amountRefunded, 100);
});
