'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { Gateway } = require('../src/gateway');

function setup() {
  const gateway = new Gateway();
  const { merchant } = gateway.createMerchant({ name: 'Shop' });
  return { gateway, merchant };
}

test('merchant text redaction covers letters and underscores around card numbers', () => {
  const { gateway, merchant } = setup();

  gateway.createPayment(merchant, {
    amount: 100,
    currency: 'USD',
    card: { number: '4242424242424242', expMonth: 12, expYear: 2040, cvc: '123' },
    description: 'card_4242424242424242 x4242424242424242y',
  });
  const eventJson = JSON.stringify([...gateway.events.values()].at(-1));
  assert.doesNotMatch(eventJson, /4242424242424242/);
  assert.match(eventJson, /424242\*\*\*\*\*\*4242/);
});

test('merchant text redaction covers dotted card-number formats', () => {
  const { gateway, merchant } = setup();

  gateway.createPayment(merchant, {
    amount: 100,
    currency: 'USD',
    card: { number: '4242424242424242', expMonth: 12, expYear: 2040, cvc: '123' },
    metadata: { note: '4242.4242.4242.4242', key: '4242_4242_4242_4242', other: '4242/4242/4242/4242' },
  });
  const eventJson = JSON.stringify([...gateway.events.values()].at(-1));
  assert.doesNotMatch(eventJson, /4242424242424242/);
  assert.doesNotMatch(eventJson, /4242\/4242\/4242\/4242/);
  assert.match(eventJson, /\*\*\*\*/);
});

test('redaction preserves generated identifiers and does not redact ordinary long digits', () => {
  const { gateway, merchant } = setup();
  const identifier = `pay_${'a'.repeat(24)}`;

  gateway.emit(merchant.id, 'payment.captured', {
    id: identifier,
    merchantId: merchant.id,
    metadata: { paymentId: '4242424242424242', note: 'order 1234567890123456' },
  });
  const eventJson = JSON.stringify([...gateway.events.values()].at(-1));
  assert.match(eventJson, new RegExp(identifier));
  assert.match(eventJson, /1234567890123456/);
  assert.doesNotMatch(eventJson, /4242424242424242/);
});

test('redaction preserves generated challenge and checkout URLs but redacts merchant URLs', () => {
  const gateway = new Gateway({ publicUrl: 'https://pay.example.com' });
  const { merchant } = gateway.createMerchant({ name: 'Shop' });
  const challengeId = '3ds_4242424242424242aaaaaaaa';
  const challengeUrl = gateway.nextAction({
    status: 'requires_action',
    threeDSecure: { challengeId },
  }).url;
  const challengeEvent = gateway.emit(merchant.id, 'payment.requires_action', {
    description: 'https://shop.example/order/4242424242424242',
    nextAction: { type: 'three_d_secure_challenge', url: challengeUrl },
  });

  const checkoutId = 'cs_4242424242424242aaaaaaaa';
  const checkout = gateway.publicCheckoutSession({
    id: checkoutId,
    merchantId: merchant.id,
    metadata: { url: 'https://shop.example/order/4242424242424242' },
    status: 'open',
    paymentId: null,
    expiresAt: '2030-01-02T00:00:00.000Z',
    createdAt: '2030-01-01T00:00:00.000Z',
  });
  const checkoutEvent = gateway.emit(merchant.id, 'checkout.session.completed', checkout);

  assert.equal(challengeEvent.data.object.nextAction.url, challengeUrl);
  assert.equal(checkoutEvent.data.object.url, `https://pay.example.com/pay/${checkoutId}`);
  assert.equal(challengeEvent.data.object.description, 'https://shop.example/order/424242******4242');
  assert.equal(checkoutEvent.data.object.metadata.url, 'https://shop.example/order/424242******4242');
});

test('arbitrary identifier-like free text is redacted', () => {
  const { gateway, merchant } = setup();

  gateway.createPayment(merchant, {
    amount: 100,
    currency: 'USD',
    card: { number: '4242424242424242', expMonth: 12, expYear: 2040, cvc: '123' },
    description: 'card_4242424242424242aaaaaaaa',
  });
  const eventJson = JSON.stringify([...gateway.events.values()].at(-1));
  assert.doesNotMatch(eventJson, /4242424242424242/);
});

test('trailing whitespace and separators are preserved during redaction', () => {
  const { gateway, merchant } = setup();

  gateway.createPayment(merchant, {
    amount: 100,
    currency: 'USD',
    card: { number: '4242424242424242', expMonth: 12, expYear: 2040, cvc: '123' },
    metadata: { note: '4242\t4242\n4242 4242   end', second: '4242-4242-4242-4242___tail' },
  });
  const eventJson = JSON.stringify([...gateway.events.values()].at(-1));
  assert.doesNotMatch(eventJson, /4242424242424242/);
  assert.match(eventJson, /end/);
  assert.match(eventJson, /tail/);
  assert.match(eventJson, /4242\\t42\*\*/);
  assert.match(eventJson, /\*\*\*\* 4242/);
  assert.match(eventJson, /4242___tail/);
});

test('identifier fields inside metadata never exempt merchant-controlled text', () => {
  const { gateway, merchant } = setup();

  gateway.emit(merchant.id, 'payment.captured', {
    id: 'pay_generatedidentifier123456',
    metadata: {
      id: 'pay_4242424242424242aaaaaaaaaaaaaaaa',
      paymentId: '4242424242424242',
      nested: { id: '4242 4242 4242 4242', transactionId: '4242.4242.4242.4242' },
    },
  });
  const eventJson = JSON.stringify([...gateway.events.values()].at(-1));
  assert.doesNotMatch(eventJson, /4242424242424242/);
  assert.doesNotMatch(eventJson, /4242[._ -]4242[._ -]4242[._ -]4242/);
});

test('redaction linear digit-run scan handles large merchant text', () => {
  const { gateway, merchant } = setup();
  const text = `card_${'9'.repeat(50000)}_${'9'.repeat(50000)}x`;

  gateway.emit(merchant.id, 'payment.captured', { metadata: { note: text } });
  const eventJson = JSON.stringify([...gateway.events.values()].at(-1));
  assert.doesNotMatch(eventJson, /4242424242424242/);
  assert.ok(eventJson.length < text.length * 2);
});
