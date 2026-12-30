'use strict';

const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const card = require('./card');
const { Vault } = require('./vault');
const {
  SUPPORTED_CURRENCIES, MAX_AMOUNT, DAY_MS, GatewayError, invalid, newId, requireAmount, requireCurrency, optionalString,
  optionalBoolean, oneOf, parseMetadata, optionalUrl, paginate, equals, createdFrom, createdTo,
} = require('./common');
const { FxRates, convert } = require('./fx');
const apiKeys = require('./api-keys');
const webhooks = require('./webhooks');
const risk = require('./risk');
const ledger = require('./ledger');
const disputes = require('./disputes');
const billing = require('./billing');
const hosted = require('./hosted');

const TOKEN_TTL_MS = 15 * 60 * 1000;
const TOKEN_RECORD_RETENTION_MS = 24 * 60 * 60 * 1000; // after expiry
const CARD_VALIDITY_YEARS = 4;
const MAX_FAILED_VERIFICATION_ATTEMPTS = 5; // wrong expiry dates or CVCs per card
const MAX_AUDIT_ENTRIES = 10000; // in-memory buffer; use onAudit to persist events
const MAX_FAILED_AUTH_ATTEMPTS = 10; // per source address
const AUTH_LOCKOUT_MS = 30 * 60 * 1000;
const MAX_TRACKED_AUTH_SOURCES = 10000;
const MIN_ISSUER_KEY_LENGTH = 32;
const DEFAULT_AUTHORIZATION_HOLD_MS = 7 * DAY_MS;
const CHALLENGE_TTL_MS = 15 * 60 * 1000;

// Records kept in memory and written through to the store when one is
// configured. Tokens are never stored because they hold card numbers and CVCs.
const COLLECTIONS = [
  'merchants', 'apiKeys', 'accounts', 'payments', 'idempotency', 'webhookEndpoints', 'events', 'webhookDeliveries',
  'riskRules', 'transactions', 'disputes', 'payouts', 'customers', 'paymentMethods', 'subscriptions', 'invoices',
  'checkoutSessions', 'paymentLinks',
];

// Test card numbers for the simulated external networks (Visa, Mastercard,
// Amex, Discover). Any other valid number on those networks is approved.
const EXTERNAL_TEST_DECLINES = {
  '4000000000000002': 'card_declined',
  '4000000000009995': 'insufficient_funds',
  '4000000000000127': 'incorrect_cvc',
  '5100000000000016': 'card_declined',
  '4000000000000069': 'expired_card',
  '4000000000000036': 'incorrect_zip',
  '4000000000000119': 'issuer_unavailable',
  '4000008260003178': 'insufficient_funds', // after 3-D Secure succeeds
};

// Other simulated behaviour: 3-D Secure (`succeeds` tells whether the
// challenge can be passed), a dispute after capture, or a fixed risk score.
const EXTERNAL_TEST_BEHAVIOURS = {
  '4000000000003220': { threeDS: { succeeds: true } },
  '4000008260003178': { threeDS: { succeeds: true } },
  '4000008400001280': { threeDS: { succeeds: false } },
  '4000000000000259': { dispute: 'fraudulent' },
  '4000000000009235': { riskScore: 75 },
  '4100000000000019': { riskScore: 95 },
};

// Declines found while checking the card details, before any authorization.
const VERIFICATION_DECLINES = ['incorrect_cvc', 'incorrect_zip', 'expired_card'];

// Test cards 400000NNN… carry the ISO 3166 numeric code of the card's country.
const TEST_CARD_COUNTRIES = { 840: 'US', 826: 'GB', 276: 'DE', 250: 'FR', 404: 'KE', 566: 'NG', 710: 'ZA' };

const DECLINE_MESSAGES = {
  card_declined: 'The card was declined.',
  insufficient_funds: 'The card has insufficient funds.',
  incorrect_cvc: 'The security code is incorrect.',
  expired_card: 'The card has expired.',
  card_blocked: 'The card has been blocked by the issuer.',
  currency_not_supported: 'The card does not support this currency.',
  incorrect_zip: 'The postal code does not match the card.',
  issuer_unavailable: 'The card issuer could not be reached. Try again later.',
  risk_blocked: 'The payment was blocked by the risk rules.',
  authentication_required: 'The card requires authentication, which is not possible off-session.',
  authentication_failed: 'The cardholder could not be authenticated.',
  authentication_expired: 'The cardholder did not complete authentication in time.',
};

// Payment gateway. State is held in memory and optionally written through to a
// store (see store.js). It acts as:
//  * the acquirer/gateway that merchants call to take payments,
//  * the Open-Card network and issuer for cards in the "99" range,
//  * a simulator for external networks (Visa, Mastercard, Amex, Discover).
class Gateway {
  constructor({
    vault, now = () => new Date(), onAudit = () => {}, issuerKey, store = null,
    authorizationHoldMs = DEFAULT_AUTHORIZATION_HOLD_MS, fees, fxRates, publicUrl, allowPrivateWebhooks = false,
    webhookSender = webhooks.sendWebhook,
  } = {}) {
    if (store && !vault && !process.env.OPEN_CARD_VAULT_KEY) {
      throw new Error('OPEN_CARD_VAULT_KEY must be set when persistence is enabled.');
    }
    if (!Number.isSafeInteger(authorizationHoldMs) || authorizationHoldMs <= 0 || authorizationHoldMs > 365 * DAY_MS) {
      throw new Error('The authorization hold period must be a positive number of milliseconds of at most 365 days.');
    }
    if (issuerKey !== undefined && (typeof issuerKey !== 'string' || issuerKey.length < MIN_ISSUER_KEY_LENGTH
      || /[^\x21-\x7e]/.test(issuerKey))) {
      throw new Error(`Issuer key must be a string of at least ${MIN_ISSUER_KEY_LENGTH} characters using printable non-space ASCII.`);
    }
    this.vault = vault || new Vault();
    this.now = now;
    this.onAudit = onAudit;
    this.auditLog = [];
    this.context = new AsyncLocalStorage();
    this.issuerKeyHash = issuerKey === undefined ? null : this.vault.hmac(issuerKey);
    this.authFailures = new Map(); // failed authentication attempts by source address
    this.authorizationHoldMs = authorizationHoldMs;
    this.fees = ledger.validateFees(fees);
    this.fx = new FxRates(fxRates);
    this.publicUrl = (optionalUrl(publicUrl, 'publicUrl') || '').replace(/\/+$/, '');
    this.allowPrivateWebhooks = allowPrivateWebhooks;
    this.webhookSender = webhookSender;
    for (const collection of COLLECTIONS) this[collection] = new Map(); // `accounts` are Open-Card issuer accounts
    this.apiKeyIndex = new Map(); // API keys by keyed hash
    this.accountsByFingerprint = new Map();
    this.tokens = new Map();
    this.tokenExpiryQueue = []; // tokens still holding card data, oldest first
    this.tokenExpiryHead = 0;
    this.tokenPurgeTimer = null;
    this.tokenPurgeAt = null;
    this.openAuthorizations = new Map(); // payments that expire unless captured or authenticated
    this.nextExpiryAt = Infinity;
    this.challengeIndex = new Map(); // payment ids by 3-D Secure challenge id
    this.pendingDeliveries = new Set();
    this.deliveriesInFlight = new Set();
    this.cardActivity = new Map(); // recent payments by merchant and card
    // Test cards are looked up by fingerprint so that saved cards and pending
    // challenges do not need the card number.
    this.testBehaviours = new Map();
    for (const number of new Set([...Object.keys(EXTERNAL_TEST_DECLINES), ...Object.keys(EXTERNAL_TEST_BEHAVIOURS)])) {
      this.testBehaviours.set(this.vault.hmac(number), {
        decline: EXTERNAL_TEST_DECLINES[number], ...EXTERNAL_TEST_BEHAVIOURS[number],
      });
    }
    this.store = store;
    this.dirty = new Map();
    this.flushScheduled = false;
    if (store) this.load();
  }

  // ---- Persistence -----------------------------------------------------

  load() {
    const keyCheck = this.vault.hmac('open-card-vault-key-check');
    let storedKeyCheck = null;
    let empty = true;
    for (const [collection, id, record] of this.store.load()) {
      empty = false;
      if (collection === 'meta') {
        if (id === 'vaultKeyCheck') storedKeyCheck = record;
        continue;
      }
      if (!COLLECTIONS.includes(collection)) throw new Error(`The database has an unknown collection: ${collection}.`);
      if (collection === 'accounts') record.holds = new Map(record.holds);
      this[collection].set(id, record);
    }
    if (!empty && storedKeyCheck !== keyCheck) {
      throw new Error('OPEN_CARD_VAULT_KEY is not the key this database was created with.');
    }
    if (empty) this.store.write([['meta', 'vaultKeyCheck', keyCheck]]);

    for (const key of this.apiKeys.values()) this.apiKeyIndex.set(key.hash, key);
    for (const account of this.accounts.values()) this.accountsByFingerprint.set(account.fingerprint, account);
    for (const payment of this.payments.values()) {
      if (payment.expiresAt) this.trackExpiry(payment);
      if (payment.threeDSecure) this.challengeIndex.set(payment.threeDSecure.challengeId, payment.id);
      this.trackCardActivity(payment);
    }
    for (const delivery of this.webhookDeliveries.values()) {
      if (delivery.status === 'pending') this.pendingDeliveries.add(delivery);
    }
  }

  // Adds a record or marks it as changed. Every change to a record in
  // COLLECTIONS must be followed by a call to save() or remove().
  save(collection, record, id = record.id) {
    this[collection].set(id, record);
    this.markDirty(collection, id);
  }

  remove(collection, id) {
    this[collection].delete(id);
    this.markDirty(collection, id);
  }

  markDirty(collection, id) {
    if (!this.store) return;
    this.dirty.set(`${collection}:${id}`, [collection, id]);
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    queueMicrotask(() => {
      this.flushScheduled = false;
      this.tryFlush();
    });
  }

  // Writes all changes in one transaction. After a failure they stay marked
  // and are written by the next flush.
  flush() {
    if (!this.store || !this.dirty.size) return;
    this.store.write([...this.dirty.values()].map(([collection, id]) => {
      const record = this[collection].get(id);
      if (record === undefined) return [collection, id, null];
      return [collection, id, collection === 'accounts' ? { ...record, holds: [...record.holds] } : record];
    }));
    this.dirty.clear();
  }

  tryFlush() {
    try {
      this.flush();
      return true;
    } catch (err) {
      this.audit('storage.write_failed', { error: String(err.message).slice(0, 255) });
      return false;
    }
  }

  // Writes outstanding changes and releases the store.
  close() {
    if (this.tokenPurgeTimer) clearTimeout(this.tokenPurgeTimer);
    this.tokenPurgeTimer = null;
    if (!this.store) return;
    try {
      this.flush();
    } finally {
      this.store.close();
      this.store = null;
    }
  }

  // ---- Shared record access --------------------------------------------

  // Returns a merchant's own record; others look as if they did not exist.
  owned(map, merchant, id, label) {
    const record = typeof id === 'string' ? map.get(id) : undefined;
    if (!record || record.merchantId !== merchant.id) throw new GatewayError(404, 'not_found', `No such ${label}.`);
    return record;
  }

  ownedList(map, merchant) {
    return [...map.values()].filter((record) => record.merchantId === merchant.id);
  }

  list(records, query, filters, view, options) {
    const { data, hasMore } = paginate(records, query, filters, options);
    return { object: 'list', data: data.map((record) => view.call(this, record)), hasMore };
  }

  // ---- Scheduled work --------------------------------------------------

  // Runs everything that is due: expiring holds and challenges, subscription
  // billing, dispute deadlines, payouts and webhook deliveries. The server
  // calls this every second. A failure in one item does not stop the others.
  async runDueJobs() {
    const nowMs = this.now().getTime();
    const run = (job, fn) => {
      try {
        fn();
      } catch (err) {
        this.audit('job.failed', { job, error: err.code || err.name });
      }
    };
    run('authorizations', () => this.expireAuthorizations());
    for (const subscription of this.subscriptions.values()) run('subscriptions', () => this.billSubscription(subscription));
    run('disputes', () => this.expireDisputes(nowMs));
    run('payouts', () => this.runDuePayouts(nowMs));
    for (const session of this.checkoutSessions.values()) this.refreshSession(session);
    this.pruneEvents(nowMs);
    if (this.tryFlush()) await this.deliverDueWebhooks();
    this.tryFlush();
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
    this.save('merchants', merchant);
    const { apiKey } = this.addApiKey(merchant, { scopes: ['*'] });
    this.audit('merchant.created', { merchantId: merchant.id });
    return { merchant: { object: 'merchant', ...merchant }, apiKey };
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

  issueCard({ holderName, creditLimit = 100000, currency = 'USD', country, internationalPayments } = {}) {
    if (typeof holderName !== 'string' || !holderName.trim() || holderName.length > 100) {
      throw new GatewayError(400, 'invalid_request', 'holderName is required (max 100 characters).');
    }
    requireAmount(creditLimit, 'creditLimit');
    const cur = requireCurrency(currency);
    if (country !== undefined && (typeof country !== 'string' || !/^[A-Z]{2}$/.test(country))) {
      throw invalid('country must be a two-letter uppercase country code.');
    }
    // Payments in other currencies are converted only if the card allows it.
    const international = optionalBoolean(internationalPayments, 'internationalPayments', false);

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
      country: country || null,
      internationalPayments: international,
      creditLimit,
      posted: 0,
      holds: new Map(),
      status: 'active',
      failedVerificationAttempts: 0,
      createdAt: today.toISOString(),
    };
    this.save('accounts', account);
    this.accountsByFingerprint.set(fingerprint, account);
    this.audit('card.issued', { cardId: account.id });

    // The full number and CVC are only ever returned here, once.
    return { ...this.publicAccount(account), number, cvc };
  }

  getCard(cardId) {
    this.expireAuthorizations();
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
    this.save('accounts', account);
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
      country: account.country,
      internationalPayments: account.internationalPayments,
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

  cardSummary({ number, last4 = number.slice(-4), brand, expMonth, expYear }) {
    return { brand, last4, expMonth, expYear };
  }

  cardCountry(number, fingerprint) {
    const account = this.accountsByFingerprint.get(fingerprint);
    if (account) return account.country;
    return (number.startsWith('400000') && TEST_CARD_COUNTRIES[number.slice(6, 9)]) || null;
  }

  // Resolves a payment source (token id or raw card details) into card data.
  // The full number is not part of the result; the fingerprint identifies the card.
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
      return {
        ...record.card,
        cvc: secret.cvc,
        fingerprint: record.fingerprint,
        country: this.cardCountry(secret.number, record.fingerprint),
      };
    }
    if (rawCard && typeof rawCard === 'object') {
      const result = card.validateCard(rawCard, this.now());
      if (!result.valid) throw new GatewayError(400, result.code, result.message);
      const fingerprint = this.vault.hmac(result.number);
      return {
        ...this.cardSummary(result),
        cvc: String(rawCard.cvc),
        fingerprint,
        country: this.cardCountry(result.number, fingerprint),
      };
    }
    throw new GatewayError(400, 'invalid_request', 'Either token or card is required.');
  }

  // ---- Network routing / issuer authorization --------------------------

  testBehaviour({ fingerprint }) {
    return this.testBehaviours.get(fingerprint) || {};
  }

  // Checks the card details without reserving any funds. Returns a decline
  // code, or null if they are correct. Saved cards were verified when they were
  // saved and have no CVC (`cvcVerified`).
  verifySource(source) {
    if (card.isExpired(source.expMonth, source.expYear, this.now())) return 'expired_card';
    if (source.brand !== 'opencard') {
      const { decline } = this.testBehaviour(source);
      return VERIFICATION_DECLINES.includes(decline) ? decline : null;
    }
    const account = this.accountsByFingerprint.get(source.fingerprint);
    if (!account) return 'card_declined';
    if (account.status !== 'active') return 'card_blocked';
    if (account.expMonth !== source.expMonth || account.expYear !== source.expYear) {
      this.recordFailedVerification(account, 'too_many_failed_expiry');
      return 'card_declined';
    }
    if (source.cvcVerified === true) return null;
    const cvcHash = this.vault.hmac(`${source.fingerprint}:${source.cvc}`);
    if (!crypto.timingSafeEqual(Buffer.from(cvcHash), Buffer.from(account.cvcHash))) {
      this.recordFailedVerification(account, 'too_many_failed_cvc');
      return 'incorrect_cvc';
    }
    account.failedVerificationAttempts = 0;
    this.save('accounts', account);
    return null;
  }

  // Asks the card's issuer to approve a verified payment and reserve the funds.
  authorizeWithNetwork(payment) {
    if (payment.card.brand === 'opencard') return this.issuerAuthorize(payment);
    const { decline } = this.testBehaviour(payment);
    return decline ? { approved: false, code: decline } : { approved: true };
  }

  issuerAuthorize(payment) {
    const account = this.accountsByFingerprint.get(payment.fingerprint);
    if (!account) return { approved: false, code: 'card_declined' };
    if (account.status !== 'active') return { approved: false, code: 'card_blocked' };
    let hold = payment.amount;
    let fx = null;
    if (account.currency !== payment.currency) {
      if (!account.internationalPayments) return { approved: false, code: 'currency_not_supported' };
      const rate = this.fx.rate(payment.currency, account.currency);
      hold = convert(payment.amount, rate);
      fx = { from: payment.currency, to: account.currency, rate, cardAmount: hold, source: this.fx.source };
    }
    if (this.publicAccount(account).available < hold) {
      return { approved: false, code: 'insufficient_funds' };
    }
    account.holds.set(payment.id, hold);
    this.save('accounts', account);
    return { approved: true, accountId: account.id, fx };
  }

  // Blocks the card after repeated wrong expiry dates or CVCs (counted
  // together) to stop brute-force guessing of either value.
  recordFailedVerification(account, reason) {
    account.failedVerificationAttempts += 1;
    this.save('accounts', account);
    if (account.failedVerificationAttempts >= MAX_FAILED_VERIFICATION_ATTEMPTS && account.status !== 'blocked') {
      account.status = 'blocked';
      this.audit('card.status_changed', { cardId: account.id, status: 'blocked', reason });
    }
  }

  issuerAccount(payment) {
    return payment.issuerAccountId ? this.accounts.get(payment.issuerAccountId) : undefined;
  }

  // Settles part (or all) of an authorization hold and releases the rest.
  issuerCapture(payment, amount) {
    const account = this.issuerAccount(payment);
    if (!account) return;
    account.holds.delete(payment.id);
    if (payment.fx) payment.fx.cardAmount = convert(amount, payment.fx.rate);
    account.posted += payment.fx ? payment.fx.cardAmount : amount;
    this.save('accounts', account);
  }

  issuerRelease(payment) {
    const account = this.issuerAccount(payment);
    if (!account) return;
    account.holds.delete(payment.id);
    this.save('accounts', account);
  }

  // Brings the cardholder's credit in line with the refunded and disputed
  // amounts. Working from the totals means that converted amounts always add
  // up: a full refund returns exactly what was charged.
  syncIssuerCredit(payment) {
    const account = this.issuerAccount(payment);
    if (!account) return;
    const returned = payment.amountRefunded + payment.amountDisputed;
    let credit = returned;
    if (payment.fx) {
      const { cardAmount, rate } = payment.fx;
      credit = returned === payment.amountCaptured ? cardAmount : Math.min(cardAmount, convert(returned, rate));
    }
    account.posted -= credit - payment.cardCredited;
    payment.cardCredited = credit;
    this.save('accounts', account);
  }

  getFxRates() {
    return this.fx.public();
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
      const request = params.card && typeof params.card === 'object' && !Array.isArray(params.card)
        ? { ...params, card: { ...params.card, cvc: undefined } }
        : params;
      requestHash = this.vault.hmac(JSON.stringify(request, (key, value) =>
        value && typeof value === 'object' && !Array.isArray(value)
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

    const options = {
      amount: requireAmount(params.amount),
      currency: requireCurrency(params.currency),
      description: optionalString(params.description, 'description'),
      metadata: parseMetadata(params.metadata),
      capture: optionalBoolean(params.capture, 'capture', true),
      offSession: optionalBoolean(params.offSession, 'offSession', false),
    };
    let source;
    if (params.paymentMethod !== undefined) {
      if (params.token !== undefined || params.card !== undefined) {
        throw invalid('Use only one of paymentMethod, token and card.');
      }
      const method = this.owned(this.paymentMethods, merchant, params.paymentMethod, 'payment method');
      options.customerId = method.customerId;
      options.paymentMethodId = method.id;
      source = this.savedSource(method);
    } else {
      if (options.offSession) throw invalid('offSession requires a saved paymentMethod.');
      source = this.resolveSource(params);
    }
    const payment = this.processPayment(merchant, source, options);
    if (idemKey) this.save('idempotency', { requestHash, paymentId: payment.id }, idemKey);
    return this.publicPayment(payment);
  }

  // Runs a payment through risk checks, card verification, 3-D Secure (which
  // suspends it as `requires_action`), authorization and capture. Returns the
  // internal payment record.
  processPayment(merchant, source, {
    amount, currency, capture, description = null, metadata = {}, offSession = false, customerId = null,
    paymentMethodId = null, subscriptionId = null, invoiceId = null, checkoutSessionId = null, paymentLinkId = null,
  }) {
    this.expireAuthorizations();
    const { action, ...assessment } = this.assessRisk(merchant, source, amount, currency);
    const payment = {
      id: newId('pay'),
      merchantId: merchant.id,
      amount,
      currency,
      description,
      metadata: { ...metadata },
      card: this.cardSummary(source),
      status: 'declined',
      amountCaptured: 0,
      amountRefunded: 0,
      amountDisputed: 0,
      authorizationCode: null,
      failureCode: null,
      failureMessage: null,
      voidReason: null,
      expiresAt: null,
      availableAt: null,
      disputeId: null,
      customerId,
      paymentMethodId,
      subscriptionId,
      invoiceId,
      checkoutSessionId,
      paymentLinkId,
      risk: { ...assessment, action },
      threeDSecure: null,
      fx: null,
      issuerAccountId: null,
      fingerprint: source.fingerprint,
      captureOnAuthorization: capture,
      cardCredited: 0,
      refunds: [],
      createdAt: this.now().toISOString(),
    };
    this.trackCardActivity(payment);
    let failureCode = action === 'block' ? 'risk_blocked' : this.verifySource(source);
    const needs3ds = action === 'require_3ds' || Boolean(this.testBehaviour(source).threeDS);
    if (!failureCode && needs3ds && offSession) failureCode = 'authentication_required';
    if (failureCode) {
      this.declinePayment(payment, failureCode);
    } else if (needs3ds) {
      payment.status = 'requires_action';
      payment.threeDSecure = { status: 'pending', challengeId: newId('3ds') };
      payment.expiresAt = new Date(this.now().getTime() + CHALLENGE_TTL_MS).toISOString();
      this.challengeIndex.set(payment.threeDSecure.challengeId, payment.id);
      this.trackExpiry(payment);
      this.paymentEvent('payment.requires_action', payment, { amount, currency });
    } else {
      this.authorizePayment(payment);
    }
    return payment;
  }

  // Saves a changed payment, then audits it and notifies the merchant.
  paymentEvent(type, payment, details) {
    this.save('payments', payment);
    this.audit(type, { merchantId: payment.merchantId, paymentId: payment.id, ...details });
    this.emit(payment.merchantId, type, this.publicPayment(payment));
  }

  declineMessage(failureCode) {
    return DECLINE_MESSAGES[failureCode] || DECLINE_MESSAGES.card_declined;
  }

  declinePayment(payment, failureCode) {
    payment.status = 'declined';
    payment.failureCode = failureCode;
    payment.failureMessage = this.declineMessage(failureCode);
    this.clearExpiry(payment);
    this.paymentEvent('payment.declined', payment, { amount: payment.amount, currency: payment.currency, failureCode });
  }

  authorizePayment(payment) {
    if (card.isExpired(payment.card.expMonth, payment.card.expYear, this.now())) {
      this.declinePayment(payment, 'expired_card');
      return;
    }
    const decision = this.authorizeWithNetwork(payment);
    if (!decision.approved) {
      this.declinePayment(payment, decision.code);
      return;
    }
    payment.status = 'authorized';
    payment.authorizationCode = String(crypto.randomInt(1000000)).padStart(6, '0');
    payment.issuerAccountId = decision.accountId || null;
    payment.fx = decision.fx || null;
    payment.expiresAt = new Date(this.now().getTime() + this.authorizationHoldMs).toISOString();
    this.trackExpiry(payment);
    this.paymentEvent('payment.authorized', payment, { amount: payment.amount, currency: payment.currency });
    if (payment.captureOnAuthorization) this.settlePayment(payment, payment.amount);
    if (payment.checkoutSessionId) this.completeSession(payment);
  }

  // ---- Expiry of authorizations and challenges -------------------------

  trackExpiry(payment) {
    this.openAuthorizations.set(payment.id, payment);
    this.nextExpiryAt = Math.min(this.nextExpiryAt, Date.parse(payment.expiresAt));
  }

  clearExpiry(payment) {
    payment.expiresAt = null;
    this.openAuthorizations.delete(payment.id);
  }

  // Voids authorizations that were not captured in time, which returns the
  // held credit, and declines challenges that were not completed in time.
  expireAuthorizations() {
    const nowMs = this.now().getTime();
    if (nowMs < this.nextExpiryAt) return;
    this.nextExpiryAt = Infinity;
    for (const payment of [...this.openAuthorizations.values()]) {
      const expiresAt = Date.parse(payment.expiresAt);
      if (expiresAt > nowMs) {
        this.nextExpiryAt = Math.min(this.nextExpiryAt, expiresAt);
      } else if (payment.status === 'requires_action') {
        payment.threeDSecure.status = 'expired';
        this.declinePayment(payment, 'authentication_expired');
      } else {
        this.releasePayment(payment, 'expired');
      }
    }
  }

  // ---- 3-D Secure ------------------------------------------------------

  nextAction(payment) {
    if (payment.status !== 'requires_action') return null;
    return { type: 'three_d_secure_challenge', url: `${this.publicUrl}/3ds/${payment.threeDSecure.challengeId}` };
  }

  // Completes a pending challenge with the simulated cardholder's answer.
  authenticate3ds(payment, { outcome } = {}) {
    oneOf(outcome, 'outcome', ['succeeded', 'failed']);
    const session = this.checkoutSessions.get(payment.checkoutSessionId);
    if (payment.status === 'requires_action' && session && this.refreshSession(session).status !== 'open') {
      payment.threeDSecure.status = 'expired';
      this.declinePayment(payment, 'authentication_expired');
    }
    if (payment.status !== 'requires_action') {
      throw new GatewayError(409, 'invalid_state', `Cannot authenticate a payment with status "${payment.status}".`);
    }
    const { threeDS } = this.testBehaviour(payment);
    const succeeded = outcome === 'succeeded' && (!threeDS || threeDS.succeeds);
    payment.threeDSecure.status = succeeded ? 'succeeded' : 'failed';
    this.clearExpiry(payment);
    if (succeeded) this.authorizePayment(payment);
    else this.declinePayment(payment, 'authentication_failed');
    return payment;
  }

  authenticatePayment(merchant, paymentId, params) {
    return this.publicPayment(this.authenticate3ds(this.findPayment(merchant, paymentId), params));
  }

  // ---- Payment operations ----------------------------------------------

  findPayment(merchant, paymentId) {
    this.expireAuthorizations();
    return this.owned(this.payments, merchant, paymentId, 'payment');
  }

  getPayment(merchant, paymentId) {
    return this.publicPayment(this.findPayment(merchant, paymentId));
  }

  listPayments(merchant) {
    this.expireAuthorizations();
    return this.ownedList(this.payments, merchant).map((p) => this.publicPayment(p));
  }

  queryPayments(merchant, query) {
    this.expireAuthorizations();
    return this.list(this.ownedList(this.payments, merchant), query, {
      status: equals('status'), currency: equals('currency'), customer: equals('customerId'),
      subscription: equals('subscriptionId'), createdFrom, createdTo,
    }, this.publicPayment, { metadata: true });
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
    this.settlePayment(payment, toCapture);
    return this.publicPayment(payment);
  }

  settlePayment(payment, amount) {
    this.issuerCapture(payment, amount);
    payment.amountCaptured = amount;
    payment.status = 'captured';
    this.clearExpiry(payment);
    this.recordCharge(payment);
    this.paymentEvent('payment.captured', payment, { amount });
    const { dispute } = this.testBehaviour(payment);
    if (dispute) this.createDispute({ paymentId: payment.id, reason: dispute });
  }

  voidPayment(merchant, paymentId) {
    const payment = this.findPayment(merchant, paymentId);
    if (payment.status !== 'authorized' && payment.status !== 'requires_action') {
      throw new GatewayError(409, 'invalid_state', `Cannot void a payment with status "${payment.status}".`);
    }
    this.releasePayment(payment, 'requested');
    return this.publicPayment(payment);
  }

  releasePayment(payment, reason) {
    if (payment.status === 'requires_action') payment.threeDSecure.status = 'canceled';
    this.issuerRelease(payment);
    payment.status = 'voided';
    payment.voidReason = reason;
    this.clearExpiry(payment);
    this.paymentEvent('payment.voided', payment, { reason });
  }

  refundPayment(merchant, paymentId, { amount, reason } = {}) {
    const payment = this.findPayment(merchant, paymentId);
    if (payment.status !== 'captured' && payment.status !== 'partially_refunded') {
      throw new GatewayError(409, 'invalid_state', `Cannot refund a payment with status "${payment.status}".`);
    }
    // Disputed money has already gone back to the cardholder.
    const refundable = payment.amountCaptured - payment.amountRefunded - payment.amountDisputed;
    if (refundable === 0) {
      throw new GatewayError(409, 'invalid_state', 'The remaining amount is disputed and cannot be refunded.');
    }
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
    payment.refunds.push(refund);
    payment.amountRefunded += toRefund;
    this.syncIssuerCredit(payment);
    payment.status = payment.amountRefunded === payment.amountCaptured ? 'refunded' : 'partially_refunded';
    this.recordTransaction({
      merchantId: merchant.id, type: 'refund', amount: -toRefund, currency: payment.currency, paymentId: payment.id,
      sourceId: refund.id, availableAt: payment.availableAt,
    });
    this.paymentEvent('payment.refunded', payment, { amount: toRefund });
    return this.publicPayment(payment);
  }

  // `balances` are gross captured/refunded totals; `funds` come from the ledger
  // and take fees, disputes, settlement and payouts into account.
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
    return { object: 'balance', balances: Object.values(balances), funds: this.getFunds(merchant) };
  }

  publicPayment(payment) {
    const { issuerAccountId, fingerprint, captureOnAuthorization, cardCredited, threeDSecure, ...rest } = payment;
    return {
      object: 'payment',
      ...rest,
      metadata: { ...payment.metadata },
      card: { ...payment.card },
      risk: { ...payment.risk },
      fx: payment.fx && { ...payment.fx },
      threeDSecure: threeDSecure && { status: threeDSecure.status },
      nextAction: this.nextAction(payment),
      refunds: payment.refunds.map((r) => ({ ...r })),
    };
  }
}

for (const { methods } of [apiKeys, webhooks, risk, ledger, disputes, billing, hosted]) {
  Object.assign(Gateway.prototype, methods);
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
