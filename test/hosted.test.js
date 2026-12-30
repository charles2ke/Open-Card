'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { Gateway, GatewayError } = require('../src/gateway');
const { Vault } = require('../src/vault');

const CHALLENGE_CARD = '4000008400001280';
const SUCCESS_CARD = '4242424242424242';

function setup(t) {
  const clock = { ms: Date.parse('2030-01-31T12:00:00.000Z') };
  const gateway = new Gateway({
    vault: new Vault(),
    now: () => new Date(clock.ms),
    publicUrl: 'https://pay.example.com',
  });
  const { merchant: { id } } = gateway.createMerchant({ name: 'Shop' });
  const merchant = gateway.merchants.get(id);
  t.after(() => gateway.close());
  return { gateway, merchant, clock };
}

const testCard = (number) => ({ number, expMonth: 12, expYear: 2033, cvc: '123' });

function assertGatewayError(fn, status, code) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof GatewayError, String(err.stack));
    assert.deepEqual([err.status, err.code], [status, code]);
    return true;
  });
}

test('checkout attempt limit counts failed 3-D Secure challenges', (t) => {
  const { gateway, merchant } = setup(t);
  const session = gateway.createCheckoutSession(merchant, { amount: 2500, currency: 'USD' });

  for (let i = 0; i < 10; i += 1) {
    const pending = gateway.payHostedCheckout(session.id, testCard(CHALLENGE_CARD));
    assert.equal(pending.status, 'requires_action');
    const challengeId = pending.nextAction.url.split('/').pop();
    assert.equal(gateway.completeChallenge(challengeId, { outcome: 'failed' }).status, 'declined');
  }

  assertGatewayError(
    () => gateway.payHostedCheckout(session.id, testCard(SUCCESS_CARD)),
    409,
    'invalid_state',
  );
  assert.equal(gateway.getCheckoutSession(merchant, session.id).status, 'expired');
});

test('last pending 3-D Secure challenge can complete after ten attempts', (t) => {
  const { gateway, merchant } = setup(t);
  const session = gateway.createCheckoutSession(merchant, { amount: 2500, currency: 'USD' });

  let pending;
  for (let i = 0; i < 10; i += 1) {
    pending = gateway.payHostedCheckout(
      session.id,
      testCard(i === 9 ? '4000000000003220' : CHALLENGE_CARD),
    );
  }

  assert.equal(pending.status, 'requires_action');
  const challengeId = pending.nextAction.url.split('/').pop();
  assert.equal(gateway.completeChallenge(challengeId, { outcome: 'succeeded' }).status, 'captured');
  assert.equal(gateway.getCheckoutSession(merchant, session.id).status, 'complete');
});

test('retrying after an expired challenge starts a new payment', (t) => {
  const { gateway, merchant, clock } = setup(t);
  const session = gateway.createCheckoutSession(merchant, { amount: 2500, currency: 'USD' });
  const pending = gateway.payHostedCheckout(session.id, testCard('4000000000003220'));
  assert.equal(pending.status, 'requires_action');

  clock.ms += 15 * 60 * 1000 + 1;

  const result = gateway.payHostedCheckout(session.id, testCard(SUCCESS_CARD));
  assert.equal(result.status, 'captured');
  assert.equal(gateway.getCheckoutSession(merchant, session.id).status, 'complete');
});
