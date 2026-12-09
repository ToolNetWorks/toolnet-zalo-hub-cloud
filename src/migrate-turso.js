import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { db } from './database.js';

export async function migrate(localPath) {
  if (!fs.existsSync(localPath)) {
    throw new Error('LOCAL_DATABASE_NOT_FOUND');
  }

  const local = new DatabaseSync(localPath, { readOnly: true });
  let transaction;

  try {
    local.exec('BEGIN');

    if (local.prepare('PRAGMA foreign_key_check').all().length) {
      throw new Error('LOCAL_FOREIGN_KEY_VIOLATION');
    }

    const accounts = local.prepare('SELECT * FROM accounts ORDER BY id').all();
    const keys = local.prepare('SELECT * FROM api_keys ORDER BY id').all();

    transaction = await db.transaction();

    for (const table of ['accounts', 'api_keys']) {
      const result = await transaction.execute(`SELECT COUNT(*) AS n FROM ${table}`);

      if (Number(result.rows[0].n) !== 0) {
        throw new Error('TURSO_DATABASE_NOT_EMPTY');
      }
    }

    const statements = [
      ...accounts.map(account => ({
        sql: `INSERT INTO accounts (
          id, uid, name, avatar, session,
          enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          account.id, account.uid, account.name, account.avatar,
          account.session, account.enabled, account.created_at,
          account.updated_at
        ]
      })),
      ...keys.map(key => ({
        sql: `INSERT INTO api_keys (
          id, name, key_hash, account_id, scopes, enabled, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: [
          key.id, key.name, key.key_hash, key.account_id,
          key.scopes, key.enabled, key.created_at
        ]
      }))
    ];

    if (statements.length) {
      await transaction.batch(statements);
    }

    for (const [table, source] of [['accounts', accounts], ['api_keys', keys]]) {
      const result = await transaction.execute(`SELECT * FROM ${table} ORDER BY id`);

      if (
        result.rows.length !== source.length ||
        source.some((row, index) => Object.entries(row).some(
          ([column, value]) => result.rows[index][column] !== value
        ))
      ) {
        throw new Error('MIGRATION_DATA_MISMATCH');
      }
    }

    await transaction.commit();

    return {
      success: true,
      accounts_migrated: accounts.length,
      api_keys_migrated: keys.length
    };
  } catch (error) {
    if (transaction && !transaction.closed) {
      await transaction.rollback();
    }

    throw error;
  } finally {
    transaction?.close();
    local.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const localPath = path.join(process.env.DATA_DIR || './data', 'zalo-hub.db');
    console.log(JSON.stringify(await migrate(localPath)));
  } catch (error) {
    console.error('Turso migration failed:', error.code || error.message);
    process.exitCode = 1;
  } finally {
    db.close();
  }
}
