'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Gateway, GatewayError } = require('../src/gateway');
const { Vault } = require('../src/vault');
const { SqliteStore } = require('../src/store');
const { sendWebhook, verifyWebhookSignature, isPublicAddress } = require('../src/webhooks');
const { addIntervals } = require('../src/billing');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const COLLECTIONS = [
  'merchants', 'apiKeys', 'accounts', 'payments', 'idempotency', 'webhookEndpoints', 'events', 'webhookDeliveries',
  'riskRules', 'transactions', 'disputes', 'payouts', 'customers', 'paymentMethods', 'subscriptions', 'invoices',
  'checkoutSessions', 'paymentLinks',
];

function snapshot(gateway) {
  return Object.fromEntries(COLLECTIONS.map((name) => [name, [...gateway[name]].map(([id, record]) =>
    [id, JSON.parse(JSON.stringify(name === 'accounts' ? { ...record, holds: [...record.holds] } : record))])]));
}

// A store that keeps serialized records, as a database would.
class MirrorStore {
  constructor() { this.records = new Map(); }

  load() { return [...this.records.values()].map((text) => JSON.parse(text)); }

  write(changes) {
    for (const [collection, id, record] of changes) {
      const key = `${collection}:${id}`;
      if (record === null) this.records.delete(key);
      else this.records.set(key, JSON.stringify([collection, id, record]));
    }
  }

  close() {}
}

// A gateway with a movable clock. After each test the stored records must be
// identical to those in memory, which catches changes that were not saved.
function setup(t, options = {}) {
  const clock = { ms: Date.parse('2030-01-31T12:00:00.000Z') };
  const store = new MirrorStore();
  const vault = new Vault();
  const now = () => new Date(clock.ms);
  const gateway = new Gateway({ vault, now, store, publicUrl: 'https://pay.example.com', ...options });
  const { merchant: { id }, apiKey } = gateway.createMerchant({ name: 'Shop' });
  const merchant = gateway.merchants.get(id);
  t.after(() => {
    gateway.flush();
    const reloaded = new Gateway({ vault, now, store, ...options });
    assert.deepEqual(snapshot(reloaded), snapshot(gateway));
    gateway.close();
    reloaded.close();
  });
  const advance = async (ms) => {
    clock.ms += ms;
    await gateway.runDueJobs();
  };
  return { gateway, merchant, apiKey, clock, advance };
}

const testCard = (number) => ({ number, expMonth: 12, expYear: 2033, cvc: '123' });
const GOOD = '4242424242424242';

function pay(gateway, merchant, number = GOOD, params = {}) {
  return gateway.createPayment(merchant, { amount: 10000, currency: 'USD', card: testCard(number), ...params });
}

function issue(gateway, params = {}) {
  const issued = gateway.issueCard({ holderName: 'Jane Doe', creditLimit: 50000, ...params });
  return { id: issued.id, card: { number: issued.number, expMonth: issued.expMonth, expYear: issued.expYear, cvc: issued.cvc } };
}

function assertGatewayError(fn, status, code) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof GatewayError, String(err.stack));
    assert.deepEqual([err.status, err.code], [status, code]);
    return true;
  });
}

const funds = (gateway, merchant) => gateway.getBalance(merchant).funds.find((f) => f.currency === 'USD');
const eventTypes = (gateway) => [...gateway.events.values()].map((e) => e.type);

// ---- Persistence -------------------------------------------------------

const sqlite = (() => {
  try {
    return Boolean(require('node:sqlite'));
  } catch {
    return false;
  }
})();

test('SQLite persistence keeps state across restarts without storing card data', { skip: !sqlite && 'needs node:sqlite' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-card-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'gateway.db');
  const vault = new Vault();

  const first = new Gateway({ vault, store: new SqliteStore(file) });
  const { merchant: { id: merchantId }, apiKey } = first.createMerchant({ name: 'Shop' });
  const merchant = first.merchants.get(merchantId);
  const { id: cardId, card } = issue(first);
  const token = first.createToken(card);
  const held = first.createPayment(merchant, { amount: 2000, currency: 'USD', card, capture: false }, { idempotencyKey: 'order-1' });
  first.createPayment(merchant, { amount: 3000, currency: 'USD', card });
  const { secret } = first.createWebhookEndpoint(merchant, { url: 'https://hooks.example.com/' });
  first.flush();
  assert.throws(() => new SqliteStore(file), /in use by another process/);
  const lockProbe = spawnSync(process.execPath, ['-e', `
    const { SqliteStore } = require(process.argv[1]);
    try {
      const store = new SqliteStore(process.argv[2]);
      store.close();
      process.exitCode = 1;
    } catch (err) {
      if (!/in use by another process/.test(err.message)) {
        console.error(err);
        process.exitCode = 2;
      }
    }
  `, require.resolve('../src/store'), file], { encoding: 'utf8', timeout: 5000 });
  assert.equal(lockProbe.status, 0, lockProbe.stderr || lockProbe.stdout);
  const before = snapshot(first);
  first.close();

  fs.chmodSync(file, 0o644);
  const permissionsStore = new SqliteStore(file);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  permissionsStore.close();
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const raw = Buffer.concat(fs.readdirSync(dir).map((name) => fs.readFileSync(path.join(dir, name)))).toString('latin1');
  assert.ok(raw.includes(merchantId));
  for (const sensitive of [card.number, apiKey, secret, '"cvc":']) assert.ok(!raw.includes(sensitive));

  const wrongKey = new SqliteStore(file);
  assert.throws(() => new Gateway({ vault: new Vault(), store: wrongKey }), /not the key/);
  wrongKey.close();

  const second = new Gateway({ vault, store: new SqliteStore(file) });
  assert.deepEqual(snapshot(second), before);
  const restored = second.authenticate(apiKey);
  assert.equal(second.getCard(cardId).available, 45000);
  assert.equal(second.createPayment(restored, { amount: 2000, currency: 'USD', card, capture: false }, { idempotencyKey: 'order-1' }).id, held.id);
  assert.equal(second.capturePayment(restored, held.id).status, 'captured');
  assertGatewayError(() => second.createPayment(restored, { amount: 100, currency: 'USD', token: token.id }), 400, 'invalid_token');
  second.close();
});

test('a failed write is reported and repeated by the next flush', () => {
  const store = new MirrorStore();
  const gateway = new Gateway({ vault: new Vault(), store });
  const { merchant } = gateway.createMerchant({ name: 'Shop' });
  const { write } = MirrorStore.prototype;
  store.write = () => { throw new Error('disk full'); };
  assert.throws(() => gateway.flush(), /disk full/);
  gateway.tryFlush();
  assert.equal(gateway.auditLog.at(-1).type, 'storage.write_failed');
  store.write = write;
  gateway.flush();
  assert.ok(store.records.has(`merchants:${merchant.id}`));
});

test('persistence needs a configured vault key', () => {
  const saved = process.env.OPEN_CARD_VAULT_KEY;
  delete process.env.OPEN_CARD_VAULT_KEY;
  try {
    assert.throws(() => new Gateway({ store: new MirrorStore() }), /OPEN_CARD_VAULT_KEY/);
  } finally {
    if (saved !== undefined) process.env.OPEN_CARD_VAULT_KEY = saved;
  }
});

// ---- Authorization holds -----------------------------------------------

test('uncaptured authorizations are voided when the hold expires', (t) => {
  const { gateway, merchant, clock } = setup(t, { authorizationHoldMs: 2 * HOUR });
  const { id, card } = issue(gateway);
  const payment = gateway.createPayment(merchant, { amount: 20000, currency: 'USD', card, capture: false });
  assert.equal(Date.parse(payment.expiresAt), clock.ms + 2 * HOUR);
  assert.equal(gateway.getCard(id).available, 30000);
  clock.ms += 2 * HOUR - 1;
  assert.equal(gateway.getCard(id).held, 20000);
  clock.ms += 1;
  assert.equal(gateway.getCard(id).available, 50000);
  const expired = gateway.getPayment(merchant, payment.id);
  assert.deepEqual([expired.status, expired.voidReason, expired.expiresAt], ['voided', 'expired', null]);
  assertGatewayError(() => gateway.capturePayment(merchant, payment.id), 409, 'invalid_state');
  assert.throws(() => new Gateway({ authorizationHoldMs: 0 }), /hold period/);
});

test('idempotent replays refresh expired holds and challenges', (t) => {
  const { gateway, merchant, clock } = setup(t, { authorizationHoldMs: 2 * HOUR });
  const issued = issue(gateway);
  const holdParams = { amount: 20000, currency: 'USD', card: issued.card, capture: false };
  const hold = gateway.createPayment(merchant, holdParams, { idempotencyKey: 'hold' });
  const challengeParams = { amount: 100, currency: 'USD', card: testCard('4000000000003220') };
  const challenge = gateway.createPayment(merchant, challengeParams, { idempotencyKey: 'challenge' });
  clock.ms += 15 * 60 * 1000;
  const expiredChallenge = gateway.createPayment(merchant, challengeParams, { idempotencyKey: 'challenge' });
  assert.deepEqual([expiredChallenge.id, expiredChallenge.status, expiredChallenge.failureCode],
    [challenge.id, 'declined', 'authentication_expired']);
  clock.ms = Date.parse(hold.expiresAt);
  const expiredHold = gateway.createPayment(merchant, holdParams, { idempotencyKey: 'hold' });
  assert.deepEqual([expiredHold.id, expiredHold.status, expiredHold.voidReason], [hold.id, 'voided', 'expired']);
  assert.equal(gateway.getCard(issued.id).available, 50000);
  assert.equal(gateway.listPayments(merchant).length, 2);
});

// ---- API keys ----------------------------------------------------------

test('API keys can be scoped, rotated with a grace period and revoked', (t) => {
  const { gateway, merchant, apiKey, clock } = setup(t);
  const restricted = gateway.createApiKey(merchant, { name: 'Reports', scopes: ['balance:read', 'payments:write'] });
  assert.match(restricted.apiKey, /^rk_test_/);
  assert.equal(gateway.authenticate(restricted.apiKey, 'balance:read').id, merchant.id);
  assert.equal(gateway.authenticate(restricted.apiKey, 'payments:read').id, merchant.id); // write includes read
  assertGatewayError(() => gateway.authenticate(restricted.apiKey, 'refunds:write'), 403, 'insufficient_scope');
  assertGatewayError(() => gateway.authenticate(restricted.apiKey, '*'), 403, 'insufficient_scope');
  assertGatewayError(() => gateway.createApiKey(merchant, { scopes: ['everything'] }), 400, 'invalid_request');

  const original = gateway.listApiKeys(merchant).data[0];
  assert.equal(original.hash, undefined);
  assertGatewayError(() => gateway.revokeApiKey(merchant, original.id), 409, 'last_full_access_key');
  const replacement = gateway.rotateApiKey(merchant, original.id, { gracePeriodSeconds: 60 });
  assert.equal(gateway.authenticate(apiKey, '*').id, merchant.id);
  clock.ms += 60000;
  assertGatewayError(() => gateway.authenticate(apiKey), 401, 'unauthorized');
  assert.equal(gateway.authenticate(replacement.apiKey, '*').id, merchant.id);

  const rotated = gateway.rotateApiKey(merchant, restricted.id);
  assert.deepEqual(rotated.scopes, ['balance:read', 'payments:write']);
  assertGatewayError(() => gateway.authenticate(restricted.apiKey), 401, 'unauthorized');
  assert.equal(gateway.revokeApiKey(merchant, rotated.id).active, false);
  assertGatewayError(() => gateway.authenticate(rotated.apiKey), 401, 'unauthorized');
  assertGatewayError(() => gateway.rotateApiKey(merchant, rotated.id), 409, 'invalid_state');
  const other = gateway.createMerchant({ name: 'Other' }).merchant;
  assertGatewayError(() => gateway.revokeApiKey(gateway.merchants.get(other.id), replacement.id), 404, 'not_found');
});

// ---- Payment lists -----------------------------------------------------

test('payments are paginated and filtered, also by metadata', (t) => {
  const { gateway, merchant } = setup(t);
  const ids = [1, 2, 3, 4, 5].map((n) =>
    pay(gateway, merchant, GOOD, { amount: n * 100, metadata: { orderId: String(n) }, capture: n !== 2 }).id);
  const list = (query) => gateway.queryPayments(merchant, query);
  const first = list({ limit: '2' });
  assert.deepEqual([first.data.map((p) => p.id), first.hasMore], [ids.slice(0, 2), true]);
  assert.deepEqual(list({ limit: '3', startingAfter: ids[1] }).data.map((p) => p.id), ids.slice(2));
  assert.equal(list({ limit: '3', startingAfter: ids[1] }).hasMore, false);
  assert.deepEqual(list({ order: 'desc', limit: '1' }).data.map((p) => p.id), [ids[4]]);
  assert.deepEqual(list({ status: 'authorized' }).data.map((p) => p.id), [ids[1]]);
  assert.deepEqual(list({ 'metadata.orderId': '4' }).data.map((p) => p.metadata), [{ orderId: '4' }]);
  assert.equal(list({ createdFrom: '2031-01-01' }).data.length, 0);
  for (const query of [{ limit: '0' }, { limit: '101' }, { order: 'x' }, { startingAfter: 'pay_x' }, { page: '1' }, { createdTo: 'x' }]) {
    assertGatewayError(() => list(query), 400, 'invalid_request');
  }
  for (const metadata of ['x', { a: 1 }, { 'a b': 'x' }, { a: 'x'.repeat(501) }]) {
    assertGatewayError(() => pay(gateway, merchant, GOOD, { metadata }), 400, 'invalid_request');
  }
});

// ---- Webhooks ----------------------------------------------------------

test('webhooks are signed, retried with exponential backoff and inspectable', async (t) => {
  const sent = [];
  let status = 500;
  const { gateway, merchant, clock, advance } = setup(t, {
    webhookSender: async (request) => {
      sent.push({ ...request, at: clock.ms });
      if (status === 0) throw new Error('connect ECONNREFUSED');
      return { status, body: 'answer' };
    },
  });
  const endpoint = gateway.createWebhookEndpoint(merchant, { url: 'https://hooks.example.com/x', events: ['payment.captured'] });
  assert.equal(gateway.listWebhookEndpoints(merchant).data[0].secret, undefined);
  const payment = pay(gateway, merchant, GOOD, { description: `card ${GOOD}`, metadata: { note: '4242 4242 4242 4242' } });

  await advance(0);
  assert.equal(sent.length, 1);
  const { body, headers } = sent[0];
  assert.ok(verifyWebhookSignature(body, headers['Open-Card-Signature'], endpoint.secret, { now: clock.ms }));
  assert.ok(!verifyWebhookSignature(`${body} `, headers['Open-Card-Signature'], endpoint.secret, { now: clock.ms }));
  assert.ok(!verifyWebhookSignature(body, headers['Open-Card-Signature'], 'whsec_wrong', { now: clock.ms }));
  assert.ok(!verifyWebhookSignature(body, headers['Open-Card-Signature'], endpoint.secret, { now: clock.ms + 301000 }));
  assert.ok(!verifyWebhookSignature(body, undefined, endpoint.secret));
  // The scheme as documented for other languages.
  const [, timestamp, digest] = /^t=(\d+),v1=(\w+)$/.exec(headers['Open-Card-Signature']);
  assert.equal(crypto.createHmac('sha256', endpoint.secret).update(`${timestamp}.${body}`).digest('hex'), digest);
  const event = JSON.parse(body);
  assert.deepEqual([event.type, event.data.object.id], ['payment.captured', payment.id]);
  assert.doesNotMatch(body, /4242[ -]?4242[ -]?4242[ -]?4242|cvc|fingerprint/);

  for (let i = 0; i < 3500; i += 5) await advance(5000);
  assert.deepEqual(sent.slice(1).map(({ at }, i) => (at - sent[i].at) / 1000), [10, 40, 160, 640, 2560]);
  const [failed] = gateway.listWebhookDeliveries(merchant, { status: 'failed' }).data;
  assert.equal(failed.attempts.length, 6);
  assert.deepEqual([failed.attempts[0].responseStatus, failed.attempts[0].responseBody], [500, 'answer']);

  gateway.retryWebhookDelivery(merchant, failed.id);
  status = 0;
  await advance(0);
  assert.match(gateway.getWebhookDelivery(merchant, failed.id).attempts.at(-1).error, /ECONNREFUSED/);
  status = 204;
  await advance(10000);
  assert.equal(gateway.getWebhookDelivery(merchant, failed.id).status, 'succeeded');

  pay(gateway, merchant);
  gateway.deleteWebhookEndpoint(merchant, endpoint.id);
  const count = sent.length;
  await advance(0);
  assert.equal(sent.length, count);
  assert.equal(gateway.listWebhookDeliveries(merchant, { order: 'desc' }).data[0].status, 'canceled');
  await advance(31 * DAY);
  assert.equal(gateway.events.size + gateway.webhookDeliveries.size, 0);
});

test('webhooks only reach public https addresses unless configured otherwise', async (t) => {
  const { gateway, merchant } = setup(t);
  for (const url of [
    'http://hooks.example.com', 'https://127.0.0.1/', 'https://10.1.2.3/', 'https://169.254.169.254/', 'https://[::1]/',
    'https://[::ffff:127.0.0.1]/', 'https://2130706433/', 'https://user@hooks.example.com/', 'ftp://example.com', 'nope',
  ]) assertGatewayError(() => gateway.createWebhookEndpoint(merchant, { url }), 400, 'invalid_url');
  for (const address of ['8.8.8.8', '2606:4700::1111']) assert.ok(isPublicAddress(address));
  for (const address of ['100.64.0.1', '192.168.1.1', 'fc00::1', 'fe80::1', '::ffff:10.0.0.1', '64:ff9b::a00:1']) {
    assert.ok(!isPublicAddress(address), address);
  }
  // A public-looking name that resolves to a private address.
  await assert.rejects(sendWebhook({ url: 'https://localhost:1/', headers: {}, body: '{}', allowPrivate: false }), /public address/);

  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') return res.writeHead(302, { Location: '/ok' }).end();
    if (req.url === '/slow') return undefined;
    return res.end('y'.repeat(5000));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = (url, timeoutMs) => sendWebhook({ url: base + url, headers: {}, body: '{}', allowPrivate: true, timeoutMs });
  const ok = await send('/ok');
  assert.deepEqual([ok.status, ok.body.length], [200, 1024]);
  assert.equal((await send('/redirect')).status, 302);
  await assert.rejects(send('/slow', 50), /timed out/);
});

// ---- 3-D Secure --------------------------------------------------------

test('3-D Secure payments wait for the challenge', (t) => {
  const { gateway, merchant, clock } = setup(t);
  const start = () => pay(gateway, merchant, '4000000000003220');
  const pending = start();
  assert.deepEqual([pending.status, pending.amountCaptured, pending.threeDSecure], ['requires_action', 0, { status: 'pending' }]);
  assert.match(pending.nextAction.url, /^https:\/\/pay\.example\.com\/3ds\/3ds_\w+$/);
  assertGatewayError(() => gateway.capturePayment(merchant, pending.id), 409, 'invalid_state');
  assertGatewayError(() => gateway.authenticatePayment(merchant, pending.id, { outcome: 'maybe' }), 400, 'invalid_request');
  assert.equal(gateway.getBalance(merchant).balances.length, 0);

  const paid = gateway.authenticatePayment(merchant, pending.id, { outcome: 'succeeded' });
  assert.deepEqual([paid.status, paid.amountCaptured, paid.threeDSecure.status, paid.nextAction], ['captured', 10000, 'succeeded', null]);
  assertGatewayError(() => gateway.authenticatePayment(merchant, pending.id, { outcome: 'failed' }), 409, 'invalid_state');

  const failed = gateway.authenticatePayment(merchant, start().id, { outcome: 'failed' });
  assert.deepEqual([failed.status, failed.failureCode], ['declined', 'authentication_failed']);
  const cannotPass = gateway.authenticatePayment(merchant, pay(gateway, merchant, '4000008400001280').id, { outcome: 'succeeded' });
  assert.equal(cannotPass.failureCode, 'authentication_failed');
  const noFunds = gateway.authenticatePayment(merchant, pay(gateway, merchant, '4000008260003178').id, { outcome: 'succeeded' });
  assert.equal(noFunds.failureCode, 'insufficient_funds');
  const manual = pay(gateway, merchant, '4000000000003220', { capture: false });
  assert.equal(gateway.authenticatePayment(merchant, manual.id, { outcome: 'succeeded' }).status, 'authorized');

  assert.equal(gateway.voidPayment(merchant, start().id).status, 'voided');
  const ignored = start();
  clock.ms += 15 * 60 * 1000;
  assert.equal(gateway.getPayment(merchant, ignored.id).failureCode, 'authentication_expired');
});

test('3-D Secure authorization rechecks card expiry at the month boundary', (t) => {
  const { gateway, merchant, clock } = setup(t);
  clock.ms = Date.parse('2030-01-31T23:59:00Z');
  const params = { amount: 100, currency: 'USD', card: { ...testCard('4000000000003220'), expMonth: 1, expYear: 2030 } };
  const pending = gateway.createPayment(merchant, params);
  assert.equal(pending.status, 'requires_action');
  clock.ms = Date.parse('2030-02-01T00:00:00Z');
  const result = gateway.authenticatePayment(merchant, pending.id, { outcome: 'succeeded' });
  assert.deepEqual([result.status, result.failureCode, result.amountCaptured], ['declined', 'expired_card', 0]);
  assert.equal(gateway.getBalance(merchant).balances.length, 0);
});

test('webhooks wait for a successful storage flush before delivery', async (t) => {
  let sent = 0;
  const { gateway, merchant } = setup(t, {
    webhookSender: async () => { sent += 1; return { status: 204, body: '' }; },
  });
  gateway.createWebhookEndpoint(merchant, { url: 'https://hooks.example.com/', events: ['payment.captured'] });
  gateway.flush();
  const write = gateway.store.write.bind(gateway.store);
  gateway.store.write = () => { throw new Error('storage unavailable'); };
  pay(gateway, merchant);
  await gateway.runDueJobs();
  assert.equal(sent, 0);
  assert.ok(gateway.dirty.size > 0);
  gateway.store.write = write;
  await gateway.runDueJobs();
  assert.equal(sent, 1);
  assert.equal(gateway.listWebhookDeliveries(merchant).data[0].status, 'succeeded');
});

test('the test cards decline with their documented codes', (t) => {
  const { gateway, merchant } = setup(t);
  const expected = {
    '4000000000000002': 'card_declined', '4000000000009995': 'insufficient_funds', '4000000000000127': 'incorrect_cvc',
    '4000000000000069': 'expired_card', '4000000000000036': 'incorrect_zip', '4000000000000119': 'issuer_unavailable',
    '4100000000000019': 'risk_blocked',
  };
  for (const [number, code] of Object.entries(expected)) assert.equal(pay(gateway, merchant, number).failureCode, code, number);
});

// ---- Ledger, disputes and payouts --------------------------------------

test('fees, settlement and payouts are tracked in the ledger', async (t) => {
  const { gateway, merchant, advance } = setup(t);
  const payment = pay(gateway, merchant); // fee: 2.9% + 0.30 = 3.20
  assert.deepEqual(funds(gateway, merchant), { currency: 'USD', pending: 9680, available: 0, disputed: 0, fees: 320, paidOut: 0 });
  assertGatewayError(() => gateway.createPayout(merchant, { currency: 'USD' }), 409, 'insufficient_balance');
  gateway.refundPayment(merchant, payment.id, { amount: 1000 });
  assert.equal(funds(gateway, merchant).pending, 8680);
  await advance(2 * DAY);
  assert.deepEqual([funds(gateway, merchant).pending, funds(gateway, merchant).available], [0, 8680]);
  assertGatewayError(() => gateway.createPayout(merchant, { currency: 'USD', amount: 8681 }), 409, 'insufficient_balance');
  gateway.createPayout(merchant, { currency: 'USD', amount: 680 });
  assert.equal(funds(gateway, merchant).available, 8000);

  gateway.setPayoutSchedule(merchant, { interval: 'daily' });
  await advance(DAY - 1);
  assert.equal(funds(gateway, merchant).available, 8000);
  await advance(1);
  assert.deepEqual([funds(gateway, merchant).available, funds(gateway, merchant).paidOut], [0, 8680]);
  assert.deepEqual(gateway.listPayouts(merchant).data.map((p) => p.automatic), [false, true]);
  assert.deepEqual(gateway.getBalance(merchant).balances, [{ currency: 'USD', captured: 10000, refunded: 1000, net: 9000 }]);
  assert.throws(() => new Gateway({ fees: { fixed: -1 } }), /fees\.fixed/);
});

test('disputes hold funds back and release them when won', async (t) => {
  const { gateway, merchant, advance } = setup(t);
  const { id, card } = issue(gateway);
  const payment = gateway.createPayment(merchant, { amount: 10000, currency: 'USD', card });
  await advance(2 * DAY);
  assert.equal(funds(gateway, merchant).available, 9680);

  const dispute = gateway.createDispute({ paymentId: payment.id, reason: 'fraudulent' });
  assert.equal(dispute.status, 'needs_response');
  assert.deepEqual(funds(gateway, merchant),
    { currency: 'USD', pending: 0, available: -1820, disputed: 10000, fees: 1820, paidOut: 0 });
  assert.equal(gateway.getCard(id).balance, 0); // the cardholder is credited
  assertGatewayError(() => gateway.createDispute({ paymentId: payment.id }), 409, 'already_disputed');
  assertGatewayError(() => gateway.refundPayment(merchant, payment.id), 409, 'invalid_state');

  gateway.submitEvidence(merchant, dispute.id, { text: 'Signed delivery slip.' });
  assert.equal(gateway.getDispute(merchant, dispute.id).status, 'under_review');
  assertGatewayError(() => gateway.submitEvidence(merchant, dispute.id, { text: 'More.' }), 409, 'invalid_state');
  assert.equal(gateway.resolveDispute(dispute.id, { outcome: 'won' }).status, 'won');
  assert.deepEqual(funds(gateway, merchant),
    { currency: 'USD', pending: 0, available: 9680, disputed: 0, fees: 320, paidOut: 0 });
  assert.equal(gateway.getCard(id).balance, 10000);
  assertGatewayError(() => gateway.resolveDispute(dispute.id, { outcome: 'lost' }), 409, 'invalid_state');
  assert.equal(gateway.refundPayment(merchant, payment.id).status, 'refunded');
  assert.equal(gateway.getCard(id).balance, 0);
  assert.deepEqual(eventTypes(gateway).filter((type) => type.startsWith('dispute.')),
    ['dispute.created', 'dispute.updated', 'dispute.closed']);
});

test('disputes are lost by decision, acceptance, evidence or deadline', async (t) => {
  const { gateway, merchant, advance } = setup(t);
  const open = (amount) => gateway.createDispute({ paymentId: pay(gateway, merchant).id, amount });
  assert.equal(gateway.acceptDispute(merchant, open().id).status, 'lost');
  assert.equal(gateway.submitEvidence(merchant, open().id, { text: 'losing_evidence' }).status, 'lost');
  assert.equal(gateway.submitEvidence(merchant, open().id, { text: 'winning_evidence' }).status, 'won');
  assert.equal(gateway.resolveDispute(open().id, { outcome: 'lost' }).status, 'lost');
  const ignored = open(4000);
  await advance(7 * DAY);
  assert.equal(gateway.getDispute(merchant, ignored.id).status, 'lost');
  // Five charges of 9680 net; three full losses and one of 4000, each with a fee of 1500.
  const f = funds(gateway, merchant);
  assert.deepEqual([f.available, f.disputed], [5 * 9680 - 3 * 11500 - 5500, 0]);
  // Only the undisputed part can still be refunded.
  assert.equal(gateway.refundPayment(merchant, ignored.paymentId).amountRefunded, 6000);
  assertGatewayError(() => gateway.refundPayment(merchant, ignored.paymentId), 409, 'invalid_state');

  const auto = pay(gateway, merchant, '4000000000000259');
  assert.equal(gateway.getPayment(merchant, auto.id).amountDisputed, 10000);
  assertGatewayError(() => gateway.createDispute({ paymentId: pay(gateway, merchant, GOOD, { capture: false }).id }), 409, 'invalid_state');
  assertGatewayError(() => gateway.createDispute({ paymentId: pay(gateway, merchant).id, amount: 10001 }), 400, 'invalid_amount');
});

test('the reconciliation report is safe CSV', (t) => {
  const { gateway, merchant, clock } = setup(t);
  const payment = pay(gateway, merchant, GOOD, { description: '=1+1,"x"', metadata: { orderId: '7' } });
  clock.ms += DAY;
  gateway.refundPayment(merchant, payment.id);
  const lines = gateway.reconciliationReport(merchant).trimEnd().split('\r\n');
  assert.equal(lines.length, 3);
  assert.equal(lines[0], 'id,type,createdAt,availableAt,currency,amount,fee,net,paymentId,sourceId,description,metadata');
  assert.match(lines[1], /,charge,.*,USD,10000,320,9680,/);
  assert.ok(lines[1].endsWith(`,"'=1+1,""x""","{""orderId"":""7""}"`));
  assert.match(lines[2], /,refund,.*,USD,-10000,0,-10000,/);
  assert.equal(gateway.reconciliationReport(merchant, { to: '2030-02-01' }).trimEnd().split('\r\n').length, 2);
  assert.equal(gateway.reconciliationReport(merchant, { currency: 'EUR' }).trimEnd().split('\r\n').length, 1);
  assertGatewayError(() => gateway.reconciliationReport(merchant, { from: 'x' }), 400, 'invalid_request');
});

// ---- FX ----------------------------------------------------------------

test('cards that allow it are charged in other currencies with conversion', (t) => {
  const { gateway, merchant } = setup(t);
  const domestic = issue(gateway);
  assert.equal(gateway.createPayment(merchant, { amount: 100, currency: 'EUR', card: domestic.card }).failureCode, 'currency_not_supported');

  const { id, card } = issue(gateway, { internationalPayments: true });
  const payment = gateway.createPayment(merchant, { amount: 999, currency: 'EUR', card });
  assert.deepEqual(payment.fx, { from: 'EUR', to: 'USD', rate: 1 / 0.9, cardAmount: 1110, source: 'open-card-static-sandbox-rates' });
  assert.equal(gateway.getCard(id).balance, 1110);
  for (const amount of [333, 333, 333]) gateway.refundPayment(merchant, payment.id, { amount });
  assert.equal(gateway.getCard(id).balance, 0);
  assert.equal(gateway.createPayment(merchant, { amount: 45001, currency: 'EUR', card }).failureCode, 'insufficient_funds');
  assert.equal(new Gateway({ fxRates: { EUR: 0.5 } }).getFxRates().source, 'operator-configured');
  assert.throws(() => new Gateway({ fxRates: { EUR: 0 } }), /fxRates/);
  assert.throws(() => new Gateway({ fxRates: { USD: 2 } }), /fxRates.*USD/);
  assert.equal(new Gateway({ fxRates: { USD: 1, EUR: 0.5 } }).getFxRates().rates.USD, 1);
});

// ---- Risk rules --------------------------------------------------------

test('risk rules block, require 3-D Secure or flag payments', (t) => {
  const { gateway, merchant, clock } = setup(t);
  const rule = (action, conditions) => gateway.createRiskRule(merchant, { action, conditions });
  rule('block', { countries: ['DE'] });
  const threeDS = rule('require_3ds', { amountAtLeast: 50000, currency: 'USD' });
  rule('review', { scoreAtLeast: 70 });
  const german = pay(gateway, merchant, '4000002760000016');
  assert.deepEqual([german.failureCode, german.risk.country], ['risk_blocked', 'DE']);
  assert.equal(pay(gateway, merchant, '4000002500000003').status, 'captured');
  assert.equal(pay(gateway, merchant, GOOD, { amount: 50000 }).status, 'requires_action');
  assert.equal(pay(gateway, merchant, GOOD, { amount: 50000, currency: 'EUR' }).status, 'captured');
  const flagged = pay(gateway, merchant, '4000000000009235');
  assert.deepEqual([flagged.status, flagged.risk.score, flagged.risk.level, flagged.risk.action], ['captured', 75, 'elevated', 'review']);
  gateway.deleteRiskRule(merchant, threeDS.id);
  assert.equal(pay(gateway, merchant, GOOD, { amount: 50000 }).status, 'captured');

  rule('block', { velocity: { count: 2, windowSeconds: 60 } });
  const statuses = [1, 2, 3].map(() => pay(gateway, merchant, '5555555555554444').status);
  assert.deepEqual(statuses, ['captured', 'captured', 'declined']);
  clock.ms += 60000;
  assert.equal(pay(gateway, merchant, '5555555555554444').status, 'captured');
  for (const conditions of [undefined, {}, { amountAtLeast: 5 }, { countries: ['de'] }, { velocity: { count: 0, windowSeconds: 1 } }, { x: 1 }]) {
    assertGatewayError(() => rule('block', conditions), 400, 'invalid_request');
  }
});

// ---- Subscriptions -----------------------------------------------------

function customerWith(gateway, merchant, number = GOOD) {
  const customer = gateway.createCustomer(merchant, { name: 'Jane', email: 'jane@example.com' });
  const attach = (cardNumber) =>
    gateway.attachPaymentMethod(merchant, customer.id, { token: gateway.createToken(testCard(cardNumber)).id });
  return { customer, attach, method: attach(number) };
}

function subscribe(gateway, merchant, { customer, method }, params = {}) {
  return gateway.createSubscription(merchant, {
    customer: customer.id, paymentMethod: method.id, amount: 3100, currency: 'USD', interval: 'month', ...params,
  });
}

test('months are counted from the anchor date', () => {
  const dates = [1, 2, 3, 13].map((n) => addIntervals('2030-01-31T12:00:00.000Z', 'month', n).toISOString().slice(0, 10));
  assert.deepEqual(dates, ['2030-02-28', '2030-03-31', '2030-04-30', '2031-02-28']);
  assert.equal(addIntervals('2028-02-29T00:00:00.000Z', 'year', 1).toISOString().slice(0, 10), '2029-02-28');
});

test('saved payment methods can be charged again without card details', (t) => {
  const { gateway, merchant } = setup(t);
  const { customer, attach, method } = customerWith(gateway, merchant);
  assert.equal(method.fingerprint, undefined);
  for (let i = 0; i < 2; i += 1) {
    const payment = gateway.createPayment(merchant, { amount: 500, currency: 'USD', paymentMethod: method.id, offSession: true });
    assert.deepEqual([payment.status, payment.customerId], ['captured', customer.id]);
  }
  const secured = attach('4000000000003220');
  const charge = (offSession) => gateway.createPayment(merchant, { amount: 500, currency: 'USD', paymentMethod: secured.id, offSession });
  assert.equal(charge(true).failureCode, 'authentication_required');
  assert.equal(charge(false).status, 'requires_action');
  assertGatewayError(() => attach('4000000000000127'), 402, 'incorrect_cvc');
  assertGatewayError(() => pay(gateway, merchant, GOOD, { offSession: true }), 400, 'invalid_request');
  assertGatewayError(() => pay(gateway, merchant, GOOD, { paymentMethod: method.id }), 400, 'invalid_request');
  const other = gateway.merchants.get(gateway.createMerchant({ name: 'Other' }).merchant.id);
  assertGatewayError(() => gateway.createPayment(other, { amount: 500, currency: 'USD', paymentMethod: method.id }), 404, 'not_found');
  gateway.detachPaymentMethod(merchant, method.id);
  assertGatewayError(() => gateway.createPayment(merchant, { amount: 5, currency: 'USD', paymentMethod: method.id }), 404, 'not_found');
});

test('subscriptions bill each period, honour trials and prorate price changes', async (t) => {
  const { gateway, merchant, advance } = setup(t);
  const saved = customerWith(gateway, merchant);
  const get = (id) => gateway.getSubscription(merchant, id);
  const amounts = (id) => gateway.listInvoices(merchant, { subscription: id }).data.map((i) => i.amount);
  const sub = subscribe(gateway, merchant, saved);
  assert.deepEqual([sub.status, sub.currentPeriodEnd.slice(0, 10)], ['active', '2030-02-28']);
  assertGatewayError(() => gateway.detachPaymentMethod(merchant, saved.method.id), 409, 'payment_method_in_use');

  const trial = subscribe(gateway, merchant, saved, { trialDays: 14, interval: 'week', amount: 700 });
  assert.equal(trial.status, 'trialing');
  assert.deepEqual(amounts(trial.id), []);
  await advance(14 * DAY); // half of the 28-day period of `sub`
  assert.equal(get(trial.id).status, 'active');
  assert.deepEqual(amounts(trial.id), [700]);
  gateway.cancelSubscription(merchant, trial.id);

  assert.equal(gateway.updateSubscription(merchant, sub.id, { amount: 5100 }).prorationBalance, 1000);
  await advance(14 * DAY);
  assert.deepEqual(amounts(sub.id), [3100, 6100]);
  await advance(31 * DAY);
  assert.deepEqual(amounts(sub.id), [3100, 6100, 5100]);
  assert.equal(get(sub.id).currentPeriodEnd.slice(0, 10), '2030-04-30');
  gateway.updateSubscription(merchant, sub.id, { amount: 100, prorate: false });
  await advance(91 * DAY); // catches up on every missed period
  assert.deepEqual(amounts(sub.id), [3100, 6100, 5100, 100, 100, 100]);

  assert.equal(gateway.cancelSubscription(merchant, sub.id, { atPeriodEnd: true }).status, 'active');
  await advance(31 * DAY);
  assert.deepEqual([get(sub.id).status, get(sub.id).cancellationReason], ['canceled', 'requested']);
  assert.equal(amounts(sub.id).length, 6);
  assert.equal(gateway.queryPayments(merchant, { subscription: sub.id }).data.length, 6);
});

test('failed subscription payments follow the dunning schedule', async (t) => {
  const { gateway, merchant, advance } = setup(t);
  const saved = customerWith(gateway, merchant, '4000000000009995');
  const get = (id) => gateway.getSubscription(merchant, id);
  const attempts = (id) => gateway.listInvoices(merchant, { subscription: id }).data[0].attempts.length;
  const sub = subscribe(gateway, merchant, saved);
  assert.equal(sub.status, 'past_due');
  const seen = [];
  for (let day = 1; day <= 9; day += 1) {
    await advance(DAY);
    seen.push(attempts(sub.id));
  }
  assert.deepEqual(seen, [2, 2, 2, 3, 3, 3, 3, 3, 4]); // 1, 3 and 5 days after each failure
  assert.deepEqual([get(sub.id).status, get(sub.id).cancellationReason], ['canceled', 'payment_failed']);
  assert.equal(gateway.listInvoices(merchant, { subscription: sub.id }).data[0].status, 'uncollectible');

  const rescued = subscribe(gateway, merchant, saved);
  gateway.updateSubscription(merchant, rescued.id, { paymentMethod: saved.attach(GOOD).id });
  await advance(DAY);
  assert.equal(get(rescued.id).status, 'active');
  assert.equal(gateway.listInvoices(merchant, { subscription: rescued.id }).data[0].status, 'paid');
});

test('paused subscriptions are not billed until they are resumed', async (t) => {
  const { gateway, merchant, advance } = setup(t);
  const saved = customerWith(gateway, merchant);
  const invoices = () => gateway.listInvoices(merchant).data.length;
  const sub = subscribe(gateway, merchant, saved);
  assert.equal(gateway.pauseSubscription(merchant, sub.id).status, 'paused');
  assertGatewayError(() => gateway.pauseSubscription(merchant, sub.id), 409, 'invalid_state');
  await advance(5 * DAY);
  assert.equal(gateway.resumeSubscription(merchant, sub.id).currentPeriodEnd, sub.currentPeriodEnd);
  assert.equal(invoices(), 1);
  gateway.pauseSubscription(merchant, sub.id);
  await advance(100 * DAY);
  assert.equal(invoices(), 1);
  const resumed = gateway.resumeSubscription(merchant, sub.id);
  assert.equal(invoices(), 2);
  assert.equal(resumed.currentPeriodStart, gateway.now().toISOString());
  assert.equal(gateway.cancelSubscription(merchant, sub.id).status, 'canceled');
  assertGatewayError(() => gateway.resumeSubscription(merchant, sub.id), 409, 'invalid_state');
});

// ---- Hosted checkout ---------------------------------------------------

test('hosted checkout sessions are paid once; links can be paid repeatedly', (t) => {
  const { gateway, merchant, clock } = setup(t);
  const offer = { amount: 2500, currency: 'EUR', description: 'Book', metadata: { orderId: '9' }, successUrl: 'https://shop.example.com/ok' };
  const session = gateway.createCheckoutSession(merchant, offer);
  assert.equal(session.url, `https://pay.example.com/pay/${session.id}`);
  const page = gateway.getHostedCheckout(session.id);
  assert.deepEqual([page.merchantName, page.amount, page.status, page.metadata], ['Shop', 2500, 'open', undefined]);
  assert.equal(gateway.payHostedCheckout(session.id, testCard('4000000000000002')).status, 'declined');

  const pending = gateway.payHostedCheckout(session.id, testCard('4000000000003220'));
  const challengeId = pending.nextAction.url.split('/').pop();
  assert.equal(gateway.getChallenge(challengeId).status, 'pending');
  const done = gateway.completeChallenge(challengeId, { outcome: 'succeeded' });
  assert.deepEqual([done.status, done.successUrl], ['captured', offer.successUrl]);
  const complete = gateway.getCheckoutSession(merchant, session.id);
  assert.equal(complete.status, 'complete');
  assert.deepEqual(gateway.getPayment(merchant, complete.paymentId).metadata, { orderId: '9' });
  assertGatewayError(() => gateway.payHostedCheckout(session.id, testCard(GOOD)), 409, 'invalid_state');

  const link = gateway.createPaymentLink(merchant, offer);
  for (let i = 0; i < 2; i += 1) assert.equal(gateway.payHostedCheckout(link.id, testCard(GOOD)).status, 'captured');
  gateway.deactivatePaymentLink(merchant, link.id);
  assertGatewayError(() => gateway.payHostedCheckout(link.id, testCard(GOOD)), 409, 'invalid_state');

  const tested = gateway.createCheckoutSession(merchant, offer);
  for (let i = 0; i < 10; i += 1) gateway.payHostedCheckout(tested.id, testCard('4000000000000002'));
  assertGatewayError(() => gateway.payHostedCheckout(tested.id, testCard(GOOD)), 409, 'invalid_state');
  const old = gateway.createCheckoutSession(merchant, offer);
  clock.ms += DAY;
  assert.equal(gateway.getHostedCheckout(old.id).status, 'expired');
  assertGatewayError(() => gateway.createCheckoutSession(merchant, { ...offer, successUrl: 'javascript:alert(1)' }), 400, 'invalid_request');
  assertGatewayError(() => gateway.getHostedCheckout('cs_missing'), 404, 'not_found');
});

test('a webhook endpoint that switches protocols does not block deliveries', async (t) => {
  const receiver = http.createServer();
  receiver.on('upgrade', (req, socket) => socket.destroy());
  receiver.on('request', (req, res) => {
    res.socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n');
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => receiver.close());
  const url = `http://127.0.0.1:${receiver.address().port}/`;
  await assert.rejects(sendWebhook({ url, headers: {}, body: '{}', allowPrivate: true, timeoutMs: 2000 }), /switch protocols/);
});

test('card numbers in free text are masked in events, whatever follows them', (t) => {
  const { gateway, merchant } = setup(t);
  const stored = (description, metadata) => {
    gateway.createPayment(merchant, { amount: 100, currency: 'USD', card: testCard(GOOD), description, metadata });
    return JSON.stringify([...gateway.events.values()].at(-1)).replace(/[\s-]/g, '');
  };
  for (const text of [GOOD, `card ${GOOD} 12/30`, '4242 4242 4242 4242 123', `7 ${GOOD}`, '4242-4242-4242-4242-12-2030']) {
    assert.doesNotMatch(stored(text), /4242424242424242/, text);
  }
  assert.doesNotMatch(stored('4242 4242 4242 4242 987'), /987"/);
  assert.doesNotMatch(stored('x', { [GOOD]: 'y' }), /4242424242424242/);
  assert.match(stored('Order 1234567890123456'), /Order1234567890123456/);
});

test('a price change while paused is prorated over the paid period', (t) => {
  const { gateway, merchant } = setup(t);
  const customer = gateway.createCustomer(merchant, {});
  const method = gateway.attachPaymentMethod(merchant, customer.id, { token: gateway.createToken(testCard(GOOD)).id });
  const { id } = gateway.createSubscription(merchant, {
    customer: customer.id, paymentMethod: method.id, amount: 1000, currency: 'USD', interval: 'month',
  });
  gateway.pauseSubscription(merchant, id);
  gateway.updateSubscription(merchant, id, { amount: 5000 });
  assert.equal(gateway.resumeSubscription(merchant, id).prorationBalance, 4000);
});
