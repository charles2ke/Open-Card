'use strict';

// Merchant events and signed webhook deliveries. Delivery is at least once:
// receivers should ignore event ids they have already handled.

const crypto = require('crypto');
const dns = require('dns');
const http = require('http');
const https = require('https');
const net = require('net');
const card = require('./card');
const { GatewayError, invalid, newId, optionalString, equals, createdFrom, createdTo, DAY_MS } = require('./common');

const EVENT_TYPES = [
  'payment.requires_action', 'payment.authorized', 'payment.captured', 'payment.declined', 'payment.voided',
  'payment.refunded', 'dispute.created', 'dispute.updated', 'dispute.closed', 'subscription.created',
  'subscription.updated', 'subscription.canceled', 'invoice.paid', 'invoice.payment_failed', 'payout.paid',
  'checkout.session.completed',
];
const SIGNATURE_HEADER = 'Open-Card-Signature';
// Delay before each retry: the first attempt is made at once, then the delay
// grows fourfold (10 s, 40 s, 160 s, …).
const RETRY_BASE_MS = 10 * 1000;
const RETRY_FACTOR = 4;
const MAX_ATTEMPTS = 6;
const MAX_CONCURRENT_DELIVERIES = 20;
const MAX_CONCURRENT_DELIVERIES_PER_MERCHANT = 5; // so one slow receiver cannot take every slot
const MAX_ENDPOINTS = 16;
const EVENT_RETENTION_MS = 30 * DAY_MS;
const DELIVERY_TIMEOUT_MS = 10 * 1000;
const MAX_RESPONSE_BYTES = 1024;

const blockedIpv4 = new net.BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blockedIpv4.addSubnet(network, prefix, 'ipv4');
// Only global unicast IPv6 is reachable, minus ranges that embed IPv4
// addresses or are reserved.
const globalIpv6 = new net.BlockList();
globalIpv6.addSubnet('2000::', 3, 'ipv6');
const blockedIpv6 = new net.BlockList();
for (const [network, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  blockedIpv6.addSubnet(network, prefix, 'ipv6');
}

function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return !blockedIpv4.check(address, 'ipv4');
  return family === 6 && globalIpv6.check(address, 'ipv6') && !blockedIpv6.check(address, 'ipv6');
}

// Resolves a host name and refuses non-public addresses. The check runs on
// the address that is actually connected to, so DNS rebinding cannot bypass it.
function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    if (!addresses.length || !addresses.every(({ address }) => isPublicAddress(address))) {
      return callback(new Error('The webhook host does not resolve to a public address.'));
    }
    return options.all ? callback(null, addresses) : callback(null, addresses[0].address, addresses[0].family);
  });
}

function urlProblem(value, allowPrivate) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return 'url must be a valid URL.';
  }
  if (url.username || url.password || url.hash) return 'url must not contain credentials or a fragment.';
  if (allowPrivate && url.protocol === 'http:') return null;
  if (url.protocol !== 'https:') return 'url must use https.';
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!allowPrivate && net.isIP(host) && !isPublicAddress(host)) return 'url must point to a public address.';
  return null;
}

// Sends one webhook. Redirects are not followed. Resolves to the status and
// the start of the response body; rejects on connection errors.
function sendWebhook({ url, headers, body, allowPrivate, timeoutMs = DELIVERY_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const problem = urlProblem(url, allowPrivate);
    if (problem) {
      reject(new Error(problem));
      return;
    }
    const req = (url.startsWith('https:') ? https : http).request(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Length': Buffer.byteLength(body) },
      agent: false,
      ...(allowPrivate ? {} : { lookup: publicLookup }),
    });
    const timer = setTimeout(() => {
      settle(reject, new Error('The webhook endpoint timed out.'));
      req.destroy();
    }, timeoutMs);
    const settle = (fn, value) => {
      clearTimeout(timer);
      fn(value);
    };
    req.on('error', (err) => settle(reject, err));
    // Without a listener, a 101 response would close the request silently.
    req.on('upgrade', (res, socket) => {
      settle(reject, new Error('The webhook endpoint tried to switch protocols.'));
      socket.destroy();
    });
    req.on('close', () => settle(reject, new Error('The webhook endpoint closed the connection.')));
    req.on('response', (res) => {
      const chunks = [];
      let size = 0;
      const finish = () => settle(resolve, {
        status: res.statusCode,
        body: Buffer.concat(chunks).subarray(0, MAX_RESPONSE_BYTES).toString('utf8'),
      });
      res.on('data', (chunk) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size >= MAX_RESPONSE_BYTES) {
          finish();
          req.destroy();
        }
      });
      res.on('end', finish);
      res.on('error', (err) => settle(reject, err));
    });
    req.end(body);
  });
}

function signature(payload, secret, timestamp) {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex');
}

// For receivers: checks the Open-Card-Signature header against the raw request
// body. Old timestamps are rejected to limit replays.
function verifyWebhookSignature(payload, header, secret, { toleranceSeconds = 300, now = Date.now() } = {}) {
  const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(typeof header === 'string' ? header : '');
  if (!match || Math.abs(now / 1000 - Number(match[1])) > toleranceSeconds) return false;
  return crypto.timingSafeEqual(Buffer.from(signature(payload, secret, match[1])), Buffer.from(match[2]));
}

function isCardNumber(digits) {
  return card.luhnValid(digits) && card.detectBrand(digits) !== 'unknown';
}

// Masks a run of digits that is or contains a card number. If other digits
// (such as an expiry date or CVC) are attached, the whole run is masked.
function maskDigitRun(run) {
  const digits = run.replace(/\D/g, '');
  for (let start = 0; start + 12 <= digits.length; start += 1) {
    for (let length = 12; length <= 19 && start + length <= digits.length; length += 1) {
      if (length < digits.length && isCardNumber(digits.substr(start, length))) return run.replace(/\d/g, '*');
    }
  }
  if (!isCardNumber(digits)) return run;
  const masked = card.maskNumber(digits);
  let index = 0;
  return run.replace(/\d/g, () => masked[index++] || '*');
}

function isIdentifierField(key) {
  return typeof key === 'string' && (key === 'id' || key.endsWith('Id') || key.endsWith('_id'));
}

function isGeneratedIdentifier(value) {
  return typeof value === 'string'
    && /^(?:[A-Za-z][A-Za-z0-9]*_[0-9a-f]{24})$/.test(value);
}

function isGeneratedHostedUrl(value, publicUrl) {
  if (typeof value !== 'string' || typeof publicUrl !== 'string') return false;
  const prefix = `${publicUrl}/`;
  if (!value.startsWith(prefix)) return false;
  return /^(?:3ds\/3ds_[0-9a-f]{24}|pay\/(?:cs|plink)_[0-9a-f]{24})$/.test(value.slice(prefix.length));
}

function redactDigitRuns(value) {
  let output = '';
  let index = 0;
  while (index < value.length) {
    if (!/[0-9]/.test(value[index])) {
      output += value[index++];
      continue;
    }
    const start = index;
    while (index < value.length
      && (/[0-9]/.test(value[index]) || /\s/.test(value[index])
        || value[index] === '.' || value[index] === '_' || value[index] === '-' || value[index] === '/')) {
      index += 1;
    }
    let end = index;
    while (end > start && (/[\s._/-]/.test(value[end - 1]))) end -= 1;
    output += maskDigitRun(value.slice(start, end));
    output += value.slice(end, index);
  }
  return output;
}

// Masks card-like numbers that a merchant put in free text such as a
// description or metadata, so events never carry a full card number.
function redactCardNumbers(value, fieldName = null, preserveIdentifiers = false, publicUrl = null) {
  if (typeof value === 'string') {
    if (preserveIdentifiers && isIdentifierField(fieldName) && isGeneratedIdentifier(value)) return value;
    if (preserveIdentifiers && fieldName === 'url' && isGeneratedHostedUrl(value, publicUrl)) return value;
    return redactDigitRuns(value);
  }
  if (Array.isArray(value)) return value.map((item) => redactCardNumbers(item, fieldName, preserveIdentifiers, publicUrl));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      redactDigitRuns(key),
      redactCardNumbers(item, key, key === 'metadata' ? false : preserveIdentifiers, publicUrl),
    ]));
  }
  return value;
}

module.exports = {
  EVENT_TYPES,
  SIGNATURE_HEADER,
  MAX_ATTEMPTS,
  isPublicAddress,
  sendWebhook,
  verifyWebhookSignature,
  methods: {
    // Records an event and queues it for every subscribed endpoint.
    emit(merchantId, type, object) {
      const event = {
        id: newId('evt'),
        merchantId,
        type,
        createdAt: this.now().toISOString(),
        data: { object: redactCardNumbers(object, null, true, this.publicUrl) },
      };
      this.save('events', event);
      for (const endpoint of this.webhookEndpoints.values()) {
        if (endpoint.merchantId !== merchantId) continue;
        if (!endpoint.events.includes('*') && !endpoint.events.includes(type)) continue;
        const delivery = {
          id: newId('whd'),
          merchantId,
          endpointId: endpoint.id,
          eventId: event.id,
          eventType: type,
          status: 'pending',
          attempts: [],
          // The first attempt after creation or a manual retry has index 0.
          retryCount: 0,
          nextAttemptAt: event.createdAt,
          createdAt: event.createdAt,
        };
        this.save('webhookDeliveries', delivery);
        this.pendingDeliveries.add(delivery);
      }
      return event;
    },

    createWebhookEndpoint(merchant, { url, events = ['*'], description } = {}) {
      if (typeof url !== 'string' || url.length > 2048) throw invalid('url is required (max 2048 characters).');
      const problem = urlProblem(url, this.allowPrivateWebhooks);
      if (problem) throw invalid(problem, 'invalid_url');
      if (!Array.isArray(events) || !events.length || events.some((e) => e !== '*' && !EVENT_TYPES.includes(e))) {
        throw invalid(`events must be a non-empty array of "*" or ${EVENT_TYPES.join(', ')}.`);
      }
      if (this.ownedList(this.webhookEndpoints, merchant).length >= MAX_ENDPOINTS) {
        throw new GatewayError(409, 'limit_reached', `A merchant can have at most ${MAX_ENDPOINTS} webhook endpoints.`);
      }
      const secret = `whsec_${crypto.randomBytes(24).toString('hex')}`;
      const endpoint = {
        id: newId('we'),
        merchantId: merchant.id,
        url: new URL(url).href,
        events: [...new Set(events)],
        description: optionalString(description, 'description'),
        secret: this.vault.encrypt(secret),
        createdAt: this.now().toISOString(),
      };
      this.save('webhookEndpoints', endpoint);
      this.audit('webhook_endpoint.created', { merchantId: merchant.id, endpointId: endpoint.id });
      return { ...this.publicWebhookEndpoint(endpoint), secret };
    },

    listWebhookEndpoints(merchant, query) {
      return this.list(this.ownedList(this.webhookEndpoints, merchant), query, {}, this.publicWebhookEndpoint);
    },

    deleteWebhookEndpoint(merchant, endpointId) {
      const endpoint = this.owned(this.webhookEndpoints, merchant, endpointId, 'webhook endpoint');
      this.remove('webhookEndpoints', endpoint.id);
      for (const delivery of this.pendingDeliveries) {
        if (delivery.endpointId !== endpoint.id) continue;
        this.pendingDeliveries.delete(delivery);
        delivery.status = 'canceled';
        delivery.nextAttemptAt = null;
        this.save('webhookDeliveries', delivery);
      }
      this.audit('webhook_endpoint.deleted', { merchantId: merchant.id, endpointId: endpoint.id });
      return { id: endpoint.id, object: 'webhook_endpoint', deleted: true };
    },

    publicWebhookEndpoint({ secret, ...endpoint }) {
      return { object: 'webhook_endpoint', ...endpoint };
    },

    listEvents(merchant, query) {
      return this.list(this.ownedList(this.events, merchant), query,
        { type: equals('type'), createdFrom, createdTo }, this.publicEvent);
    },

    getEvent(merchant, eventId) {
      return this.publicEvent(this.owned(this.events, merchant, eventId, 'event'));
    },

    publicEvent({ merchantId, ...event }) {
      return { object: 'event', ...event };
    },

    listWebhookDeliveries(merchant, query) {
      return this.list(this.ownedList(this.webhookDeliveries, merchant), query,
        { status: equals('status'), endpoint: equals('endpointId'), event: equals('eventId') }, this.publicDelivery);
    },

    getWebhookDelivery(merchant, deliveryId) {
      return this.publicDelivery(this.owned(this.webhookDeliveries, merchant, deliveryId, 'webhook delivery'));
    },

    publicDelivery({ retryCount, ...delivery }) {
      return { object: 'webhook_delivery', ...delivery, attempts: delivery.attempts.map((a) => ({ ...a })) };
    },

    // Sends a finished delivery again, with a fresh set of automatic retries.
    retryWebhookDelivery(merchant, deliveryId) {
      const delivery = this.owned(this.webhookDeliveries, merchant, deliveryId, 'webhook delivery');
      if (delivery.status === 'pending') throw new GatewayError(409, 'invalid_state', 'The delivery is still in progress.');
      if (!this.webhookEndpoints.has(delivery.endpointId)) {
        throw new GatewayError(409, 'invalid_state', 'The webhook endpoint has been deleted.');
      }
      delivery.status = 'pending';
      delivery.retryCount = 0;
      delivery.nextAttemptAt = this.now().toISOString();
      this.save('webhookDeliveries', delivery);
      this.pendingDeliveries.add(delivery);
      return this.publicDelivery(delivery);
    },

    // Attempts every delivery that is due. Resolves when they have finished.
    async deliverDueWebhooks() {
      const nowMs = this.now().getTime();
      const due = [];
      const inFlight = new Map(); // deliveries in flight by merchant
      const count = ({ merchantId }) => inFlight.set(merchantId, (inFlight.get(merchantId) || 0) + 1);
      this.deliveriesInFlight.forEach(count);
      for (const delivery of this.pendingDeliveries) {
        if (this.deliveriesInFlight.size >= MAX_CONCURRENT_DELIVERIES) break;
        if (this.deliveriesInFlight.has(delivery) || Date.parse(delivery.nextAttemptAt) > nowMs) continue;
        if (inFlight.get(delivery.merchantId) >= MAX_CONCURRENT_DELIVERIES_PER_MERCHANT) continue;
        count(delivery);
        this.deliveriesInFlight.add(delivery);
        due.push(this.attemptDelivery(delivery).finally(() => this.deliveriesInFlight.delete(delivery)));
      }
      await Promise.all(due);
    },

    async attemptDelivery(delivery) {
      const endpoint = this.webhookEndpoints.get(delivery.endpointId);
      const event = this.events.get(delivery.eventId);
      const startedAt = this.now();
      const attempt = { at: startedAt.toISOString(), responseStatus: null, responseBody: null, error: null };
      try {
        const body = JSON.stringify(this.publicEvent(event));
        const timestamp = Math.floor(startedAt.getTime() / 1000);
        const response = await this.webhookSender({
          url: endpoint.url,
          body,
          allowPrivate: this.allowPrivateWebhooks,
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'Open-Card-Webhooks/1',
            [SIGNATURE_HEADER]: `t=${timestamp},v1=${signature(body, this.vault.decrypt(endpoint.secret), timestamp)}`,
          },
        });
        attempt.responseStatus = response.status;
        attempt.responseBody = redactCardNumbers(response.body);
      } catch (err) {
        attempt.error = String(err.message).slice(0, 255);
      }
      delivery.attempts.push(attempt);
      // The endpoint may have been deleted while the request was in flight.
      if (delivery.status === 'pending') {
        if (attempt.responseStatus >= 200 && attempt.responseStatus < 300) {
          delivery.status = 'succeeded';
        } else {
          delivery.retryCount += 1;
          if (delivery.retryCount >= MAX_ATTEMPTS) delivery.status = 'failed';
        }
        delivery.nextAttemptAt = delivery.status === 'pending'
          ? new Date(this.now().getTime() + RETRY_BASE_MS * RETRY_FACTOR ** (delivery.retryCount - 1)).toISOString()
          : null;
      }
      if (delivery.status !== 'pending') this.pendingDeliveries.delete(delivery);
      if (this.webhookDeliveries.has(delivery.id)) this.save('webhookDeliveries', delivery);
    },

    // Events and finished deliveries are kept for 30 days.
    pruneEvents(nowMs) {
      for (const collection of ['webhookDeliveries', 'events']) {
        for (const record of this[collection].values()) {
          if (nowMs - Date.parse(record.createdAt) <= EVENT_RETENTION_MS) break;
          this.pendingDeliveries.delete(record);
          this.remove(collection, record.id);
        }
      }
    },
  },
};
