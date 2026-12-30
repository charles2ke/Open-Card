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

// Appends the defined query parameters; metadata becomes metadata.<key>.
function withQuery(path, { metadata, ...query } = {}) {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    if (value !== undefined) params.set(name, String(value));
  }
  for (const [name, value] of Object.entries(metadata || {})) params.set(`metadata.${name}`, value);
  const text = params.toString();
  return text ? `${path}?${text}` : path;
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
  // payments; any other error response throws an OpenCardApiError. With
  // `text: true` a successful response is returned as a string.
  async request(method, path, { body, key, idempotencyKey, text: asText = false } = {}) {
    const headers = { Accept: asText ? '*/*' : 'application/json' };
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
    if (asText && res.ok) return text;
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      throw new OpenCardApiError(res.status, 'invalid_response', 'Open-Card returned a response that is not JSON.');
    }
    if (!res.ok) {
      if (res.status === 402 && data && data.error) {
        throw new OpenCardApiError(res.status, data.error.code || 'http_error',
          data.error.message || `HTTP ${res.status}`);
      }
      if (res.status !== 402) {
        const error = (data && data.error) || {};
        throw new OpenCardApiError(res.status, error.code || 'http_error', error.message || `HTTP ${res.status}`);
      }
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

  async listPayments(query) { return this.merchant('GET', withQuery('/v1/payments', query)); }

  async getPayment(id) { return this.merchant('GET', `/v1/payments/${pathId(id)}`); }

  async authenticatePayment(id, params) {
    return this.merchant('POST', `/v1/payments/${pathId(id)}/authenticate`, { body: params });
  }

  async capturePayment(id, params = {}) { return this.merchant('POST', `/v1/payments/${pathId(id)}/capture`, { body: params }); }

  async voidPayment(id) { return this.merchant('POST', `/v1/payments/${pathId(id)}/void`); }

  async refundPayment(id, params = {}) { return this.merchant('POST', `/v1/payments/${pathId(id)}/refunds`, { body: params }); }

  async getBalance() { return this.merchant('GET', '/v1/balance'); }

  async listTransactions(query) { return this.merchant('GET', withQuery('/v1/balance/transactions', query)); }

  async reconciliationReport(query) { return this.merchant('GET', withQuery('/v1/reports/reconciliation', query), { text: true }); }

  async createPayout(params) { return this.merchant('POST', '/v1/payouts', { body: params }); }

  async listPayouts(query) { return this.merchant('GET', withQuery('/v1/payouts', query)); }

  async setPayoutSchedule(params) { return this.merchant('POST', '/v1/payouts/schedule', { body: params }); }

  async getFxRates() { return this.request('GET', '/v1/fx/rates'); }

  async createApiKey(params) { return this.merchant('POST', '/v1/api_keys', { body: params }); }

  async listApiKeys(query) { return this.merchant('GET', withQuery('/v1/api_keys', query)); }

  async rotateApiKey(id, params = {}) { return this.merchant('POST', `/v1/api_keys/${pathId(id)}/rotate`, { body: params }); }

  async revokeApiKey(id) { return this.merchant('POST', `/v1/api_keys/${pathId(id)}/revoke`); }

  async createCustomer(params) { return this.merchant('POST', '/v1/customers', { body: params }); }

  async listCustomers(query) { return this.merchant('GET', withQuery('/v1/customers', query)); }

  async getCustomer(id) { return this.merchant('GET', `/v1/customers/${pathId(id)}`); }

  async attachPaymentMethod(customerId, params) {
    return this.merchant('POST', `/v1/customers/${pathId(customerId)}/payment_methods`, { body: params });
  }

  async listPaymentMethods(customerId, query) {
    return this.merchant('GET', withQuery(`/v1/customers/${pathId(customerId)}/payment_methods`, query));
  }

  async detachPaymentMethod(id) { return this.merchant('DELETE', `/v1/payment_methods/${pathId(id)}`); }

  async createSubscription(params) { return this.merchant('POST', '/v1/subscriptions', { body: params }); }

  async listSubscriptions(query) { return this.merchant('GET', withQuery('/v1/subscriptions', query)); }

  async getSubscription(id) { return this.merchant('GET', `/v1/subscriptions/${pathId(id)}`); }

  async updateSubscription(id, params) { return this.merchant('POST', `/v1/subscriptions/${pathId(id)}`, { body: params }); }

  async pauseSubscription(id) { return this.merchant('POST', `/v1/subscriptions/${pathId(id)}/pause`); }

  async resumeSubscription(id) { return this.merchant('POST', `/v1/subscriptions/${pathId(id)}/resume`); }

  async cancelSubscription(id, params = {}) {
    return this.merchant('POST', `/v1/subscriptions/${pathId(id)}/cancel`, { body: params });
  }

  async listInvoices(query) { return this.merchant('GET', withQuery('/v1/invoices', query)); }

  async createDispute(params) { return this.issuer('POST', '/v1/disputes', { body: params }); }

  async resolveDispute(id, params) { return this.issuer('POST', `/v1/disputes/${pathId(id)}/resolve`, { body: params }); }

  async listDisputes(query) { return this.merchant('GET', withQuery('/v1/disputes', query)); }

  async getDispute(id) { return this.merchant('GET', `/v1/disputes/${pathId(id)}`); }

  async submitEvidence(id, params) { return this.merchant('POST', `/v1/disputes/${pathId(id)}/evidence`, { body: params }); }

  async acceptDispute(id) { return this.merchant('POST', `/v1/disputes/${pathId(id)}/accept`); }

  async createCheckoutSession(params) { return this.merchant('POST', '/v1/checkout/sessions', { body: params }); }

  async listCheckoutSessions(query) { return this.merchant('GET', withQuery('/v1/checkout/sessions', query)); }

  async getCheckoutSession(id) { return this.merchant('GET', `/v1/checkout/sessions/${pathId(id)}`); }

  async createPaymentLink(params) { return this.merchant('POST', '/v1/payment_links', { body: params }); }

  async listPaymentLinks(query) { return this.merchant('GET', withQuery('/v1/payment_links', query)); }

  async deactivatePaymentLink(id) { return this.merchant('POST', `/v1/payment_links/${pathId(id)}/deactivate`); }

  async createWebhookEndpoint(params) { return this.merchant('POST', '/v1/webhook_endpoints', { body: params }); }

  async listWebhookEndpoints(query) { return this.merchant('GET', withQuery('/v1/webhook_endpoints', query)); }

  async deleteWebhookEndpoint(id) { return this.merchant('DELETE', `/v1/webhook_endpoints/${pathId(id)}`); }

  async listWebhookDeliveries(query) { return this.merchant('GET', withQuery('/v1/webhook_deliveries', query)); }

  async retryWebhookDelivery(id) { return this.merchant('POST', `/v1/webhook_deliveries/${pathId(id)}/retry`); }

  async listEvents(query) { return this.merchant('GET', withQuery('/v1/events', query)); }

  async createRiskRule(params) { return this.merchant('POST', '/v1/risk_rules', { body: params }); }

  async listRiskRules(query) { return this.merchant('GET', withQuery('/v1/risk_rules', query)); }

  async deleteRiskRule(id) { return this.merchant('DELETE', `/v1/risk_rules/${pathId(id)}`); }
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
