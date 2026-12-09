import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import crypto from 'node:crypto';
import path from 'node:path';

import { config } from './config.js';
import { db, getAccount } from './database.js';
import { manager } from './zalo-manager.js';

import {
  safeEqual,
  hashKey,
  createApiKey
} from './security.js';

const app = express();
const renderMode = process.env.RENDER === 'true' || process.env.ZALO_ENGINE_MODE === 'render';
const internalKey = process.env.INTERNAL_API_KEY;
const engineActive = renderMode ? process.env.ZALO_ENGINE_ACTIVE === 'true' : true;
if (renderMode && (!internalKey || internalKey.length < 32)) throw new Error('INVALID_INTERNAL_API_KEY');
app.use((req, res, next) => {
  if (!renderMode) return next();
  if (req.method === 'GET' && req.path === '/v1/health') return next();
  if (!safeEqual(req.headers['x-internal-api-key'], internalKey)) {
    return res.status(403).json({success:false,error:'GATEWAY_REQUIRED'});
  }
  if (!engineActive) {
    const allowed = req.method === 'GET' && ['/v1/accounts','/v1/admin/api-keys'].includes(req.path);
    if (!allowed) return res.status(503).json({success:false,error:'ENGINE_STANDBY'});
  }
  return next();
});

app.disable('x-powered-by');

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      upgradeInsecureRequests: null,
      imgSrc: ["'self'", "data:"]
    }
  }
}));

app.use(express.json({ limit: '64kb' }));

app.use('/v1', rateLimit({
  windowMs: 60000,
  limit: 180,
  standardHeaders: 'draft-7',
  legacyHeaders: false
}));

app.use('/v1', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

function fail(res, status, error) {
  return res.status(status).json({
    success: false,
    error
  });
}

function success(res, data, status = 200) {
  return res.status(status).json({
    success: true,
    data
  });
}

async function authenticate(req, res, next) {
  const authorization = req.headers.authorization || '';

  if (!authorization.startsWith('Bearer ')) {
    return fail(res, 401, 'MISSING_API_KEY');
  }

  const token = authorization.slice(7);

  if (safeEqual(token, config.adminKey)) {
    req.auth = { admin: true };
    return next();
  }

  const key = await db.prepare(`
    SELECT * FROM api_keys
    WHERE key_hash = ? AND enabled = 1
  `).get(hashKey(token));

  if (!key) {
    return fail(res, 401, 'INVALID_API_KEY');
  }

  req.auth = {
    admin: false,
    accountId: key.account_id,
    scopes: JSON.parse(key.scopes)
  };

  return next();
}

function requireAdmin(req, res, next) {
  if (!req.auth.admin) {
    return fail(res, 403, 'ADMIN_REQUIRED');
  }

  return next();
}

function requireScope(scope) {
  return (req, res, next) => {
    if (req.auth.admin) return next();

    if (req.auth.accountId !== req.params.id) {
      return fail(res, 403, 'ACCOUNT_ACCESS_DENIED');
    }

    if (!req.auth.scopes.includes(scope)) {
      return fail(res, 403, 'SCOPE_ACCESS_DENIED');
    }

    return next();
  };
}

async function requireAccount(req, res, next) {
  if (!await getAccount(req.params.id)) {
    return fail(res, 404, 'ACCOUNT_NOT_FOUND');
  }

  return next();
}

// Health check
app.get('/v1/health', async (req, res) => {
  await db.execute('SELECT 1');

  success(res, {
    service: 'ToolNet Zalo Hub',
    status: 'healthy',
    engine_active: engineActive,
    database: 'turso',
    version: '0.1.0',
    uptime: Math.floor(process.uptime())
  });
});

app.use('/v1', authenticate);

// Admin: create QR login
app.post('/v1/admin/login/qr', requireAdmin, async (req, res) => {
  const name = req.body?.name;

  if (
    name !== undefined &&
    (typeof name !== 'string' || name.length > 100)
  ) {
    return fail(res, 400, 'INVALID_NAME');
  }

  return success(
    res,
    await manager.startQR(name?.trim() || ''),
    202
  );
});

// Admin: check QR status
app.get('/v1/admin/login/qr/:id', requireAdmin, (req, res) => {
  const job = manager.getQR(req.params.id);

  if (!job) {
    return fail(res, 404, 'QR_JOB_NOT_FOUND');
  }

  return success(res, job);
});

// List accounts
app.get('/v1/accounts', async (req, res) => {
  const accounts = await manager.listAccounts();

  if (req.auth.admin) {
    return success(res, accounts);
  }

  if (!req.auth.scopes.includes('read')) {
    return fail(res, 403, 'SCOPE_ACCESS_DENIED');
  }

  return success(
    res,
    accounts.filter(account =>
      account.id === req.auth.accountId
    )
  );
});

// Account status
app.get(
  '/v1/accounts/:id/status',
  requireScope('read'),
  requireAccount,
  async (req, res) => {
    const account = (await manager.listAccounts())
      .find(item => item.id === req.params.id);

    return success(res, account);
  }
);

// Pause account
app.post(
  '/v1/admin/accounts/:id/pause',
  requireAdmin,
  async (req, res) => {
    await manager.pause(req.params.id);
    return success(res, { status: 'paused' });
  }
);

// Resume account
app.post(
  '/v1/admin/accounts/:id/resume',
  requireAdmin,
  async (req, res) => {
    const result = await manager.resume(req.params.id);
    return success(res, result);
  }
);

// Delete account
app.delete(
  '/v1/admin/accounts/:id',
  requireAdmin,
  async (req, res) => {
    await manager.remove(req.params.id);
    return success(res, { deleted: true });
  }
);

// Send text message
app.post(
  '/v1/accounts/:id/messages/send',
  requireScope('send'),
  requireAccount,
  async (req, res) => {
    const { thread_id, thread_type, message } = req.body || {};

    if (
      typeof thread_id !== 'string' ||
      !/^\d{1,30}$/.test(thread_id)
    ) {
      return fail(res, 400, 'INVALID_THREAD_ID');
    }

    if (!['user', 'group'].includes(thread_type)) {
      return fail(res, 400, 'INVALID_THREAD_TYPE');
    }

    if (
      typeof message !== 'string' ||
      !message.trim() ||
      message.length > 2000
    ) {
      return fail(res, 400, 'INVALID_MESSAGE');
    }

    const result = await manager.sendMessage(
      req.params.id,
      { thread_id, thread_type, message }
    );

    return success(res, result);
  }
);

// Read recent incoming message events
app.get(
  '/v1/accounts/:id/events',
  requireScope('receive'),
  requireAccount,
  (req, res) => {
    return success(
      res,
      manager.getEvents(req.params.id)
    );
  }
);

// Create scoped API key
app.post('/v1/admin/api-keys', requireAdmin, async (req, res) => {
  const {
    name,
    account_id,
    scopes = ['read']
  } = req.body || {};

  if (
    typeof name !== 'string' ||
    !name.trim() ||
    name.length > 100
  ) {
    return fail(res, 400, 'INVALID_NAME');
  }

  if (
    typeof account_id !== 'string' ||
    !await getAccount(account_id)
  ) {
    return fail(res, 404, 'ACCOUNT_NOT_FOUND');
  }

  const allowed = ['read', 'send', 'receive'];

  if (
    !Array.isArray(scopes) ||
    !scopes.length ||
    scopes.some(scope => !allowed.includes(scope))
  ) {
    return fail(res, 400, 'INVALID_SCOPES');
  }

  const id = crypto.randomUUID();
  const apiKey = createApiKey();

  await db.prepare(`
    INSERT INTO api_keys (
      id, name, key_hash,
      account_id, scopes, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    id,
    name.trim(),
    hashKey(apiKey),
    account_id,
    JSON.stringify([...new Set(scopes)]),
    new Date().toISOString()
  );

  return success(res, {
    id,
    api_key: apiKey,
    account_id,
    scopes
  }, 201);
});

// List API keys without exposing credentials
app.get('/v1/admin/api-keys', requireAdmin, async (req, res) => {
  const keys = await db.prepare(`
    SELECT id, name, account_id, scopes,
           enabled, created_at
    FROM api_keys
    ORDER BY created_at DESC
  `).all();

  return success(res, keys.map(key => ({
    ...key,
    scopes: JSON.parse(key.scopes)
  })));
});

// Revoke API key
app.delete(
  '/v1/admin/api-keys/:id',
  requireAdmin,
  async (req, res) => {
    const result = await db.prepare(`
      UPDATE api_keys
      SET enabled = 0
      WHERE id = ?
    `).run(req.params.id);

    if (!result.changes) {
      return fail(res, 404, 'API_KEY_NOT_FOUND');
    }

    return success(res, { revoked: true });
  }
);

app.use('/v1', (req, res) => {
  return fail(res, 404, 'ENDPOINT_NOT_FOUND');
});

app.use(express.static(path.resolve('public')));

// Error handler
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);

  const statusCodes = {
    ACCOUNT_NOT_FOUND: 404,
    ACCOUNT_LIMIT_REACHED: 409,
    ACCOUNT_BUSY: 409,
    ACCOUNT_PAUSED: 409,
    ACCOUNT_OFFLINE: 503,
    SESSION_RESTORE_FAILED: 503,
    SEND_RATE_LIMIT: 429,
    TOO_MANY_LOGIN_JOBS: 429
  };

  const code = error.message;

  if (statusCodes[code]) {
    return fail(res, statusCodes[code], code);
  }

  if (error.type === 'entity.parse.failed') {
    return fail(res, 400, 'INVALID_JSON');
  }

  if (error.type === 'entity.too.large') {
    return fail(res, 413, 'PAYLOAD_TOO_LARGE');
  }

  console.error('Request failed:', req.method);

  return fail(res, 502, 'REQUEST_FAILED');
});

export const server = app.listen(
  config.port,
  '0.0.0.0',
  () => {
    console.log(
      `ToolNet Zalo Hub listening on ${config.port}`
    );

    if (!engineActive) { console.log('Engine standby; no Zalo listeners'); return; }
    void manager.restoreAll().catch(() => {
      console.error('Account restore failed');
    });
  }
);

function shutdown() {
  manager.shutdown();

  server.close(() => {
    db.close();
    process.exit(0);
  });

  setTimeout(() => process.exit(1), 10000).unref();
}

process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
