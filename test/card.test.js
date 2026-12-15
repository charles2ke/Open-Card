'use strict';

const test = require('node:test');
const assert = require('node:assert');
const card = require('../src/card');

test('luhnValid accepts valid numbers and rejects invalid ones', () => {
  assert.equal(card.luhnValid('4242 4242 4242 4242'), true);
  assert.equal(card.luhnValid('5555-5555-5555-4444'), true);
  assert.equal(card.luhnValid('378282246310005'), true);
  assert.equal(card.luhnValid('4242424242424241'), false);
  assert.equal(card.luhnValid('abcd'), false);
  assert.equal(card.luhnValid(''), false);
  assert.equal(card.luhnValid(null), false);
});

test('luhnCheckDigit produces numbers that pass Luhn', () => {
  const partial = '992345678901234';
  assert.equal(card.luhnValid(partial + card.luhnCheckDigit(partial)), true);
  assert.equal(card.luhnCheckDigit('424242424242424'), '2');
});

test('detectBrand identifies supported networks', () => {
  assert.equal(card.detectBrand('9912345678901234'), 'opencard');
  assert.equal(card.detectBrand('4242424242424242'), 'visa');
  assert.equal(card.detectBrand('5555555555554444'), 'mastercard');
  assert.equal(card.detectBrand('2223003122003222'), 'mastercard');
  assert.equal(card.detectBrand('378282246310005'), 'amex');
  assert.equal(card.detectBrand('6011111111111117'), 'discover');
  assert.equal(card.detectBrand('1234567812345678'), 'unknown');
});

test('isExpired treats the expiry month as valid through its last day', () => {
  const now = new Date(Date.UTC(2026, 11, 15));
  assert.equal(card.isExpired(12, 2026, now), false);
  assert.equal(card.isExpired(11, 2026, now), true);
  assert.equal(card.isExpired(1, 27, now), false);
  assert.equal(card.isExpired(13, 2030, now), true);
  assert.equal(card.isExpired(12, 1000000, now), true);
});

test('maskNumber hides the middle digits', () => {
  assert.equal(card.maskNumber('4242424242424242'), '424242******4242');
});

test('validateCard returns specific error codes', () => {
  const now = new Date(Date.UTC(2026, 0, 1));
  const ok = card.validateCard({ number: '4242424242424242', expMonth: 12, expYear: 2030, cvc: '123' }, now);
  assert.deepEqual(ok, { valid: true, number: '4242424242424242', brand: 'visa', expMonth: 12, expYear: 2030 });
  assert.equal(card.validateCard({ number: '4242424242424241', expMonth: 12, expYear: 2030, cvc: '123' }, now).code, 'invalid_number');
  assert.equal(card.validateCard({ number: '4242424242424242', expMonth: 0, expYear: 2030, cvc: '123' }, now).code, 'invalid_expiry');
  assert.equal(card.validateCard({ number: '4242424242424242', expMonth: 1, expYear: 2025, cvc: '123' }, now).code, 'expired_card');
  assert.equal(card.validateCard({ number: '4242424242424242', expMonth: 12, expYear: 1000000, cvc: '123' }, now).code, 'expired_card');
  assert.equal(card.validateCard({ number: '4242424242424242', expMonth: 1, expYear: 2030, cvc: '12' }, now).code, 'invalid_cvc');
  assert.equal(card.validateCard({ number: '378282246310005', expMonth: 1, expYear: 2030, cvc: '123' }, now).code, 'invalid_cvc');
  assert.equal(card.validateCard({ number: '378282246310005', expMonth: 1, expYear: 2030, cvc: '1234' }, now).valid, true);
});
