'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const net = require('net');
const { Gateway, GatewayError } = require('./gateway');

const MAX_BODY_BYTES = 64 * 1024;
const HEADERS_TIMEOUT_MS = 10 * 1000;
const REQUEST_TIMEOUT_MS = 30 * 1000;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const STATIC_FILES = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/checkout.js': { file: 'checkout.js', type: 'text/javascript; charset=utf-8' },
  '/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

function send(res, status, body, type = 'application/json; charset=utf-8') {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type, 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}

function sendError(res, err) {
  if (err instanceof GatewayError) {
    send(res, err.status, { error: { code: err.code, message: err.message } });
    return;
  }
  send(res, 500, { error: { code: 'internal_error', message: 'An unexpected error occurred.' } });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const type = req.headers['content-type'] || '';
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        failed = true;
        reject(new GatewayError(413, 'payload_too_large', 'Request body is too large.'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (failed) return;
      if (size === 0) return resolve({});
      if (type.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
        return reject(new GatewayError(415, 'unsupported_media_type', 'Content-Type must be application/json.'));
      }
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new Error('not an object');
        }
        return resolve(body);
      } catch {
        return reject(new GatewayError(400, 'invalid_json', 'Request body must be a JSON object.'));
      }
    });
    req.on('error', reject);
  });
}

function bearer(req) {
  const header = req.headers.authorization || '';
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match ? match[1] : undefined;
}

// The client's address. Behind a trusted reverse proxy, the last
// X-Forwarded-For entry is the address the proxy itself saw.
function normalizeProxyAddress(address) {
  return address.startsWith('::ffff:') && net.isIP(address.slice(7)) === 4 ? address.slice(7) : address;
}

function sourceAddress(req, trustProxy, trustedProxies) {
  const peer = req.socket.remoteAddress;
  if (trustProxy && peer && trustedProxies.has(normalizeProxyAddress(peer))) {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
    if (!forwarded.includes('%') && net.isIP(forwarded)) return forwarded;
  }
  return peer;
}

// Route table: [method, pattern, handler(ctx)] where ctx contains the
// gateway, request, params, parsed body and `auth()` / `issuerAuth()` helpers.
const routes = [
  ['GET', /^\/health$/, () => [200, { status: 'ok' }]],
  ['POST', /^\/v1\/merchants$/, ({ gateway, body }) => [201, gateway.createMerchant(body)]],
  ['POST', /^\/v1\/cards$/, ({ gateway, body, issuerAuth }) => (issuerAuth(), [201, gateway.issueCard(body)])],
  ['GET', /^\/v1\/cards\/([\w]+)$/, ({ gateway, params, issuerAuth }) => (issuerAuth(), [200, gateway.getCard(params[0])])],
  [
    'POST',
    /^\/v1\/cards\/([\w]+)\/block$/,
    ({ gateway, params, issuerAuth }) => (issuerAuth(), [200, gateway.setCardStatus(params[0], 'blocked')]),
  ],
  [
    'POST',
    /^\/v1\/cards\/([\w]+)\/unblock$/,
    ({ gateway, params, issuerAuth }) => (issuerAuth(), [200, gateway.setCardStatus(params[0], 'active')]),
  ],
  ['POST', /^\/v1\/tokens$/, ({ gateway, body }) => [201, gateway.createToken(body)]],
  [
    'POST',
    /^\/v1\/payments$/,
    ({ gateway, body, auth, req }) => {
      const payment = gateway.createPayment(auth(), body, { idempotencyKey: req.headers['idempotency-key'] });
      return [payment.status === 'declined' ? 402 : 201, payment];
    },
  ],
  ['GET', /^\/v1\/payments$/, ({ gateway, auth }) => [200, { object: 'list', data: gateway.listPayments(auth()) }]],
  ['GET', /^\/v1\/payments\/([\w]+)$/, ({ gateway, auth, params }) => [200, gateway.getPayment(auth(), params[0])]],
  [
    'POST',
    /^\/v1\/payments\/([\w]+)\/capture$/,
    ({ gateway, auth, params, body }) => [200, gateway.capturePayment(auth(), params[0], body)],
  ],
  ['POST', /^\/v1\/payments\/([\w]+)\/void$/, ({ gateway, auth, params }) => [200, gateway.voidPayment(auth(), params[0])]],
  [
    'POST',
    /^\/v1\/payments\/([\w]+)\/refunds$/,
    ({ gateway, auth, params, body }) => [200, gateway.refundPayment(auth(), params[0], body)],
  ],
  ['GET', /^\/v1\/balance$/, ({ gateway, auth }) => [200, gateway.getBalance(auth())]],
];

// Pass `tls: { key, cert }` to serve HTTPS (TLS 1.2 or later) directly.
function createServer({ gateway = new Gateway(), tls, trustProxy = false, trustedProxies = [] } = {}) {
  if (!Array.isArray(trustedProxies) || trustedProxies.some((address) => typeof address !== 'string' || !net.isIP(address))) {
    throw new Error('trustedProxies must be an array of IP addresses.');
  }
  const proxyAddresses = new Set(trustedProxies.map(normalizeProxyAddress));
  const handle = async (req, res) => {
    try {
      const { pathname } = new URL(req.url, 'http://localhost');

      if (req.method === 'GET' && pathname === '/favicon.ico') {
        res.writeHead(204, SECURITY_HEADERS);
        res.end();
        return;
      }

      if (req.method === 'GET' && STATIC_FILES[pathname]) {
        const { file, type } = STATIC_FILES[pathname];
        send(res, 200, fs.readFileSync(path.join(PUBLIC_DIR, file)), type);
        return;
      }

      let methodMismatch = false;
      for (const [method, pattern, handler] of routes) {
        const match = pattern.exec(pathname);
        if (!match) continue;
        if (method !== req.method) {
          methodMismatch = true;
          continue;
        }
        const body = req.method === 'POST' ? await readJson(req) : {};
        const auth = () => gateway.authenticate(bearer(req));
        const issuerAuth = () => gateway.authenticateIssuer(bearer(req));
        const [status, result] = gateway.runInContext({ source: sourceAddress(req, trustProxy, proxyAddresses) }, () =>
          handler({ gateway, req, body, auth, issuerAuth, params: match.slice(1) }));
        send(res, status, result);
        return;
      }
      if (methodMismatch) throw new GatewayError(405, 'method_not_allowed', 'Method not allowed.');
      throw new GatewayError(404, 'not_found', 'Route not found.');
    } catch (err) {
      sendError(res, err);
    }
  };
  const server = tls
    ? https.createServer({ ...tls, minVersion: 'TLSv1.2' }, handle)
    : http.createServer(handle);
  // Drop clients that send headers or bodies too slowly (slowloris).
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.gateway = gateway;
  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '127.0.0.1';
  // Emit the audit trail as JSON lines on stdout so it can be shipped to a
  // centralized, tamper-resistant log store (PCI-DSS Req. 10).
  const gateway = new Gateway({
    onAudit: (entry) => console.log(JSON.stringify({ audit: entry })),
    issuerKey: process.env.OPEN_CARD_ISSUER_KEY,
  });
  const { TLS_CERT_FILE, TLS_KEY_FILE } = process.env;
  if (Boolean(TLS_CERT_FILE) !== Boolean(TLS_KEY_FILE)) {
    throw new Error('TLS_CERT_FILE and TLS_KEY_FILE must be set together.');
  }
  const tls = TLS_CERT_FILE ? { cert: fs.readFileSync(TLS_CERT_FILE), key: fs.readFileSync(TLS_KEY_FILE) } : undefined;
  const trustProxy = process.env.OPEN_CARD_TRUST_PROXY === '1';
  const trustedProxies = process.env.OPEN_CARD_TRUSTED_PROXIES === undefined
    ? [] : process.env.OPEN_CARD_TRUSTED_PROXIES.split(',').map((address) => address.trim());
  createServer({ gateway, tls, trustProxy, trustedProxies }).listen(port, host, () => {
    console.log(`Open-Card gateway (sandbox) listening on ${tls ? 'https' : 'http'}://${host}:${port}`);
    if (!gateway.issuerKeyHash) {
      console.warn('Warning: OPEN_CARD_ISSUER_KEY is not set; card administration endpoints are unauthenticated.');
    }
  });
}

module.exports = { createServer };
