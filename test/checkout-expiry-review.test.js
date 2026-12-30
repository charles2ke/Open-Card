'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Gateway, GatewayError } = require('../src/gateway');
const { Vault } = require('../src/vault');

const card = { number: '4000000000003220', expMonth: 12, expYear: 2033, cvc: '123' };
const offer = { amount: 2500, currency: 'USD' };
const minute = 60 * 1000;

function setup(t) {
  const clock = { ms: Date.parse('2030-01-01T12:00:00Z') };
  const gateway = new Gateway({ vault: new Vault(), now: () => new Date(clock.ms) });
  const { merchant: { id } } = gateway.createMerchant({ name: 'Shop' });
  const merchant = gateway.merchants.get(id);
  t.after(() => gateway.close());
  return { gateway, merchant, clock };
}

for (const endpoint of ['challenge', 'merchant']) {
  for (const refreshFirst of [false, true]) {
    test(`${endpoint} cannot complete a checkout challenge at expiry (refreshed: ${refreshFirst})`, (t) => {
      const { gateway, merchant, clock } = setup(t);
      const session = gateway.createCheckoutSession(merchant, offer);
      clock.ms = Date.parse(session.expiresAt) - minute;
      const pending = gateway.payHostedCheckout(session.id, card);
      const challengeId = pending.nextAction.url.split('/').pop();
      const paymentId = gateway.getCheckoutSession(merchant, session.id).paymentId;

      clock.ms = Date.parse(session.expiresAt);
      if (refreshFirst) assert.equal(gateway.getHostedCheckout(session.id).status, 'expired');
      const complete = endpoint === 'challenge'
        ? () => gateway.completeChallenge(challengeId, { outcome: 'succeeded' })
        : () => gateway.authenticatePayment(merchant, paymentId, { outcome: 'succeeded' });
      assert.throws(complete, (err) => err instanceof GatewayError && err.status === 409 && err.code === 'invalid_state');
      const payment = gateway.getPayment(merchant, paymentId);
      assert.equal(payment.status, 'declined');
      assert.equal(payment.failureCode, 'authentication_expired');
      assert.equal(payment.amountCaptured, 0);
      assert.equal(gateway.getChallenge(challengeId).status, 'expired');
      assert.equal(gateway.getCheckoutSession(merchant, session.id).status, 'expired');
      const eventTypes = [...gateway.events.values()].map((event) => event.type);
      assert.ok(!eventTypes.includes('payment.authorized'));
      assert.ok(!eventTypes.includes('payment.captured'));
      assert.ok(!eventTypes.includes('checkout.session.completed'));
    });
  }
}

test('checkout challenge can complete immediately before the session deadline', (t) => {
  const { gateway, merchant, clock } = setup(t);
  const session = gateway.createCheckoutSession(merchant, offer);
  clock.ms = Date.parse(session.expiresAt) - minute;
  const pending = gateway.payHostedCheckout(session.id, card);
  clock.ms = Date.parse(session.expiresAt) - 1;
  assert.equal(gateway.completeChallenge(pending.nextAction.url.split('/').pop(), { outcome: 'succeeded' }).status, 'captured');
  assert.equal(gateway.getCheckoutSession(merchant, session.id).status, 'complete');
});

test('rejecting an eleventh attempt does not cancel the last pending challenge', (t) => {
  const { gateway, merchant } = setup(t);
  const session = gateway.createCheckoutSession(merchant, offer);
  let pending;
  for (let i = 0; i < 10; i += 1) pending = gateway.payHostedCheckout(session.id, card);
  assert.throws(() => gateway.payHostedCheckout(session.id, card),
    (err) => err instanceof GatewayError && err.status === 409 && err.code === 'invalid_state');
  assert.equal(gateway.completeChallenge(pending.nextAction.url.split('/').pop(), { outcome: 'succeeded' }).status, 'captured');
  assert.equal(gateway.getCheckoutSession(merchant, session.id).status, 'complete');
});

test('a payment link challenge is not subject to checkout session expiry', (t) => {
  const { gateway, merchant, clock } = setup(t);
  const link = gateway.createPaymentLink(merchant, offer);
  const pending = gateway.payHostedCheckout(link.id, card);
  clock.ms += minute;
  assert.equal(gateway.completeChallenge(pending.nextAction.url.split('/').pop(), { outcome: 'succeeded' }).status, 'captured');
});
