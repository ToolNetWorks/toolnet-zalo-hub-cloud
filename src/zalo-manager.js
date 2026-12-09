import crypto from 'node:crypto';
import {
  Zalo,
  ThreadType,
  LoginQRCallbackEventType
} from 'zca-js';

import { config } from './config.js';
import { encrypt, decrypt } from './security.js';

import {
  db,
  getAccount,
  getAccounts,
  getEnabledAccounts,
  saveAccount,
  setEnabled,
  deleteAccount
} from './database.js';

class ZaloManager {
  constructor() {
    this.clients = new Map();
    this.statuses = new Map();
    this.loginJobs = new Map();
    this.events = new Map();
    this.busy = new Set();
    this.lastSend = new Map();
    this.sending = new Set();
  }

  status(id) {
    return this.statuses.get(id) || 'offline';
  }

  async listAccounts() {
    return (await getAccounts()).map(account => ({
      ...account,
      status: account.enabled
        ? this.status(account.id)
        : 'paused'
    }));
  }

  createZalo() {
    return new Zalo({
      logging: false,
      selfListen: false
    });
  }

  async startQR(name) {
    const accounts = await getAccounts();
    const pending = [...this.loginJobs.values()]
      .filter(job => job.active).length;

    if (
      accounts.length + pending >=
      config.maxAccounts
    ) {
      throw new Error('ACCOUNT_LIMIT_REACHED');
    }

    if (pending >= 3) {
      throw new Error('TOO_MANY_LOGIN_JOBS');
    }

    const id = crypto.randomUUID();

    const job = {
      id,
      name,
      status: 'generating',
      qr: null,
      accountId: null,
      active: true,
      abort: null,
      error: null
    };

    this.loginJobs.set(id, job);

    void this.runQR(job);

    return { id, status: job.status };
  }

  async runQR(job) {
    let credentials = null;
    let avatar = '';
    let displayName = '';

    const timer = setTimeout(() => {
      if (!job.active) return;

      job.active = false;
      job.status = 'expired';
      job.qr = null;

      job.abort?.();
    }, 180000);

    try {
      const zalo = this.createZalo();

      const api = await zalo.loginQR({}, event => {
        if (!job.active) {
          event.actions?.abort?.();
          return;
        }

        job.abort = event.actions?.abort || null;

        switch (event.type) {
          case LoginQRCallbackEventType.QRCodeGenerated:
            job.status = 'waiting_scan';
            job.qr = 'data:image/png;base64,' +
              event.data.image.replace(
                /^data:image\/png;base64,/,
                ''
              );
            break;

          case LoginQRCallbackEventType.QRCodeScanned:
            job.status = 'waiting_confirm';
            job.qr = null;
            avatar = event.data.avatar || '';
            displayName = event.data.display_name || '';
            break;

          case LoginQRCallbackEventType.QRCodeExpired:
            job.status = 'expired';
            job.qr = null;
            event.actions.abort();
            break;

          case LoginQRCallbackEventType.QRCodeDeclined:
            job.status = 'declined';
            job.qr = null;
            event.actions.abort();
            break;

          case LoginQRCallbackEventType.GotLoginInfo:
            credentials = event.data;
            job.status = 'authenticating';
            job.qr = null;
            break;
        }
      });

      if (!job.active) {
        api.listener.stop();
        return;
      }

      if (!credentials) {
        throw new Error('SESSION_NOT_RECEIVED');
      }

      const uid = String(api.getOwnId());

      const existing = await db.prepare(`
        SELECT id FROM accounts WHERE uid = ?
      `).get(uid);

      if (existing) {
        job.status = 'duplicate';
        job.error = 'Tài khoản đã tồn tại';
        return;
      }

      const accountId = crypto.randomUUID();

      await saveAccount({
        id: accountId,
        uid,
        name: job.name || displayName || uid,
        avatar,
        session: encrypt(credentials)
      });

      job.accountId = accountId;
      job.status = 'success';

      try {
        this.attach(accountId, api);
      } catch {
        this.statuses.set(accountId, 'offline');
      }

    } catch {
      if (
        !['expired', 'declined', 'duplicate']
          .includes(job.status)
      ) {
        job.status = 'failed';
        job.error = 'Không thể đăng nhập Zalo';
      }
    } finally {
      clearTimeout(timer);

      job.active = false;
      job.qr = null;
      job.abort = null;
      credentials = null;

      setTimeout(() => {
        this.loginJobs.delete(job.id);
      }, 300000).unref();
    }
  }

  getQR(id) {
    const job = this.loginJobs.get(id);

    if (!job) return null;

    return {
      id: job.id,
      name: job.name,
      status: job.status,
      qr: job.qr,
      accountId: job.accountId,
      error: job.error
    };
  }

  attach(id, api) {
    this.disconnect(id);
    this.clients.set(id, api);
    this.statuses.set(id, 'connecting');

    const isCurrent = () => this.clients.get(id) === api;

    api.listener.on('connected', () => {
      if (!isCurrent()) return;
      this.statuses.set(id, 'online');
    });

    api.listener.on('disconnected', () => {
      if (!isCurrent()) return;
      this.statuses.set(id, 'offline');
    });

    api.listener.on('closed', () => {
      if (!isCurrent()) return;

      this.clients.delete(id);
      this.statuses.set(id, 'offline');
    });

    api.listener.on('error', () => {
      console.warn('Zalo listener error:', id);
    });

    api.listener.on('message', message => {
      if (!isCurrent() || message.isSelf) return;

      const content = message.data?.content;

      if (typeof content !== 'string') return;

      const item = {
        event_id: crypto.randomUUID(),
        account_id: id,
        type: 'message.received',
        thread_id: String(message.threadId),
        thread_type: message.type === ThreadType.Group
          ? 'group'
          : 'user',
        sender_id: String(message.data?.uidFrom || ''),
        message_id: String(message.data?.msgId || ''),
        message: content,
        received_at: new Date().toISOString()
      };

      const buffer = this.events.get(id) || [];

      if (
        item.message_id &&
        buffer.some(event =>
          event.message_id === item.message_id &&
          event.thread_id === item.thread_id
        )
      ) return;

      buffer.push(item);

      // Chỉ lưu tối đa 100 sự kiện gần nhất trong RAM.
      this.events.set(id, buffer.slice(-100));
    });

    try {
      api.listener.start({ retryOnClose: false });
    } catch (error) {
      this.disconnect(id);
      throw error;
    }
  }

  disconnect(id) {
    const api = this.clients.get(id);

    this.clients.delete(id);
    this.statuses.set(id, 'offline');

    try {
      api?.listener.stop();
    } catch {
      console.warn('Listener stop failed:', id);
    }
  }

  async restore(id) {
    if (this.busy.has(id)) {
      throw new Error('ACCOUNT_BUSY');
    }

    const account = await getAccount(id);

    if (this.busy.has(id)) {
      throw new Error('ACCOUNT_BUSY');
    }

    if (!account) {
      throw new Error('ACCOUNT_NOT_FOUND');
    }

    if (!account.enabled) {
      throw new Error('ACCOUNT_PAUSED');
    }

    if (this.clients.has(id)) {
      return { id, status: this.status(id) };
    }

    this.busy.add(id);
    this.statuses.set(id, 'connecting');

    try {
      const zalo = this.createZalo();
      const api = await zalo.login(
        decrypt(account.session)
      );

      const latest = await getAccount(id);

      if (!latest || !latest.enabled) {
        api.listener.stop();
        return { id, status: 'paused' };
      }

      if (String(api.getOwnId()) !== account.uid) {
        throw new Error('ACCOUNT_UID_MISMATCH');
      }

      this.attach(id, api);

      return { id, status: this.status(id) };

    } catch {
      this.statuses.set(id, 'restore_failed');

      throw new Error('SESSION_RESTORE_FAILED');

    } finally {
      this.busy.delete(id);
    }
  }

  async restoreAll() {
    const accounts = await getEnabledAccounts();

    for (const account of accounts) {
      try {
        await this.restore(account.id);
      } catch {
        console.warn(
          'Session restore failed:',
          account.id
        );
      }
    }
  }

  async pause(id) {
    if (!await getAccount(id)) {
      throw new Error('ACCOUNT_NOT_FOUND');
    }

    if (this.busy.has(id) || this.sending.has(id)) {
      throw new Error('ACCOUNT_BUSY');
    }

    this.busy.add(id);

    try {
      await setEnabled(id, false);
      this.disconnect(id);
      this.events.delete(id);
    } finally {
      this.busy.delete(id);
    }
  }

  async resume(id) {
    if (!await getAccount(id)) {
      throw new Error('ACCOUNT_NOT_FOUND');
    }

    await setEnabled(id, true);

    return this.restore(id);
  }

  async remove(id) {
    if (!await getAccount(id)) {
      throw new Error('ACCOUNT_NOT_FOUND');
    }

    if (this.busy.has(id) || this.sending.has(id)) {
      throw new Error('ACCOUNT_BUSY');
    }

    this.busy.add(id);

    try {
      await deleteAccount(id);
      this.disconnect(id);
      this.events.delete(id);
      this.lastSend.delete(id);
      this.statuses.delete(id);
    } finally {
      this.busy.delete(id);
    }
  }

  getEvents(id) {
    return this.events.get(id) || [];
  }

  async sendMessage(id, input) {
    if (this.busy.has(id)) {
      throw new Error('ACCOUNT_BUSY');
    }

    const now = Date.now();
    const previous = this.lastSend.get(id) || 0;

    if (
      this.sending.has(id) ||
      now - previous < 2000
    ) {
      throw new Error('SEND_RATE_LIMIT');
    }

    this.sending.add(id);

    try {
      const account = await getAccount(id);
      const api = this.clients.get(id);

      if (
        !account?.enabled ||
        !api ||
        this.status(id) !== 'online'
      ) {
        throw new Error('ACCOUNT_OFFLINE');
      }

      this.lastSend.set(id, Date.now());

      const type = input.thread_type === 'group'
        ? ThreadType.Group
        : ThreadType.User;

      const result = await api.sendMessage(
        { msg: input.message },
        input.thread_id,
        type
      );

      return {
        account_id: id,
        status: 'sent',
        result
      };

    } finally {
      this.sending.delete(id);
    }
  }

  shutdown() {
    for (const job of this.loginJobs.values()) {
      job.active = false;
      job.abort?.();
    }

    for (const id of this.clients.keys()) {
      this.disconnect(id);
    }
  }
}

export const manager = new ZaloManager();
