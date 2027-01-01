'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Gateway } = require('../src/gateway');

function createSubscription(gateway, merchant, number) {
  const customer = gateway.createCustomer(merchant, {});
  const token = gateway.createToken({
    number, expMonth: 12, expYear: 2033, cvc: '123',
  });
  const method = gateway.attachPaymentMethod(merchant, customer.id, { token: token.id });
  return gateway.createSubscription(merchant, {
    customer: customer.id,
    paymentMethod: method.id,
    amount: 1000,
    currency: 'USD',
    interval: 'month',
  });
}

test('period-end cancellation cancels paused and past-due subscriptions', async (t) => {
  const clock = { now: new Date('2030-01-31T12:00:00.000Z') };
  const gateway = new Gateway({ now: () => new Date(clock.now) });
  t.after(() => gateway.close());

  const { merchant: { id } } = gateway.createMerchant({ name: 'Shop' });
  const merchant = gateway.merchants.get(id);
  const paused = createSubscription(gateway, merchant, '4242424242424242');
  gateway.pauseSubscription(merchant, paused.id);
  gateway.updateSubscription(merchant, paused.id, { cancelAtPeriodEnd: true });

  const pastDue = createSubscription(gateway, merchant, '4000000000009995');
  assert.equal(pastDue.status, 'past_due');
  gateway.updateSubscription(merchant, pastDue.id, { cancelAtPeriodEnd: true });
  const invoice = gateway.invoices.get(pastDue.openInvoiceId);
  assert.equal(invoice.attempts.length, 1);

  clock.now = new Date(paused.currentPeriodEnd);
  await gateway.runDueJobs();

  for (const id of [paused.id, pastDue.id]) {
    const subscription = gateway.getSubscription(merchant, id);
    assert.equal(subscription.status, 'canceled');
    assert.equal(subscription.cancellationReason, 'requested');
  }
  assert.equal(invoice.status, 'void');
  assert.equal(invoice.nextAttemptAt, null);
  assert.equal(invoice.attempts.length, 1);

  const canceled = [paused.id, pastDue.id].map((id) => gateway.getSubscription(merchant, id));
  const canceledEvents = () => [...gateway.events.values()].filter((event) => event.type === 'subscription.canceled').length;
  assert.equal(canceledEvents(), 2);
  clock.now = new Date(clock.now.getTime() + 1000);
  await gateway.runDueJobs();
  await gateway.runDueJobs();
  assert.deepEqual([paused.id, pastDue.id].map((id) => gateway.getSubscription(merchant, id)), canceled);
  assert.equal(canceledEvents(), 2);
});

test('period-end cancellation does not overwrite an earlier payment failure cancellation', async (t) => {
  const clock = { now: new Date('2030-01-31T12:00:00.000Z') };
  const gateway = new Gateway({ now: () => new Date(clock.now) });
  t.after(() => gateway.close());

  const { merchant: { id } } = gateway.createMerchant({ name: 'Shop' });
  const merchant = gateway.merchants.get(id);
  const sub = createSubscription(gateway, merchant, '4000000000009995');
  gateway.cancelSubscription(merchant, sub.id, { atPeriodEnd: true });

  for (const days of [1, 3, 5]) {
    clock.now = new Date(clock.now.getTime() + days * 24 * 60 * 60 * 1000);
    await gateway.runDueJobs();
  }
  const canceled = gateway.getSubscription(merchant, sub.id);
  assert.equal(canceled.status, 'canceled');
  assert.equal(canceled.cancellationReason, 'payment_failed');
  assert.equal(canceled.cancelAtPeriodEnd, true);
  const canceledEvents = () => [...gateway.events.values()].filter((event) => event.type === 'subscription.canceled').length;
  assert.equal(canceledEvents(), 1);

  clock.now = new Date(sub.currentPeriodEnd);
  await gateway.runDueJobs();
  clock.now = new Date(clock.now.getTime() + 1000);
  await gateway.runDueJobs();
  assert.deepEqual(gateway.getSubscription(merchant, sub.id), canceled);
  assert.equal(canceledEvents(), 1);
});

test('opposite half-period price changes cancel after symmetric proration rounding', (t) => {
  const clock = { now: new Date('2030-01-31T12:00:00.000Z') };
  const gateway = new Gateway({ now: () => new Date(clock.now) });
  t.after(() => gateway.close());

  const { merchant: { id } } = gateway.createMerchant({ name: 'Shop' });
  const merchant = gateway.merchants.get(id);
  const sub = createSubscription(gateway, merchant, '4242424242424242');
  const periodStart = Date.parse(sub.currentPeriodStart);
  const periodEnd = Date.parse(sub.currentPeriodEnd);
  clock.now = new Date(periodStart + (periodEnd - periodStart) / 2);

  assert.equal(gateway.updateSubscription(merchant, sub.id, { amount: 1001 }).prorationBalance, 1);
  assert.equal(gateway.updateSubscription(merchant, sub.id, { amount: 1000 }).prorationBalance, 0);
});

test('a price change bills overdue periods at the old price first', async (t) => {
  const clock = { now: new Date('2030-01-01T12:00:00.000Z') };
  const gateway = new Gateway({ now: () => new Date(clock.now) });
  t.after(() => gateway.close());

  const { merchant: { id } } = gateway.createMerchant({ name: 'Shop' });
  const merchant = gateway.merchants.get(id);
  const monthly = createSubscription(gateway, merchant, '4242424242424242');
  const daily = gateway.createSubscription(merchant, {
    customer: monthly.customerId, paymentMethod: monthly.paymentMethodId, amount: 1000, currency: 'USD', interval: 'day',
  });
  const amounts = () => gateway.listInvoices(merchant, { subscription: daily.id }).data.map((i) => i.amount).sort();

  clock.now = new Date(clock.now.getTime() + 2.5 * 24 * 60 * 60 * 1000);
  const updated = gateway.updateSubscription(merchant, daily.id, { amount: 2000 });
  assert.deepEqual(amounts(), [1000, 1000, 1000]);
  assert.equal(updated.prorationBalance, 500);

  await gateway.runDueJobs();
  assert.deepEqual(amounts(), [1000, 1000, 1000]);
});

test('a price change is rejected once an overdue period-end cancellation applies', (t) => {
  const clock = { now: new Date('2030-01-31T12:00:00.000Z') };
  const gateway = new Gateway({ now: () => new Date(clock.now) });
  t.after(() => gateway.close());

  const { merchant: { id } } = gateway.createMerchant({ name: 'Shop' });
  const merchant = gateway.merchants.get(id);
  const sub = createSubscription(gateway, merchant, '4242424242424242');
  gateway.cancelSubscription(merchant, sub.id, { atPeriodEnd: true });

  clock.now = new Date(sub.currentPeriodEnd);
  assert.throws(() => gateway.updateSubscription(merchant, sub.id, { amount: 2000 }), { code: 'invalid_state' });
  const canceled = gateway.getSubscription(merchant, sub.id);
  assert.equal(canceled.status, 'canceled');
  assert.equal(canceled.amount, 1000);
});

test('a replacement payment method is used for retries that are due during a price change', (t) => {
  const clock = { now: new Date('2030-01-01T12:00:00.000Z') };
  const gateway = new Gateway({ now: () => new Date(clock.now) });
  t.after(() => gateway.close());

  const { merchant: { id } } = gateway.createMerchant({ name: 'Shop' });
  const merchant = gateway.merchants.get(id);
  const sub = createSubscription(gateway, merchant, '4000000000009995');
  const record = gateway.subscriptions.get(sub.id);
  for (const days of [1, 3]) {
    clock.now = new Date(clock.now.getTime() + days * 24 * 60 * 60 * 1000);
    gateway.billSubscription(record);
  }
  const invoice = gateway.invoices.get(sub.openInvoiceId);
  assert.equal(invoice.attempts.length, 3);

  const token = gateway.createToken({ number: '4242424242424242', expMonth: 12, expYear: 2033, cvc: '123' });
  const replacement = gateway.attachPaymentMethod(merchant, sub.customerId, { token: token.id });
  clock.now = new Date(invoice.nextAttemptAt);
  const updated = gateway.updateSubscription(merchant, sub.id, { amount: 2000, paymentMethod: replacement.id });

  assert.equal(updated.status, 'active');
  assert.equal(updated.paymentMethodId, replacement.id);
  assert.equal(updated.amount, 2000);
  assert.equal(invoice.status, 'paid');
  assert.equal(invoice.amount, 1000);
  assert.equal(invoice.attempts.length, 4);
});

function dailySubscription(t) {
  const clock = { now: new Date('2030-01-01T12:00:00.000Z') };
  const gateway = new Gateway({ now: () => new Date(clock.now) });
  t.after(() => gateway.close());

  const { merchant: { id } } = gateway.createMerchant({ name: 'Shop' });
  const merchant = gateway.merchants.get(id);
  const monthly = createSubscription(gateway, merchant, '4242424242424242');
  const sub = gateway.createSubscription(merchant, {
    customer: monthly.customerId, paymentMethod: monthly.paymentMethodId, amount: 1000, currency: 'USD', interval: 'day',
  });
  const advance = (days) => { clock.now = new Date(clock.now.getTime() + days * 24 * 60 * 60 * 1000); };
  const invoices = () => [...gateway.invoices.values()].filter((i) => i.subscriptionId === sub.id);
  return { gateway, merchant, sub, advance, invoices };
}

test('pausing bills periods that are already overdue', (t) => {
  const { gateway, merchant, sub, advance, invoices } = dailySubscription(t);
  advance(2.5);
  assert.equal(gateway.pauseSubscription(merchant, sub.id).status, 'paused');
  gateway.resumeSubscription(merchant, sub.id);
  assert.deepEqual(invoices().map((i) => i.amount), [1000, 1000, 1000]);
});

test('immediate cancellation bills elapsed periods before ending the subscription', async (t) => {
  for (const runScheduler of [false, true]) {
    const { gateway, merchant, sub, advance, invoices } = dailySubscription(t);
    advance(2.5);
    if (runScheduler) await gateway.runDueJobs();
    const canceled = gateway.cancelSubscription(merchant, sub.id);
    assert.equal(canceled.status, 'canceled');
    assert.equal(canceled.cancellationReason, 'requested');
    assert.deepEqual(invoices().map((i) => [i.amount, i.status]),
      [[1000, 'paid'], [1000, 'paid'], [1000, 'paid']]);
  }
});

test('immediate cancellation waits for a long billing backlog', (t) => {
  const { gateway, merchant, sub, advance, invoices } = dailySubscription(t);
  advance(502.5);
  assert.throws(() => gateway.cancelSubscription(merchant, sub.id), { code: 'invalid_state' });
  assert.equal(gateway.getSubscription(merchant, sub.id).status, 'active');
  assert.equal(gateway.cancelSubscription(merchant, sub.id).status, 'canceled');
  assert.equal(invoices().length, 503);
  assert.ok(invoices().every((invoice) => invoice.status === 'paid' && invoice.amount === 1000));
});

test('immediate cancellation does not void an invoice created at the catch-up limit', (t) => {
  const { gateway, merchant, sub, advance, invoices } = dailySubscription(t);
  const token = gateway.createToken({ number: '4000000000009995', expMonth: 12, expYear: 2033, cvc: '123' });
  const declined = gateway.attachPaymentMethod(merchant, sub.customerId, { token: token.id });
  gateway.updateSubscription(merchant, sub.id, { paymentMethod: declined.id });
  advance(1);
  gateway.billSubscription(gateway.subscriptions.get(sub.id));
  gateway.updateSubscription(merchant, sub.id, { paymentMethod: sub.paymentMethodId });
  advance(500.5);

  assert.throws(() => gateway.cancelSubscription(merchant, sub.id), { code: 'invalid_state' });
  assert.equal(invoices().at(-1).status, 'open');
  assert.equal(invoices().at(-1).attempts.length, 0);
  assert.equal(gateway.cancelSubscription(merchant, sub.id).status, 'canceled');
  assert.equal(invoices().length, 502);
  assert.ok(invoices().every((invoice) => invoice.status === 'paid'));
});

for (const paused of [false, true]) {
  test(`immediate cancellation waits for blocked renewals while ${paused ? 'paused' : 'past due'}`, (t) => {
    const { gateway, merchant, sub, advance, invoices } = dailySubscription(t);
    const token = gateway.createToken({ number: '4000000000009995', expMonth: 12, expYear: 2033, cvc: '123' });
    const declined = gateway.attachPaymentMethod(merchant, sub.customerId, { token: token.id });
    gateway.updateSubscription(merchant, sub.id, { paymentMethod: declined.id });
    advance(2.5);
    if (paused) gateway.pauseSubscription(merchant, sub.id);
    assert.throws(() => gateway.cancelSubscription(merchant, sub.id), { code: 'invalid_state' });
    const invoice = invoices().at(-1);
    assert.equal(invoice.status, 'open');
    assert.equal(invoice.attempts.length, 1);
    if (paused) {
      advance(10);
      assert.throws(() => gateway.cancelSubscription(merchant, sub.id), { code: 'invalid_state' });
      assert.equal(invoice.attempts.length, 1);
    }
    gateway.updateSubscription(merchant, sub.id, { paymentMethod: sub.paymentMethodId });
    if (paused) gateway.resumeSubscription(merchant, sub.id);
    else advance(1);
    assert.equal(gateway.cancelSubscription(merchant, sub.id).status, 'canceled');
    assert.deepEqual(invoices().slice(0, 3).map((i) => [i.amount, i.status]),
      [[1000, 'paid'], [1000, 'paid'], [1000, 'paid']]);
  });
}

test('immediate cancellation voids an open invoice when no renewal is blocked', (t) => {
  const clock = { now: new Date('2030-01-01T12:00:00.000Z') };
  const gateway = new Gateway({ now: () => new Date(clock.now) });
  t.after(() => gateway.close());
  const merchant = gateway.merchants.get(gateway.createMerchant({ name: 'Shop' }).merchant.id);
  const sub = createSubscription(gateway, merchant, '4000000000009995');
  const invoice = gateway.invoices.get(sub.openInvoiceId);
  gateway.pauseSubscription(merchant, sub.id);
  clock.now = new Date('2030-01-10T12:00:00.000Z');
  assert.equal(gateway.cancelSubscription(merchant, sub.id).status, 'canceled');
  assert.equal(invoice.status, 'void');
  assert.equal(invoice.attempts.length, 1);
});

test('immediate cancellation preserves a due period-end cancellation', (t) => {
  const { gateway, merchant, sub, advance, invoices } = dailySubscription(t);
  gateway.cancelSubscription(merchant, sub.id, { atPeriodEnd: true });
  advance(1);
  assert.equal(gateway.cancelSubscription(merchant, sub.id).status, 'canceled');
  assert.equal(invoices().length, 1);
});

for (const change of ['price change', 'pause']) {
  test(`a ${change} waits until a long billing backlog is caught up`, (t) => {
    const { gateway, merchant, sub, advance, invoices } = dailySubscription(t);
    const apply = change === 'pause'
      ? () => gateway.pauseSubscription(merchant, sub.id)
      : () => gateway.updateSubscription(merchant, sub.id, { amount: 2000 });
    advance(502.5);

    assert.throws(apply, { code: 'invalid_state' });
    assert.equal(gateway.getSubscription(merchant, sub.id).amount, 1000);
    assert.equal(gateway.getSubscription(merchant, sub.id).status, 'active');

    apply();
    assert.equal(invoices().length, 503);
    assert.ok(invoices().every((i) => i.amount === 1000 && i.status === 'paid'));
  });
}

test('enabling period-end cancellation processes an overdue renewal first', (t) => {
  const { gateway, merchant, sub, advance, invoices } = dailySubscription(t);
  advance(1);
  const updated = gateway.updateSubscription(merchant, sub.id, { cancelAtPeriodEnd: true });
  assert.equal(updated.status, 'active');
  assert.equal(updated.cancelAtPeriodEnd, true);
  assert.equal(invoices().length, 2);
  assert.ok(invoices().every((invoice) => invoice.status === 'paid' && invoice.amount === 1000));
  assert.equal(updated.currentPeriodEnd, '2030-01-03T12:00:00.000Z');
});

for (const paused of [false, true]) {
  test(`a due cancellation cannot be revoked while ${paused ? 'paused' : 'active'}`, (t) => {
    const { gateway, merchant, sub, advance, invoices } = dailySubscription(t);
    if (paused) gateway.pauseSubscription(merchant, sub.id);
    gateway.updateSubscription(merchant, sub.id, { cancelAtPeriodEnd: true });
    advance(1);
    assert.throws(() => gateway.updateSubscription(merchant, sub.id, { cancelAtPeriodEnd: false }),
      { code: 'invalid_state' });
    const canceled = gateway.getSubscription(merchant, sub.id);
    assert.equal(canceled.status, 'canceled');
    assert.equal(canceled.cancelAtPeriodEnd, true);
    assert.equal(invoices().length, 1);
  });
}

test('a cancellation setting can be changed before the period ends', (t) => {
  const { gateway, merchant, sub, advance, invoices } = dailySubscription(t);
  gateway.updateSubscription(merchant, sub.id, { cancelAtPeriodEnd: true });
  advance(0.5);
  const updated = gateway.updateSubscription(merchant, sub.id, { cancelAtPeriodEnd: false });
  assert.equal(updated.status, 'active');
  assert.equal(updated.cancelAtPeriodEnd, false);
  assert.equal(invoices().length, 1);
});

test('a cancellation setting waits when an unpaid invoice blocks an overdue renewal', (t) => {
  const clock = { now: new Date('2030-01-01T12:00:00.000Z') };
  const gateway = new Gateway({ now: () => new Date(clock.now) });
  t.after(() => gateway.close());
  const { merchant: { id } } = gateway.createMerchant({ name: 'Shop' });
  const merchant = gateway.merchants.get(id);
  const sub = createSubscription(gateway, merchant, '4000000000009995');
  clock.now = new Date(sub.currentPeriodEnd);
  assert.throws(() => gateway.updateSubscription(merchant, sub.id, { cancelAtPeriodEnd: true }),
    { code: 'invalid_state' });
  const current = gateway.getSubscription(merchant, sub.id);
  assert.equal(current.status, 'past_due');
  assert.equal(current.cancelAtPeriodEnd, false);
  assert.equal(gateway.invoices.get(sub.openInvoiceId).status, 'open');
});

test('resuming bills the periods that started before the pause, but not paused time', (t) => {
  const clock = { now: new Date('2030-01-01T12:00:00.000Z') };
  const gateway = new Gateway({ now: () => new Date(clock.now) });
  t.after(() => gateway.close());
  const advance = (days) => { clock.now = new Date(clock.now.getTime() + days * 24 * 60 * 60 * 1000); };

  const { merchant: { id } } = gateway.createMerchant({ name: 'Shop' });
  const merchant = gateway.merchants.get(id);
  const monthly = createSubscription(gateway, merchant, '4000000000009995');
  const sub = gateway.createSubscription(merchant, {
    customer: monthly.customerId, paymentMethod: monthly.paymentMethodId, amount: 1000, currency: 'USD', interval: 'day',
  });
  const starts = () => [...gateway.invoices.values()].filter((i) => i.subscriptionId === sub.id)
    .map((i) => i.periodStart.slice(5, 13));

  advance(2.5);
  gateway.pauseSubscription(merchant, sub.id); // the catch-up retry is declined
  advance(10);
  gateway.resumeSubscription(merchant, sub.id); // declined again
  advance(0.5);
  gateway.pauseSubscription(merchant, sub.id);
  advance(10);

  const token = gateway.createToken({ number: '4242424242424242', expMonth: 12, expYear: 2033, cvc: '123' });
  const method = gateway.attachPaymentMethod(merchant, sub.customerId, { token: token.id });
  gateway.updateSubscription(merchant, sub.id, { paymentMethod: method.id });
  const resumed = gateway.resumeSubscription(merchant, sub.id);

  // Three periods before the first pause, one between the pauses, one from the last resume.
  assert.deepEqual(starts(), ['01-01T12', '01-02T12', '01-03T12', '01-14T00', '01-24T12']);
  assert.equal(resumed.status, 'active');
  assert.equal(resumed.currentPeriodEnd, '2030-01-25T12:00:00.000Z');
  assert.equal(resumed.pausedAt, undefined);
  assert.equal(resumed.pauses, undefined);
});

test('a period that would start at the moment of a pause is not billed', (t) => {
  const { gateway, merchant, sub, advance, invoices } = dailySubscription(t);
  const good = sub.paymentMethodId;
  const declinedToken = gateway.createToken({ number: '4000000000009995', expMonth: 12, expYear: 2033, cvc: '123' });
  const declined = gateway.attachPaymentMethod(merchant, sub.customerId, { token: declinedToken.id });
  gateway.updateSubscription(merchant, sub.id, { paymentMethod: declined.id });

  advance(2); // the second period is unpaid and ends right now
  gateway.pauseSubscription(merchant, sub.id);
  advance(10);
  gateway.updateSubscription(merchant, sub.id, { paymentMethod: good });
  gateway.resumeSubscription(merchant, sub.id);

  assert.deepEqual(invoices().map((i) => i.periodStart.slice(5, 10)), ['01-01', '01-02', '01-13']);
});

for (const state of ['active', 'paused', 'resumed']) {
  test(`a price change waits for unpaid pre-pause renewals while ${state}`, (t) => {
    const { gateway, merchant, sub, advance, invoices } = dailySubscription(t);
    const token = gateway.createToken({ number: '4000000000009995', expMonth: 12, expYear: 2033, cvc: '123' });
    const declined = gateway.attachPaymentMethod(merchant, sub.customerId, { token: token.id });
    gateway.updateSubscription(merchant, sub.id, { paymentMethod: declined.id });
    advance(2.5);
    if (state !== 'active') {
      gateway.pauseSubscription(merchant, sub.id);
      advance(10);
      if (state === 'resumed') gateway.resumeSubscription(merchant, sub.id);
    }

    assert.throws(() => gateway.updateSubscription(merchant, sub.id, { amount: 2000 }),
      { code: 'invalid_state' });
    assert.equal(gateway.getSubscription(merchant, sub.id).amount, 1000);
    gateway.updateSubscription(merchant, sub.id, { paymentMethod: sub.paymentMethodId });
    if (state === 'paused') gateway.resumeSubscription(merchant, sub.id);
    else {
      const current = gateway.getSubscription(merchant, sub.id);
      advance((Date.parse(gateway.invoices.get(current.openInvoiceId).nextAttemptAt)
        - Date.parse(invoices().at(-1).attempts.at(-1).at)) / 86400000);
      gateway.billSubscription(gateway.subscriptions.get(sub.id));
    }
    assert.deepEqual(invoices().slice(0, 3).map((invoice) => invoice.amount), [1000, 1000, 1000]);
    assert.equal(gateway.updateSubscription(merchant, sub.id, { amount: 2000 }).amount, 2000);
  });
}

test('a price change is allowed when only paused time has elapsed', (t) => {
  const { gateway, merchant, sub, advance } = dailySubscription(t);
  advance(0.5);
  gateway.pauseSubscription(merchant, sub.id);
  advance(10);
  assert.equal(gateway.updateSubscription(merchant, sub.id, { amount: 2000 }).amount, 2000);
});

test('a price change is allowed when the next renewal starts exactly at a pause', (t) => {
  const { gateway, merchant, sub, advance } = dailySubscription(t);
  const token = gateway.createToken({ number: '4000000000009995', expMonth: 12, expYear: 2033, cvc: '123' });
  const declined = gateway.attachPaymentMethod(merchant, sub.customerId, { token: token.id });
  gateway.updateSubscription(merchant, sub.id, { paymentMethod: declined.id });
  advance(2);
  gateway.pauseSubscription(merchant, sub.id);
  advance(10);
  assert.equal(gateway.updateSubscription(merchant, sub.id, { amount: 2000 }).amount, 2000);
});
