'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { createServer } = require('../src/server');
const { Gateway } = require('../src/gateway');
const { routes } = require('../src/routes');
const { verifyWebhookSignature } = require('../src/webhooks');

let server;
let baseUrl;

test.before(async () => {
  server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => new Promise((resolve) => server.close(resolve)));

async function call(method, path, { body, apiKey, headers = {} } = {}) {
  const h = body !== undefined ? { 'Content-Type': 'application/json', ...headers } : { ...headers };
  if (apiKey) h.Authorization = 'Bearer ' + apiKey;
  const res = await fetch(baseUrl + path, {
    method,
    headers: h,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: res.headers };
}

test('health check and checkout page', async () => {
  assert.deepEqual((await call('GET', '/health')).data, { status: 'ok' });
  const page = await call('GET', '/');
  assert.equal(page.status, 200);
  assert.match(page.data, /Open-Card/);
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
  assert.match(page.headers.get('strict-transport-security'), /max-age=\d+/);
});

test('slow clients are timed out', () => {
  assert.equal(server.headersTimeout, 10000);
  assert.equal(server.requestTimeout, 30000);
});

test('full payment flow over HTTP', async () => {
  const merchant = await call('POST', '/v1/merchants', { body: { name: 'HTTP Shop' } });
  assert.equal(merchant.status, 201);
  const { apiKey } = merchant.data;
  assert.match(apiKey, /^sk_test_[0-9a-f]{48}$/);

  const issued = await call('POST', '/v1/cards', { body: { holderName: 'John Doe', creditLimit: 50000, currency: 'KES' } });
  assert.equal(issued.status, 201);

  const token = await call('POST', '/v1/tokens', {
    body: { number: issued.data.number, expMonth: issued.data.expMonth, expYear: issued.data.expYear, cvc: issued.data.cvc },
  });
  assert.equal(token.status, 201);
  assert.equal(token.data.card.brand, 'opencard');

  const unauth = await call('POST', '/v1/payments', { body: { amount: 1000, currency: 'KES', token: token.data.id } });
  assert.equal(unauth.status, 401);

  const payment = await call('POST', '/v1/payments', {
    apiKey,
    body: { amount: 1000, currency: 'KES', token: token.data.id, capture: false },
    headers: { 'Idempotency-Key': 'abc' },
  });
  assert.equal(payment.status, 201);
  assert.equal(payment.data.status, 'authorized');

  const replay = await call('POST', '/v1/payments', {
    apiKey,
    body: { amount: 1000, currency: 'KES', token: token.data.id, capture: false },
    headers: { 'Idempotency-Key': 'abc' },
  });
  assert.equal(replay.data.id, payment.data.id);

  const captured = await call('POST', `/v1/payments/${payment.data.id}/capture`, { apiKey });
  assert.equal(captured.status, 200);
  assert.equal(captured.data.status, 'captured');

  const refunded = await call('POST', `/v1/payments/${payment.data.id}/refunds`, { apiKey, body: { amount: 400 } });
  assert.equal(refunded.data.status, 'partially_refunded');

  const fetched = await call('GET', `/v1/payments/${payment.data.id}`, { apiKey });
  assert.equal(fetched.data.amountRefunded, 400);

  const list = await call('GET', '/v1/payments', { apiKey });
  assert.equal(list.data.data.length, 1);

  const balance = await call('GET', '/v1/balance', { apiKey });
  assert.deepEqual(balance.data.balances, [{ currency: 'KES', captured: 1000, refunded: 400, net: 600 }]);

  const card = await call('GET', `/v1/cards/${issued.data.id}`);
  assert.equal(card.data.balance, 600);
  assert.equal(card.data.number, undefined);
  assert.equal(card.data.cvc, undefined);
});

test('declined payments return 402', async () => {
  const { apiKey } = (await call('POST', '/v1/merchants', { body: { name: 'Shop' } })).data;
  const res = await call('POST', '/v1/payments', {
    apiKey,
    body: { amount: 100, currency: 'USD', card: { number: '4000000000000002', expMonth: 12, expYear: 2099, cvc: '123' } },
  });
  assert.equal(res.status, 402);
  assert.equal(res.data.failureCode, 'card_declined');
});

test('error handling', async () => {
  assert.equal((await call('GET', '/nope')).status, 404);
  assert.equal((await call('DELETE', '/v1/merchants')).status, 405);
  const bad = await call('POST', '/v1/merchants', { body: '{not json' });
  assert.equal(bad.status, 400);
  assert.equal(bad.data.error.code, 'invalid_json');
  const arr = await call('POST', '/v1/merchants', { body: '[]' });
  assert.equal(arr.status, 400);
  const wrongType = await call('POST', '/v1/merchants', { body: 'name=x', headers: { 'Content-Type': 'text/plain' } });
  assert.equal(wrongType.status, 415);
  const big = await call('POST', '/v1/merchants', { body: JSON.stringify({ name: 'x'.repeat(70 * 1024) }) });
  assert.equal(big.status, 413);
});

test('JSON content type matches the media type case-insensitively', async () => {
  for (const type of ['application/json', 'Application/JSON', 'application/json; charset=utf-8']) {
    const res = await call('POST', '/v1/merchants', { body: { name: 'Shop' }, headers: { 'Content-Type': type } });
    assert.equal(res.status, 201);
  }
  for (const type of ['application/jsonp', 'application/json-patch+json', 'text/application/json']) {
    const res = await call('POST', '/v1/merchants', { body: { name: 'Shop' }, headers: { 'Content-Type': type } });
    assert.equal(res.status, 415);
  }
});

async function withServer(options, fn) {
  const srv = createServer(options);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  try {
    return await fn(`http://127.0.0.1:${srv.address().port}`, srv);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
}

test('startup rejects an explicitly empty issuer key', () => {
  const result = spawnSync(process.execPath, [path.join(__dirname, '../src/server.js')], {
    env: { ...process.env, OPEN_CARD_ISSUER_KEY: '' },
    encoding: 'utf8',
    timeout: 2000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Issuer key must be a string of at least 32 characters/);
});

test('startup rejects invalid trusted proxy addresses', () => {
  const env = { ...process.env, OPEN_CARD_TRUST_PROXY: '1', OPEN_CARD_TRUSTED_PROXIES: '127.0.0.1,invalid' };
  delete env.OPEN_CARD_ISSUER_KEY;
  const result = spawnSync(process.execPath, [path.join(__dirname, '../src/server.js')], {
    env, encoding: 'utf8', timeout: 2000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /trustedProxies must be an array of IP addresses/);
});

test('card administration endpoints require the issuer key when configured', async () => {
  const issuerKey = 'ik_test_' + 'b'.repeat(32);
  await withServer({ gateway: new Gateway({ issuerKey }) }, async (url) => {
    const post = (p, key) => fetch(url + p, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: 'Bearer ' + key } : {}) },
      body: JSON.stringify({ holderName: 'Jane Doe' }),
    });
    assert.equal((await post('/v1/cards')).status, 401);
    assert.equal((await post('/v1/cards', 'ik_test_wrong')).status, 401);
    const issued = await post('/v1/cards', issuerKey);
    assert.equal(issued.status, 201);
    const { id } = await issued.json();
    assert.equal((await fetch(`${url}/v1/cards/${id}`)).status, 401);
    assert.equal((await fetch(`${url}/v1/cards/${id}`, { headers: { Authorization: 'Bearer ' + issuerKey } })).status, 200);
    assert.equal((await post(`/v1/cards/${id}/block`)).status, 401);
    assert.equal((await post(`/v1/cards/${id}/block`, issuerKey)).status, 200);
    assert.equal((await post(`/v1/cards/${id}/unblock`, issuerKey)).status, 200);
  });
});

test('audit entries record the client address and repeated failures are locked out', async () => {
  await withServer({}, async (url, srv) => {
    for (let i = 0; i < 10; i += 1) {
      assert.equal((await fetch(url + '/v1/balance', { headers: { Authorization: 'Bearer ' + 'sk_test_wrong' } })).status, 401);
    }
    const locked = await fetch(url + '/v1/balance');
    assert.equal(locked.status, 429);
    assert.equal((await locked.json()).error.code, 'too_many_attempts');
    const entries = srv.gateway.auditLog.filter((e) => e.type.startsWith('auth.'));
    assert.ok(entries.length >= 11);
    assert.ok(entries.every((e) => e.source === '127.0.0.1' || e.source === '::ffff:127.0.0.1'));
  });
});

test('the client address is taken from X-Forwarded-For only behind a trusted proxy', async () => {
  for (const [trustProxy, trustedProxies, forwarded, expected] of [
    [true, ['127.0.0.1'], '198.51.100.1, 203.0.113.5', '203.0.113.5'],
    [true, ['127.0.0.1'], '198.51.100.1, 2001:db8::1', '2001:db8::1'],
    [false, ['127.0.0.1'], '198.51.100.1, 203.0.113.5', null],
    [true, ['192.0.2.1'], '198.51.100.1, 203.0.113.5', null],
    [true, [], '198.51.100.1, 203.0.113.5', null],
    [true, ['127.0.0.1'], '198.51.100.1, invalid', null],
    [true, ['127.0.0.1'], '198.51.100.1, ', null],
    [true, ['127.0.0.1'], 'fe80::1%eth0', null],
  ]) {
    await withServer({ trustProxy, trustedProxies }, async (url, srv) => {
      await fetch(url + '/v1/merchants', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': forwarded },
        body: JSON.stringify({ name: 'Shop' }),
      });
      assert.equal(srv.gateway.auditLog[0].source, expected || '127.0.0.1');
    });
  }
  assert.throws(() => createServer({ trustProxy: true, trustedProxies: ['not-an-ip'] }), /IP addresses/);
});

test('serves HTTPS with TLS 1.2 or later when a certificate is provided', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-card-tls-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyFile = path.join(dir, 'key.pem');
  const certFile = path.join(dir, 'cert.pem');
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certFile,
      '-days', '1', '-subj', '/CN=localhost',
    ], { stdio: 'ignore' });
  } catch {
    t.skip('openssl is not available');
    return;
  }
  const cert = fs.readFileSync(certFile);
  const srv = createServer({ tls: { key: fs.readFileSync(keyFile), cert } });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => srv.close(resolve)));
  assert.ok(srv instanceof https.Server);
  const request = (options) => new Promise((resolve, reject) => {
    https.get({ host: '127.0.0.1', port: srv.address().port, path: '/health', ca: cert, servername: 'localhost', ...options }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, data }));
    }).on('error', reject);
  });
  const ok = await request({ checkServerIdentity: () => undefined });
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.data), { status: 'ok' });
  await assert.rejects(request({ checkServerIdentity: () => undefined, maxVersion: 'TLSv1.1', minVersion: 'TLSv1' }));
});

test('responses include cross-origin isolation headers and limit header count', async () => {
  const res = await call('GET', '/health');
  assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.match(res.headers.get('permissions-policy'), /camera=\(\)/);
  assert.equal(server.maxHeadersCount, 100);
});

test('oversized bodies are rejected from Content-Length before they are read', async () => {
  const http = require('node:http');
  const { port } = server.address();
  const status = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method: 'POST', path: '/v1/merchants',
      headers: { 'Content-Type': 'application/json', 'Content-Length': 10 * 1024 * 1024 },
    }, (res) => {
      res.resume();
      resolve(res.statusCode);
      req.destroy();
    });
    req.on('error', reject);
    req.write('{');
  });
  assert.equal(status, 413);
});

test('API requests are rate limited per client address', async () => {
  await withServer({ rateLimit: 3 }, async (url, srv) => {
    for (let i = 0; i < 3; i += 1) assert.equal((await fetch(url + '/health')).status, 200);
    for (let i = 0; i < 3; i += 1) assert.equal((await fetch(url + '/v1/balance')).status, 401);
    const limited = await fetch(url + '/v1/merchants', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Shop' }),
    });
    assert.equal(limited.status, 429);
    assert.equal((await limited.json()).error.code, 'rate_limited');
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
    assert.equal((await fetch(url + '/v1/balance')).status, 429);
    assert.equal(srv.gateway.merchants.size, 0);
    const audited = srv.gateway.auditLog.filter((e) => e.type === 'request.rate_limited');
    assert.equal(audited.length, 1);
    assert.equal(audited[0].limit, 3);
  });
  await withServer({ rateLimit: 0 }, async (url) => {
    for (let i = 0; i < 5; i += 1) assert.equal((await fetch(url + '/v1/payments')).status, 401);
  });
  assert.throws(() => createServer({ rateLimit: -1 }), /rateLimit/);
  assert.throws(() => createServer({ rateLimit: NaN }), /rateLimit/);
});

test('OpenAPI document describes every route', async () => {
  const { status, data } = await call('GET', '/openapi.json');
  assert.equal(status, 200);
  assert.equal(data.openapi, '3.1.0');
  const operations = Object.entries(data.paths).flatMap(([path, methods]) =>
    Object.entries(methods).map(([method, operation]) => ({ path, method, operation })));
  assert.equal(operations.length, routes.length);
  assert.equal(new Set(operations.map(({ operation }) => operation.operationId)).size, operations.length);
  for (const { path, method, operation } of operations) {
    const pathParameters = (operation.parameters || []).filter((p) => p.in === 'path').map((p) => p.name);
    assert.deepEqual(pathParameters, path.includes('{id}') ? ['id'] : [], path);
    // Everything that is not public rejects requests without a key; card
    // administration is open while no issuer key is configured.
    if (operation.security.some((s) => s.merchantKey)) {
      const res = await call(method.toUpperCase(), path.replace('{id}', 'x_1'), method === 'post' ? { body: {} } : {});
      assert.ok([401, 429].includes(res.status), `${method} ${path}: ${res.status}`);
    }
  }
  const refs = JSON.stringify(data).match(/#\/components\/schemas\/\w+/g);
  for (const ref of refs) assert.ok(data.components.schemas[ref.split('/').pop()], ref);
});

test('restricted keys, paging, deletion and CSV work over HTTP', async (t) => {
  const own = createServer({ jobIntervalMs: 0 });
  await new Promise((resolve) => own.listen(0, '127.0.0.1', resolve));
  t.after(() => own.close());
  const url = `http://127.0.0.1:${own.address().port}`;
  const request = async (method, path, key, body) => {
    const res = await fetch(url + path, {
      method,
      headers: { ...(key ? { Authorization: ['Bearer', key].join(' ') } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body && JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, type: res.headers.get('content-type'), data: text.startsWith('{') ? JSON.parse(text) : text };
  };
  const { data: { apiKey } } = await request('POST', '/v1/merchants', null, { name: 'Shop' });
  const readOnly = (await request('POST', '/v1/api_keys', apiKey, { scopes: ['payments:read'] })).data;
  const card = { number: '4000000000003220', expMonth: 12, expYear: 2040, cvc: '123' };
  const payment = await request('POST', '/v1/payments', apiKey, { amount: 500, currency: 'USD', card, metadata: { orderId: '1' } });
  assert.deepEqual([payment.status, payment.data.status], [201, 'requires_action']);
  assert.equal((await request('POST', '/v1/payments', readOnly.apiKey, {})).data.error.code, 'insufficient_scope');
  assert.equal((await request('GET', '/v1/payments?metadata.orderId=1&limit=1', readOnly.apiKey)).data.data.length, 1);
  assert.equal((await request('GET', '/v1/payments?page=2', readOnly.apiKey)).status, 400);

  const challenge = new URL(payment.data.nextAction.url, url).pathname;
  const page = await request('GET', challenge);
  assert.deepEqual([page.status, page.type], [200, 'text/html; charset=utf-8']);
  const failed = await request('POST', `/v1/challenges/${challenge.split('/').pop()}`, null, { outcome: 'failed' });
  assert.deepEqual([failed.status, failed.data.status], [402, 'declined']);
  for (const file of ['/pay/cs_1', '/pay.js', '/challenge.js']) assert.equal((await request('GET', file)).status, 200, file);

  const rule = await request('POST', '/v1/risk_rules', apiKey, { action: 'block', conditions: { countries: ['FR'] } });
  assert.equal((await request('DELETE', `/v1/risk_rules/${rule.data.id}`, apiKey)).data.deleted, true);
  const report = await request('GET', '/v1/reports/reconciliation', apiKey);
  assert.deepEqual([report.status, report.type], [200, 'text/csv; charset=utf-8']);
  assert.match(report.data, /^id,type,/);
});

test('the server delivers signed webhooks on its own', async (t) => {
  let received;
  const delivered = new Promise((resolve) => { received = resolve; });
  const receiver = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      res.end('ok');
      received({ body, signature: req.headers['open-card-signature'] });
    });
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  const gateway = new Gateway({ allowPrivateWebhooks: true });
  const own = createServer({ gateway, jobIntervalMs: 20 });
  await new Promise((resolve) => own.listen(0, '127.0.0.1', resolve));
  t.after(() => { own.close(); receiver.close(); });
  const { merchant } = gateway.createMerchant({ name: 'Shop' });
  const { secret } = gateway.createWebhookEndpoint(merchant, { url: `http://127.0.0.1:${receiver.address().port}/` });
  gateway.createPayment(merchant, {
    amount: 500, currency: 'USD', capture: false, card: { number: '4242424242424242', expMonth: 12, expYear: 2040, cvc: '123' },
  });
  const { body, signature } = await delivered;
  assert.ok(verifyWebhookSignature(body, signature, secret));
  assert.equal(JSON.parse(body).type, 'payment.authorized');
});
