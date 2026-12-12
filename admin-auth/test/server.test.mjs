import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { get as httpGet } from 'node:http';
import { createServer, startServer } from '../src/server.mjs';
import { createMailHttpHandler } from '../src/mail/http.mjs';

async function listenOnFetchSafePort(server) {
  let port;
  do {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
    if (port <= 10080) await new Promise((resolve) => server.close(resolve));
  } while (port <= 10080);
  return `http://127.0.0.1:${port}`;
}

function getJsonDirect(url) {
  return new Promise((resolve, reject) => {
    const request = httpGet(url, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        try {
          resolve({
            status: response.statusCode,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
          });
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on('error', reject);
  });
}

const config = {
  internalSecret: 'internal-secret-32-chars-long!!!',
  hashSecret: 'hash-secret-32-chars-long!!!!!!',
  mailInternalSecret: 'mail-secret-32-chars-long!!!!!!!!',
  rpName: 'Blog',
  rpId: 'hlydwz.com',
  origin: 'https://hlydwz.com',
  sessionTtlSeconds: 900,
};

describe('server', () => {
  let server;
  let baseUrl;

  before(async () => {
    server = createServer({ config });
    baseUrl = await listenOnFetchSafePort(server);
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('GET /health returns ok', async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok' });
  });

  it('retired legacy /internal/webauthn/*, /internal/session/*, and /internal/step-up/* routes return 404', async () => {
    for (const pathname of [
      '/internal/webauthn/registration/options',
      '/internal/session/verify',
      '/internal/step-up/issue',
      '/internal/step-up/verify',
    ]) {
      const res = await fetch(`${baseUrl}${pathname}`, {
        method: 'POST',
        headers: { 'X-Internal-Secret': config.internalSecret, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 404, `${pathname} should return 404`);
    }
  });
});

it('delegates mail routes without affecting health', async () => {
  const mailHttpHandler = {
    async handle(req, res, url) {
      assert.equal(url.pathname, '/internal/mail/status');
      res.writeHead(418, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end('{"mail":true}');
      return true;
    },
  };
  const isolated = createServer({ config, mailHttpHandler });
  const url = await listenOnFetchSafePort(isolated);
  try {
    assert.equal((await fetch(`${url}/health`)).status, 200);
    for (let index = 0; index < 31; index += 1) {
      assert.equal((await fetch(`${url}/internal/mail/status`)).status, 418);
    }
  } finally {
    await new Promise((resolve) => isolated.close(resolve));
  }

  const throwingMailHandler = createMailHttpHandler({
    verifier: () => ({ ok: true }),
    service: {
      status() { throw new Error('mail status unavailable'); },
    },
    config: {},
  });
  const isolatedFromMail = createServer({ config, mailHttpHandler: throwingMailHandler });
  const isolatedUrl = await listenOnFetchSafePort(isolatedFromMail);
  try {
    assert.equal((await fetch(`${isolatedUrl}/internal/mail/status`)).status, 500);
    assert.equal((await fetch(`${isolatedUrl}/health`)).status, 200);
  } finally {
    await new Promise((resolve) => isolatedFromMail.close(resolve));
  }
});

it('delegates ESA routes', async () => {
  const calls = [];
  const esaHttpHandler = {
    async handle(req, res, url) {
      calls.push({ method: req.method, pathname: url.pathname });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end('{"ok":true,"taskId":"t-1"}');
      return true;
    },
  };
  const isolated = createServer({ config, esaHttpHandler });
  const url = await listenOnFetchSafePort(isolated);
  try {
    const response = await fetch(`${url}/internal/esa/purge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, taskId: 't-1' });
    assert.deepEqual(calls, [{ method: 'POST', pathname: '/internal/esa/purge' }]);
  } finally {
    await new Promise((resolve) => isolated.close(resolve));
  }
});

it('contains hostile top-level handler errors in a stable 500 response', async () => {
  const logged = [];
  const server = createServer({
    config,
    mailHttpHandler: {
      handle() {
        throw Object.create(null);
      },
    },
    logger: {
      error(message) {
        logged.push(message);
      },
    },
  });
  let status = null;
  let body = '';
  const response = {
    headersSent: false,
    writableEnded: false,
    writeHead(code) {
      status = code;
      this.headersSent = true;
    },
    end(chunk = '') {
      body += String(chunk);
      this.writableEnded = true;
    },
  };
  server.emit('request', {
    method: 'GET',
    url: '/internal/mail/status',
    headers: { host: '127.0.0.1:8787' },
    socket: { remoteAddress: '127.0.0.1' },
  }, response);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(status, 500);
  assert.deepEqual(JSON.parse(body), { error: 'Internal server error' });
  assert.equal(logged.length, 1);
});

it('starts without SMTP configuration and keeps health available', async () => {
  const server = startServer({ config, host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const response = await getJsonDirect(`http://127.0.0.1:${server.address().port}/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { status: 'ok' });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
