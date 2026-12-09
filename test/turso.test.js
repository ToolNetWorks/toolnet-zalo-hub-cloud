import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { mock, test } from 'node:test';
import { createClient } from '@libsql/client';

test('Turso migration and REST API preserve existing data and behavior', async t => {
  // Exercise the official SDK on an isolated database; never use deployment credentials.
  const client = createClient({ url: ':memory:' });
  mock.module('@libsql/client', {
    namedExports: { createClient: () => client }
  });

  process.env.TURSO_DATABASE_URL = 'libsql://test.invalid';
  process.env.TURSO_AUTH_TOKEN = 'test-token';
  process.env.ADMIN_API_KEY = 'test-admin-key-'.padEnd(40, 'x');
  process.env.SESSION_ENCRYPTION_KEY = 'ab'.repeat(32);
  process.env.PORT = '0';

  const database = await import('../src/database.js');
  const { db, getAccount, saveAccount, setEnabled, deleteAccount } = database;
  const { encrypt, decrypt, hashKey } = await import('../src/security.js');
  const { migrate } = await import('../src/migrate-turso.js');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zalo-hub-test-'));
  t.after(() => {
    db.close();
    mock.restoreAll();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const localPath = path.join(directory, 'source.db');
  const local = new DatabaseSync(localPath);
  const schema = await db.execute(`
    SELECT sql FROM sqlite_master
    WHERE type = 'table' AND name IN ('accounts', 'api_keys')
    ORDER BY name
  `);
  for (const row of schema.rows) local.exec(row.sql);

  const credentials = { cookie: ['original-cookie'], imei: 'original-imei' };
  const session = encrypt(credentials);
  const oldApiKey = 'tlz_existing-api-key';
  const timestamp = '2026-01-01T00:00:00.000Z';
  local.prepare('INSERT INTO accounts VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'existing', '123456', 'Tài khoản gốc', null, session, 0, timestamp, timestamp
  );
  local.prepare('INSERT INTO api_keys VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    'existing-key', 'Khóa gốc', hashKey(oldApiKey), 'existing',
    '["read","receive"]', 1, timestamp
  );
  local.close();

  await t.test('migration rolls back all copied rows if a later insert fails', async () => {
    await db.execute(`CREATE TRIGGER reject_key BEFORE INSERT ON api_keys
      BEGIN SELECT RAISE(ABORT, 'key rejected'); END`);
    await assert.rejects(migrate(localPath), /key rejected/);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM accounts').get()).n, 0);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM api_keys').get()).n, 0);
    await db.execute('DROP TRIGGER reject_key');
  });

  await t.test('migration preserves encrypted sessions, hashes, flags and timestamps', async () => {
    assert.deepEqual(await migrate(localPath), {
      success: true, accounts_migrated: 1, api_keys_migrated: 1
    });
    const account = await getAccount('existing');
    assert.equal(account.session, session);
    assert.deepEqual(decrypt(account.session), credentials);
    assert.equal(account.created_at, timestamp);
    assert.equal(account.avatar, null);
    assert.equal(account.enabled, 0);
    const key = await db.prepare('SELECT * FROM api_keys WHERE id = ?').get('existing-key');
    assert.equal(key.key_hash, hashKey(oldApiKey));
    assert.equal(key.scopes, '["read","receive"]');
    await assert.rejects(migrate(localPath), /TURSO_DATABASE_NOT_EMPTY/);
    assert.equal((await getAccount('existing')).session, session);
  });

  const { manager } = await import('../src/zalo-manager.js');
  const { server } = await import('../src/server.js');
  t.after(async () => {
    manager.shutdown();
    await new Promise(resolve => server.close(resolve));
  });
  if (!server.listening) await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/v1`;

  async function request(route, { token = process.env.ADMIN_API_KEY, method = 'GET', body } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (token !== null) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(base + route, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, ...await response.json() };
  }

  await t.test('health, existing credentials, account filtering and scopes', async () => {
    const health = await request('/health', { token: null });
    assert.equal(health.status, 200);
    assert.equal(health.data.database, 'turso');
    assert.equal((await request('/accounts', { token: null })).status, 401);
    assert.equal((await request('/accounts', { token: 'invalid' })).status, 401);
    const accounts = await request('/accounts', { token: oldApiKey });
    assert.equal(accounts.status, 200);
    assert.equal(accounts.data.length, 1);
    assert.equal(accounts.data[0].name, 'Tài khoản gốc');
    assert.equal(accounts.data[0].status, 'paused');
    assert.equal('session' in accounts.data[0], false);
    assert.equal((await request('/accounts/existing/status')).data.id, 'existing');
    assert.equal((await request('/accounts/existing/events', { token: oldApiKey })).status, 200);
    assert.equal((await request('/accounts/other/status', { token: oldApiKey })).status, 403);
    assert.equal((await request('/accounts/missing/status')).status, 404);
    assert.equal((await request('/admin/api-keys', { token: oldApiKey })).status, 403);
    const denied = await request('/accounts/existing/messages/send', {
      token: oldApiKey, method: 'POST',
      body: { thread_id: '123', thread_type: 'user', message: 'test' }
    });
    assert.equal(denied.error, 'SCOPE_ACCESS_DENIED');
  });

  await t.test('API keys are stored before response and revocation takes effect', async () => {
    const created = await request('/admin/api-keys', {
      method: 'POST', body: { name: 'New key', account_id: 'existing', scopes: ['read'] }
    });
    assert.equal(created.status, 201);
    assert.equal((await request('/accounts', { token: created.data.api_key })).status, 200);
    const listed = await request('/admin/api-keys');
    assert.equal(listed.data.length, 2);
    assert.equal(listed.data.some(key => 'key_hash' in key || 'api_key' in key), false);
    assert.equal((await request(`/admin/api-keys/${created.data.id}`, { method: 'DELETE' })).status, 200);
    assert.equal((await request('/accounts', { token: created.data.api_key })).status, 401);
    assert.equal((await request('/admin/api-keys/missing', { method: 'DELETE' })).status, 404);
    assert.equal((await request('/admin/api-keys', {
      method: 'POST', body: { name: 'Invalid', account_id: 'missing' }
    })).status, 404);
  });

  await t.test('QR routes wait for account reads and enforce pending job limits', async () => {
    const runQR = mock.method(manager, 'runQR', async () => {});
    try {
      const started = await request('/admin/login/qr', { method: 'POST', body: { name: 'Test' } });
      assert.equal(started.status, 202);
      assert.equal(typeof started.data.id, 'string');
      assert.equal((await request(`/admin/login/qr/${started.data.id}`)).data.status, 'generating');
      await manager.startQR('Second');
      await manager.startQR('Third');
      assert.equal((await request('/admin/login/qr', { method: 'POST' })).status, 429);
      assert.equal(runQR.mock.callCount(), 3);
    } finally {
      manager.loginJobs.clear();
      runQR.mock.restore();
    }
  });

  await t.test('resume persists enabled state and restores the original session', async () => {
    const createZalo = mock.method(manager, 'createZalo', () => ({
      async login(value) {
        assert.deepEqual(value, credentials);
        return {
          getOwnId: () => '123456',
          listener: { on() {}, start() {}, stop() {} }
        };
      }
    }));
    try {
      const resumed = await request('/admin/accounts/existing/resume', { method: 'POST' });
      assert.equal(resumed.status, 200);
      assert.equal(resumed.data.id, 'existing');
      assert.equal((await getAccount('existing')).enabled, 1);
      assert.equal(createZalo.mock.callCount(), 1);
      assert.equal((await request('/admin/accounts/missing/resume', { method: 'POST' })).status, 404);
    } finally {
      manager.disconnect('existing');
      createZalo.mock.restore();
    }
  });

  await t.test('concurrent sends and account restores keep their locks across awaits', async () => {
    await setEnabled('existing', true);
    let releaseSend;
    const sendPending = new Promise(resolve => { releaseSend = resolve; });
    manager.clients.set('existing', {
      sendMessage: () => sendPending,
      listener: { stop() {} }
    });
    manager.statuses.set('existing', 'online');
    const input = { thread_id: '123', thread_type: 'user', message: 'hello' };
    const first = manager.sendMessage('existing', input);
    const second = manager.sendMessage('existing', input);
    await assert.rejects(second, /SEND_RATE_LIMIT/);
    await assert.rejects(manager.pause('existing'), /ACCOUNT_BUSY/);
    await assert.rejects(manager.remove('existing'), /ACCOUNT_BUSY/);
    releaseSend({ message_id: 'test' });
    assert.equal((await first).status, 'sent');
    manager.disconnect('existing');

    let releaseLogin;
    const loginPending = new Promise(resolve => { releaseLogin = resolve; });
    const createZalo = mock.method(manager, 'createZalo', () => ({ login: () => loginPending }));
    const restoring = manager.restore('existing');
    await assert.rejects(manager.restore('existing'), /ACCOUNT_BUSY/);
    releaseLogin({ getOwnId: () => 'wrong-uid', listener: { stop() {} } });
    await assert.rejects(restoring, /SESSION_RESTORE_FAILED/);
    assert.equal(createZalo.mock.callCount(), 1);
    createZalo.mock.restore();
  });

  await t.test('pause and delete persist before returning and deletion revokes associated keys', async () => {
    assert.equal((await request('/admin/accounts/existing/pause', { method: 'POST' })).status, 200);
    assert.equal((await getAccount('existing')).enabled, 0);
    assert.equal((await request('/admin/accounts/missing/pause', { method: 'POST' })).status, 404);
    assert.equal((await request('/admin/accounts/existing', { method: 'DELETE' })).status, 200);
    assert.equal(await getAccount('existing'), undefined);
    assert.equal((await request('/accounts', { token: oldApiKey })).status, 401);
    assert.equal((await request('/admin/api-keys')).data.length, 0);
  });

  await t.test('account deletion is atomic if the database rejects the delete', async () => {
    await saveAccount({ id: 'blocked', uid: 'blocked', name: 'Blocked', session });
    await db.prepare(`INSERT INTO api_keys VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      'blocked-key', 'Blocked', crypto.randomUUID(), 'blocked', '["read"]', 1, timestamp
    );
    await db.execute(`CREATE TRIGGER reject_delete BEFORE DELETE ON accounts
      BEGIN SELECT RAISE(ABORT, 'delete rejected'); END`);
    await assert.rejects(deleteAccount('blocked'), /delete rejected/);
    assert.ok(await getAccount('blocked'));
    assert.ok(await db.prepare('SELECT id FROM api_keys WHERE id = ?').get('blocked-key'));
    await db.execute('DROP TRIGGER reject_delete');
    await deleteAccount('blocked');
  });
});
