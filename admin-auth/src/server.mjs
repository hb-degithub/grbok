import { createServer as createHttpServer } from 'node:http';
import { argv, env } from 'node:process';
import { pathToFileURL } from 'node:url';
import nodemailer from 'nodemailer';
import { createConfig } from './config.mjs';
import { createMailConfig } from './mail/config.mjs';
import { createMailHttpHandler } from './mail/http.mjs';
import { createMailRequestVerifier } from './mail/request-auth.mjs';
import { createMailService } from './mail/service.mjs';
import { createMailTransport } from './mail/transport.mjs';
import { createGeoService } from './mail/geo.mjs';
import { createEsaHttpHandler } from './esa/http.mjs';

export function createServer({
  config,
  mailHttpHandler = { handle: async () => false },
  esaHttpHandler = { handle: async () => false },
  logger = console,
}) {
  const rateLimitMap = new Map();
  let lastRlCleanup = Date.now();

  const TRUSTED_PROXY_RANGES = [
    /^127\./,
    /^::1$/,
    /^172\.(1[6-9]|2\d|3[01])\./,
  ];

  function isTrustedProxy(ip) {
    return TRUSTED_PROXY_RANGES.some((re) => re.test(ip));
  }

  function clientIpForRateLimit(req) {
    const remote = req.socket.remoteAddress || '';
    if (isTrustedProxy(remote)) {
      const forwardedFor = req.headers['x-forwarded-for'];
      const realIp = req.headers['x-real-ip'];
      const candidate = (forwardedFor ? String(forwardedFor).split(',')[0].trim() : null)
        || (realIp ? String(realIp).trim() : null);
      if (candidate) return candidate;
    }
    return remote || 'unknown';
  }

  function isHealthRateLimited(req, res) {
    const clientIp = clientIpForRateLimit(req);
    const now = Date.now();
    const rlKey = 'rl:' + clientIp;
    const rlEntry = rateLimitMap.get(rlKey);
    if (rlEntry && now - rlEntry.windowStart < 60000) {
      if (rlEntry.count >= 30) {
        sendJson(res, 429, { error: 'Too many requests' });
        return true;
      }
      rlEntry.count++;
    } else {
      rateLimitMap.set(rlKey, { windowStart: now, count: 1 });
    }
    if (now - lastRlCleanup > 2 * 60000) {
      lastRlCleanup = now;
      for (const [key, value] of rateLimitMap) {
        if (now - value.windowStart > 60000) rateLimitMap.delete(key);
      }
    }
    return false;
  }

  return createHttpServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host}`);

      if (url.pathname === '/health' && req.method === 'GET') {
        if (isHealthRateLimited(req, res)) return;
        sendJson(res, 200, { status: 'ok' });
        return;
      }

      if (url.pathname.startsWith('/internal/mail/')) {
        const handled = await mailHttpHandler.handle(req, res, url);
        if (handled) return;
      }

      if (url.pathname.startsWith('/internal/esa/')) {
        const handled = await esaHttpHandler.handle(req, res, url);
        if (handled) return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      safelyLogServerError(logger, err);
      safelySendError(res, 500, { error: 'Internal server error' });
    }
  });
}

function safelyLogServerError(logger, err) {
  try {
    if (logger && typeof logger.error === 'function') {
      const msg = err && typeof err.message === 'string' ? err.message : 'unknown';
      logger.error(`admin-auth server error: ${msg}`);
    }
  } catch {
    // Logging must not change the response or process outcome.
  }
}

function safelySendError(res, status, body) {
  try {
    if (res.writableEnded) return;
    if (res.headersSent) {
      res.end();
      return;
    }
    sendJson(res, status, body);
  } catch {
    try {
      res.destroy();
    } catch {
      // Socket already unusable.
    }
  }
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(data),
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

export function startServer({
  config = createConfig(),
  host = env.HOST || '0.0.0.0',
  port = parseInt(env.PORT || '8787', 10),
} = {}) {
  const mailConfig = createMailConfig(env);
  const mailTransport = createMailTransport({ config: mailConfig, nodemailer });
  const createMailRuntime = (override) => {
    const cfg = createMailConfig({
      SMTP_HOST: override.host,
      SMTP_PORT: String(override.port),
      SMTP_USERNAME: override.username,
      SMTP_PASSWORD: override.password,
      SMTP_FROM_ADDRESS: override.fromAddress,
      SMTP_FROM_NAME: override.fromName,
      SMTP_TLS_MODE: override.tlsMode,
      SMTP_CONNECTION_TIMEOUT_MS: env.SMTP_CONNECTION_TIMEOUT_MS,
      SMTP_SOCKET_TIMEOUT_MS: env.SMTP_SOCKET_TIMEOUT_MS,
      PUBLIC_SITE_URL: env.PUBLIC_SITE_URL,
      NODE_ENV: env.NODE_ENV,
      MAIL_PROVIDER_LABEL: '阿里云邮件推送（后台配置）',
    });
    return { config: cfg, transport: createMailTransport({ config: cfg, nodemailer }) };
  };
  const mailService = createMailService({ config: mailConfig, transport: mailTransport, createRuntime: createMailRuntime });
  const mailVerifier = createMailRequestVerifier({ secret: config.mailInternalSecret });
  const geoService = createGeoService({ mmdbPath: env.GEO_MMDB_PATH });
  const mailHttpHandler = createMailHttpHandler({ verifier: mailVerifier, service: mailService, config: mailConfig, geo: geoService });
  const esaHttpHandler = createEsaHttpHandler({ verifier: mailVerifier });
  const server = createServer({ config, mailHttpHandler, esaHttpHandler });

  server.listen(port, host, () => {
    console.log(`admin-auth listening on ${host}:${port}`);
  });

  return server;
}

if (argv[1] && import.meta.url === pathToFileURL(argv[1]).href) {
  startServer();
}
