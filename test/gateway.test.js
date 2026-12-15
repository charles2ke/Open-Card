'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { Gateway, GatewayError } = require('../src/gateway');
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
  assertGatewayError(
    () => gateway.createPayment(merchant, { ...reordered, card: { ...reordered.card, cvc: '0000' } }, { idempotencyKey: 'order-1' }),
    409,
    'idempotency_conflict',
  );
});

test('idempotency canonicalizes objects inside arrays without changing array order', () => {
  const { gateway, merchant, cardDetails } = setup();
  const params = { amount: 100, currency: 'USD', card: cardDetails, metadata: [{ b: 2, a: 1 }, 'x'] };
  const first = gateway.createPayment(merchant, params, { idempotencyKey: 'nested' });
  const reordered = { ...params, metadata: [{ a: 1, b: 2 }, 'x'] };
  assert.equal(gateway.createPayment(merchant, reordered, { idempotencyKey: 'nested' }).id, first.id);
  assertGatewayError(
    () => gateway.createPayment(merchant, { ...reordered, metadata: ['x', { a: 1, b: 2 }] }, { idempotencyKey: 'nested' }),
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
