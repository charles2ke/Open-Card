'use strict';

// Zero-dependency HTTP client for the Open-Card API, shared by the CLI and
// the MCP server.

const DEFAULT_BASE_URL = 'http://127.0.0.1:3000';
const DEFAULT_TIMEOUT_MS = 15 * 1000;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

class OpenCardApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'OpenCardApiError';
    this.status = status;
    this.code = code;
  }
}

// API keys must never be sent in clear text over a network, so plain HTTP is
// only accepted for loopback addresses.
function parseBaseUrl(baseUrl) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error('The Open-Card URL is not a valid URL.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('The Open-Card URL must use http or https.');
  }
  if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error('The Open-Card URL must use https unless it points to localhost.');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('The Open-Card URL must not contain credentials, a query or a fragment.');
  }
  return url.href.replace(/\/+$/, '');
}

function pathId(id, field = 'id') {
  if (typeof id !== 'string' || !/^\w{1,100}$/.test(id)) {
    throw new OpenCardApiError(400, 'invalid_request', `${field} must be an identifier such as "pay_…".`);
  }
  return id;
}

class OpenCardClient {
  constructor({
    baseUrl = DEFAULT_BASE_URL, apiKey, issuerKey, timeoutMs = DEFAULT_TIMEOUT_MS, fetch: fetchImpl = globalThis.fetch,
  } = {}) {
    this.baseUrl = parseBaseUrl(baseUrl);
    this.apiKey = apiKey || undefined;
    this.issuerKey = issuerKey || undefined;
    this.timeoutMs = timeoutMs;
    this.fetch = fetchImpl;
  }

  // Returns the parsed JSON body. Declined payments (402) are returned as
  // payments; any other error response throws an OpenCardApiError.
  async request(method, path, { body, key, idempotencyKey } = {}) {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (key) headers.Authorization = ['Bearer', key].join(' ');
    if (idempotencyKey !== undefined) headers['Idempotency-Key'] = String(idempotencyKey);
    let res;
    try {
      res = await this.fetch(this.baseUrl + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        // Never forward credentials to another location.
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new OpenCardApiError(0, 'connection_failed', `Could not reach Open-Card at ${this.baseUrl}: ${err.message}`);
    }
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      throw new OpenCardApiError(res.status, 'invalid_response', 'Open-Card returned a response that is not JSON.');
    }
    if (!res.ok && res.status !== 402) {
      const error = (data && data.error) || {};
      throw new OpenCardApiError(res.status, error.code || 'http_error', error.message || `HTTP ${res.status}`);
    }
    return data;
  }

  merchant(method, path, options) {
    if (!this.apiKey) {
      throw new OpenCardApiError(401, 'missing_api_key', 'A merchant API key is required (set OPEN_CARD_API_KEY).');
    }
    return this.request(method, path, { ...options, key: this.apiKey });
  }

  issuer(method, path, options) {
    return this.request(method, path, { ...options, key: this.issuerKey });
  }

  async health() { return this.request('GET', '/health'); }

  async createMerchant(params) { return this.request('POST', '/v1/merchants', { body: params }); }

  async issueCard(params) { return this.issuer('POST', '/v1/cards', { body: params }); }

  async getCard(id) { return this.issuer('GET', `/v1/cards/${pathId(id)}`); }

  async blockCard(id) { return this.issuer('POST', `/v1/cards/${pathId(id)}/block`); }

  async unblockCard(id) { return this.issuer('POST', `/v1/cards/${pathId(id)}/unblock`); }

  async createToken(params) { return this.request('POST', '/v1/tokens', { body: params }); }

  async createPayment(params, { idempotencyKey } = {}) {
    return this.merchant('POST', '/v1/payments', { body: params, idempotencyKey });
  }

  async listPayments() { return this.merchant('GET', '/v1/payments'); }

  async getPayment(id) { return this.merchant('GET', `/v1/payments/${pathId(id)}`); }

  async capturePayment(id, params = {}) { return this.merchant('POST', `/v1/payments/${pathId(id)}/capture`, { body: params }); }

  async voidPayment(id) { return this.merchant('POST', `/v1/payments/${pathId(id)}/void`); }

  async refundPayment(id, params = {}) { return this.merchant('POST', `/v1/payments/${pathId(id)}/refunds`, { body: params }); }

  async getBalance() { return this.merchant('GET', '/v1/balance'); }
}

// Reads the connection settings shared by the CLI and the MCP server.
function clientFromEnv(env = process.env, options = {}) {
  return new OpenCardClient({
    baseUrl: env.OPEN_CARD_URL || DEFAULT_BASE_URL,
    apiKey: env.OPEN_CARD_API_KEY,
    issuerKey: env.OPEN_CARD_ISSUER_KEY,
    ...options,
  });
}

module.exports = { OpenCardClient, OpenCardApiError, clientFromEnv, DEFAULT_BASE_URL };
