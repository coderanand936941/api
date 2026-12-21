import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

function hashKey(rawKey) {
  return crypto.createHash('sha256').update(String(rawKey)).digest('hex');
}

function makePreview(rawKey) {
  const s = String(rawKey);
  if (s.length <= 16) return `${s.slice(0, 6)}...`;
  return `${s.slice(0, 12)}...${s.slice(-4)}`;
}

async function readJson(filePath, fallback) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

async function writeJson(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  await fs.rename(tmp, filePath);
}

export class LocalStore {
  constructor(dataDir, defaults = {}) {
    this.dataDir = path.resolve(dataDir);
    this.keysPath = path.join(this.dataDir, 'api_keys.json');
    this.settingsPath = path.join(this.dataDir, 'settings.json');
    this.defaultSettings = {
      enforceApiKey: false,
      defaultCountryCode: defaults.defaultCountryCode || '91',
      minSendDelayMs: Number(defaults.minSendDelayMs) || 1500,
      defaultPairPhone: defaults.defaultPairPhone || '919369416506',
    };

    this.keys = [];
    this.settings = { ...this.defaultSettings };
    this.saveQueue = Promise.resolve();
  }

  async init() {
    await fs.mkdir(this.dataDir, { recursive: true });

    const savedSettings = await readJson(this.settingsPath, null);
    if (savedSettings && typeof savedSettings === 'object') {
      this.settings = { ...this.defaultSettings, ...savedSettings };
    } else {
      this.settings = { ...this.defaultSettings };
      await writeJson(this.settingsPath, this.settings);
    }

    const savedKeys = await readJson(this.keysPath, []);
    this.keys = Array.isArray(savedKeys) ? savedKeys : [];
  }

  persistKeys() {
    const snapshot = this.keys.map((k) => ({ ...k }));
    this.saveQueue = this.saveQueue
      .then(() => writeJson(this.keysPath, snapshot))
      .catch(() => {});
    return this.saveQueue;
  }

  persistSettings() {
    const snapshot = { ...this.settings };
    this.saveQueue = this.saveQueue
      .then(() => writeJson(this.settingsPath, snapshot))
      .catch(() => {});
    return this.saveQueue;
  }

  getSettings() {
    return { ...this.settings };
  }

  async updateSettings(patch = {}) {
    if (typeof patch.enforceApiKey === 'boolean') {
      this.settings.enforceApiKey = patch.enforceApiKey;
    }
    if (patch.defaultCountryCode !== undefined) {
      const cc = String(patch.defaultCountryCode).replace(/\D/g, '');
      if (cc.length >= 1 && cc.length <= 4) {
        this.settings.defaultCountryCode = cc;
      }
    }
    if (patch.minSendDelayMs !== undefined) {
      const ms = Number(patch.minSendDelayMs);
      if (Number.isFinite(ms) && ms >= 500 && ms <= 60000) {
        this.settings.minSendDelayMs = Math.round(ms);
      }
    }
    if (patch.defaultPairPhone !== undefined) {
      this.settings.defaultPairPhone = String(patch.defaultPairPhone).replace(/\D/g, '').slice(0, 15);
    }
    await this.persistSettings();
    return this.getSettings();
  }

  listApiKeys() {
    return this.keys
      .slice()
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .map(({ keyHash, ...safe }) => safe);
  }

  async createApiKey(name, note = '') {
    const cleanName = String(name || '').trim();
    if (!cleanName) {
      const err = new Error('API key name is required.');
      err.statusCode = 400;
      throw err;
    }

    const rawKey = `wa_live_${crypto.randomBytes(24).toString('hex')}`;
    const record = {
      id: crypto.randomUUID(),
      name: cleanName.slice(0, 80),
      note: String(note || '').trim().slice(0, 200),
      preview: makePreview(rawKey),
      keyHash: hashKey(rawKey),
      active: true,
      requestCount: 0,
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
    };

    this.keys.push(record);
    await this.persistKeys();

    const { keyHash, ...safe } = record;
    return {
      key: rawKey, // Shown once on creation
      record: safe,
    };
  }

  async toggleApiKey(id, active) {
    const item = this.keys.find((k) => k.id === id);
    if (!item) {
      const err = new Error('API key not found.');
      err.statusCode = 404;
      throw err;
    }
    item.active = typeof active === 'boolean' ? active : !item.active;
    await this.persistKeys();
    const { keyHash, ...safe } = item;
    return safe;
  }

  async deleteApiKey(id) {
    const idx = this.keys.findIndex((k) => k.id === id);
    if (idx === -1) {
      const err = new Error('API key not found.');
      err.statusCode = 404;
      throw err;
    }
    const [removed] = this.keys.splice(idx, 1);
    await this.persistKeys();
    return { id: removed.id, name: removed.name };
  }

  verifyApiKey(candidate) {
    if (!candidate) return null;
    const candidateHash = Buffer.from(hashKey(candidate), 'hex');

    for (const item of this.keys) {
      if (!item.active || !item.keyHash) continue;
      const storedHash = Buffer.from(item.keyHash, 'hex');
      if (
        storedHash.length === candidateHash.length &&
        crypto.timingSafeEqual(storedHash, candidateHash)
      ) {
        item.requestCount = (item.requestCount || 0) + 1;
        item.lastUsedAt = new Date().toISOString();
        // Fire-and-forget async persist
        this.persistKeys();
        return { id: item.id, name: item.name };
      }
    }
    return null;
  }

  hasActiveKeys() {
    return this.keys.some((k) => k.active);
  }
}
