'use strict';

const crypto = require('crypto');

// Encrypts sensitive card data at rest with AES-256-GCM. The key is taken from
// the OPEN_CARD_VAULT_KEY environment variable (64 hex characters) or randomly
// generated per process, in which case data does not survive restarts.
class Vault {
  constructor(key = Vault.keyFromEnv()) {
    if (!Buffer.isBuffer(key) || key.length !== 32) {
      throw new Error('Vault key must be 32 bytes.');
    }
    this.key = key;
  }

  static keyFromEnv(env = process.env) {
    const hex = env.OPEN_CARD_VAULT_KEY;
    if (hex) {
      if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
        throw new Error('OPEN_CARD_VAULT_KEY must be 64 hex characters (32 bytes).');
      }
      return Buffer.from(hex, 'hex');
    }
    return crypto.randomBytes(32);
  }

  encrypt(value) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, data]).toString('base64');
  }

  decrypt(payload) {
    const buf = Buffer.from(payload, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, buf.subarray(0, 12));
    decipher.setAuthTag(buf.subarray(12, 28));
    const data = Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]);
    return JSON.parse(data.toString('utf8'));
  }

  // Keyed one-way hash, used for values that only need to be compared
  // (API keys, card verification codes, PAN fingerprints).
  hmac(value) {
    return crypto.createHmac('sha256', this.key).update(String(value)).digest('hex');
  }
}

module.exports = { Vault };
