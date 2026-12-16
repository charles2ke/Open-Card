'use strict';

const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const card = require('./card');
const { Vault } = require('./vault');

const SUPPORTED_CURRENCIES = ['USD', 'EUR', 'GBP', 'KES', 'NGN', 'ZAR'];
const MAX_AMOUNT = 99999999; // in minor units (e.g. cents)
const TOKEN_TTL_MS = 15 * 60 * 1000;
const TOKEN_RECORD_RETENTION_MS = 24 * 60 * 60 * 1000; // after expiry
const CARD_VALIDITY_YEARS = 4;
const MAX_FAILED_VERIFICATION_ATTEMPTS = 5; // wrong expiry dates or CVCs per card
const MAX_AUDIT_ENTRIES = 10000; // in-memory buffer; use onAudit to persist events
const MAX_FAILED_AUTH_ATTEMPTS = 10; // per source address
const AUTH_LOCKOUT_MS = 30 * 60 * 1000;
const MAX_TRACKED_AUTH_SOURCES = 10000;
const MIN_ISSUER_KEY_LENGTH = 32;

// Test card numbers for the simulated external networks (Visa, Mastercard,
// Amex, Discover). Any other valid number on those networks is approved.
const EXTERNAL_TEST_DECLINES = {
  '4000000000000002': 'card_declined',
  '4000000000009995': 'insufficient_funds',
  '4000000000000127': 'incorrect_cvc',
  '5100000000000016': 'card_declined',
};

const DECLINE_MESSAGES = {
  card_declined: 'The card was declined.',
  insufficient_funds: 'The card has insufficient funds.',
  incorrect_cvc: 'The security code is incorrect.',
  expired_card: 'The card has expired.',
  card_blocked: 'The card has been blocked by the issuer.',
  currency_not_supported: 'The card does not support this currency.',
};

class GatewayError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'GatewayError';
    this.status = status;
    this.code = code;
  }
}

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}

function requireAmount(amount, field = 'amount') {
  if (!Number.isInteger(amount) || amount <= 0 || amount > MAX_AMOUNT) {
    throw new GatewayError(
      400,
      'invalid_amount',
      `${field} must be a positive integer in minor units no greater than ${MAX_AMOUNT}.`,
    );
  }
  return amount;
}

function requireCurrency(currency) {
  const upper = typeof currency === 'string' ? currency.toUpperCase() : '';
  if (!SUPPORTED_CURRENCIES.includes(upper)) {
    throw new GatewayError(
      400,
      'invalid_currency',
      `currency must be one of ${SUPPORTED_CURRENCIES.join(', ')}.`,
    );
  }
  return upper;
}

function optionalString(value, field, max = 255) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > max) {
    throw new GatewayError(400, 'invalid_request', `${field} must be a string of at most ${max} characters.`);
  }
  return value;
}

// In-memory payment gateway. It acts as:
//  * the acquirer/gateway that merchants call to take payments,
//  * the Open-Card network and issuer for cards in the "99" range,
//  * a simulator for external networks (Visa, Mastercard, Amex, Discover).
class Gateway {
  constructor({ vault = new Vault(), now = () => new Date(), onAudit = () => {}, issuerKey } = {}) {
    if (issuerKey !== undefined && (typeof issuerKey !== 'string' || issuerKey.length < MIN_ISSUER_KEY_LENGTH
      || /[^\x21-\x7e]/.test(issuerKey))) {
      throw new Error(`Issuer key must be a string of at least ${MIN_ISSUER_KEY_LENGTH} characters using printable non-space ASCII.`);
    }
    this.vault = vault;
    this.now = now;
    this.onAudit = onAudit;
    this.auditLog = [];
    this.context = new AsyncLocalStorage();
    this.issuerKeyHash = issuerKey === undefined ? null : this.vault.hmac(issuerKey);
    this.authFailures = new Map(); // failed authentication attempts by source address
    this.merchants = new Map();
    this.apiKeyIndex = new Map();
    this.accounts = new Map(); // Open-Card issuer accounts by id
    this.accountsByFingerprint = new Map();
    this.tokens = new Map();
    this.tokenExpiryQueue = []; // tokens still holding card data, oldest first
    this.tokenExpiryHead = 0;
    this.tokenPurgeTimer = null;
    this.tokenPurgeAt = null;
    this.payments = new Map();
    this.idempotency = new Map();
  }

  // ---- Audit trail -----------------------------------------------------

  // Records a security-relevant event (PCI-DSS Req. 10.2). Entries must never
  // contain full card numbers, CVCs or API keys.
  audit(type, details = {}) {
    const source = this.currentSource();
    const entry = { id: newId('evt'), type, at: this.now().toISOString(), ...(source ? { source } : {}), ...details };
    this.auditLog.push(entry);
    if (this.auditLog.length > MAX_AUDIT_ENTRIES) this.auditLog.shift();
    try {
      this.onAudit(entry);
    } catch {
      // A failing sink must not interrupt an operation after its state has changed.
    }
    return entry;
  }

  // ---- Request context -------------------------------------------------

  // Runs fn with request details (such as the client's source address) that
  // are added to audit entries and used to throttle failed authentication.
  runInContext(context, fn) {
    return this.context.run(context, fn);
  }

  currentSource() {
    const context = this.context.getStore();
    return context && typeof context.source === 'string' && context.source ? context.source : undefined;
  }

  // ---- Authentication lockout ------------------------------------------

  // Rejects requests from a source address that is locked out after too many
  // failed authentication attempts.
  checkAuthLockout() {
    const key = this.currentSource() || 'unknown';
    const record = this.authFailures.get(key);
    const nowMs = this.now().getTime();
    let atCapacity = !record && this.authFailures.size >= MAX_TRACKED_AUTH_SOURCES;
    if (atCapacity) {
      for (const entry of this.authFailures.values()) {
        if (entry.lockedUntil <= nowMs) {
          atCapacity = false;
          break;
        }
      }
    }
    if ((record && record.lockedUntil > nowMs) || atCapacity) {
      this.audit('auth.failed', { reason: atCapacity ? 'lockout_capacity' : 'locked_out' });
      throw new GatewayError(429, 'too_many_attempts', 'Too many failed authentication attempts. Try again later.');
    }
    if (record && record.lockedUntil) this.authFailures.delete(key);
  }

  recordAuthFailure(reason, scope) {
    const key = this.currentSource() || 'unknown';
    const nowMs = this.now().getTime();
    const existing = this.authFailures.get(key);
    if (!existing && this.authFailures.size >= MAX_TRACKED_AUTH_SOURCES) {
      let candidate;
      for (const [source, entry] of this.authFailures) {
        if (entry.lockedUntil && entry.lockedUntil <= nowMs) {
          candidate = source;
          break;
        }
        if (!entry.lockedUntil && candidate === undefined) candidate = source;
      }
      if (candidate === undefined) {
        this.audit('auth.failed', { reason: 'lockout_capacity' });
        throw new GatewayError(429, 'too_many_attempts', 'Too many failed authentication attempts. Try again later.');
      }
      this.authFailures.delete(candidate);
    }
    const record = existing || { failures: [], lockedUntil: 0 };
    record.failures = record.failures.filter((at) => nowMs - at <= AUTH_LOCKOUT_MS);
    record.failures.push(nowMs);
    // Re-insert so the map stays ordered by most recent failure.
    this.authFailures.delete(key);
    this.authFailures.set(key, record);
    this.audit('auth.failed', { reason, scope });
    if (record.failures.length >= MAX_FAILED_AUTH_ATTEMPTS) {
      record.lockedUntil = nowMs + AUTH_LOCKOUT_MS;
      this.audit('auth.locked_out', { scope, until: new Date(record.lockedUntil).toISOString() });
    }
  }

  // ---- Merchants -------------------------------------------------------

  createMerchant({ name } = {}) {
    if (typeof name !== 'string' || !name.trim() || name.length > 100) {
      throw new GatewayError(400, 'invalid_request', 'name is required (max 100 characters).');
    }
    const merchant = { id: newId('mer'), name: name.trim(), createdAt: this.now().toISOString() };
    const apiKey = `sk_test_${crypto.randomBytes(24).toString('hex')}`;
    this.merchants.set(merchant.id, merchant);
    this.apiKeyIndex.set(this.vault.hmac(apiKey), merchant.id);
    this.audit('merchant.created', { merchantId: merchant.id });
    return { merchant: { object: 'merchant', ...merchant }, apiKey };
  }

  authenticate(apiKey) {
    this.checkAuthLockout();
    const merchantId = typeof apiKey === 'string' ? this.apiKeyIndex.get(this.vault.hmac(apiKey)) : undefined;
    if (!merchantId) {
      this.recordAuthFailure(apiKey === undefined ? 'missing_api_key' : 'invalid_api_key', 'merchant');
      throw new GatewayError(401, 'unauthorized', 'A valid API key is required.');
    }
    return this.merchants.get(merchantId);
  }

  // Card administration requires the issuer key when one is configured. In
  // sandbox mode (no issuer key) these endpoints are open.
  authenticateIssuer(key) {
    if (this.issuerKeyHash === null) return;
    this.checkAuthLockout();
    const valid = typeof key === 'string'
      && crypto.timingSafeEqual(Buffer.from(this.vault.hmac(key)), Buffer.from(this.issuerKeyHash));
    if (!valid) {
      this.recordAuthFailure(key === undefined ? 'missing_issuer_key' : 'invalid_issuer_key', 'issuer');
      throw new GatewayError(401, 'unauthorized', 'A valid issuer key is required.');
    }
  }

  // ---- Open-Card issuing -----------------------------------------------

  issueCard({ holderName, creditLimit = 100000, currency = 'USD' } = {}) {
    if (typeof holderName !== 'string' || !holderName.trim() || holderName.length > 100) {
      throw new GatewayError(400, 'invalid_request', 'holderName is required (max 100 characters).');
    }
    requireAmount(creditLimit, 'creditLimit');
    const cur = requireCurrency(currency);

    let number;
    let fingerprint;
    do {
      let partial = card.OPEN_CARD_IIN;
      while (partial.length < 15) partial += String(crypto.randomInt(10));
      number = partial + card.luhnCheckDigit(partial);
      fingerprint = this.vault.hmac(number);
    } while (this.accountsByFingerprint.has(fingerprint));

    const cvc = String(crypto.randomInt(1000)).padStart(3, '0');
    const today = this.now();
    const expMonth = today.getUTCMonth() + 1;
    const expYear = today.getUTCFullYear() + CARD_VALIDITY_YEARS;

    const account = {
      id: newId('card'),
      fingerprint,
      last4: number.slice(-4),
      expMonth,
      expYear,
      cvcHash: this.vault.hmac(`${fingerprint}:${cvc}`),
      holderName: holderName.trim(),
      currency: cur,
      creditLimit,
      posted: 0,
      holds: new Map(),
      status: 'active',
      failedVerificationAttempts: 0,
      createdAt: today.toISOString(),
    };
    this.accounts.set(account.id, account);
    this.accountsByFingerprint.set(fingerprint, account);
    this.audit('card.issued', { cardId: account.id });

    // The full number and CVC are only ever returned here, once.
    return { ...this.publicAccount(account), number, cvc };
  }

  getCard(cardId) {
    const account = this.accounts.get(cardId);
    if (!account) throw new GatewayError(404, 'not_found', 'No such card.');
    return this.publicAccount(account);
  }

  setCardStatus(cardId, status) {
    if (status !== 'active' && status !== 'blocked') {
      throw new GatewayError(400, 'invalid_request', 'status must be "active" or "blocked".');
    }
    const account = this.accounts.get(cardId);
    if (!account) throw new GatewayError(404, 'not_found', 'No such card.');
    account.status = status;
    if (status === 'active') account.failedVerificationAttempts = 0;
    this.audit('card.status_changed', { cardId: account.id, status, reason: 'requested' });
    return this.publicAccount(account);
  }

  publicAccount(account) {
    const held = [...account.holds.values()].reduce((a, b) => a + b, 0);
    return {
      id: account.id,
      object: 'card',
      brand: 'opencard',
      last4: account.last4,
      expMonth: account.expMonth,
      expYear: account.expYear,
      holderName: account.holderName,
      currency: account.currency,
      status: account.status,
      creditLimit: account.creditLimit,
      balance: account.posted,
      held,
      available: account.creditLimit - account.posted - held,
      createdAt: account.createdAt,
    };
  }

  // ---- Tokenization ----------------------------------------------------

  // Erases the encrypted card number and CVC of expired tokens so sensitive
  // authentication data is not retained once it can no longer be used
  // (PCI-DSS Req. 3.2.1 / 3.3.1). Tokens share one TTL, so the queue is in
  // expiry order and only its head needs to be checked. Token records are
  // deleted TOKEN_RECORD_RETENTION_MS after they expire (the token map is
  // also in expiry order).
  purgeExpiredTokens() {
    const nowMs = this.now().getTime();
    for (const [id, token] of this.tokens) {
      if (nowMs <= token.expiresAt + TOKEN_RECORD_RETENTION_MS) break;
      token.secret = null;
      this.tokens.delete(id);
    }
    const queue = this.tokenExpiryQueue;
    let head = this.tokenExpiryHead;
    while (head < queue.length && (queue[head].secret === null || nowMs > queue[head].expiresAt)) {
      queue[head].secret = null;
      queue[head] = undefined;
      head += 1;
    }
    if (head && head * 2 >= queue.length) {
      this.tokenExpiryQueue = queue.slice(head);
      head = 0;
    }
    this.tokenExpiryHead = head;
  }

  // Runs at the next secret expiry or record deletion, even without requests.
  scheduleTokenPurge() {
    const nextSecret = this.tokenExpiryQueue[this.tokenExpiryHead];
    const oldestRecord = this.tokens.values().next().value;
    const nextAt = Math.min(
      nextSecret ? nextSecret.expiresAt + 1 : Infinity,
      oldestRecord ? oldestRecord.expiresAt + TOKEN_RECORD_RETENTION_MS + 1 : Infinity,
    );
    if (nextAt === Infinity || (this.tokenPurgeTimer && this.tokenPurgeAt <= nextAt)) return;
    if (this.tokenPurgeTimer) clearTimeout(this.tokenPurgeTimer);
    this.tokenPurgeAt = nextAt;
    const delay = Math.max(0, nextAt - this.now().getTime());
    this.tokenPurgeTimer = setTimeout(() => {
      this.tokenPurgeTimer = null;
      this.tokenPurgeAt = null;
      this.purgeExpiredTokens();
      this.scheduleTokenPurge();
    }, delay);
    this.tokenPurgeTimer.unref();
  }

  createToken(details = {}) {
    this.purgeExpiredTokens();
    const result = card.validateCard(details, this.now());
    if (!result.valid) throw new GatewayError(400, result.code, result.message);
    const token = {
      id: newId('tok'),
      secret: this.vault.encrypt({ number: result.number, cvc: String(details.cvc) }),
      card: this.cardSummary(result),
      fingerprint: this.vault.hmac(result.number),
      used: false,
      expiresAt: this.now().getTime() + TOKEN_TTL_MS,
    };
    this.tokens.set(token.id, token);
    this.tokenExpiryQueue.push(token);
    this.scheduleTokenPurge();
    this.audit('token.created', { tokenId: token.id });
    return {
      id: token.id,
      object: 'token',
      card: token.card,
      expiresAt: new Date(token.expiresAt).toISOString(),
    };
  }

  cardSummary({ number, brand, expMonth, expYear }) {
    return { brand, last4: number.slice(-4), expMonth, expYear };
  }

  // Resolves a payment source (token id or raw card details) into card data.
  resolveSource({ token, card: rawCard }) {
    if (token !== undefined) {
      this.purgeExpiredTokens();
      const record = typeof token === 'string' ? this.tokens.get(token) : undefined;
      if (!record) throw new GatewayError(400, 'invalid_token', 'No such token.');
      if (record.used) throw new GatewayError(400, 'token_already_used', 'The token has already been used.');
      if (this.now().getTime() > record.expiresAt) {
        throw new GatewayError(400, 'token_expired', 'The token has expired.');
      }
      if (card.isExpired(record.card.expMonth, record.card.expYear, this.now())) {
        throw new GatewayError(400, 'expired_card', 'The card has expired.');
      }
      const secret = this.vault.decrypt(record.secret);
      // Tokens are single use; discard the sensitive data immediately.
      record.used = true;
      record.secret = null;
      return { ...record.card, number: secret.number, cvc: secret.cvc };
    }
    if (rawCard && typeof rawCard === 'object') {
      const result = card.validateCard(rawCard, this.now());
      if (!result.valid) throw new GatewayError(400, result.code, result.message);
      return { ...this.cardSummary(result), number: result.number, cvc: String(rawCard.cvc) };
    }
    throw new GatewayError(400, 'invalid_request', 'Either token or card is required.');
  }

  // ---- Network routing / issuer authorization --------------------------

  authorizeWithNetwork(source, amount, currency, paymentId) {
    if (source.brand === 'opencard') {
      return this.issuerAuthorize(source, amount, currency, paymentId);
    }
    const code = EXTERNAL_TEST_DECLINES[source.number];
    return code ? { approved: false, code } : { approved: true };
  }

  issuerAuthorize(source, amount, currency, paymentId) {
    const fingerprint = this.vault.hmac(source.number);
    const account = this.accountsByFingerprint.get(fingerprint);
    if (!account) return { approved: false, code: 'card_declined' };
    if (account.status !== 'active') return { approved: false, code: 'card_blocked' };
    if (account.expMonth !== source.expMonth || account.expYear !== source.expYear) {
      this.recordFailedVerification(account, 'too_many_failed_expiry');
      return { approved: false, code: 'card_declined' };
    }
    const cvcHash = this.vault.hmac(`${fingerprint}:${source.cvc}`);
    if (!crypto.timingSafeEqual(Buffer.from(cvcHash), Buffer.from(account.cvcHash))) {
      this.recordFailedVerification(account, 'too_many_failed_cvc');
      return { approved: false, code: 'incorrect_cvc' };
    }
    account.failedVerificationAttempts = 0;
    if (account.currency !== currency) return { approved: false, code: 'currency_not_supported' };
    if (this.publicAccount(account).available < amount) {
      return { approved: false, code: 'insufficient_funds' };
    }
    account.holds.set(paymentId, amount);
    return { approved: true, accountId: account.id };
  }

  // Blocks the card after repeated wrong expiry dates or CVCs (counted
  // together) to stop brute-force guessing of either value.
  recordFailedVerification(account, reason) {
    account.failedVerificationAttempts += 1;
    if (account.failedVerificationAttempts >= MAX_FAILED_VERIFICATION_ATTEMPTS && account.status !== 'blocked') {
      account.status = 'blocked';
      this.audit('card.status_changed', { cardId: account.id, status: 'blocked', reason });
    }
  }

  // Settles part (or all) of an authorization hold and releases the rest.
  issuerCapture(payment, amount) {
    const account = payment.issuerAccountId && this.accounts.get(payment.issuerAccountId);
    if (!account) return;
    account.holds.delete(payment.id);
    account.posted += amount;
  }

  issuerRelease(payment) {
    const account = payment.issuerAccountId && this.accounts.get(payment.issuerAccountId);
    if (account) account.holds.delete(payment.id);
  }

  issuerRefund(payment, amount) {
    const account = payment.issuerAccountId && this.accounts.get(payment.issuerAccountId);
    if (account) account.posted -= amount;
  }

  // ---- Payments --------------------------------------------------------

  createPayment(merchant, params = {}, { idempotencyKey } = {}) {
    let idemKey;
    let requestHash;
    if (idempotencyKey !== undefined) {
      if (typeof idempotencyKey !== 'string' || !idempotencyKey || idempotencyKey.length > 255) {
        throw new GatewayError(400, 'invalid_request', 'Idempotency-Key must be 1-255 characters.');
      }
      idemKey = `${merchant.id}:${idempotencyKey}`;
      // The CVC is left out so no derivative of it is retained after
      // authorization (PCI-DSS Req. 3.3.1).
      requestHash = this.vault.hmac(JSON.stringify(params, (key, value) =>
        key === 'cvc'
          ? undefined
          : value && typeof value === 'object' && !Array.isArray(value)
          ? Object.fromEntries(Object.keys(value).sort().map((name) => [name, value[name]]))
          : value,
      ));
      const previous = this.idempotency.get(idemKey);
      if (previous) {
        if (previous.requestHash !== requestHash) {
          throw new GatewayError(409, 'idempotency_conflict', 'Idempotency-Key was reused with different parameters.');
        }
        return this.publicPayment(this.payments.get(previous.paymentId));
      }
    }

    const amount = requireAmount(params.amount);
    const currency = requireCurrency(params.currency);
    const description = optionalString(params.description, 'description');
    const capture = params.capture === undefined ? true : params.capture;
    if (typeof capture !== 'boolean') {
      throw new GatewayError(400, 'invalid_request', 'capture must be a boolean.');
    }
    const source = this.resolveSource(params);

    const payment = {
      id: newId('pay'),
      merchantId: merchant.id,
      amount,
      currency,
      description,
      card: this.cardSummary(source),
      status: 'declined',
      amountCaptured: 0,
      amountRefunded: 0,
      authorizationCode: null,
      failureCode: null,
      failureMessage: null,
      issuerAccountId: null,
      refunds: [],
      createdAt: this.now().toISOString(),
    };

    const decision = this.authorizeWithNetwork(source, amount, currency, payment.id);
    if (decision.approved) {
      payment.status = 'authorized';
      payment.authorizationCode = String(crypto.randomInt(1000000)).padStart(6, '0');
      payment.issuerAccountId = decision.accountId || null;
    } else {
      payment.failureCode = decision.code;
      payment.failureMessage = DECLINE_MESSAGES[decision.code] || DECLINE_MESSAGES.card_declined;
    }
    this.payments.set(payment.id, payment);
    this.audit(payment.status === 'authorized' ? 'payment.authorized' : 'payment.declined', {
      merchantId: merchant.id,
      paymentId: payment.id,
      amount,
      currency,
      ...(payment.failureCode ? { failureCode: payment.failureCode } : {}),
    });
    if (idemKey) this.idempotency.set(idemKey, { requestHash, paymentId: payment.id });

    if (payment.status === 'authorized' && capture) {
      return this.capturePayment(merchant, payment.id);
    }
    return this.publicPayment(payment);
  }

  findPayment(merchant, paymentId) {
    const payment = this.payments.get(paymentId);
    if (!payment || payment.merchantId !== merchant.id) {
      throw new GatewayError(404, 'not_found', 'No such payment.');
    }
    return payment;
  }

  getPayment(merchant, paymentId) {
    return this.publicPayment(this.findPayment(merchant, paymentId));
  }

  listPayments(merchant) {
    return [...this.payments.values()]
      .filter((p) => p.merchantId === merchant.id)
      .map((p) => this.publicPayment(p));
  }

  capturePayment(merchant, paymentId, { amount } = {}) {
    const payment = this.findPayment(merchant, paymentId);
    if (payment.status !== 'authorized') {
      throw new GatewayError(409, 'invalid_state', `Cannot capture a payment with status "${payment.status}".`);
    }
    const toCapture = amount === undefined ? payment.amount : requireAmount(amount);
    if (toCapture > payment.amount) {
      throw new GatewayError(400, 'invalid_amount', 'Cannot capture more than the authorized amount.');
    }
    this.issuerCapture(payment, toCapture);
    payment.amountCaptured = toCapture;
    payment.status = 'captured';
    this.audit('payment.captured', { merchantId: merchant.id, paymentId: payment.id, amount: toCapture });
    return this.publicPayment(payment);
  }

  voidPayment(merchant, paymentId) {
    const payment = this.findPayment(merchant, paymentId);
    if (payment.status !== 'authorized') {
      throw new GatewayError(409, 'invalid_state', `Cannot void a payment with status "${payment.status}".`);
    }
    this.issuerRelease(payment);
    payment.status = 'voided';
    this.audit('payment.voided', { merchantId: merchant.id, paymentId: payment.id });
    return this.publicPayment(payment);
  }

  refundPayment(merchant, paymentId, { amount, reason } = {}) {
    const payment = this.findPayment(merchant, paymentId);
    if (payment.status !== 'captured' && payment.status !== 'partially_refunded') {
      throw new GatewayError(409, 'invalid_state', `Cannot refund a payment with status "${payment.status}".`);
    }
    const refundable = payment.amountCaptured - payment.amountRefunded;
    const toRefund = amount === undefined ? refundable : requireAmount(amount);
    if (toRefund > refundable) {
      throw new GatewayError(400, 'invalid_amount', `Cannot refund more than ${refundable}.`);
    }
    const refund = {
      id: newId('re'),
      object: 'refund',
      amount: toRefund,
      reason: optionalString(reason, 'reason'),
      createdAt: this.now().toISOString(),
    };
    this.issuerRefund(payment, toRefund);
    payment.refunds.push(refund);
    payment.amountRefunded += toRefund;
    payment.status = payment.amountRefunded === payment.amountCaptured ? 'refunded' : 'partially_refunded';
    this.audit('payment.refunded', { merchantId: merchant.id, paymentId: payment.id, amount: toRefund });
    return this.publicPayment(payment);
  }

  getBalance(merchant) {
    const balances = {};
    for (const p of this.payments.values()) {
      if (p.merchantId !== merchant.id || p.amountCaptured === 0) continue;
      const b = balances[p.currency] || { currency: p.currency, captured: 0, refunded: 0, net: 0 };
      b.captured += p.amountCaptured;
      b.refunded += p.amountRefunded;
      b.net = b.captured - b.refunded;
      balances[p.currency] = b;
    }
    return { object: 'balance', balances: Object.values(balances) };
  }

  publicPayment(payment) {
    const { issuerAccountId, ...rest } = payment;
    return { object: 'payment', ...rest, card: { ...payment.card }, refunds: payment.refunds.map((r) => ({ ...r })) };
  }
}

module.exports = {
  Gateway,
  GatewayError,
  SUPPORTED_CURRENCIES,
  EXTERNAL_TEST_DECLINES,
  MAX_AMOUNT,
  MAX_FAILED_AUTH_ATTEMPTS,
  AUTH_LOCKOUT_MS,
};
