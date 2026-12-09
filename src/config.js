import path from 'node:path';

const adminKey = process.env.ADMIN_API_KEY;
const encryptionKey = process.env.SESSION_ENCRYPTION_KEY;

if (!adminKey || adminKey.length < 32) {
  throw new Error('Invalid ADMIN_API_KEY');
}

if (!encryptionKey || !/^[a-f0-9]{64}$/i.test(encryptionKey)) {
  throw new Error('Invalid SESSION_ENCRYPTION_KEY');
}

const maxAccounts = Number(process.env.MAX_ACCOUNTS || 10);

if (!Number.isSafeInteger(maxAccounts) || maxAccounts < 1) {
  throw new Error('Invalid MAX_ACCOUNTS');
}

export const config = Object.freeze({
  port: Number(process.env.PORT || 3105),
  dataDir: path.resolve(process.env.DATA_DIR || './data'),
  adminKey,
  encryptionKey: Buffer.from(encryptionKey, 'hex'),
  maxAccounts
});
