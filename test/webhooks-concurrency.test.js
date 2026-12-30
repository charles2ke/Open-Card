'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Gateway } = require('../src/gateway');

test('one slow receiver cannot take the delivery slots of other merchants', async (t) => {
  const sent = [];
  const release = [];
  const gateway = new Gateway({
    webhookSender: ({ url }) => {
      sent.push(url);
      return new Promise((resolve) => release.push(() => resolve({ status: 200, body: '' })));
    },
  });
  t.after(() => gateway.close());

  const emitMany = (url, count) => {
    const { merchant: { id } } = gateway.createMerchant({ name: 'Shop' });
    gateway.createWebhookEndpoint(gateway.merchants.get(id), { url });
    for (let i = 0; i < count; i += 1) gateway.emit(id, 'payment.captured', {});
  };
  emitMany('https://slow.example/hook', 25);
  emitMany('https://other.example/hook', 1);

  const first = gateway.deliverDueWebhooks();
  const second = gateway.deliverDueWebhooks();
  assert.equal(sent.filter((url) => url.includes('slow')).length, 5);
  assert.equal(sent.filter((url) => url.includes('other')).length, 1);

  release.forEach((done) => done());
  await Promise.all([first, second]);
});
