import 'dotenv/config';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { LocalStore } from './store.js';
import { WhatsAppService } from './whatsapp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const ENV_API_KEY = (process.env.API_KEY || '').trim();
const ADMIN_TOKEN = (process.env.ADMIN_TOKEN || '').trim();
const DEFAULT_COUNTRY_CODE = (process.env.DEFAULT_COUNTRY_CODE || '91').trim();
const DEFAULT_PAIR_PHONE = (process.env.DEFAULT_PAIR_PHONE || '919369416506').trim();
const AUTH_DIR = process.env.AUTH_DIR || path.resolve(__dirname, '..', 'auth_info');
const DATA_DIR = process.env.DATA_DIR || path.resolve(__dirname, '..', 'data');
const MIN_SEND_DELAY_MS = Number(process.env.MIN_SEND_DELAY_MS) || 1500;

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.resolve(__dirname, '..', 'public')));

const store = new LocalStore(DATA_DIR, {
  defaultCountryCode: DEFAULT_COUNTRY_CODE,
  minSendDelayMs: MIN_SEND_DELAY_MS,
  defaultPairPhone: DEFAULT_PAIR_PHONE,
});

await store.init();
const initialSettings = store.getSettings();

const wa = new WhatsAppService({
  authDir: AUTH_DIR,
  defaultCountryCode: initialSettings.defaultCountryCode,
  minSendDelayMs: initialSettings.minSendDelayMs,
});

function extractApiKey(req) {
  const headerKey = req.get('x-api-key');
  if (headerKey) return headerKey.trim();
  const authHeader = req.get('authorization') || '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  return '';
}

function isLoopbackAddress(addr = '') {
  return (
    addr === '127.0.0.1' ||
    addr === '::1' ||
    addr === '::ffff:127.0.0.1'
  );
}

function safeCompare(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// Protect dashboard management endpoints (requires ADMIN_TOKEN if set,
// and blocks proxied non-local traffic if ADMIN_TOKEN is not configured)
function requireLocalAdmin(req, res, next) {
  if (ADMIN_TOKEN) {
    const provided = req.get('x-admin-token') || extractApiKey(req);
    if (provided && safeCompare(provided, ADMIN_TOKEN)) return next();
    return res.status(401).json({
      success: false,
      authRequired: true,
      error: 'Admin Token आवश्यक है। कृपया डैशबोर्ड लॉगिन करें।',
    });
  }

  const hasProxyHeader = Boolean(
    req.get('cf-connecting-ip') || req.get('x-forwarded-for') || req.get('x-real-ip')
  );
  const remote = req.socket?.remoteAddress || req.ip || '';
  if (!hasProxyHeader && isLoopbackAddress(remote)) {
    return next();
  }

  return res.status(403).json({
    success: false,
    authRequired: true,
    error: 'Remote admin access requires ADMIN_TOKEN in .env.',
  });
}

// External API key guard (uses dashboard-created keys + optional ENV_API_KEY)
function requireApiKey(req, res, next) {
  const candidate = extractApiKey(req);
  const settings = store.getSettings();

  if (candidate) {
    if (ENV_API_KEY && safeCompare(candidate, ENV_API_KEY)) {
      req.apiKeyInfo = { id: 'env', name: 'ENV API_KEY' };
      return next();
    }
    const matched = store.verifyApiKey(candidate);
    if (matched) {
      req.apiKeyInfo = matched;
      return next();
    }
    if (settings.enforceApiKey || ENV_API_KEY) {
      return res.status(401).json({
        success: false,
        error: 'Invalid or revoked API key.',
      });
    }
  }

  if (settings.enforceApiKey || ENV_API_KEY) {
    return res.status(401).json({
      success: false,
      error: 'API key required. Pass header: x-api-key: <your_key>',
    });
  }

  return next();
}

// Public health check
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'whatsapp-local-api',
    uptimeSec: Math.round(process.uptime()),
  });
});

// ==========================================
//  Admin / Management Dashboard Endpoints
// ==========================================
const admin = express.Router();
admin.use(requireLocalAdmin);

admin.get('/overview', (req, res) => {
  const proto = req.get('x-forwarded-proto') || req.protocol || 'http';
  const host = req.get('x-forwarded-host') || req.get('host') || `${HOST}:${PORT}`;
  res.json({
    success: true,
    whatsapp: wa.getStatus(),
    settings: store.getSettings(),
    envApiKeySet: Boolean(ENV_API_KEY),
    adminTokenEnabled: Boolean(ADMIN_TOKEN),
    keys: store.listApiKeys(),
    logs: wa.getLogs(60),
    baseUrl: `${proto}://${host}`,
  });
});

admin.get('/qr', (_req, res) => {
  res.json({ success: true, ...wa.getQr() });
});

admin.post('/pair', async (req, res, next) => {
  try {
    const settings = store.getSettings();
    const { phoneNumber, countryCode } = req.body || {};
    const target = phoneNumber || settings.defaultPairPhone;
    const result = await wa.requestPairingCode(
      target,
      countryCode || settings.defaultCountryCode
    );
    res.json(result);
  } catch (err) {
    next(err);
  }
});

admin.post('/reconnect', async (_req, res, next) => {
  try {
    const status = await wa.reconnect();
    res.json({ success: true, ...status });
  } catch (err) {
    next(err);
  }
});

admin.post('/logout', async (_req, res, next) => {
  try {
    const result = await wa.logout();
    res.json(result);
  } catch (err) {
    next(err);
  }
});

admin.post('/check-number', async (req, res, next) => {
  try {
    const settings = store.getSettings();
    const { number, countryCode } = req.body || {};
    const result = await wa.checkNumber(number, countryCode || settings.defaultCountryCode);
    res.json({ success: true, ...result });
  } catch (err) {
    next(err);
  }
});

admin.post('/send-message', async (req, res, next) => {
  try {
    const settings = store.getSettings();
    const { number, message, countryCode, skipCheck } = req.body || {};
    const result = await wa.sendMessage(number, message, {
      countryCode: countryCode || settings.defaultCountryCode,
      skipCheck: Boolean(skipCheck),
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

admin.post('/send-bulk', async (req, res, next) => {
  try {
    const settings = store.getSettings();
    const { numbers, message, countryCode, delayMs } = req.body || {};
    const result = await wa.sendBulk(numbers, message, {
      countryCode: countryCode || settings.defaultCountryCode,
      delayMs: delayMs || settings.minSendDelayMs,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// API Keys CRUD
admin.get('/keys', (_req, res) => {
  res.json({
    success: true,
    keys: store.listApiKeys(),
    enforceApiKey: store.getSettings().enforceApiKey,
    envApiKeySet: Boolean(ENV_API_KEY),
  });
});

admin.post('/keys', async (req, res, next) => {
  try {
    const { name, note } = req.body || {};
    const created = await store.createApiKey(name, note);
    wa.addLog({
      action: 'API_KEY_CREATED',
      number: created.record.name,
      success: true,
      detail: `Created key ${created.record.preview}`,
    });
    res.status(201).json({
      success: true,
      key: created.key,
      record: created.record,
    });
  } catch (err) {
    next(err);
  }
});

admin.patch('/keys/:id', async (req, res, next) => {
  try {
    const updated = await store.toggleApiKey(req.params.id, req.body?.active);
    wa.addLog({
      action: updated.active ? 'API_KEY_ENABLED' : 'API_KEY_DISABLED',
      number: updated.name,
      success: true,
      detail: updated.preview,
    });
    res.json({ success: true, record: updated });
  } catch (err) {
    next(err);
  }
});

admin.delete('/keys/:id', async (req, res, next) => {
  try {
    const removed = await store.deleteApiKey(req.params.id);
    wa.addLog({
      action: 'API_KEY_DELETED',
      number: removed.name,
      success: true,
      detail: 'Deleted from API Keys',
    });
    res.json({ success: true, removed });
  } catch (err) {
    next(err);
  }
});

// Settings
admin.get('/settings', (_req, res) => {
  res.json({ success: true, settings: store.getSettings() });
});

admin.patch('/settings', async (req, res, next) => {
  try {
    const updated = await store.updateSettings(req.body || {});
    wa.updateConfig({
      defaultCountryCode: updated.defaultCountryCode,
      minSendDelayMs: updated.minSendDelayMs,
    });
    res.json({ success: true, settings: updated });
  } catch (err) {
    next(err);
  }
});

// Logs
admin.get('/logs', (req, res) => {
  res.json({ success: true, logs: wa.getLogs(req.query.limit || 100) });
});

admin.delete('/logs', (_req, res) => {
  res.json(wa.clearLogs());
});

app.use('/api/admin', admin);

// ==========================================
//  External REST API Endpoints
// ==========================================
app.use('/api', requireApiKey);

app.get('/api/status', (_req, res) => {
  res.json({ success: true, ...wa.getStatus() });
});

app.get('/api/qr', (_req, res) => {
  const data = wa.getQr();
  if (data.status === 'connected') {
    return res.json({
      success: true,
      status: data.status,
      message: 'Already connected to WhatsApp.',
      qr: null,
      qrDataUrl: null,
    });
  }
  res.json({ success: true, ...data });
});

app.post('/api/pair', async (req, res, next) => {
  try {
    const settings = store.getSettings();
    const { phoneNumber, number, countryCode } = req.body || {};
    const target = phoneNumber ?? number ?? settings.defaultPairPhone;
    const result = await wa.requestPairingCode(
      target,
      countryCode || settings.defaultCountryCode
    );
    res.json(result);
  } catch (err) {
    next(err);
  }
});

app.post('/api/reconnect', async (_req, res, next) => {
  try {
    const status = await wa.reconnect();
    res.json({ success: true, ...status });
  } catch (err) {
    next(err);
  }
});

app.post('/api/logout', async (_req, res, next) => {
  try {
    const result = await wa.logout();
    res.json(result);
  } catch (err) {
    next(err);
  }
});

app.get('/api/check-number', async (req, res, next) => {
  try {
    const settings = store.getSettings();
    const { number, countryCode } = req.query;
    const result = await wa.checkNumber(number, countryCode || settings.defaultCountryCode);
    res.json({ success: true, ...result });
  } catch (err) {
    next(err);
  }
});

app.post('/api/check-number', async (req, res, next) => {
  try {
    const settings = store.getSettings();
    const { number, countryCode } = req.body || {};
    const result = await wa.checkNumber(number, countryCode || settings.defaultCountryCode);
    res.json({ success: true, ...result });
  } catch (err) {
    next(err);
  }
});

app.post('/api/send-message', async (req, res, next) => {
  try {
    const settings = store.getSettings();
    const { number, message, countryCode, skipCheck } = req.body || {};
    const result = await wa.sendMessage(number, message, {
      countryCode: countryCode || settings.defaultCountryCode,
      skipCheck: Boolean(skipCheck),
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

app.post('/api/send-bulk', async (req, res, next) => {
  try {
    const settings = store.getSettings();
    const { numbers, message, countryCode, delayMs } = req.body || {};
    const result = await wa.sendBulk(numbers, message, {
      countryCode: countryCode || settings.defaultCountryCode,
      delayMs: delayMs || settings.minSendDelayMs,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

const AVAILABLE_ENDPOINTS = [
  'GET /api/health',
  'GET /api/status',
  'GET /api/qr',
  'POST /api/pair',
  'GET /api/check-number?number=9876543210',
  'POST /api/check-number',
  'POST /api/send-message',
  'POST /api/send-bulk',
  'POST /api/reconnect',
  'POST /api/logout',
  'GET /api/logs',
];

// Helpful index for GET /api or GET /api/
app.get(['/api', '/api/'], (_req, res) => {
  res.json({
    success: true,
    service: 'whatsapp-local-api',
    status: wa.getStatus().status,
    endpoints: AVAILABLE_ENDPOINTS,
  });
});

// Clear message if someone hits send-message with GET instead of POST
app.get('/api/send-message', (_req, res) => {
  res.status(405).json({
    success: false,
    error: 'Method not allowed. Use POST /api/send-message with JSON body { "number": "...", "message": "..." } and header x-api-key.',
  });
});

app.get('/api/send-bulk', (_req, res) => {
  res.status(405).json({
    success: false,
    error: 'Method not allowed. Use POST /api/send-bulk with JSON body { "numbers": [...], "message": "..." } and header x-api-key.',
  });
});

app.get('/api/logs', (req, res) => {
  res.json({ success: true, logs: wa.getLogs(req.query.limit || 50) });
});

app.use('/api', (req, res) => {
  const requested = `${req.method} ${req.originalUrl}`;
  const isDoubleApi = req.originalUrl.startsWith('/api/api/');
  const hint = isDoubleApi
    ? 'URL में /api दो बार लग गया है। सही path /api/send-message या /api/check-number है।'
    : 'कृपया HTTP Method और Endpoint URL चेक करें (जैसे POST /api/send-message या GET /api/check-number?number=9876543210)।';

  wa.addLog({
    action: 'API_404',
    number: requested,
    success: false,
    detail: hint,
  });
  console.log(`[API 404] ${requested}`);

  res.status(404).json({
    success: false,
    error: 'API endpoint not found.',
    requested,
    hint,
    endpoints: AVAILABLE_ENDPOINTS,
  });
});

app.use((err, _req, res, _next) => {
  const statusCode = Number(err.statusCode) || 500;
  res.status(statusCode).json({
    success: false,
    error: err.message || 'Internal server error.',
    ...(err.details ? { details: err.details } : {}),
  });
});

const server = app.listen(PORT, HOST, () => {
  const s = store.getSettings();
  console.log(`\n================================================`);
  console.log(`  Local WhatsApp Management Console & API`);
  console.log(`  Dashboard : http://${HOST}:${PORT}`);
  console.log(`  API Base  : http://${HOST}:${PORT}/api`);
  console.log(`  API Auth  : ${s.enforceApiKey || ENV_API_KEY ? 'ENFORCED' : 'open (toggle in API Keys tab)'}`);
  console.log(`  Pair Hint : +${s.defaultPairPhone}`);
  console.log(`================================================\n`);

  wa.start().catch((err) => {
    console.error('[WA] Initial start error:', err.message);
  });
});

async function shutdown(signal) {
  console.log(`\nReceived ${signal}. Shutting down gracefully...`);
  await wa.shutdown();
  server.close(() => process.exit(0));
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
