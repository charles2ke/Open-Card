'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { OpenCardClient, OpenCardApiError } = require('../src/client');

function mockResponse(status, data) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(data),
  };
}

test('402 error envelopes are thrown without changing declined payments', async () => {
  const verificationClient = new OpenCardClient({
    baseUrl: 'https://api.example.com',
    apiKey: 'sk_test_x',
    fetch: async () => mockResponse(402, {
      error: { code: 'incorrect_cvc', message: 'The security code is incorrect.' },
    }),
  });
  await assert.rejects(
    verificationClient.attachPaymentMethod('cus_1', { token: 'tok_1' }),
    (err) => err instanceof OpenCardApiError
      && err.status === 402
      && err.code === 'incorrect_cvc',
  );

  const declinedClient = new OpenCardClient({
    baseUrl: 'https://api.example.com',
    apiKey: 'sk_test_x',
    fetch: async () => mockResponse(402, {
      object: 'payment',
      id: 'pay_1',
      status: 'declined',
      failureCode: 'card_declined',
    }),
  });
  const declined = await declinedClient.createPayment({ amount: 100, currency: 'USD', token: 'tok_1' });
  assert.equal(declined.status, 'declined');
});
