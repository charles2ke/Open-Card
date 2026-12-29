'use strict';

// The API's route table. It drives routing, authentication and the OpenAPI
// document, so the three cannot drift apart.

const { SUPPORTED_CURRENCIES } = require('./common');
const { SCOPES } = require('./api-keys');
const { EVENT_TYPES } = require('./webhooks');

// Access levels besides the merchant scopes in api-keys.js.
const PUBLIC = 'public';
const ISSUER = 'issuer';
const FULL_ACCESS = '*'; // merchant API key without scope restrictions

const string = { type: 'string' };
const boolean = { type: 'boolean' };
const integer = { type: 'integer' };
const minorUnits = { type: 'integer', minimum: 1, description: 'Amount in minor units (2500 = 25.00).' };
const currency = { type: 'string', enum: SUPPORTED_CURRENCIES };
const metadata = { type: 'object', additionalProperties: { type: 'string', maxLength: 500 }, maxProperties: 20 };
const dateTime = { type: 'string', format: 'date-time' };
const url = { type: 'string', format: 'uri' };
const choice = (...values) => ({ type: 'string', enum: values });
const listOf = (items) => ({ type: 'array', items, minItems: 1 });
const body = (properties, required = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) });

const cardDetails = body({ number: string, expMonth: integer, expYear: integer, cvc: string },
  ['number', 'expMonth', 'expYear', 'cvc']);
const offer = body({
  amount: minorUnits, currency, description: string, metadata, successUrl: url, cancelUrl: url, capture: boolean,
}, ['amount', 'currency']);
const page = {
  limit: { type: 'integer', minimum: 1, maximum: 100 }, startingAfter: string, order: choice('asc', 'desc'),
};
const period = { createdFrom: dateTime, createdTo: dateTime };
const withMetadata = {
  'metadata.{key}': { type: 'string', description: 'Matches a metadata value, for example metadata.orderId=42.' },
};

const paymentResult = (created) => (payment) => [payment.status === 'declined' ? 402 : created, payment];

// [method, path, access, summary, { body, query, status, type }, handler]
// The handler receives { gateway, merchant, id, body, query, req } and returns
// the response body, or [status, body].
const definitions = [
  ['GET', '/health', PUBLIC, 'Health check', {}, () => ({ status: 'ok' })],

  // Merchants and API keys
  ['POST', '/v1/merchants', PUBLIC, 'Create a merchant and its first API key', { status: 201, body: body({ name: string }, ['name']) },
    ({ gateway, body: b }) => gateway.createMerchant(b)],
  ['POST', '/v1/api_keys', FULL_ACCESS, 'Create an API key, optionally restricted to scopes',
    { status: 201, body: body({ name: string, scopes: listOf(choice('*', ...SCOPES)) }) },
    ({ gateway, merchant, body: b }) => gateway.createApiKey(merchant, b)],
  ['GET', '/v1/api_keys', FULL_ACCESS, 'List API keys', { query: page },
    ({ gateway, merchant, query }) => gateway.listApiKeys(merchant, query)],
  ['POST', '/v1/api_keys/{id}/rotate', FULL_ACCESS, 'Replace an API key',
    { status: 201, body: body({ gracePeriodSeconds: { type: 'integer', minimum: 0, maximum: 604800 } }) },
    ({ gateway, merchant, id, body: b }) => gateway.rotateApiKey(merchant, id, b)],
  ['POST', '/v1/api_keys/{id}/revoke', FULL_ACCESS, 'Revoke an API key', {},
    ({ gateway, merchant, id }) => gateway.revokeApiKey(merchant, id)],

  // Issuing
  ['POST', '/v1/cards', ISSUER, 'Issue an Open-Card card', {
    status: 201,
    body: body({ holderName: string, creditLimit: minorUnits, currency, country: string, internationalPayments: boolean }, ['holderName']),
  }, ({ gateway, body: b }) => gateway.issueCard(b)],
  ['GET', '/v1/cards/{id}', ISSUER, 'Get a card', {}, ({ gateway, id }) => gateway.getCard(id)],
  ['POST', '/v1/cards/{id}/block', ISSUER, 'Block a card', {}, ({ gateway, id }) => gateway.setCardStatus(id, 'blocked')],
  ['POST', '/v1/cards/{id}/unblock', ISSUER, 'Unblock a card', {}, ({ gateway, id }) => gateway.setCardStatus(id, 'active')],

  // Payments
  ['POST', '/v1/tokens', PUBLIC, 'Tokenize a card for a single use', { status: 201, body: cardDetails },
    ({ gateway, body: b }) => gateway.createToken(b)],
  ['POST', '/v1/payments', 'payments:write', 'Create a payment', {
    status: 201,
    declines: true,
    headers: { 'Idempotency-Key': { type: 'string', maxLength: 255 } },
    body: body({
      amount: minorUnits, currency, token: string, card: cardDetails, paymentMethod: string, offSession: boolean,
      capture: boolean, description: string, metadata,
    }, ['amount', 'currency']),
  }, ({ gateway, merchant, body: b, req }) =>
    paymentResult(201)(gateway.createPayment(merchant, b, { idempotencyKey: req.headers['idempotency-key'] }))],
  ['GET', '/v1/payments', 'payments:read', 'List payments',
    { query: { ...page, status: string, currency, customer: string, subscription: string, ...period, ...withMetadata } },
    ({ gateway, merchant, query }) => gateway.queryPayments(merchant, query)],
  ['GET', '/v1/payments/{id}', 'payments:read', 'Get a payment', {},
    ({ gateway, merchant, id }) => gateway.getPayment(merchant, id)],
  ['POST', '/v1/payments/{id}/authenticate', 'payments:write', 'Complete the simulated 3-D Secure challenge',
    { declines: true, body: body({ outcome: choice('succeeded', 'failed') }, ['outcome']) },
    ({ gateway, merchant, id, body: b }) => paymentResult(200)(gateway.authenticatePayment(merchant, id, b))],
  ['POST', '/v1/payments/{id}/capture', 'payments:write', 'Capture an authorized payment', { body: body({ amount: minorUnits }) },
    ({ gateway, merchant, id, body: b }) => gateway.capturePayment(merchant, id, b)],
  ['POST', '/v1/payments/{id}/void', 'payments:write', 'Void a payment that is not captured', {},
    ({ gateway, merchant, id }) => gateway.voidPayment(merchant, id)],
  ['POST', '/v1/payments/{id}/refunds', 'refunds:write', 'Refund a captured payment',
    { body: body({ amount: minorUnits, reason: string }) },
    ({ gateway, merchant, id, body: b }) => gateway.refundPayment(merchant, id, b)],

  // Balance, ledger and payouts
  ['GET', '/v1/balance', 'balance:read', 'Get totals and funds per currency', {},
    ({ gateway, merchant }) => gateway.getBalance(merchant)],
  ['GET', '/v1/balance/transactions', 'balance:read', 'List ledger entries', {
    query: {
      ...page, type: choice('charge', 'refund', 'dispute', 'dispute_reversal', 'payout'), currency, payment: string, ...period,
    },
  }, ({ gateway, merchant, query }) => gateway.listTransactions(merchant, query)],
  ['GET', '/v1/reports/reconciliation', 'balance:read', 'Export ledger entries as CSV',
    { type: 'text/csv; charset=utf-8', query: { from: dateTime, to: dateTime, currency } },
    ({ gateway, merchant, query }) => gateway.reconciliationReport(merchant, query)],
  ['POST', '/v1/payouts', 'payouts:write', 'Pay out available funds',
    { status: 201, body: body({ currency, amount: minorUnits }, ['currency']) },
    ({ gateway, merchant, body: b }) => gateway.createPayout(merchant, b)],
  ['GET', '/v1/payouts', 'balance:read', 'List payouts', { query: { ...page, currency, ...period } },
    ({ gateway, merchant, query }) => gateway.listPayouts(merchant, query)],
  ['POST', '/v1/payouts/schedule', 'payouts:write', 'Set the payout schedule',
    { body: body({ interval: choice('manual', 'daily', 'weekly') }, ['interval']) },
    ({ gateway, merchant, body: b }) => gateway.setPayoutSchedule(merchant, b)],
  ['GET', '/v1/fx/rates', PUBLIC, 'Get the exchange rates and their source', {}, ({ gateway }) => gateway.getFxRates()],

  // Customers and saved payment methods
  ['POST', '/v1/customers', 'customers:write', 'Create a customer',
    { status: 201, body: body({ name: string, email: string, metadata }) },
    ({ gateway, merchant, body: b }) => gateway.createCustomer(merchant, b)],
  ['GET', '/v1/customers', 'customers:read', 'List customers', { query: { ...page, email: string, ...period, ...withMetadata } },
    ({ gateway, merchant, query }) => gateway.listCustomers(merchant, query)],
  ['GET', '/v1/customers/{id}', 'customers:read', 'Get a customer', {},
    ({ gateway, merchant, id }) => gateway.getCustomer(merchant, id)],
  ['POST', '/v1/customers/{id}/payment_methods', 'customers:write', 'Save the card behind a token',
    { status: 201, body: body({ token: string }, ['token']) },
    ({ gateway, merchant, id, body: b }) => gateway.attachPaymentMethod(merchant, id, b)],
  ['GET', '/v1/customers/{id}/payment_methods', 'customers:read', 'List saved payment methods', { query: page },
    ({ gateway, merchant, id, query }) => gateway.listPaymentMethods(merchant, id, query)],
  ['DELETE', '/v1/payment_methods/{id}', 'customers:write', 'Remove a saved payment method', {},
    ({ gateway, merchant, id }) => gateway.detachPaymentMethod(merchant, id)],

  // Subscriptions
  ['POST', '/v1/subscriptions', 'subscriptions:write', 'Create a subscription', {
    status: 201,
    body: body({
      customer: string,
      paymentMethod: string,
      amount: minorUnits,
      currency,
      interval: choice('day', 'week', 'month', 'year'),
      intervalCount: { type: 'integer', minimum: 1, maximum: 365 },
      trialDays: { type: 'integer', minimum: 0, maximum: 730 },
      description: string,
      metadata,
    }, ['customer', 'paymentMethod', 'amount', 'currency', 'interval']),
  }, ({ gateway, merchant, body: b }) => gateway.createSubscription(merchant, b)],
  ['GET', '/v1/subscriptions', 'subscriptions:read', 'List subscriptions',
    { query: { ...page, status: string, customer: string, ...period, ...withMetadata } },
    ({ gateway, merchant, query }) => gateway.listSubscriptions(merchant, query)],
  ['GET', '/v1/subscriptions/{id}', 'subscriptions:read', 'Get a subscription', {},
    ({ gateway, merchant, id }) => gateway.getSubscription(merchant, id)],
  ['POST', '/v1/subscriptions/{id}', 'subscriptions:write', 'Change the price or payment method',
    { body: body({ amount: minorUnits, paymentMethod: string, prorate: boolean, cancelAtPeriodEnd: boolean }) },
    ({ gateway, merchant, id, body: b }) => gateway.updateSubscription(merchant, id, b)],
  ['POST', '/v1/subscriptions/{id}/pause', 'subscriptions:write', 'Pause billing', {},
    ({ gateway, merchant, id }) => gateway.pauseSubscription(merchant, id)],
  ['POST', '/v1/subscriptions/{id}/resume', 'subscriptions:write', 'Resume billing', {},
    ({ gateway, merchant, id }) => gateway.resumeSubscription(merchant, id)],
  ['POST', '/v1/subscriptions/{id}/cancel', 'subscriptions:write', 'Cancel now or at the end of the period',
    { body: body({ atPeriodEnd: boolean }) },
    ({ gateway, merchant, id, body: b }) => gateway.cancelSubscription(merchant, id, b)],
  ['GET', '/v1/invoices', 'subscriptions:read', 'List subscription invoices',
    { query: { ...page, status: choice('open', 'paid', 'uncollectible', 'void'), subscription: string, customer: string, ...period } },
    ({ gateway, merchant, query }) => gateway.listInvoices(merchant, query)],

  // Disputes. Opening and resolving are the issuer's side.
  ['POST', '/v1/disputes', ISSUER, 'Open a dispute for a cardholder', {
    status: 201,
    body: body({
      paymentId: string,
      amount: minorUnits,
      reason: choice('fraudulent', 'product_not_received', 'product_unacceptable', 'duplicate', 'credit_not_processed', 'general'),
    }, ['paymentId']),
  }, ({ gateway, body: b }) => gateway.createDispute(b)],
  ['POST', '/v1/disputes/{id}/resolve', ISSUER, 'Decide a dispute', { body: body({ outcome: choice('won', 'lost') }, ['outcome']) },
    ({ gateway, id, body: b }) => gateway.resolveDispute(id, b)],
  ['GET', '/v1/disputes', 'disputes:read', 'List disputes',
    { query: { ...page, status: choice('needs_response', 'under_review', 'won', 'lost'), payment: string, ...period } },
    ({ gateway, merchant, query }) => gateway.listDisputes(merchant, query)],
  ['GET', '/v1/disputes/{id}', 'disputes:read', 'Get a dispute', {},
    ({ gateway, merchant, id }) => gateway.getDispute(merchant, id)],
  ['POST', '/v1/disputes/{id}/evidence', 'disputes:write', 'Submit evidence',
    { body: body({ text: { type: 'string', maxLength: 10000 } }, ['text']) },
    ({ gateway, merchant, id, body: b }) => gateway.submitEvidence(merchant, id, b)],
  ['POST', '/v1/disputes/{id}/accept', 'disputes:write', 'Accept the loss', {},
    ({ gateway, merchant, id }) => gateway.acceptDispute(merchant, id)],

  // Hosted checkout
  ['POST', '/v1/checkout/sessions', 'checkout:write', 'Create a hosted checkout session', { status: 201, body: offer },
    ({ gateway, merchant, body: b }) => gateway.createCheckoutSession(merchant, b)],
  ['GET', '/v1/checkout/sessions', 'checkout:read', 'List checkout sessions',
    { query: { ...page, status: choice('open', 'complete', 'expired'), ...period, ...withMetadata } },
    ({ gateway, merchant, query }) => gateway.listCheckoutSessions(merchant, query)],
  ['GET', '/v1/checkout/sessions/{id}', 'checkout:read', 'Get a checkout session', {},
    ({ gateway, merchant, id }) => gateway.getCheckoutSession(merchant, id)],
  ['POST', '/v1/payment_links', 'checkout:write', 'Create a reusable payment link', { status: 201, body: offer },
    ({ gateway, merchant, body: b }) => gateway.createPaymentLink(merchant, b)],
  ['GET', '/v1/payment_links', 'checkout:read', 'List payment links', { query: { ...page, ...period, ...withMetadata } },
    ({ gateway, merchant, query }) => gateway.listPaymentLinks(merchant, query)],
  ['POST', '/v1/payment_links/{id}/deactivate', 'checkout:write', 'Deactivate a payment link', {},
    ({ gateway, merchant, id }) => gateway.deactivatePaymentLink(merchant, id)],

  // Used by the hosted pages; the unguessable id is the credential.
  ['GET', '/v1/hosted/{id}', PUBLIC, 'Get what the hosted checkout page shows', {},
    ({ gateway, id }) => gateway.getHostedCheckout(id)],
  ['POST', '/v1/hosted/{id}/pay', PUBLIC, 'Pay on the hosted checkout page', { body: cardDetails, declines: true },
    ({ gateway, id, body: b }) => paymentResult(200)(gateway.payHostedCheckout(id, b))],
  ['GET', '/v1/challenges/{id}', PUBLIC, 'Get what the 3-D Secure page shows', {},
    ({ gateway, id }) => gateway.getChallenge(id)],
  ['POST', '/v1/challenges/{id}', PUBLIC, 'Answer the 3-D Secure challenge as the cardholder',
    { declines: true, body: body({ outcome: choice('succeeded', 'failed') }, ['outcome']) },
    ({ gateway, id, body: b }) => paymentResult(200)(gateway.completeChallenge(id, b))],

  // Webhooks and events
  ['POST', '/v1/webhook_endpoints', 'webhooks:write', 'Register a webhook endpoint',
    { status: 201, body: body({ url, events: listOf(choice('*', ...EVENT_TYPES)), description: string }, ['url']) },
    ({ gateway, merchant, body: b }) => gateway.createWebhookEndpoint(merchant, b)],
  ['GET', '/v1/webhook_endpoints', 'webhooks:read', 'List webhook endpoints', { query: page },
    ({ gateway, merchant, query }) => gateway.listWebhookEndpoints(merchant, query)],
  ['DELETE', '/v1/webhook_endpoints/{id}', 'webhooks:write', 'Delete a webhook endpoint', {},
    ({ gateway, merchant, id }) => gateway.deleteWebhookEndpoint(merchant, id)],
  ['GET', '/v1/webhook_deliveries', 'webhooks:read', 'List webhook deliveries with their attempts', {
    query: { ...page, status: choice('pending', 'succeeded', 'failed', 'canceled'), endpoint: string, event: string },
  }, ({ gateway, merchant, query }) => gateway.listWebhookDeliveries(merchant, query)],
  ['GET', '/v1/webhook_deliveries/{id}', 'webhooks:read', 'Get a webhook delivery', {},
    ({ gateway, merchant, id }) => gateway.getWebhookDelivery(merchant, id)],
  ['POST', '/v1/webhook_deliveries/{id}/retry', 'webhooks:write', 'Send a finished delivery again', {},
    ({ gateway, merchant, id }) => gateway.retryWebhookDelivery(merchant, id)],
  ['GET', '/v1/events', 'webhooks:read', 'List events', { query: { ...page, type: choice(...EVENT_TYPES), ...period } },
    ({ gateway, merchant, query }) => gateway.listEvents(merchant, query)],
  ['GET', '/v1/events/{id}', 'webhooks:read', 'Get an event', {},
    ({ gateway, merchant, id }) => gateway.getEvent(merchant, id)],

  // Risk rules
  ['POST', '/v1/risk_rules', 'risk:write', 'Create a risk rule', {
    status: 201,
    body: body({
      name: string,
      action: choice('block', 'require_3ds', 'review'),
      conditions: body({
        amountAtLeast: minorUnits,
        currency,
        countries: listOf({ type: 'string', pattern: '^[A-Z]{2}$' }),
        scoreAtLeast: { type: 'integer', minimum: 0, maximum: 100 },
        velocity: body({ count: integer, windowSeconds: integer }, ['count', 'windowSeconds']),
      }),
    }, ['action', 'conditions']),
  }, ({ gateway, merchant, body: b }) => gateway.createRiskRule(merchant, b)],
  ['GET', '/v1/risk_rules', 'risk:read', 'List risk rules', { query: page },
    ({ gateway, merchant, query }) => gateway.listRiskRules(merchant, query)],
  ['DELETE', '/v1/risk_rules/{id}', 'risk:write', 'Delete a risk rule', {},
    ({ gateway, merchant, id }) => gateway.deleteRiskRule(merchant, id)],
];

const routes = definitions.map(([method, path, access, summary, options, handler]) => ({
  method,
  path,
  pattern: new RegExp(`^${path.replace('{id}', '(\\w+)')}$`),
  access,
  summary,
  status: 200,
  type: 'application/json; charset=utf-8',
  ...options,
  handler,
}));

// Authenticates the caller for a route and runs it. Returns [status, body].
function runRoute(route, { gateway, key, ...context }) {
  let merchant;
  if (route.access === ISSUER) gateway.authenticateIssuer(key);
  else if (route.access !== PUBLIC) merchant = gateway.authenticate(key, route.access);
  const result = route.handler({ gateway, merchant, ...context });
  return Array.isArray(result) ? result : [route.status, result];
}

module.exports = { routes, runRoute, PUBLIC, ISSUER, FULL_ACCESS };
