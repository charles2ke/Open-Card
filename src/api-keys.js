'use strict';

// Merchant API keys: several per merchant, optionally restricted to scopes,
// with rotation, expiry and revocation. Only the keyed hash is stored.

const crypto = require('crypto');
const { GatewayError, invalid, newId, optionalString, optionalInteger, DAY_MS } = require('./common');

const FULL_ACCESS = '*';
const SCOPES = [
  'payments:read', 'payments:write', 'refunds:write', 'balance:read', 'payouts:write', 'customers:read',
  'customers:write', 'subscriptions:read', 'subscriptions:write', 'disputes:read', 'disputes:write', 'checkout:read',
  'checkout:write', 'webhooks:read', 'webhooks:write', 'risk:read', 'risk:write',
];
const MAX_ACTIVE_KEYS = 25;
const LAST_USED_RESOLUTION_MS = 60 * 1000;

function parseScopes(scopes) {
  if (scopes === undefined) return [FULL_ACCESS];
  if (!Array.isArray(scopes) || scopes.length === 0 || scopes.some((s) => s !== FULL_ACCESS && !SCOPES.includes(s))) {
    throw invalid(`scopes must be a non-empty array of "*" or ${SCOPES.join(', ')}.`);
  }
  return scopes.includes(FULL_ACCESS) ? [FULL_ACCESS] : [...new Set(scopes)];
}

// A write scope includes reading the same resource.
function allows(scopes, scope) {
  return scopes.includes(FULL_ACCESS) || scopes.includes(scope)
    || (scope.endsWith(':read') && scopes.includes(scope.replace(/:read$/, ':write')));
}

module.exports = {
  SCOPES,
  methods: {
    addApiKey(merchant, { name = null, scopes }) {
      const apiKey = `${scopes.includes(FULL_ACCESS) ? 'sk' : 'rk'}_test_${crypto.randomBytes(24).toString('hex')}`;
      const key = {
        id: newId('key'),
        merchantId: merchant.id,
        hash: this.vault.hmac(apiKey),
        last4: apiKey.slice(-4),
        name,
        scopes,
        createdAt: this.now().toISOString(),
        lastUsedAt: null,
        expiresAt: null,
        revokedAt: null,
      };
      this.save('apiKeys', key);
      this.apiKeyIndex.set(key.hash, key);
      return { key, apiKey };
    },

    keyActive(key) {
      return !key.revokedAt && (!key.expiresAt || Date.parse(key.expiresAt) > this.now().getTime());
    },

    // Returns the merchant if the key is valid and grants the scope.
    authenticate(apiKey, scope) {
      this.checkAuthLockout();
      const key = typeof apiKey === 'string' ? this.apiKeyIndex.get(this.vault.hmac(apiKey)) : undefined;
      if (!key || !this.keyActive(key)) {
        this.recordAuthFailure(apiKey === undefined ? 'missing_api_key' : 'invalid_api_key', 'merchant');
        throw new GatewayError(401, 'unauthorized', 'A valid API key is required.');
      }
      if (scope && !allows(key.scopes, scope)) {
        this.audit('auth.scope_denied', { merchantId: key.merchantId, keyId: key.id, scope });
        throw new GatewayError(403, 'insufficient_scope', scope === FULL_ACCESS
          ? 'This operation requires a full-access API key.' : `The API key lacks the "${scope}" scope.`);
      }
      const nowMs = this.now().getTime();
      if (!key.lastUsedAt || nowMs - Date.parse(key.lastUsedAt) >= LAST_USED_RESOLUTION_MS) {
        key.lastUsedAt = new Date(nowMs).toISOString();
        this.save('apiKeys', key);
      }
      return this.merchants.get(key.merchantId);
    },

    findApiKey(merchant, keyId) {
      const key = this.owned(this.apiKeys, merchant, keyId, 'API key');
      if (!this.keyActive(key)) throw new GatewayError(409, 'invalid_state', 'The API key is no longer active.');
      return key;
    },

    checkKeyCapacity(merchant) {
      if (this.ownedList(this.apiKeys, merchant).filter((key) => this.keyActive(key)).length >= MAX_ACTIVE_KEYS) {
        throw new GatewayError(409, 'limit_reached', `A merchant can have at most ${MAX_ACTIVE_KEYS} active API keys.`);
      }
    },

    createApiKey(merchant, { name, scopes } = {}) {
      const label = optionalString(name, 'name', 100);
      const parsed = parseScopes(scopes);
      this.checkKeyCapacity(merchant);
      const { key, apiKey } = this.addApiKey(merchant, { name: label, scopes: parsed });
      this.audit('api_key.created', { merchantId: merchant.id, keyId: key.id, scopes: parsed });
      return { ...this.publicApiKey(key), apiKey };
    },

    listApiKeys(merchant, query) {
      return this.list(this.ownedList(this.apiKeys, merchant), query, {}, (key) => this.publicApiKey(key));
    },

    // Issues a replacement with the same scopes. The old key stops working
    // after gracePeriodSeconds (default: immediately).
    rotateApiKey(merchant, keyId, { gracePeriodSeconds } = {}) {
      const old = this.findApiKey(merchant, keyId);
      const grace = optionalInteger(gracePeriodSeconds, 'gracePeriodSeconds', { min: 0, max: (7 * DAY_MS) / 1000, fallback: 0 });
      if (grace > 0) this.checkKeyCapacity(merchant);
      const { key, apiKey } = this.addApiKey(merchant, { name: old.name, scopes: old.scopes });
      const nowMs = this.now().getTime();
      if (grace > 0) {
        const expiresAt = nowMs + grace * 1000;
        // A key that is already being rotated out never gets a longer life.
        if (!old.expiresAt || Date.parse(old.expiresAt) > expiresAt) old.expiresAt = new Date(expiresAt).toISOString();
      } else {
        old.revokedAt = new Date(nowMs).toISOString();
      }
      this.save('apiKeys', old);
      this.audit('api_key.rotated', { merchantId: merchant.id, keyId: old.id, replacementKeyId: key.id });
      return { ...this.publicApiKey(key), apiKey };
    },

    revokeApiKey(merchant, keyId) {
      const key = this.findApiKey(merchant, keyId);
      const otherFullKey = this.ownedList(this.apiKeys, merchant).some((other) =>
        other !== key && other.scopes.includes(FULL_ACCESS) && !other.expiresAt && this.keyActive(other));
      if (key.scopes.includes(FULL_ACCESS) && !otherFullKey) {
        throw new GatewayError(409, 'last_full_access_key', 'Rotate the last full-access API key instead of revoking it.');
      }
      key.revokedAt = this.now().toISOString();
      this.save('apiKeys', key);
      this.audit('api_key.revoked', { merchantId: merchant.id, keyId: key.id });
      return this.publicApiKey(key);
    },

    publicApiKey({ hash, ...key }) {
      return { object: 'api_key', ...key, active: this.keyActive(key) };
    },
  },
};
