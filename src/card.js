'use strict';

// Card number utilities: normalisation, Luhn (mod 10) checksum, brand
// detection, expiry / CVC validation and PAN masking.

// The Open-Card network uses the "99" issuer identification range.
const OPEN_CARD_IIN = '99';

const BRANDS = [
  { brand: 'opencard', pattern: /^99\d{14}$/, cvcLength: 3 },
  { brand: 'visa', pattern: /^4\d{12}(\d{3}){0,2}$/, cvcLength: 3 },
  {
    brand: 'mastercard',
    pattern: /^(5[1-5]\d{14}|2(22[1-9]|2[3-9]\d|[3-6]\d{2}|7[01]\d|720)\d{12})$/,
    cvcLength: 3,
  },
  { brand: 'amex', pattern: /^3[47]\d{13}$/, cvcLength: 4 },
  { brand: 'discover', pattern: /^(6011|65\d{2}|64[4-9]\d)\d{12,15}$/, cvcLength: 3 },
];

function normalizeNumber(number) {
  if (typeof number !== 'string' && typeof number !== 'number') return '';
  return String(number).replace(/[\s-]/g, '');
}

function luhnChecksum(digits) {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10;
}

function luhnValid(number) {
  const digits = normalizeNumber(number);
  if (!/^\d{12,19}$/.test(digits)) return false;
  return luhnChecksum(digits) === 0;
}

// Computes the check digit to append to a partial number so the result
// passes the Luhn check.
function luhnCheckDigit(partial) {
  return String((10 - luhnChecksum(`${partial}0`)) % 10);
}

function detectBrand(number) {
  const digits = normalizeNumber(number);
  const match = BRANDS.find((b) => b.pattern.test(digits));
  return match ? match.brand : 'unknown';
}

function cvcLengthFor(brand) {
  const match = BRANDS.find((b) => b.brand === brand);
  return match ? match.cvcLength : 3;
}

function isExpired(expMonth, expYear, now = new Date()) {
  const month = Number(expMonth);
  const year = Number(expYear);
  if (!Number.isInteger(month) || !Number.isInteger(year) || month < 1 || month > 12) {
    return true;
  }
  const fullYear = year < 100 ? 2000 + year : year;
  // A card is valid through the last day of its expiry month.
  const endOfMonth = new Date(Date.UTC(fullYear, month, 1));
  return !Number.isFinite(endOfMonth.getTime()) || now.getTime() >= endOfMonth.getTime();
}

function validCvc(cvc, brand) {
  return typeof cvc === 'string' && new RegExp(`^\\d{${cvcLengthFor(brand)}}$`).test(cvc);
}

function maskNumber(number) {
  const digits = normalizeNumber(number);
  if (digits.length < 10) return '*'.repeat(digits.length);
  return `${digits.slice(0, 6)}${'*'.repeat(digits.length - 10)}${digits.slice(-4)}`;
}

// Validates raw card details. Returns { valid: true, number, brand, expMonth,
// expYear } or { valid: false, code, message }.
function validateCard({ number, expMonth, expYear, cvc } = {}, now = new Date()) {
  const digits = normalizeNumber(number);
  if (!luhnValid(digits)) {
    return { valid: false, code: 'invalid_number', message: 'The card number is invalid.' };
  }
  const brand = detectBrand(digits);
  if (brand === 'unknown') {
    return { valid: false, code: 'unsupported_brand', message: 'The card brand is not supported.' };
  }
  const month = Number(expMonth);
  let year = Number(expYear);
  if (!Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(year)) {
    return { valid: false, code: 'invalid_expiry', message: 'The expiry date is invalid.' };
  }
  if (year < 100) year += 2000;
  if (isExpired(month, year, now)) {
    return { valid: false, code: 'expired_card', message: 'The card has expired.' };
  }
  if (!validCvc(typeof cvc === 'number' ? String(cvc) : cvc, brand)) {
    return { valid: false, code: 'invalid_cvc', message: 'The security code is invalid.' };
  }
  return { valid: true, number: digits, brand, expMonth: month, expYear: year };
}

module.exports = {
  OPEN_CARD_IIN,
  normalizeNumber,
  luhnValid,
  luhnCheckDigit,
  detectBrand,
  cvcLengthFor,
  isExpired,
  validCvc,
  maskNumber,
  validateCard,
};
