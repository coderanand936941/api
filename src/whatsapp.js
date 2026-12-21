import fs from 'node:fs/promises';
import path from 'node:path';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import { normalizePhoneNumber } from './phone.js';

const MAX_LOGS = 200;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class WhatsAppService {
  constructor({ authDir = './auth_info', defaultCountryCode = '91', minSendDelayMs = 1500 } = {}) {
    this.authDir = path.resolve(authDir);
    this.defaultCountryCode = defaultCountryCode;
    this.minSendDelayMs = Math.max(500, Number(minSendDelayMs) || 1500);

    this.logger = pino({ level: process.env.BAILEYS_LOG_LEVEL || 'silent' });
    this.sock = null;
    this.status = 'disconnected';
    this.qr = null;
    this.qrDataUrl = null;
    this.qrUpdatedAt = null;
    this.user = null;
    this.lastError = null;

    this.isStarting = false;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.isShuttingDown = false;

    // Outbound send serialization queue for safety/rate spacing
    this.sendQueue = Promise.resolve();
    this.lastSentAt = 0;

    // Bounded in-memory audit log
    this.logs = [];
  }

  addLog(entry) {
    this.logs.unshift({
      timestamp: new Date().toISOString(),
      ...entry,
    });
    if (this.logs.length > MAX_LOGS) {
      this.logs.length = MAX_LOGS;
    }
  }

  getLogs(limit = 50) {
    const n = Math.min(Math.max(Number(limit) || 50, 1), MAX_LOGS);
    return this.logs.slice(0, n);
  }

  clearLogs() {
    this.logs = [];
    return { success: true };
  }

  updateConfig({ defaultCountryCode, minSendDelayMs } = {}) {
    if (defaultCountryCode !== undefined) {
      const cc = String(defaultCountryCode).replace(/\D/g, '');
      if (cc.length >= 1 && cc.length <= 4) {
        this.defaultCountryCode = cc;
      }
    }
    if (minSendDelayMs !== undefined) {
      const ms = Number(minSendDelayMs);
      if (Number.isFinite(ms) && ms >= 500 && ms <= 60000) {
        this.minSendDelayMs = Math.round(ms);
      }
    }
  }

  getStatus() {
    return {
      status: this.status,
      connected: this.status === 'connected',
      hasQr: Boolean(this.qrDataUrl),
      qrUpdatedAt: this.qrUpdatedAt,
      user: this.user,
      lastError: this.lastError,
      defaultCountryCode: this.defaultCountryCode,
    };
  }

  getQr() {
    return {
      status: this.status,
      qr: this.qr,
      qrDataUrl: this.qrDataUrl,
      qrUpdatedAt: this.qrUpdatedAt,
    };
  }

  clearReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  async cleanupSocket() {
    const oldSock = this.sock;
    this.sock = null;
    if (!oldSock) return;
    try {
      oldSock.ev.removeAllListeners();
    } catch {
      // ignore
    }
    try {
      oldSock.end(undefined);
    } catch {
      // ignore
    }
  }

  async clearAuthDir() {
    try {
      await fs.rm(this.authDir, { recursive: true, force: true });
    } catch (err) {
      this.lastError = `Failed to clear session folder: ${err.message}`;
    }
  }

  async start() {
    if (this.isStarting || this.isShuttingDown) return;
    this.isStarting = true;
    this.clearReconnectTimer();

    try {
      await this.cleanupSocket();
      await fs.mkdir(this.authDir, { recursive: true });

      this.status = 'connecting';
      this.lastError = null;

      const { state, saveCreds } = await useMultiFileAuthState(this.authDir);

      let version;
      try {
        const latest = await fetchLatestBaileysVersion();
        version = latest.version;
      } catch {
        // Fallback to Baileys bundled default version if fetch fails
        version = undefined;
      }

      const sock = makeWASocket({
        ...(version ? { version } : {}),
        logger: this.logger,
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, this.logger),
        },
        browser: Browsers.windows('Local-WhatsApp-API'),
        markOnlineOnConnect: false,
        generateHighQualityLinkPreview: false,
        syncFullHistory: false,
      });

      this.sock = sock;

      sock.ev.on('creds.update', async () => {
        try {
          await saveCreds();
        } catch (err) {
          console.error('[WA] Failed to save creds:', err.message);
        }
      });

      sock.ev.on('connection.update', async (update) => {
        // Ignore stale events from replaced sockets
        if (this.sock !== sock) return;

        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          this.qr = qr;
          this.qrUpdatedAt = new Date().toISOString();
          this.status = 'qr_ready';
          this.user = null;
          try {
            this.qrDataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 2 });
          } catch (err) {
            this.lastError = `QR render error: ${err.message}`;
          }
          console.log('[WA] QR code ready! Open the web dashboard to scan it.');
        }

        if (connection === 'open') {
          this.status = 'connected';
          this.qr = null;
          this.qrDataUrl = null;
          this.qrUpdatedAt = null;
          this.lastError = null;
          this.reconnectAttempts = 0;

          const rawId = sock.user?.id || '';
          const phone = rawId.split(':')[0].split('@')[0] || '';
          this.user = {
            id: rawId,
            phone: phone ? `+${phone}` : null,
            name: sock.user?.name || sock.user?.verifiedName || null,
          };

          console.log(`[WA] Connected successfully as ${this.user.phone || this.user.id}`);
          this.addLog({
            action: 'CONNECTED',
            number: this.user.phone || this.user.id,
            success: true,
            detail: 'WhatsApp session active',
          });
        }

        if (connection === 'close') {
          const statusCode =
            lastDisconnect?.error?.output?.statusCode ??
            lastDisconnect?.error?.statusCode ??
            null;
          const reasonMsg = lastDisconnect?.error?.message || 'Connection closed';
          const isLoggedOut = statusCode === DisconnectReason.loggedOut;

          this.status = 'disconnected';
          this.qr = null;
          this.qrDataUrl = null;
          this.user = null;

          if (this.isShuttingDown) return;

          if (isLoggedOut) {
            this.lastError = 'Session logged out from WhatsApp. Clearing session — scan a new QR to reconnect.';
            console.log('[WA] Logged out. Clearing saved session...');
            this.addLog({ action: 'LOGOUT', success: false, detail: 'Logged out from phone' });
            await this.clearAuthDir();
            this.scheduleReconnect(1500);
          } else {
            this.lastError = `Disconnected (code: ${statusCode ?? 'unknown'}): ${reasonMsg}`;
            console.log(`[WA] ${this.lastError}. Reconnecting...`);
            const delay = Math.min(30000, 2000 * 2 ** Math.min(this.reconnectAttempts, 4));
            this.reconnectAttempts += 1;
            this.scheduleReconnect(delay);
          }
        }
      });
    } catch (err) {
      this.status = 'disconnected';
      this.lastError = err.message || 'Failed to initialize WhatsApp socket.';
      console.error('[WA] Start error:', this.lastError);
      this.scheduleReconnect(5000);
    } finally {
      this.isStarting = false;
    }
  }

  scheduleReconnect(delayMs = 3000) {
    if (this.isShuttingDown) return;
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.start().catch((err) => {
        console.error('[WA] Reconnect failed:', err.message);
      });
    }, delayMs);
  }

  async reconnect() {
    this.reconnectAttempts = 0;
    await this.start();
    return this.getStatus();
  }

  async logout() {
    this.clearReconnectTimer();
    try {
      if (this.sock) {
        await this.sock.logout();
      }
    } catch {
      // Even if logout call fails (e.g. offline), wipe local auth state
    }
    await this.cleanupSocket();
    await this.clearAuthDir();
    this.status = 'disconnected';
    this.user = null;
    this.qr = null;
    this.qrDataUrl = null;
    this.qrUpdatedAt = null;
    this.lastError = 'Logged out successfully. Starting fresh QR session...';
    this.addLog({ action: 'LOGOUT', success: true, detail: 'Manual logout requested via API' });
    this.scheduleReconnect(1000);
    return { success: true, message: 'Logged out and local session cleared.' };
  }

  async shutdown() {
    this.isShuttingDown = true;
    this.clearReconnectTimer();
    await this.cleanupSocket();
  }

  async requestPairingCode(rawPhoneNumber, countryCode = this.defaultCountryCode) {
    if (this.status === 'connected') {
      const err = new Error('WhatsApp is already connected. Logout first to pair another number.');
      err.statusCode = 409;
      throw err;
    }

    const normalized = normalizePhoneNumber(rawPhoneNumber, countryCode);
    if (!normalized.valid) {
      const err = new Error(normalized.error);
      err.statusCode = 400;
      throw err;
    }

    if (!this.sock) {
      await this.start();
    }

    // Wait briefly if socket is still establishing its initial handshake (up to ~6s)
    for (let i = 0; i < 12; i += 1) {
      if (this.sock && (this.status === 'qr_ready' || this.status === 'connecting')) {
        if (i >= 3 || this.status === 'qr_ready') break;
      }
      await sleep(500);
    }

    if (!this.sock) {
      const err = new Error('WhatsApp socket is not ready yet. Please try again in a few seconds.');
      err.statusCode = 503;
      throw err;
    }

    try {
      const code = await this.sock.requestPairingCode(normalized.digits);
      const formattedCode = code?.match(/.{1,4}/g)?.join('-') || code;
      this.addLog({
        action: 'PAIR_CODE',
        number: normalized.formatted,
        success: true,
        detail: 'Pairing code generated',
      });
      return {
        success: true,
        phoneNumber: normalized.formatted,
        pairingCode: formattedCode,
        instructions:
          'Open WhatsApp on phone -> Linked Devices -> Link a device -> Link with phone number instead -> enter this code.',
      };
    } catch (e) {
      const err = new Error(`Failed to generate pairing code: ${e.message}`);
      err.statusCode = 500;
      throw err;
    }
  }

  ensureConnected() {
    if (!this.sock || this.status !== 'connected') {
      const err = new Error(
        `WhatsApp is not connected (current status: ${this.status}). Link a WhatsApp account via QR code or pairing code first.`
      );
      err.statusCode = 503;
      throw err;
    }
  }

  async checkNumber(rawNumber, countryCode = this.defaultCountryCode) {
    this.ensureConnected();

    const normalized = normalizePhoneNumber(rawNumber, countryCode);
    if (!normalized.valid) {
      const err = new Error(normalized.error);
      err.statusCode = 400;
      throw err;
    }

    const results = await this.sock.onWhatsApp(normalized.candidateJid);
    const match = Array.isArray(results) ? results[0] : null;
    const exists = Boolean(match?.exists);

    const payload = {
      number: normalized.digits,
      formatted: normalized.formatted,
      exists,
      jid: exists ? match.jid : null,
    };

    this.addLog({
      action: 'CHECK',
      number: normalized.formatted,
      success: exists,
      detail: exists ? `Found on WhatsApp (${match.jid})` : 'Not registered on WhatsApp',
    });

    return payload;
  }

  enqueueSend(taskFn, delayMs = this.minSendDelayMs) {
    const run = async () => {
      const effectiveDelay = Math.max(this.minSendDelayMs, Number(delayMs) || 0);
      const elapsed = Date.now() - this.lastSentAt;
      if (this.lastSentAt > 0 && elapsed < effectiveDelay) {
        await sleep(effectiveDelay - elapsed);
      }
      try {
        return await taskFn();
      } finally {
        this.lastSentAt = Date.now();
      }
    };

    const next = this.sendQueue.then(run, run);
    this.sendQueue = next.catch(() => {});
    return next;
  }

  async sendMessage(rawNumber, message, { countryCode = this.defaultCountryCode, skipCheck = false } = {}) {
    this.ensureConnected();

    if (typeof message !== 'string' || !message.trim()) {
      const err = new Error('Message text is required and cannot be empty.');
      err.statusCode = 400;
      throw err;
    }

    const normalized = normalizePhoneNumber(rawNumber, countryCode);
    if (!normalized.valid) {
      const err = new Error(normalized.error);
      err.statusCode = 400;
      throw err;
    }

    return this.enqueueSend(async () => {
      this.ensureConnected();

      let targetJid = normalized.candidateJid;
      let verified = false;

      if (!skipCheck) {
        const results = await this.sock.onWhatsApp(normalized.candidateJid);
        const match = Array.isArray(results) ? results[0] : null;
        if (!match?.exists) {
          this.addLog({
            action: 'SEND',
            number: normalized.formatted,
            success: false,
            detail: 'Skipped: number not registered on WhatsApp',
          });
          const err = new Error(`Number ${normalized.formatted} is not registered on WhatsApp.`);
          err.statusCode = 404;
          err.details = {
            number: normalized.digits,
            formatted: normalized.formatted,
            exists: false,
          };
          throw err;
        }
        targetJid = match.jid;
        verified = true;
      }

      const sent = await this.sock.sendMessage(targetJid, { text: message.trim() });
      const sentAt = new Date().toISOString();
      const messageId = sent?.key?.id || null;

      this.addLog({
        action: 'SEND',
        number: normalized.formatted,
        success: true,
        detail: `Sent (id: ${messageId || 'n/a'})`,
      });

      return {
        success: true,
        exists: true,
        verified,
        number: normalized.digits,
        formatted: normalized.formatted,
        jid: targetJid,
        messageId,
        sentAt,
      };
    });
  }

  async sendBulk(numbers, message, { countryCode = this.defaultCountryCode, delayMs = 2500 } = {}) {
    this.ensureConnected();

    if (!Array.isArray(numbers) || numbers.length === 0) {
      const err = new Error('numbers must be a non-empty array of mobile numbers.');
      err.statusCode = 400;
      throw err;
    }
    if (numbers.length > 50) {
      const err = new Error('For safety, a maximum of 50 numbers are allowed per bulk request.');
      err.statusCode = 400;
      throw err;
    }
    if (typeof message !== 'string' || !message.trim()) {
      const err = new Error('Message text is required and cannot be empty.');
      err.statusCode = 400;
      throw err;
    }

    const safeDelay = Math.max(this.minSendDelayMs, Number(delayMs) || 2500);
    const results = [];

    for (let i = 0; i < numbers.length; i += 1) {
      const raw = numbers[i];
      try {
        const res = await this.sendMessage(raw, message, { countryCode });
        results.push({ input: raw, ...res });
      } catch (err) {
        results.push({
          input: raw,
          success: false,
          error: err.message,
          ...(err.details || {}),
        });
      }
      if (i < numbers.length - 1) {
        await sleep(safeDelay);
      }
    }

    const sentCount = results.filter((r) => r.success).length;
    return {
      success: true,
      total: numbers.length,
      sent: sentCount,
      failed: numbers.length - sentCount,
      delayMs: safeDelay,
      results,
    };
  }
}
