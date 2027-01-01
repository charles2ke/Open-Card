'use strict';

// Errors, identifiers and input validation shared by the gateway modules.

const crypto = require('crypto');

const SUPPORTED_CURRENCIES = ['USD', 'EUR', 'GBP', 'KES', 'NGN', 'ZAR'];
const MAX_AMOUNT = 99999999; // in minor units (e.g. cents)
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_METADATA_KEYS = 20;
const MAX_LIST_LIMIT = 100;

class GatewayError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'GatewayError';
    this.status = status;
    this.code = code;
  }
}

function invalid(message, code = 'invalid_request') {
  return new GatewayError(400, code, message);
}

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}

function requireAmount(amount, field = 'amount') {
  if (!Number.isInteger(amount) || amount <= 0 || amount > MAX_AMOUNT) {
    throw invalid(`${field} must be a positive integer in minor units no greater than ${MAX_AMOUNT}.`, 'invalid_amount');
  }
  return amount;
}

function requireCurrency(currency) {
  const upper = typeof currency === 'string' ? currency.toUpperCase() : '';
  if (!SUPPORTED_CURRENCIES.includes(upper)) {
    throw invalid(`currency must be one of ${SUPPORTED_CURRENCIES.join(', ')}.`, 'invalid_currency');
  }
  return upper;
}

function optionalString(value, field, max = 255) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > max) {
    throw invalid(`${field} must be a string of at most ${max} characters.`);
  }
  return value;
}

function optionalBoolean(value, field, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw invalid(`${field} must be a boolean.`);
  return value;
}

function optionalInteger(value, field, { min, max, fallback = null }) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw invalid(`${field} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function oneOf(value, field, allowed) {
  if (!allowed.includes(value)) throw invalid(`${field} must be one of ${allowed.join(', ')}.`);
  return value;
}

function parseMetadata(value) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw invalid('metadata must be an object of strings.');
  const entries = Object.entries(value);
  if (entries.length > MAX_METADATA_KEYS) throw invalid(`metadata can have at most ${MAX_METADATA_KEYS} keys.`);
  for (const [key, text] of entries) {
    if (!/^[\w-]{1,40}$/.test(key) || key === '__proto__') {
      throw invalid('metadata keys must be 1-40 letters, digits, "_" or "-".');
    }
    if (typeof text !== 'string' || text.length > 500) {
      throw invalid('metadata values must be strings of at most 500 characters.');
    }
  }
  return Object.fromEntries(entries);
}

function optionalUrl(value, field) {
  if (value === undefined || value === null) return null;
  let url;
  try {
    url = new URL(optionalString(value, field, 2048));
  } catch {
    throw invalid(`${field} must be a valid URL.`);
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) {
    throw invalid(`${field} must be an http(s) URL without credentials.`);
  }
  return url.href;
}

function parseDate(value, field) {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  if (Number.isNaN(ms)) throw invalid(`${field} must be an ISO 8601 date.`);
  return ms;
}

// Filters and paginates records (oldest first unless order=desc). `filters`
// maps query parameter names to (value) => (record) => boolean. A
// "metadata.<key>" parameter matches a metadata value when allowed.
function paginate(records, query = {}, filters = {}, { metadata = false } = {}) {
  let limit = MAX_LIST_LIMIT;
  let order = 'asc';
  let startingAfter;
  const predicates = [];
  for (const [name, value] of Object.entries(query)) {
    if (name === 'limit') {
      limit = /^\d{1,3}$/.test(String(value)) ? Number(value) : 0;
      if (limit < 1 || limit > MAX_LIST_LIMIT) throw invalid(`limit must be between 1 and ${MAX_LIST_LIMIT}.`);
    } else if (name === 'order') {
      order = oneOf(value, 'order', ['asc', 'desc']);
    } else if (name === 'startingAfter') {
      startingAfter = value;
    } else if (metadata && name.startsWith('metadata.')) {
      const key = name.slice('metadata.'.length);
      predicates.push((record) => Object.hasOwn(record.metadata, key) && record.metadata[key] === value);
    } else if (Object.hasOwn(filters, name)) {
      predicates.push(filters[name](value));
    } else {
      throw invalid(`Unknown query parameter: ${name.slice(0, 50)}.`);
    }
  }
  const ordered = order === 'desc' ? [...records].reverse() : [...records];
  let start = 0;
  if (startingAfter !== undefined) {
    // The cursor is located before filtering, so it stays valid even when the
    // record it names no longer matches the filters.
    start = ordered.findIndex((record) => record.id === startingAfter) + 1;
    if (start === 0) throw invalid('startingAfter does not match any item.');
  }
  const data = [];
  let hasMore = false;
  for (let i = start; i < ordered.length; i += 1) {
    if (!predicates.every((matches) => matches(ordered[i]))) continue;
    if (data.length === limit) {
      hasMore = true;
      break;
    }
    data.push(ordered[i]);
  }
  return { data, hasMore };
}

const equals = (field) => (value) => (record) => record[field] === value;
const createdFrom = (value) => {
  const ms = parseDate(value, 'createdFrom');
  return (record) => Date.parse(record.createdAt) >= ms;
};
const createdTo = (value) => {
  const ms = parseDate(value, 'createdTo');
  return (record) => Date.parse(record.createdAt) < ms;
};

module.exports = {
  SUPPORTED_CURRENCIES,
  MAX_AMOUNT,
  DAY_MS,
  GatewayError,
  invalid,
  newId,
  requireAmount,
  requireCurrency,
  optionalString,
  optionalBoolean,
  optionalInteger,
  oneOf,
  parseMetadata,
  optionalUrl,
  parseDate,
  paginate,
  equals,
  createdFrom,
  createdTo,
};
