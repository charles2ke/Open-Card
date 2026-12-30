'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { Gateway, GatewayError, MAX_FAILED_AUTH_ATTEMPTS, AUTH_LOCKOUT_MS } = require('../src/gateway');
const { Vault } = require('../src/vault');

function setup() {
  const gateway = new Gateway();
  const { merchant, apiKey } = gateway.createMerchant({ name: 'Shop' });
  const issued = gateway.issueCard({ holderName: 'Jane Doe', creditLimit: 10000, currency: 'USD' });
  const cardDetails = { number: issued.number, expMonth: issued.expMonth, expYear: issued.expYear, cvc: issued.cvc };
  return { gateway, merchant, apiKey, issued, cardDetails };
}

function assertGatewayError(fn, status, code) {
  assert.throws(fn, (err) => err instanceof GatewayError && err.status === status && err.code === code);
}

test('vault round-trips encrypted data and rejects tampering', () => {
  const vault = new Vault();
  const enc = vault.encrypt({ number: '4242424242424242' });
  assert.ok(!enc.includes('4242424242424242'));
  assert.deepEqual(vault.decrypt(enc), { number: '4242424242424242' });
  const buf = Buffer.from(enc, 'base64');
  buf[buf.length - 1] ^= 1;
  assert.throws(() => vault.decrypt(buf.toString('base64')));
  assert.throws(() => Vault.keyFromEnv({ OPEN_CARD_VAULT_KEY: 'nothex' }));
});

test('merchants authenticate with their API key only', () => {
  const { gateway, merchant, apiKey } = setup();
  assert.equal(gateway.authenticate(apiKey).id, merchant.id);
  assertGatewayError(() => gateway.authenticate('sk_test_wrong'), 401, 'unauthorized');
  assertGatewayError(() => gateway.authenticate(undefined), 401, 'unauthorized');
});

test('issued Open-Card cards are valid 16-digit numbers in the 99 range', () => {
  const { issued } = setup();
  assert.match(issued.number, /^99\d{14}$/);
  assert.match(issued.cvc, /^\d{3}$/);
  assert.equal(issued.brand, 'opencard');
  assert.equal(issued.available, 10000);
});

test('payment with an Open-Card token is authorized and captured against the issuer', () => {
  const { gateway, merchant, issued, cardDetails } = setup();
  const token = gateway.createToken(cardDetails);
  const payment = gateway.createPayment(merchant, { amount: 2500, currency: 'usd', token: token.id });
  assert.equal(payment.status, 'captured');
  assert.equal(payment.amountCaptured, 2500);
  assert.match(payment.authorizationCode, /^\d{6}$/);
  assert.equal(payment.card.last4, issued.number.slice(-4));
  assert.equal(payment.issuerAccountId, undefined);
  assert.ok(!JSON.stringify(payment).includes(issued.number));
  const account = gateway.getCard(issued.id);
  assert.equal(account.balance, 2500);
  assert.equal(account.available, 7500);
});

test('tokens are single use', () => {
  const { gateway, merchant, cardDetails } = setup();
  const token = gateway.createToken(cardDetails);
  gateway.createPayment(merchant, { amount: 100, currency: 'USD', token: token.id });
  assertGatewayError(
    () => gateway.createPayment(merchant, { amount: 100, currency: 'USD', token: token.id }),
    400,
    'token_already_used',
  );
  assertGatewayError(() => gateway.createPayment(merchant, { amount: 100, currency: 'USD', token: 'tok_x' }), 400, 'invalid_token');
});

test('tokens expire', () => {
  let now = new Date(Date.UTC(2026, 0, 1));
  const gateway = new Gateway({ now: () => now });
  const { merchant } = gateway.createMerchant({ name: 'Shop' });
  const token = gateway.createToken({ number: '4242424242424242', expMonth: 1, expYear: 2030, cvc: '123' });
  now = new Date(now.getTime() + 16 * 60 * 1000);
  assertGatewayError(() => gateway.createPayment(merchant, { amount: 100, currency: 'USD', token: token.id }), 400, 'token_expired');
});

test('expired tokens no longer retain the encrypted card number and CVC', () => {
  let now = new Date(Date.UTC(2026, 0, 1));
  const gateway = new Gateway({ now: () => now });
  const expired = gateway.createToken({ number: '4242424242424242', expMonth: 1, expYear: 2030, cvc: '123' });
  assert.ok(gateway.tokens.get(expired.id).secret);
  now = new Date(now.getTime() + 16 * 60 * 1000);
  const fresh = gateway.createToken({ number: '4242424242424242', expMonth: 1, expYear: 2030, cvc: '123' });
  assert.equal(gateway.tokens.get(expired.id).secret, null);
  assert.ok(gateway.tokens.get(fresh.id).secret);
});

test('a timer erases card data and deletes token records without further requests', () => {
  let now = new Date(Date.UTC(2026, 0, 1));
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  let timer;
  global.setTimeout = (callback, delay) => {
    timer = { callback, delay, unref() { this.unrefed = true; } };
    return timer;
  };
  global.clearTimeout = (oldTimer) => { oldTimer.cancelled = true; };
  try {
    const gateway = new Gateway({ now: () => now });
    const token = gateway.createToken({ number: '4242424242424242', expMonth: 1, expYear: 2030, cvc: '123' });
    assert.equal(timer.delay, 15 * 60 * 1000 + 1);
    assert.equal(timer.unrefed, true);
    assert.ok(gateway.tokens.get(token.id).secret);
    now = new Date(now.getTime() + 1000);
    const later = gateway.createToken({ number: '4242424242424242', expMonth: 1, expYear: 2030, cvc: '123' });
    now = new Date(Date.parse(token.expiresAt) + 1);
    timer.callback();
    assert.equal(gateway.tokens.get(token.id).secret, null);
    assert.ok(gateway.tokens.get(later.id).secret);
    assert.equal(timer.delay, 1000);
    now = new Date(now.getTime() + timer.delay);
    timer.callback();
    assert.equal(gateway.tokens.get(later.id).secret, null);
    assert.equal(gateway.tokenExpiryQueue.length, 0);
    assert.ok(gateway.tokenPurgeTimer);
    const deletionTimer = timer;
    const fresh = gateway.createToken({ number: '4242424242424242', expMonth: 1, expYear: 2030, cvc: '123' });
    assert.equal(deletionTimer.cancelled, true);
    assert.equal(timer.delay, 15 * 60 * 1000 + 1);
    now = new Date(Date.parse(fresh.expiresAt) + 1);
    timer.callback();
    assert.equal(gateway.tokens.get(fresh.id).secret, null);
    now = new Date(Date.parse(token.expiresAt) + 24 * 60 * 60 * 1000 - 60000);
    const earliestTimer = timer;
    const nearDeletion = gateway.createToken({ number: '4242424242424242', expMonth: 1, expYear: 2030, cvc: '123' });
    assert.strictEqual(timer, earliestTimer);
    now = new Date(Date.parse(token.expiresAt) + 24 * 60 * 60 * 1000 + 1);
    timer.callback();
    assert.equal(gateway.tokens.has(token.id), false);
    assert.equal(gateway.tokens.has(later.id), true);
    now = new Date(Date.parse(later.expiresAt) + 24 * 60 * 60 * 1000 + 1);
    timer.callback();
    assert.equal(gateway.tokens.has(later.id), false);
    now = new Date(Date.parse(nearDeletion.expiresAt) + 1);
    timer.callback();
    assert.equal(gateway.tokens.get(nearDeletion.id).secret, null);
    now = new Date(Date.parse(fresh.expiresAt) + 24 * 60 * 60 * 1000 + 1);
    timer.callback();
    assert.equal(gateway.tokens.has(fresh.id), false);
    now = new Date(Date.parse(nearDeletion.expiresAt) + 24 * 60 * 60 * 1000 + 1);
    timer.callback();
    assert.equal(gateway.tokens.size, 0);
    assert.equal(gateway.tokenPurgeTimer, null);
  } finally {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  }
});

test('expiry queue advances without shifting live tokens and compacts after removals', () => {
  let now = new Date(Date.UTC(2026, 0, 1));
  const gateway = new Gateway({ now: () => now });
  const details = { number: '4242424242424242', expMonth: 1, expYear: 2030, cvc: '123' };
  const tokens = [];
  for (let i = 0; i < 4; i += 1) {
    tokens.push(gateway.createToken(details));
    now = new Date(now.getTime() + 1000);
  }
  const queue = gateway.tokenExpiryQueue;
  now = new Date(Date.parse(tokens[0].expiresAt));
  gateway.purgeExpiredTokens();
  assert.ok(gateway.tokens.get(tokens[0].id).secret);
  now = new Date(now.getTime() + 1);
  gateway.purgeExpiredTokens();
  assert.equal(gateway.tokens.get(tokens[0].id).secret, null);
  assert.strictEqual(gateway.tokenExpiryQueue, queue);
  assert.equal(gateway.tokenExpiryHead, 1);
  assert.ok(gateway.tokens.get(tokens[1].id).secret);

  now = new Date(Date.parse(tokens[1].expiresAt) + 1);
  gateway.purgeExpiredTokens();
  assert.notStrictEqual(gateway.tokenExpiryQueue, queue);
  assert.equal(gateway.tokenExpiryHead, 0);
  assert.deepEqual(gateway.tokenExpiryQueue.map((token) => token.id), tokens.slice(2).map((token) => token.id));
  now = new Date(Date.parse(tokens[3].expiresAt) + 1);
  gateway.purgeExpiredTokens();
  assert.equal(gateway.tokenExpiryQueue.length, 0);
  assert.equal(gateway.tokenExpiryHead, 0);
  assert.ok(tokens.every((token) => gateway.tokens.get(token.id).secret === null));
});

test('tokenized cards cannot be charged after their expiry month', () => {
  let now = new Date(Date.UTC(2026, 11, 31, 23, 59));
  const gateway = new Gateway({ now: () => now });
  const { merchant } = gateway.createMerchant({ name: 'Shop' });
  const details = { number: '4242424242424242', expMonth: 12, expYear: 2026, cvc: '123' };
  const validToken = gateway.createToken(details);
  const expiredToken = gateway.createToken(details);
  assert.equal(gateway.createPayment(merchant, { amount: 100, currency: 'USD', token: validToken.id }).status, 'captured');
  now = new Date(Date.UTC(2027, 0, 1));
  assertGatewayError(
    () => gateway.createPayment(merchant, { amount: 100, currency: 'USD', token: expiredToken.id }),
    400,
    'expired_card',
  );
  assert.equal(gateway.listPayments(merchant).length, 1);
});

test('issuer declines: insufficient funds, wrong CVC, blocked card, currency mismatch', () => {
  const { gateway, merchant, issued, cardDetails } = setup();
  let p = gateway.createPayment(merchant, { amount: 10001, currency: 'USD', card: cardDetails });
  assert.equal(p.status, 'declined');
  assert.equal(p.failureCode, 'insufficient_funds');

  const wrongCvc = String((Number(issued.cvc) + 1) % 1000).padStart(3, '0');
  p = gateway.createPayment(merchant, { amount: 100, currency: 'USD', card: { ...cardDetails, cvc: wrongCvc } });
  assert.equal(p.failureCode, 'incorrect_cvc');

  p = gateway.createPayment(merchant, { amount: 100, currency: 'EUR', card: cardDetails });
  assert.equal(p.failureCode, 'currency_not_supported');

  gateway.setCardStatus(issued.id, 'blocked');
  p = gateway.createPayment(merchant, { amount: 100, currency: 'USD', card: cardDetails });
  assert.equal(p.failureCode, 'card_blocked');
  gateway.setCardStatus(issued.id, 'active');
  p = gateway.createPayment(merchant, { amount: 100, currency: 'USD', card: cardDetails });
  assert.equal(p.status, 'captured');
  assert.equal(gateway.getCard(issued.id).balance, 100);
});

test('repeated wrong CVCs block an Open-Card card', () => {
  const { gateway, merchant, issued, cardDetails } = setup();
  const wrongCvc = String((Number(issued.cvc) + 1) % 1000).padStart(3, '0');
  for (let i = 0; i < 5; i += 1) {
    const p = gateway.createPayment(merchant, { amount: 100, currency: 'USD', card: { ...cardDetails, cvc: wrongCvc } });
    assert.equal(p.failureCode, 'incorrect_cvc');
  }
  assert.equal(gateway.getCard(issued.id).status, 'blocked');
  const p = gateway.createPayment(merchant, { amount: 100, currency: 'USD', card: cardDetails });
  assert.equal(p.failureCode, 'card_blocked');
  gateway.setCardStatus(issued.id, 'active');
  assert.equal(gateway.createPayment(merchant, { amount: 100, currency: 'USD', card: cardDetails }).status, 'captured');
});

test('wrong expiry dates count toward blocking an Open-Card card', () => {
  const audit = [];
  const gateway = new Gateway({ onAudit: (entry) => audit.push(entry) });
  const merchant = gateway.createMerchant({ name: 'Shop' }).merchant;
  const issued = gateway.issueCard({ holderName: 'Jane Doe', creditLimit: 10000, currency: 'USD' });
  const cardDetails = { number: issued.number, expMonth: issued.expMonth, expYear: issued.expYear, cvc: issued.cvc };
  const wrongExpiry = { ...cardDetails, expYear: issued.expYear + 1 };
  const wrongCvc = { ...cardDetails, cvc: String((Number(issued.cvc) + 1) % 1000).padStart(3, '0') };

  // A successful authorization resets the counter.
  for (let i = 0; i < 4; i += 1) {
    assert.equal(gateway.createPayment(merchant, { amount: 100, currency: 'USD', card: wrongExpiry }).failureCode, 'card_declined');
  }
  assert.equal(gateway.createPayment(merchant, { amount: 100, currency: 'USD', card: cardDetails }).status, 'captured');

  // Expiry and CVC failures share one limit.
  for (let i = 0; i < 2; i += 1) {
    assert.equal(gateway.createPayment(merchant, { amount: 100, currency: 'USD', card: wrongCvc }).failureCode, 'incorrect_cvc');
  }
  for (let i = 0; i < 3; i += 1) {
    assert.equal(gateway.createPayment(merchant, { amount: 100, currency: 'USD', card: wrongExpiry }).failureCode, 'card_declined');
  }
  assert.equal(gateway.getCard(issued.id).status, 'blocked');
  assert.equal(gateway.createPayment(merchant, { amount: 100, currency: 'USD', card: cardDetails }).failureCode, 'card_blocked');
  assert.deepEqual(
    audit.filter((e) => e.type === 'card.status_changed').map(({ status, reason }) => ({ status, reason })),
    [{ status: 'blocked', reason: 'too_many_failed_expiry' }],
  );
});

test('unknown Open-Card numbers are declined', () => {
  const { gateway, merchant } = setup();
  const p = gateway.createPayment(merchant, {
    amount: 100,
    currency: 'USD',
    card: { number: '9900000000000002', expMonth: 12, expYear: 2099, cvc: '123' },
  });
  assert.equal(p.failureCode, 'card_declined');
});

test('external network simulator approves regular cards and declines test cards', () => {
  const { gateway, merchant } = setup();
  const base = { expMonth: 12, expYear: 2099, cvc: '123' };
  assert.equal(gateway.createPayment(merchant, { amount: 100, currency: 'USD', card: { ...base, number: '4242424242424242' } }).status, 'captured');
  assert.equal(gateway.createPayment(merchant, { amount: 100, currency: 'USD', card: { ...base, number: '5555555555554444' } }).status, 'captured');
  const declined = gateway.createPayment(merchant, { amount: 100, currency: 'USD', card: { ...base, number: '4000000000009995' } });
  assert.equal(declined.status, 'declined');
  assert.equal(declined.failureCode, 'insufficient_funds');
});

test('authorize then partial capture releases the remaining hold', () => {
  const { gateway, merchant, issued, cardDetails } = setup();
  const auth = gateway.createPayment(merchant, { amount: 4000, currency: 'USD', card: cardDetails, capture: false });
  assert.equal(auth.status, 'authorized');
  assert.equal(gateway.getCard(issued.id).held, 4000);
  assert.equal(gateway.getCard(issued.id).available, 6000);
  assertGatewayError(() => gateway.capturePayment(merchant, auth.id, { amount: 5000 }), 400, 'invalid_amount');
  const captured = gateway.capturePayment(merchant, auth.id, { amount: 3000 });
  assert.equal(captured.amountCaptured, 3000);
  const account = gateway.getCard(issued.id);
  assert.equal(account.held, 0);
  assert.equal(account.balance, 3000);
  assertGatewayError(() => gateway.capturePayment(merchant, auth.id), 409, 'invalid_state');
});

test('void releases an authorization hold', () => {
  const { gateway, merchant, issued, cardDetails } = setup();
  const auth = gateway.createPayment(merchant, { amount: 4000, currency: 'USD', card: cardDetails, capture: false });
  const voided = gateway.voidPayment(merchant, auth.id);
  assert.equal(voided.status, 'voided');
  assert.equal(gateway.getCard(issued.id).available, 10000);
  assertGatewayError(() => gateway.voidPayment(merchant, auth.id), 409, 'invalid_state');
  assertGatewayError(() => gateway.refundPayment(merchant, auth.id), 409, 'invalid_state');
});

test('partial and full refunds credit the cardholder and update merchant balance', () => {
  const { gateway, merchant, issued, cardDetails } = setup();
  const p = gateway.createPayment(merchant, { amount: 5000, currency: 'USD', card: cardDetails });
  let r = gateway.refundPayment(merchant, p.id, { amount: 2000, reason: 'damaged' });
  assert.equal(r.status, 'partially_refunded');
  assert.equal(r.refunds.length, 1);
  assertGatewayError(() => gateway.refundPayment(merchant, p.id, { amount: 3001 }), 400, 'invalid_amount');
  r = gateway.refundPayment(merchant, p.id);
  assert.equal(r.status, 'refunded');
  assert.equal(r.amountRefunded, 5000);
  assert.equal(gateway.getCard(issued.id).balance, 0);
  assert.deepEqual(gateway.getBalance(merchant).balances, [{ currency: 'USD', captured: 5000, refunded: 5000, net: 0 }]);
});

test('merchants cannot see each other\'s payments', () => {
  const { gateway, merchant, cardDetails } = setup();
  const other = gateway.createMerchant({ name: 'Other' }).merchant;
  const p = gateway.createPayment(merchant, { amount: 100, currency: 'USD', card: cardDetails });
  assertGatewayError(() => gateway.getPayment(other, p.id), 404, 'not_found');
  assertGatewayError(() => gateway.refundPayment(other, p.id), 404, 'not_found');
  assert.equal(gateway.listPayments(other).length, 0);
  assert.equal(gateway.listPayments(merchant).length, 1);
});

test('idempotency keys return the original payment and reject different parameters', () => {
  const { gateway, merchant, issued, cardDetails } = setup();
  const params = { amount: 700, currency: 'USD', card: cardDetails };
  const first = gateway.createPayment(merchant, params, { idempotencyKey: 'order-1' });
  const second = gateway.createPayment(merchant, params, { idempotencyKey: 'order-1' });
  assert.equal(first.id, second.id);
  const reordered = {
    card: { cvc: cardDetails.cvc, expYear: cardDetails.expYear, expMonth: cardDetails.expMonth, number: cardDetails.number },
    currency: 'USD',
    amount: 700,
  };
  assert.equal(gateway.createPayment(merchant, reordered, { idempotencyKey: 'order-1' }).id, first.id);
  assert.equal(gateway.getCard(issued.id).balance, 700);
  assertGatewayError(
    () => gateway.createPayment(merchant, { ...params, amount: 800 }, { idempotencyKey: 'order-1' }),
    409,
    'idempotency_conflict',
  );
  // The CVC is not part of the stored request fingerprint (PCI-DSS 3.3.1), so a
  // replay with a different CVC returns the original payment without a new charge.
  assert.equal(
    gateway.createPayment(merchant, { ...reordered, card: { ...reordered.card, cvc: '0000' } }, { idempotencyKey: 'order-1' }).id,
    first.id,
  );
  assert.equal(gateway.getCard(issued.id).balance, 700);
  assertGatewayError(
    () => gateway.createPayment(merchant, { ...params, card: { ...cardDetails, number: '4242424242424242' } }, { idempotencyKey: 'order-1' }),
    409,
    'idempotency_conflict',
  );
});

test('audit sink failures do not interrupt payments or idempotent retries', () => {
  const { gateway, merchant, issued, cardDetails } = setup();
  gateway.onAudit = () => { throw new Error('audit sink unavailable'); };
  const params = { amount: 700, currency: 'USD', card: cardDetails };
  const first = gateway.createPayment(merchant, params, { idempotencyKey: 'order-1' });
  const retry = gateway.createPayment(merchant, params, { idempotencyKey: 'order-1' });

  assert.equal(first.status, 'captured');
  assert.deepEqual(retry, first);
  assert.equal(gateway.listPayments(merchant).length, 1);
  assert.equal(gateway.getCard(issued.id).balance, 700);
  assert.equal(gateway.getCard(issued.id).available, 9300);
  assert.ok(gateway.auditLog.some((entry) => entry.type === 'payment.authorized' && entry.paymentId === first.id));
  assert.ok(gateway.auditLog.some((entry) => entry.type === 'payment.captured' && entry.paymentId === first.id));
  assertGatewayError(() => gateway.authenticate('invalid'), 401, 'unauthorized');
});

test('idempotency canonicalizes objects inside arrays without changing array order', () => {
  const { gateway, merchant, cardDetails } = setup();
  const params = { amount: 100, currency: 'USD', card: cardDetails, tags: [{ b: 2, a: 1 }, 'x'] };
  const first = gateway.createPayment(merchant, params, { idempotencyKey: 'nested' });
  const reordered = { ...params, tags: [{ a: 1, b: 2 }, 'x'] };
  assert.equal(gateway.createPayment(merchant, reordered, { idempotencyKey: 'nested' }).id, first.id);
  assertGatewayError(
    () => gateway.createPayment(merchant, { ...reordered, tags: ['x', { a: 1, b: 2 }] }, { idempotencyKey: 'nested' }),
    409,
    'idempotency_conflict',
  );
});

test('idempotency compares metadata named cvc without retaining the card CVC', () => {
  const { gateway, merchant, cardDetails } = setup();
  const params = { amount: 100, currency: 'USD', card: cardDetails, metadata: { cvc: 'order-a' } };
  const payment = gateway.createPayment(merchant, params, { idempotencyKey: 'metadata-cvc' });
  assert.equal(gateway.createPayment(merchant, {
    ...params, card: { ...cardDetails, cvc: '999' },
  }, { idempotencyKey: 'metadata-cvc' }).id, payment.id);
  assertGatewayError(
    () => gateway.createPayment(merchant, { ...params, metadata: { cvc: 'order-b' } }, { idempotencyKey: 'metadata-cvc' }),
    409,
    'idempotency_conflict',
  );
});

test('input validation', () => {
  const { gateway, merchant, cardDetails } = setup();
  assertGatewayError(() => gateway.createPayment(merchant, { amount: 0, currency: 'USD', card: cardDetails }), 400, 'invalid_amount');
  assertGatewayError(() => gateway.createPayment(merchant, { amount: 1.5, currency: 'USD', card: cardDetails }), 400, 'invalid_amount');
  assertGatewayError(() => gateway.createPayment(merchant, { amount: 100, currency: 'XYZ', card: cardDetails }), 400, 'invalid_currency');
  assertGatewayError(() => gateway.createPayment(merchant, { amount: 100, currency: 'USD' }), 400, 'invalid_request');
  assertGatewayError(
    () => gateway.createPayment(merchant, { amount: 100, currency: 'USD', card: cardDetails, capture: 'yes' }),
    400,
    'invalid_request',
  );
  assertGatewayError(() => gateway.createMerchant({}), 400, 'invalid_request');
  assertGatewayError(() => gateway.issueCard({ holderName: 'A', creditLimit: -1 }), 400, 'invalid_amount');
  assertGatewayError(() => gateway.createToken({ number: '123' }), 400, 'invalid_number');
});

test('security-relevant events are written to the audit trail without card data or API keys', () => {
  const events = [];
  const gateway = new Gateway({ onAudit: (entry) => events.push(entry) });
  const { merchant, apiKey } = gateway.createMerchant({ name: 'Shop' });
  const issued = gateway.issueCard({ holderName: 'Jane Doe', creditLimit: 10000, currency: 'USD' });
  const cardDetails = { number: issued.number, expMonth: issued.expMonth, expYear: issued.expYear, cvc: issued.cvc };
  assert.throws(() => gateway.authenticate('sk_test_wrong'));
  const token = gateway.createToken(cardDetails);
  const paid = gateway.createPayment(merchant, { amount: 1000, currency: 'USD', token: token.id });
  gateway.refundPayment(merchant, paid.id, { amount: 100 });
  const held = gateway.createPayment(merchant, { amount: 100, currency: 'USD', card: cardDetails, capture: false });
  gateway.voidPayment(merchant, held.id);
  const wrongCvc = issued.cvc === '000' ? '111' : '000';
  for (let i = 0; i < 5; i += 1) {
    gateway.createPayment(merchant, { amount: 100, currency: 'USD', card: { ...cardDetails, cvc: wrongCvc } });
  }
  gateway.setCardStatus(issued.id, 'active');

  assert.deepEqual(events, gateway.auditLog);
  const types = events.map((e) => e.type);
  for (const type of [
    'merchant.created',
    'card.issued',
    'auth.failed',
    'token.created',
    'payment.authorized',
    'payment.captured',
    'payment.refunded',
    'payment.voided',
    'payment.declined',
  ]) {
    assert.ok(types.includes(type), `missing ${type}`);
  }
  const statusChanges = events.filter((e) => e.type === 'card.status_changed');
  assert.deepEqual(
    statusChanges.map(({ status, reason }) => ({ status, reason })),
    [
      { status: 'blocked', reason: 'too_many_failed_cvc' },
      { status: 'active', reason: 'requested' },
    ],
  );
  for (const entry of events) {
    assert.match(entry.id, /^evt_/);
    assert.ok(!Number.isNaN(Date.parse(entry.at)));
  }
  const serialized = JSON.stringify(events);
  assert.ok(!serialized.includes(issued.number));
  assert.ok(!serialized.includes(apiKey));
  assert.ok(!serialized.includes('sk_test_wrong'));
  assert.ok(!/"cvc"/.test(serialized));
});

test('a source address is locked out after too many failed authentication attempts', () => {
  let now = new Date(Date.UTC(2026, 0, 1));
  const gateway = new Gateway({ now: () => now });
  const { merchant, apiKey } = gateway.createMerchant({ name: 'Shop' });
  const attacker = (fn) => gateway.runInContext({ source: '203.0.113.9' }, fn);
  for (let i = 0; i < MAX_FAILED_AUTH_ATTEMPTS; i += 1) {
    assertGatewayError(() => attacker(() => gateway.authenticate('sk_test_wrong')), 401, 'unauthorized');
  }
  // Locked out, even with a valid key; other sources are not affected.
  assertGatewayError(() => attacker(() => gateway.authenticate(apiKey)), 429, 'too_many_attempts');
  assert.equal(gateway.runInContext({ source: '198.51.100.1' }, () => gateway.authenticate(apiKey)).id, merchant.id);
  const lockouts = gateway.auditLog.filter((e) => e.type === 'auth.locked_out');
  assert.equal(lockouts.length, 1);
  assert.equal(lockouts[0].source, '203.0.113.9');

  now = new Date(now.getTime() + AUTH_LOCKOUT_MS + 1);
  assert.equal(attacker(() => gateway.authenticate(apiKey)).id, merchant.id);
  assertGatewayError(() => attacker(() => gateway.authenticate('sk_test_wrong')), 401, 'unauthorized');
});

test('failed authentication attempts outside the lockout window are not counted together', () => {
  let now = new Date(Date.UTC(2026, 0, 1));
  const gateway = new Gateway({ now: () => now });
  const { apiKey } = gateway.createMerchant({ name: 'Shop' });
  for (let i = 0; i < MAX_FAILED_AUTH_ATTEMPTS - 1; i += 1) {
    assert.throws(() => gateway.authenticate('sk_test_wrong'));
  }
  now = new Date(now.getTime() + AUTH_LOCKOUT_MS + 1);
  assert.throws(() => gateway.authenticate('sk_test_wrong'));
  assert.ok(gateway.authenticate(apiKey));
});

test('lockout counts failures across a rolling window', () => {
  let now = new Date(Date.UTC(2026, 0, 1));
  const gateway = new Gateway({ now: () => now, issuerKey: 'a'.repeat(32) });
  const { apiKey } = gateway.createMerchant({ name: 'Shop' });
  assertGatewayError(() => gateway.authenticate('wrong'), 401, 'unauthorized');
  now = new Date(now.getTime() + AUTH_LOCKOUT_MS - 1000);
  for (let i = 0; i < MAX_FAILED_AUTH_ATTEMPTS - 2; i += 1) {
    assertGatewayError(() => gateway.authenticateIssuer('wrong'), 401, 'unauthorized');
  }
  now = new Date(now.getTime() + 1001);
  assertGatewayError(() => gateway.authenticate('wrong'), 401, 'unauthorized');
  assert.ok(gateway.authenticate(apiKey));
  assertGatewayError(() => gateway.authenticateIssuer('wrong'), 401, 'unauthorized');
  assertGatewayError(() => gateway.authenticate(apiKey), 429, 'too_many_attempts');
});

test('active lockouts survive capacity pressure and new sources fail closed', () => {
  let now = new Date(Date.UTC(2026, 0, 1));
  const gateway = new Gateway({ now: () => now });
  const { apiKey } = gateway.createMerchant({ name: 'Shop' });
  const source = (address, fn) => gateway.runInContext({ source: address }, fn);
  for (let i = 0; i < MAX_FAILED_AUTH_ATTEMPTS; i += 1) {
    assertGatewayError(() => source('locked', () => gateway.authenticate('wrong')), 401, 'unauthorized');
  }
  for (let i = 0; i < 9999; i += 1) {
    gateway.authFailures.set(`source-${i}`, { failures: [now.getTime()], lockedUntil: 0 });
  }
  assertGatewayError(() => source('new', () => gateway.authenticate('wrong')), 401, 'unauthorized');
  assert.equal(gateway.authFailures.size, 10000);
  assert.equal(gateway.authFailures.has('source-0'), false);
  assertGatewayError(() => source('locked', () => gateway.authenticate(apiKey)), 429, 'too_many_attempts');
  for (const record of gateway.authFailures.values()) record.lockedUntil = now.getTime() + AUTH_LOCKOUT_MS;
  assertGatewayError(() => source('untracked', () => gateway.authenticate(apiKey)), 429, 'too_many_attempts');
  assert.equal(gateway.authFailures.size, 10000);
  now = new Date(now.getTime() + AUTH_LOCKOUT_MS);
  assert.ok(source('untracked', () => gateway.authenticate(apiKey)));
  assertGatewayError(() => source('untracked', () => gateway.authenticate('wrong')), 401, 'unauthorized');
  assert.equal(gateway.authFailures.size, 10000);
});

test('card administration requires the issuer key when one is configured', () => {
  assert.throws(() => new Gateway({ issuerKey: 'short' }), /at least 32/);
  for (const invalid of [' ', '\t', '\n', '\x7f', 'é']) {
    assert.throws(() => new Gateway({ issuerKey: 'a'.repeat(32) + invalid }), /printable non-space ASCII/);
  }
  assert.doesNotThrow(() => new Gateway({ issuerKey: '!'.repeat(31) + '~' }));
  const open = new Gateway();
  assert.equal(open.authenticateIssuer(undefined), undefined);

  const issuerKey = 'ik_test_' + 'a'.repeat(32);
  const gateway = new Gateway({ issuerKey });
  assert.equal(gateway.authenticateIssuer(issuerKey), undefined);
  assertGatewayError(() => gateway.authenticateIssuer(undefined), 401, 'unauthorized');
  assertGatewayError(() => gateway.authenticateIssuer('ik_test_wrong'), 401, 'unauthorized');
  const failures = gateway.auditLog.filter((e) => e.type === 'auth.failed');
  assert.deepEqual(failures.map(({ reason, scope }) => ({ reason, scope })), [
    { reason: 'missing_issuer_key', scope: 'issuer' },
    { reason: 'invalid_issuer_key', scope: 'issuer' },
  ]);
  assert.ok(!JSON.stringify(gateway.auditLog).includes(issuerKey));
});

test('audit entries include the source address of the request', () => {
  const gateway = new Gateway();
  gateway.runInContext({ source: '192.0.2.7' }, () => gateway.createMerchant({ name: 'Shop' }));
  gateway.createMerchant({ name: 'Other' });
  assert.equal(gateway.auditLog[0].source, '192.0.2.7');
  assert.equal('source' in gateway.auditLog[1], false);
});

test('token records are deleted a day after they expire', () => {
  let now = new Date(Date.UTC(2026, 0, 1));
  const gateway = new Gateway({ now: () => now });
  const { merchant } = gateway.createMerchant({ name: 'Shop' });
  const old = gateway.createToken({ number: '4242424242424242', expMonth: 1, expYear: 2030, cvc: '123' });
  now = new Date(Date.parse(old.expiresAt) + 60 * 60 * 1000);
  assertGatewayError(() => gateway.createPayment(merchant, { amount: 100, currency: 'USD', token: old.id }), 400, 'token_expired');
  now = new Date(Date.parse(old.expiresAt) + 24 * 60 * 60 * 1000 + 1);
  const fresh = gateway.createToken({ number: '4242424242424242', expMonth: 1, expYear: 2030, cvc: '123' });
  assert.equal(gateway.tokens.has(old.id), false);
  assert.ok(gateway.tokens.get(fresh.id).secret);
  assertGatewayError(() => gateway.createPayment(merchant, { amount: 100, currency: 'USD', token: old.id }), 400, 'invalid_token');
});
