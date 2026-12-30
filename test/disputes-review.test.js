'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Gateway, GatewayError } = require('../src/gateway');

test('overdue disputes are lost before merchant responses are accepted', (t) => {
  const clock = { now: new Date('2030-01-01T00:00:00.000Z') };
  const gateway = new Gateway({ now: () => new Date(clock.now) });
  t.after(() => gateway.close());

  const { merchant: { id } } = gateway.createMerchant({ name: 'Shop' });
  const merchant = gateway.merchants.get(id);
  const payment = gateway.createPayment(merchant, {
    amount: 1000,
    currency: 'USD',
    card: { number: '4242424242424242', expMonth: 12, expYear: 2033, cvc: '123' },
  });
  const dispute = gateway.createDispute({ paymentId: payment.id });

  // Simulate a restart with an overdue dispute before the scheduler runs.
  clock.now = new Date(dispute.evidenceDueAt);
  assert.throws(
    () => gateway.submitEvidence(merchant, dispute.id, { text: 'winning_evidence' }),
    (error) => error instanceof GatewayError && error.status === 409 && error.code === 'invalid_state',
  );
  assert.equal(gateway.getDispute(merchant, dispute.id).status, 'lost');
  assert.equal(gateway.getDispute(merchant, dispute.id).evidence, null);
});
