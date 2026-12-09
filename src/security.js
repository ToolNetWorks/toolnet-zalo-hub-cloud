import crypto from 'node:crypto';
import { config } from './config.js';

export function encrypt(data) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(
    'aes-256-gcm',
    config.encryptionKey,
    iv
  );

  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(data), 'utf8'),
    cipher.final()
  ]);

  return [
    iv.toString('base64'),
    cipher.getAuthTag().toString('base64'),
    encrypted.toString('base64')
  ].join('.');
}

export function decrypt(value) {
  const [iv, tag, encrypted] = value
    .split('.')
    .map(part => Buffer.from(part, 'base64'));

  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    config.encryptionKey,
    iv
  );

  decipher.setAuthTag(tag);

  const result = Buffer.concat([
    decipher.update(encrypted),
    decipher.final()
  ]);

  return JSON.parse(result.toString('utf8'));
}

export function hashKey(key) {
  return crypto
    .createHash('sha256')
    .update(key)
    .digest('hex');
}

export function createApiKey() {
  return 'tlz_' + crypto.randomBytes(32).toString('hex');
}

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') {
    return false;
  }

  const first = Buffer.from(hashKey(a), 'hex');
  const second = Buffer.from(hashKey(b), 'hex');

  return crypto.timingSafeEqual(first, second);
}
