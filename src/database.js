import { createClient } from '@libsql/client';

const url = process.env.TURSO_DATABASE_URL;
const authToken = process.env.TURSO_AUTH_TOKEN;

if (!url || !authToken) {
  throw new Error('MISSING_TURSO_ENV');
}

if (!/^libsql:\/\//.test(url)) {
  throw new Error('INVALID_TURSO_URL');
}

const client = createClient({ url, authToken });

try {
  await client.batch([
    `CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      uid TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      avatar TEXT,
      session TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      account_id TEXT NOT NULL,
      scopes TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      FOREIGN KEY(account_id)
        REFERENCES accounts(id)
        ON DELETE CASCADE
    )`,
    `CREATE INDEX IF NOT EXISTS idx_api_keys_account
     ON api_keys(account_id)`
  ], 'write');
} catch (error) {
  client.close();
  throw error;
}

export const db = {
  prepare(sql) {
    return {
      async get(...args) {
        const result = await client.execute({ sql, args });
        return result.rows[0];
      },
      async all(...args) {
        const result = await client.execute({ sql, args });
        return result.rows;
      },
      async run(...args) {
        const result = await client.execute({ sql, args });
        return {
          changes: result.rowsAffected,
          lastInsertRowid: result.lastInsertRowid
        };
      }
    };
  },
  execute(statement) {
    return client.execute(statement);
  },
  batch(statements) {
    return client.batch(statements, 'write');
  },
  transaction(mode = 'write') {
    return client.transaction(mode);
  },
  close() {
    client.close();
  }
};

console.log('[DATABASE] Turso connected successfully');

export async function getAccount(id) {
  return db.prepare(
    'SELECT * FROM accounts WHERE id = ?'
  ).get(id);
}

export async function getAccounts() {
  return db.prepare(`
    SELECT id, uid, name, avatar, enabled,
           created_at, updated_at
    FROM accounts
    ORDER BY created_at DESC
  `).all();
}

export async function getEnabledAccounts() {
  return db.prepare(`
    SELECT * FROM accounts WHERE enabled = 1
  `).all();
}

export async function setEnabled(id, enabled) {
  return db.prepare(`
    UPDATE accounts
    SET enabled = ?, updated_at = ?
    WHERE id = ?
  `).run(
    enabled ? 1 : 0,
    new Date().toISOString(),
    id
  );
}

export async function saveAccount(account) {
  const now = new Date().toISOString();

  return db.prepare(`
    INSERT INTO accounts (
      id, uid, name, avatar, session,
      enabled, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, 1, ?, ?)
  `).run(
    account.id,
    account.uid,
    account.name,
    account.avatar || '',
    account.session,
    now,
    now
  );
}

export async function deleteAccount(id) {
  return db.batch([
    {
      sql: 'DELETE FROM api_keys WHERE account_id = ?',
      args: [id]
    },
    {
      sql: 'DELETE FROM accounts WHERE id = ?',
      args: [id]
    }
  ]);
}
