// Shared WorkBuddy desktop integration core for the Kimi Code plugin.
// Handles credential discovery/decryption, account snapshots, credits,
// model catalog lookup, relay lifecycle, and Kimi Code config updates.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const APP_VERSION = '5.13.2';
export const UPSTREAM_BASE = 'https://www.workbuddy.cn';
export const DEFAULT_PORT = 37863;
export const RELAY_NAME = 'workbuddy-kimi-relay';
const PLUGIN_VERSION = '1.0.0';

export const KNOWN_MODELS = {
  'auto': { name: 'Auto', context: 168000, output: 32000, defaultEffort: 'high' },
  'kimi-k3.1-pro': { name: 'Kimi-K3.1-Pro', context: 1000000, output: 32000, defaultEffort: 'high', supportedEfforts: ['low', 'high', 'max'] },
  'kimi-k2.5': { name: 'Kimi-K2.5', context: 256000, output: 32000, defaultEffort: 'medium' },
  'minimax-m4': { name: 'MiniMax-M4', context: 1000000, output: 128000, defaultEffort: 'high', supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  'deepseek-v4-flash': { name: 'Deepseek-V4-Flash', context: 1000000, output: 50000, defaultEffort: 'high' },
  'glm-5.1': { name: 'GLM-5.1', context: 200000, output: 48000, defaultEffort: 'medium' },
  'glm-5.0-turbo': { name: 'GLM-5.0-Turbo', context: 200000, output: 48000, defaultEffort: 'medium' },
  'glm-5v-turbo': { name: 'GLM-5v-Turbo', context: 200000, output: 38000, defaultEffort: 'medium' },
};
export const RECOMMENDED_MODEL_IDS = [
  'kimi-k3.1-pro',
  'kimi-k3.2-flash',
  'deepseek-v4.1-flash',
  'glm-5.3',
  'minimax-m4',
  'qwen4-max',
];

// ---------------------------------------------------------------------------
// Paths & small helpers
// ---------------------------------------------------------------------------

export function getKimiHome() {
  const env = process.env.KIMI_CODE_HOME?.trim();
  return env ? path.resolve(env) : path.join(os.homedir(), '.kimi-code');
}

export function getDataDir() {
  const dir = path.join(getKimiHome(), 'workbuddy');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const configPath = () => path.join(getDataDir(), 'config.json');
const accountsPath = () => path.join(getDataDir(), 'accounts.json');
const modelsCachePath = () => path.join(getDataDir(), 'models_cache.json');
const stateLogPath = () => path.join(getDataDir(), 'relay.log');

export function logLine(...args) {
  const line = `[${new Date().toISOString()}] ${args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`;
  try {
    const p = stateLogPath();
    if (fs.existsSync(p) && fs.statSync(p).size > 2 * 1024 * 1024) fs.renameSync(p, `${p}.old`);
    fs.appendFileSync(p, line + '\n');
  } catch {}
}

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value, mode = 0o600) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode });
  fs.renameSync(tmp, file);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Plugin config (relay port/key, selected account)
// ---------------------------------------------------------------------------

export function readConfig() {
  let cfg = readJson(configPath(), null);
  let changed = false;
  if (!cfg || typeof cfg !== 'object') {
    cfg = {};
    changed = true;
  }
  if (!cfg.port) { cfg.port = Number(process.env.WORKBUDDY_RELAY_PORT) || DEFAULT_PORT; changed = true; }
  if (!cfg.api_key) { cfg.api_key = `wb-local-${crypto.randomBytes(24).toString('hex')}`; changed = true; }
  if (!cfg.upstream_base) { cfg.upstream_base = UPSTREAM_BASE; changed = true; }
  if (typeof cfg.selected_account_id !== 'string') { cfg.selected_account_id = ''; changed = true; }
  if (changed) {
    try { writeJsonAtomic(configPath(), cfg); } catch {}
  }
  return cfg;
}

export function updateConfig(patch) {
  const cfg = readConfig();
  Object.assign(cfg, patch);
  writeJsonAtomic(configPath(), cfg);
  return cfg;
}

// ---------------------------------------------------------------------------
// WorkBuddy at-rest credential decryption
// ---------------------------------------------------------------------------

const FRAMING_CODE = { file: 1, field: 2, record: 3, stream: 4 };
const STANDARD_FORMAT_ID = { file: 'WBEF1', field: 'WBEV1', record: 'WBER1', stream: 'WBES1' };

function encodeUint32(value) {
  const b = Buffer.allocUnsafe(4);
  b.writeUInt32BE(value);
  return b;
}
function encodeLengthPrefixed(value) {
  const bytes = Buffer.from(value, 'utf8');
  return Buffer.concat([encodeUint32(bytes.length), bytes]);
}
function fieldAad(keyId, suite, scheme) {
  return Buffer.concat([
    Buffer.from('WB-AAD\0', 'ascii'),
    Buffer.from([1]),
    encodeLengthPrefixed(STANDARD_FORMAT_ID.field),
    encodeLengthPrefixed(scheme),
    encodeUint32(suite),
    encodeLengthPrefixed(keyId),
    Buffer.from([FRAMING_CODE.field]),
    Buffer.from([0]),
    Buffer.from([0]),
  ]);
}

function isEncryptedField(value) {
  return value && typeof value === 'object' && value.$wbEncrypted === 1 && typeof value.envelope === 'string';
}

function openEncryptedField(field, key) {
  let envelope;
  try {
    envelope = JSON.parse(Buffer.from(field.envelope, 'base64').toString('utf8'));
  } catch {
    throw new Error('加密凭据信封损坏');
  }
  if (!envelope || typeof envelope !== 'object') throw new Error('加密凭据信封损坏');
  const { suite, keyId, nonce, authTag, ciphertext } = envelope;
  if (typeof suite !== 'number' || typeof keyId !== 'string' || typeof nonce !== 'string'
    || typeof authTag !== 'string' || typeof ciphertext !== 'string') {
    throw new Error('加密凭据信封字段不完整');
  }
  const expectedKeyId = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
  if (keyId !== expectedKeyId) throw new Error('keyId mismatch');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(nonce, 'base64'), { authTagLength: 16 });
  decipher.setAAD(fieldAad(keyId, suite, 'sym-v1'));
  decipher.setAuthTag(Buffer.from(authTag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64')), decipher.final()]).toString('utf8');
}

function findWorkBuddyApp() {
  const fromEnv = process.env.WORKBUDDY_APP_EXECUTABLE?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const candidates = [];
  if (process.platform === 'win32') {
    const roots = [process.env.ProgramFiles || 'C:\\Program Files', process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'];
    for (const root of roots) {
      const versionsDir = path.join(root, 'WorkBuddy', 'versions');
      try {
        if (fs.existsSync(versionsDir)) {
          const versions = fs.readdirSync(versionsDir)
            .map(v => ({ v, p: path.join(versionsDir, v, 'WorkBuddy-app.exe') }))
            .filter(x => fs.existsSync(x.p))
            .sort((a, b) => b.v.localeCompare(a.v, undefined, { numeric: true }));
          if (versions.length) candidates.push(versions[0].p);
        }
      } catch {}
      for (const exe of ['WorkBuddy-app.exe', 'WorkBuddy.exe']) {
        const p = path.join(root, 'WorkBuddy', exe);
        if (fs.existsSync(p)) candidates.push(p);
      }
    }
  } else if (process.platform === 'darwin') {
    const home = os.homedir();
    for (const base of ['/Applications', path.join(home, 'Applications')]) {
      for (const app of ['WorkBuddy.app', 'WorkBuddy AI.app']) {
        for (const exe of ['WorkBuddy', 'Electron']) {
          const p = path.join(base, app, 'Contents', 'MacOS', exe);
          if (fs.existsSync(p)) candidates.push(p);
        }
      }
    }
  } else {
    for (const p of ['/opt/WorkBuddy/workbuddy', '/usr/bin/workbuddy', '/usr/local/bin/workbuddy']) {
      if (fs.existsSync(p)) candidates.push(p);
    }
  }
  return candidates[0];
}

let cachedKey = null;

function fetchAtRestKey(force = false) {
  if (cachedKey && !force) return cachedKey;
  const exe = findWorkBuddyApp();
  if (!exe) throw new Error('未找到 WorkBuddy 桌面端。请先安装并登录 WorkBuddy，或设置环境变量 WORKBUDDY_APP_EXECUTABLE');
  const source = "try{process.stdout.write(process._linkedBinding('electron_browser_workbuddy_storage').loggerGet())}"
    + "catch(e){process.exitCode=3;process.stderr.write(String(e&&e.message||e))}";
  let out;
  try {
    out = execFileSync(exe, ['-e', source], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      timeout: 15000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      encoding: 'utf8',
    }).trim();
  } catch (err) {
    throw new Error(`无法从 WorkBuddy 桌面端读取凭据密钥：${err.message}`);
  }
  if (!out) throw new Error('WorkBuddy 未返回凭据密钥');
  let payload;
  try { payload = JSON.parse(out); } catch { throw new Error('WorkBuddy 凭据密钥格式无效'); }
  if (typeof payload.atRestSecretKey !== 'string' || !payload.atRestSecretKey) throw new Error('WorkBuddy 凭据密钥格式无效');
  cachedKey = crypto.createHash('sha256').update(payload.atRestSecretKey, 'utf8').digest();
  return cachedKey;
}

export function getAuthFilePath() {
  const fromEnv = process.env.WORKBUDDY_AUTH_FILE?.trim();
  if (fromEnv) return fromEnv;
  const home = os.homedir();
  const primary = path.join(home, '.workbuddy', 'auth', 'workbuddy-desktop.info');
  if (fs.existsSync(primary)) return primary;
  if (process.platform === 'win32') return path.join(home, 'AppData', 'Roaming', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info');
  return path.join(home, '.config', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info');
}

function expiryToMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return value > 1e12 ? value : value * 1000;
}

function maskPhone(phone) {
  const s = String(phone || '').replace(/\s+/g, '');
  if (!s) return '';
  if (/^\+?\d{7,}$/.test(s)) {
    if (s.length <= 7) return s;
    return `${s.slice(0, 3)}****${s.slice(-4)}`;
  }
  return s.length > 4 ? `${s.slice(0, 1)}***${s.slice(-2)}` : s;
}

let desktopCache = null;

export function readDesktopAuth() {
  const file = getAuthFilePath();
  if (!fs.existsSync(file)) throw new Error('未找到 WorkBuddy 登录文件，请先打开并登录 WorkBuddy 桌面端');
  const stat = fs.statSync(file);
  if (desktopCache && desktopCache.file === file && desktopCache.mtimeMs === stat.mtimeMs) return desktopCache.value;

  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  const auth = doc.auth || {};

  let keyLoaded = false;
  const getKey = () => { if (!keyLoaded) { fetchAtRestKey(); keyLoaded = true; } return cachedKey; };
  const decode = (field, tolerate = false) => {
    if (!isEncryptedField(field)) return field;
    try {
      return openEncryptedField(field, getKey());
    } catch (err) {
      if (String(err.message).includes('keyId mismatch')) {
        fetchAtRestKey(true);
        keyLoaded = true;
        try { return openEncryptedField(field, cachedKey); } catch (e) { if (tolerate) return undefined; throw e; }
      }
      if (tolerate) return undefined;
      throw err;
    }
  };

  let accessToken = '';
  let refreshToken = '';
  try {
    accessToken = decode(auth.accessToken) || '';
    refreshToken = decode(auth.refreshToken) || '';
  } catch (err) {
    throw new Error(`无法解密 WorkBuddy 登录状态：${err.message}`);
  }

  const activeAccountDoc = doc.account || doc.accounts?.find(a => a.lastLogin) || {};
  const activeUid = activeAccountDoc.uid || '';
  const activeCred = accessToken ? {
    uid: activeUid,
    accessToken,
    refreshToken: typeof refreshToken === 'string' ? refreshToken : '',
    expiresAtMs: expiryToMs(auth.expiresAt),
    refreshExpiresAtMs: expiryToMs(auth.refreshExpiresAt),
    domain: auth.domain || 'www.workbuddy.cn',
    enterpriseId: activeAccountDoc.enterpriseId || '',
  } : null;

  const metas = new Map();
  const pushMeta = (raw) => {
    if (!raw || typeof raw !== 'object' || !raw.uid) return;
    const uid = String(raw.uid);
    const existing = metas.get(uid) || { uid };
    const nickname = decode(raw.nickname, true);
    const phone = decode(raw.phoneNumber, true);
    if (typeof nickname === 'string' && nickname) existing.nickname = nickname;
    if (typeof phone === 'string' && phone) { existing.phone = phone; existing.phoneMasked = maskPhone(phone); }
    if (raw.uin && !existing.uin) existing.uin = String(raw.uin);
    if (raw.type && !existing.type) existing.type = String(raw.type);
    if (raw.loginMethod && !existing.loginMethod) existing.loginMethod = String(raw.loginMethod);
    if (raw.accountType && !existing.accountType) existing.accountType = String(raw.accountType);
    if (raw.enterpriseId && !existing.enterpriseId) existing.enterpriseId = String(raw.enterpriseId);
    if (typeof raw.lastLogin === 'boolean') existing.lastLogin = raw.lastLogin;
    metas.set(uid, existing);
  };
  for (const list of [doc.accounts, doc.allAccounts]) {
    if (Array.isArray(list)) for (const raw of list) pushMeta(raw);
  }
  pushMeta(activeAccountDoc);
  if (activeUid) {
    const existing = metas.get(activeUid) || { uid: activeUid };
    if (activeAccountDoc && typeof activeAccountDoc === 'object') {
      if (activeAccountDoc.nickname && !existing.nickname) existing.nickname = decode(activeAccountDoc.nickname, true);
      if (activeAccountDoc.phoneNumber && !existing.phoneMasked) {
        const ph = decode(activeAccountDoc.phoneNumber, true);
        if (typeof ph === 'string' && ph) { existing.phone = ph; existing.phoneMasked = maskPhone(ph); }
      }
      if (activeAccountDoc.uin && !existing.uin) existing.uin = String(activeAccountDoc.uin);
      if (activeAccountDoc.type && !existing.type) existing.type = String(activeAccountDoc.type);
      if (activeAccountDoc.loginMethod && !existing.loginMethod) existing.loginMethod = String(activeAccountDoc.loginMethod);
    }
    metas.set(activeUid, existing);
  }

  const value = {
    path: file,
    mtimeMs: stat.mtimeMs,
    activeUid,
    activeCred,
    accounts: [...metas.values()],
    logoutMarkerPresent: false,
  };
  desktopCache = { file, mtimeMs: stat.mtimeMs, value };
  return value;
}

// ---------------------------------------------------------------------------
// Accounts store (per-account credential snapshots)
// ---------------------------------------------------------------------------

function loadAccountsStore() {
  const data = readJson(accountsPath(), null);
  if (data && typeof data === 'object' && data.accounts && typeof data.accounts === 'object') return data;
  return { version: 1, accounts: {} };
}

function saveAccountsStore(store) {
  writeJsonAtomic(accountsPath(), store);
}

function accountLabel(entry) {
  if (!entry) return '';
  return entry.nickname || entry.phoneMasked || (entry.uid ? `账号 ${String(entry.uid).slice(0, 8)}` : 'WorkBuddy 账号');
}

export function syncAccounts() {
  let desktop = null;
  let desktopError = null;
  try { desktop = readDesktopAuth(); } catch (err) { desktopError = String(err.message || err); }

  const store = loadAccountsStore();
  let dirty = false;

  if (desktop) {
    for (const meta of desktop.accounts) {
      if (!meta.uid) continue;
      const entry = store.accounts[meta.uid] || { uid: meta.uid };
      for (const k of ['nickname', 'phone', 'phoneMasked', 'uin', 'type', 'loginMethod', 'accountType', 'enterpriseId', 'lastLogin']) {
        if (meta[k] !== undefined && meta[k] !== '' && entry[k] !== meta[k]) { entry[k] = meta[k]; dirty = true; }
      }
      if (!store.accounts[meta.uid]) { store.accounts[meta.uid] = entry; dirty = true; }
    }
    if (desktop.activeCred && desktop.activeUid) {
      const cred = desktop.activeCred;
      const entry = store.accounts[cred.uid] || { uid: cred.uid };
      const take = !entry.accessToken
        || cred.expiresAtMs > (entry.expiresAtMs || 0)
        || (cred.accessToken !== entry.accessToken && cred.expiresAtMs >= (entry.expiresAtMs || 0));
      if (take) {
        entry.accessToken = cred.accessToken;
        entry.refreshToken = cred.refreshToken;
        entry.expiresAtMs = cred.expiresAtMs;
        entry.refreshExpiresAtMs = cred.refreshExpiresAtMs;
        entry.domain = cred.domain || entry.domain || 'www.workbuddy.cn';
        if (cred.enterpriseId) entry.enterpriseId = cred.enterpriseId;
        entry.source = 'desktop';
        entry.updatedAt = Date.now();
        store.accounts[cred.uid] = entry;
        dirty = true;
      }
    }
    if (dirty) saveAccountsStore(store);
  }

  const cfg = readConfig();
  const selected = cfg.selected_account_id;
  const selectedUsable = selected && store.accounts[selected]?.accessToken;
  if (!selectedUsable) {
    let fallback = '';
    if (desktop?.activeUid && store.accounts[desktop.activeUid]?.accessToken) fallback = desktop.activeUid;
    if (!fallback) fallback = Object.values(store.accounts).find(a => a.accessToken)?.uid || '';
    if (fallback && fallback !== cfg.selected_account_id) updateConfig({ selected_account_id: fallback });
  }

  return { desktop, desktopError, store };
}

export function listAccounts() {
  const { desktop, store, desktopError } = syncAccounts();
  const cfg = readConfig();
  const selectedId = cfg.selected_account_id || '';
  return {
    desktopActiveUid: desktop?.activeUid || '',
    desktopError: desktopError || null,
    authFile: getAuthFilePath(),
    accounts: Object.values(store.accounts).map(entry => ({
      uid: entry.uid,
      label: accountLabel(entry),
      nickname: entry.nickname || '',
      phoneMasked: entry.phoneMasked || '',
      type: entry.type || '',
      hasCredential: !!entry.accessToken,
      selected: entry.uid === selectedId,
      activeInDesktop: entry.uid === (desktop?.activeUid || ''),
      expiresAt: entry.expiresAtMs ? new Date(entry.expiresAtMs).toISOString() : null,
      refreshExpiresAt: entry.refreshExpiresAtMs ? new Date(entry.refreshExpiresAtMs).toISOString() : null,
    })).sort((a, b) => Number(b.selected) - Number(a.selected) || Number(b.activeInDesktop) - Number(a.activeInDesktop) || a.label.localeCompare(b.label)),
  };
}

function resolveAccountId(input) {
  const { desktop, store } = syncAccounts();
  const all = Object.values(store.accounts);
  if (input !== undefined && input !== null && String(input).trim() !== '') {
    const s = String(input).trim();
    if (/^\d+$/.test(s)) {
      const idx = Number(s) - 1;
      const list = listAccounts().accounts;
      if (idx >= 0 && idx < list.length) return list[idx].uid;
    }
    if (store.accounts[s]) return s;
    const prefixMatches = all.filter(a => a.uid && a.uid.startsWith(s));
    if (prefixMatches.length === 1) return prefixMatches[0].uid;
    const labelMatches = all.filter(a => {
      const label = accountLabel(a).toLowerCase();
      return label === s.toLowerCase() || label.includes(s.toLowerCase()) || (a.phone && String(a.phone).includes(s));
    });
    if (labelMatches.length === 1) return labelMatches[0].uid;
    const listing = all.map(a => `${accountLabel(a)} (${a.uid})`).join('、');
    throw new Error(`未找到账号“${s}”。可用账号：${listing || '无'}`);
  }
  const cfg = readConfig();
  if (cfg.selected_account_id && store.accounts[cfg.selected_account_id]) return cfg.selected_account_id;
  if (desktop?.activeUid && store.accounts[desktop.activeUid]) return desktop.activeUid;
  const first = all.find(a => a.accessToken);
  if (first) return first.uid;
  throw new Error('未检测到可用的 WorkBuddy 账号，请先登录 WorkBuddy 桌面端');
}

export function selectAccount(input) {
  const uid = resolveAccountId(input);
  updateConfig({ selected_account_id: uid });
  const entry = loadAccountsStore().accounts[uid];
  return {
    uid,
    label: accountLabel(entry),
    hasCredential: !!entry?.accessToken,
    expiresAt: entry?.expiresAtMs ? new Date(entry.expiresAtMs).toISOString() : null,
  };
}

export function getCredential(accountId) {
  const { desktop, store } = syncAccounts();
  const uid = resolveAccountId(accountId);
  let entry = loadAccountsStore().accounts[uid] || store.accounts[uid];
  if (desktop?.activeCred && desktop.activeUid === uid) {
    // syncAccounts already merged the newest desktop credential into the store.
    entry = loadAccountsStore().accounts[uid] || entry;
  }
  if (!entry || !entry.accessToken) {
    const label = accountLabel(entry);
    throw new Error(`账号 ${label} 没有可用的登录凭据，请先在 WorkBuddy 桌面端切换到该账号完成登录`);
  }
  return {
    ...entry,
    uid,
    label: accountLabel(entry),
    domain: entry.domain || 'www.workbuddy.cn',
    enterpriseId: entry.enterpriseId || '',
  };
}

// ---------------------------------------------------------------------------
// Upstream auth headers & requests
// ---------------------------------------------------------------------------

function stableId(uid, purpose) {
  return crypto.createHash('sha256').update(`workbuddy-kimi-plugin:${purpose}:${uid}`).digest('hex').slice(0, 36);
}

export function sha256Uuid(input) {
  const h = crypto.createHash('sha256').update(input).digest('hex');
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(part => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
      return '';
    }).join('\n');
  }
  return '';
}

export function buildUpstreamHeaders(cred, kind, convId) {
  const origin = `https://${cred.domain || 'www.workbuddy.cn'}`;
  const headers = {
    'Content-Type': 'application/json',
    'Accept': kind === 'chat' ? 'application/json, text/event-stream' : 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
    'Origin': origin,
    'Referer': `${origin}/`,
    'User-Agent': `WorkBuddy/${APP_VERSION} WorkBuddy/${APP_VERSION} CLI/2.185.0`,
    'X-CodeBuddy-Request': '1',
    'Accept-Language': 'zh-CN',
    'X-User-Id': cred.uid || '',
    'X-Domain': cred.domain || 'www.workbuddy.cn',
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Version': APP_VERSION,
    'X-Private-Data': 'true',
    'X-Product': 'WorkBuddy',
  };
  if (cred.uid) {
    headers['X-Machine-ID'] = stableId(cred.uid, 'machine');
    headers['X-Session-ID'] = stableId(cred.uid, 'session');
  }
  if (cred.enterpriseId) {
    headers['X-Enterprise-Id'] = cred.enterpriseId;
    headers['X-Tenant-Id'] = cred.enterpriseId;
  } else {
    headers['X-No-Enterprise-Id'] = '1';
  }
  if (kind === 'refresh') {
    headers['X-Refresh-Token'] = cred.refreshToken || '';
    headers['X-Auth-Refresh-Source'] = 'plugin';
    return headers;
  }
  headers['Authorization'] = `Bearer ${cred.accessToken}`;
  if (kind === 'chat') {
    const traceId = crypto.randomBytes(16).toString('hex');
    const spanId = crypto.randomBytes(8).toString('hex');
    const reqId = crypto.randomUUID();
    const msgId = crypto.randomUUID();
    headers['X-Agent-Intent'] = 'craft';
    headers['X-Agent-Purpose'] = 'conversation';
    headers['X-Conversation-ID'] = convId || crypto.randomUUID();
    headers['X-Conversation-Request-ID'] = reqId;
    headers['X-Conversation-Message-ID'] = msgId;
    headers['X-Request-ID'] = msgId;
    headers['X-Root-Request-ID'] = reqId;
    headers['X-Trace-ID'] = reqId;
    headers['traceparent'] = `00-${traceId}-${spanId}-01`;
    headers['b3'] = `${traceId}-${spanId}-1-${spanId}`;
    headers['X-B3-TraceId'] = traceId;
    headers['X-B3-SpanId'] = spanId;
    headers['X-B3-Sampled'] = '1';
  }
  return headers;
}

const refreshLocks = new Map();

export async function refreshCredential(uid) {
  if (refreshLocks.has(uid)) return refreshLocks.get(uid);
  const task = (async () => {
    const store = loadAccountsStore();
    const entry = store.accounts[uid];
    if (!entry || !entry.refreshToken) throw new Error('没有 refreshToken，请在 WorkBuddy 桌面端重新登录该账号');
    const base = readConfig().upstream_base || UPSTREAM_BASE;
    const headers = buildUpstreamHeaders(entry, 'refresh');
    const res = await fetch(`${base}/v2/plugin/auth/token/refresh`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(30000),
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { throw new Error(`刷新凭据失败: HTTP ${res.status}`); }
    const data = json.data || json;
    if (!res.ok || (json.code !== undefined && json.code !== 0) || !data?.accessToken) {
      throw new Error(`刷新凭据失败: ${json.msg || `HTTP ${res.status}`}`);
    }
    const updated = loadAccountsStore();
    const target = updated.accounts[uid] || { uid };
    target.accessToken = data.accessToken;
    if (data.refreshToken) target.refreshToken = data.refreshToken;
    target.expiresAtMs = data.expiresIn > 0 ? Date.now() + data.expiresIn * 1000 : Date.now() + 3600_000;
    if (data.refreshExpiresIn > 0) target.refreshExpiresAtMs = Date.now() + data.refreshExpiresIn * 1000;
    if (data.domain) target.domain = data.domain;
    target.updatedAt = Date.now();
    target.source = 'refresh';
    updated.accounts[uid] = target;
    saveAccountsStore(updated);
    logLine(`refreshed WorkBuddy credential for ${uid}`);
    return target;
  })().finally(() => refreshLocks.delete(uid));
  refreshLocks.set(uid, task);
  return task;
}

function isAuthFailure(status, text) {
  return status === 401 || status === 403 || /12153|session dead|登录态|unauthorized/i.test(text || '');
}

export async function workbuddyRequest(accountId, pathname, options = {}) {
  const { method = 'GET', body, kind = 'api', convId, base, signal } = options;
  const baseUrl = base || readConfig().upstream_base || UPSTREAM_BASE;
  let cred = typeof accountId === 'object' && accountId?.accessToken ? accountId : getCredential(accountId);
  const doFetch = (c) => fetch(`${baseUrl}${pathname}`, {
    method,
    headers: buildUpstreamHeaders(c, kind, convId),
    body,
    signal,
  });
  let res = await doFetch(cred);
  if (res.status === 401 || res.status === 403) {
    const text = await res.text();
    if (!isAuthFailure(res.status, text) || !cred.refreshToken) {
      return new Response(text, { status: res.status, headers: { 'content-type': res.headers.get('content-type') || 'application/json' } });
    }
    try {
      cred = await refreshCredential(cred.uid);
      res = await doFetch(cred);
    } catch (err) {
      logLine('refresh after auth failure failed:', String(err));
      return new Response(text, { status: res.status, headers: { 'content-type': res.headers.get('content-type') || 'application/json' } });
    }
  }
  return res;
}

function unwrapEnvelope(json) {
  if (json && typeof json === 'object' && typeof json.code === 'number' && json.code !== 0) {
    throw new Error(json.msg || `WorkBuddy API error code=${json.code}`);
  }
  return json?.data !== undefined ? json.data : json;
}

// ---------------------------------------------------------------------------
// Credits
// ---------------------------------------------------------------------------

function pad2(n) { return String(n).padStart(2, '0'); }
function formatCst(date) {
  // WorkBuddy backend expects UTC+8 wall-clock "YYYY-MM-DD HH:mm:ss".
  const d = new Date(date.getTime() + 8 * 3600_000);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}

function packageRemainUsed(a) {
  if (Number(a.CycleCapacitySize) > 0) {
    let size = Number(a.CycleCapacitySize) || 0;
    let remain = Number(a.CycleCapacityRemain) || 0;
    remain = Math.max(0, Math.min(size, remain));
    let used = size - remain;
    const reportedUsed = Number(a.CycleCapacityUsed) || 0;
    if (reportedUsed > used) {
      used = reportedUsed;
      if (size >= used) remain = size - used;
    }
    return { remain, used, size };
  }
  let remain = Number(a.CapacityRemain) || 0;
  let used = Number(a.CapacityUsed) || 0;
  let size = Number(a.CapacitySize) || 0;
  if (used === 0 && size > remain) used = size - remain;
  if (used < 0) used = 0;
  if (remain < 0) remain = 0;
  if (size > 0 && remain > size) remain = size;
  return { remain, used, size };
}

export async function getCredits(accountId) {
  const uid = resolveAccountId(accountId);
  const cred = getCredential(uid);
  const now = new Date();
  const body = JSON.stringify({
    PageNumber: 1,
    PageSize: 100,
    ProductCode: 'p_tcaca',
    Status: [0, 3],
    PackageEndTimeRangeBegin: formatCst(now),
    PackageEndTimeRangeEnd: formatCst(new Date(now.getTime() + 101 * 365 * 24 * 3600_000)),
  });
  const bases = [...new Set([readConfig().upstream_base || UPSTREAM_BASE, 'https://www.workbuddy.cn', 'https://www.codebuddy.cn'])];
  let res = null;
  let lastErr = null;
  for (const base of bases) {
    try {
      const r = await workbuddyRequest(uid, '/v2/billing/meter/get-user-resource', { method: 'POST', body, kind: 'api', base });
      if (r.status === 404) { lastErr = new Error('HTTP 404'); continue; }
      res = r;
      break;
    } catch (err) { lastErr = err; }
  }
  if (!res) throw new Error(`查询积分失败：${lastErr?.message || '网络错误'}`);
  const text = await res.text();
  if (!res.ok) throw new Error(`查询积分失败：HTTP ${res.status} ${text.slice(0, 200)}`);
  let json;
  try { json = JSON.parse(text); } catch { throw new Error('查询积分失败：响应不是有效 JSON'); }
  const data = unwrapEnvelope(json);
  const resp = data?.Response ?? data?.response ?? data;
  const d = resp?.Data ?? resp?.data ?? resp;
  const rawPackages = d?.Accounts ?? d?.accounts ?? [];
  const packages = [];
  let remain = 0;
  let used = 0;
  let size = 0;
  for (const a of rawPackages) {
    const r = packageRemainUsed(a);
    remain += r.remain;
    used += r.used;
    size += r.size;
    packages.push({
      name: a.PackageName || a.packageName || '积分套餐',
      remain: r.remain,
      used: r.used,
      size: r.size,
      expireTime: a.CycleEndTime || a.PackageEndTime || '',
    });
  }
  const totalDosage = Number(d?.TotalDosage) || 0;
  if (size > 0) {
    const derived = size - remain;
    if (derived > used) used = derived;
  }
  if (totalDosage > size) {
    size = totalDosage;
    const derived = size - remain;
    if (derived > used) used = derived;
  }
  const percentRemaining = size > 0 ? Math.round((remain / size) * 1000) / 10 : null;
  const label = cred.label;
  const summary = `WorkBuddy 账号「${label}」剩余积分 ${remain}`
    + (size > 0 ? `（已用 ${used} / 总量 ${size}，剩余 ${percentRemaining}%）` : '');
  packages.sort((a, b) => (a.expireTime || '9999').localeCompare(b.expireTime || '9999'));
  return {
    account: { uid, label },
    remain,
    used,
    size,
    packs: packages.length,
    percentRemaining,
    summary,
    packages,
    checkedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Model catalog
// ---------------------------------------------------------------------------

function readModelsCache() {
  return readJson(modelsCachePath(), null);
}

function modelMetaFromCatalogEntry(m, id) {
  const known = KNOWN_MODELS[id] || {};
  const r = m?.reasoning && typeof m.reasoning === 'object' ? m.reasoning : {};
  const supportedEfforts = Array.isArray(r.supportedEfforts)
    ? r.supportedEfforts.filter(e => ['low', 'medium', 'high', 'xhigh', 'max'].includes(e))
    : undefined;
  const defaultEffort = r.defaultEffort || r.effort || known.defaultEffort || 'high';
  return {
    id,
    name: m?.name || known.name || id,
    displayName: id === 'auto' ? 'WorkBuddy Auto' : (m?.name || known.name || id),
    context: Number(m?.maxInputTokens) || known.context || 128000,
    output: Number(m?.maxOutputTokens) || known.output || 32000,
    supportsTools: m?.supportsToolCall !== false,
    supportsImages: m?.supportsImages !== false,
    supportsReasoning: m?.supportsReasoning !== false,
    onlyReasoning: m?.onlyReasoning !== false,
    supportedEfforts: supportedEfforts && supportedEfforts.length ? supportedEfforts : undefined,
    defaultEffort,
    recommended: RECOMMENDED_MODEL_IDS.includes(id) || !!KNOWN_MODELS[id],
  };
}

export async function getModels(accountId) {
  const uid = resolveAccountId(accountId);
  const cred = getCredential(uid);
  let configData = null;
  let error = null;
  try {
    const res = await workbuddyRequest(uid, '/v3/config', { method: 'GET', kind: 'api' });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    configData = unwrapEnvelope(JSON.parse(text));
  } catch (err) {
    error = String(err.message || err);
  }

  const cached = readModelsCache();
  let craftIds = null;
  let configModels = [];
  if (configData) {
    const agents = Array.isArray(configData.agents) ? configData.agents : [];
    const craft = agents.find(a => a.name === 'craft') || agents[0];
    if (craft && Array.isArray(craft.models)) craftIds = craft.models;
    configModels = Array.isArray(configData.models) ? configData.models : [];
  } else if (cached && cached.accountUid === uid) {
    craftIds = cached.modelIds;
    configModels = cached.configModels || [];
  }
  if (!craftIds) craftIds = Object.keys(KNOWN_MODELS);

  const byId = new Map(configModels.map(m => [m.id, m]));
  const models = craftIds.map(id => {
    const m = byId.get(id);
    if (m) return modelMetaFromCatalogEntry(m, id);
    const known = KNOWN_MODELS[id];
    if (known) return modelMetaFromCatalogEntry({ name: known.name, maxInputTokens: known.context, maxOutputTokens: known.output, reasoning: { supportedEfforts: known.supportedEfforts, defaultEffort: known.defaultEffort } }, id);
    return {
      id, name: id, displayName: id, context: 128000, output: 32000,
      supportsTools: true, supportsImages: false, supportsReasoning: true, onlyReasoning: true,
      defaultEffort: 'high', recommended: false,
    };
  });

  // Cache metadata for the relay so effort defaults work for any selected model.
  const cachePayload = {
    fetchedAt: Date.now(),
    accountUid: uid,
    modelIds: craftIds,
    configModels: models.map(m => ({
      id: m.id, name: m.name, maxInputTokens: m.context, maxOutputTokens: m.output,
      supportsToolCall: m.supportsTools, supportsImages: m.supportsImages, supportsReasoning: m.supportsReasoning,
      onlyReasoning: m.onlyReasoning,
      reasoning: {
        ...(m.supportedEfforts ? { supportedEfforts: m.supportedEfforts } : {}),
        defaultEffort: m.defaultEffort,
        effort: m.defaultEffort,
      },
    })),
  };
  try { writeJsonAtomic(modelsCachePath(), cachePayload); } catch {}

  return {
    account: { uid, label: cred.label },
    agent: 'craft',
    source: configData ? 'live' : 'cache',
    warning: error ? `无法从 WorkBuddy 刷新模型列表（${error}），已使用缓存/内置列表` : undefined,
    models,
  };
}

export function getModelMeta(modelId) {
  const cached = readModelsCache();
  const entry = cached?.configModels?.find(m => m.id === modelId);
  if (entry) {
    const meta = modelMetaFromCatalogEntry(entry, modelId);
    return { supportedEfforts: meta.supportedEfforts, defaultEffort: meta.defaultEffort };
  }
  const known = KNOWN_MODELS[modelId];
  if (known) return { supportedEfforts: known.supportedEfforts, defaultEffort: known.defaultEffort };
  return null;
}

// ---------------------------------------------------------------------------
// Kimi Code config.toml integration
// ---------------------------------------------------------------------------

export function getKimiConfigPath() {
  return path.join(getKimiHome(), 'config.toml');
}

const TABLE_HEADER_RE = /^\s*\[\[?\s*([^\[\]]+?)\s*\]\]?\s*(?:#.*)?$/;

function isWorkbuddyHeader(inner) {
  const h = inner.replace(/\s+/g, '');
  return h === 'providers.workbuddy'
    || h.startsWith('providers.workbuddy.')
    || h.startsWith('models."workbuddy/')
    || h.startsWith('models.workbuddy.');
}

function stripWorkbuddySections(text) {
  const lines = text.split(/\r?\n/);
  const out = [];
  let skipping = false;
  for (const line of lines) {
    const m = line.match(TABLE_HEADER_RE);
    if (m) {
      skipping = isWorkbuddyHeader(m[1]);
      if (skipping) continue;
    }
    if (!skipping) out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]+$/gm, '').replace(/\s+$/, '') + '\n';
}

function tomlString(value) {
  return JSON.stringify(String(value));
}

function buildModelBlock(model, providerName) {
  const alias = `workbuddy/${model.id}`;
  const caps = [];
  if (model.supportsReasoning !== false) caps.push('thinking', 'always_thinking');
  if (model.supportsImages) caps.push('image_in');
  if (model.supportsTools !== false) caps.push('tool_use');
  const lines = [
    `[models.${tomlString(alias)}]`,
    `provider = ${tomlString(providerName)}`,
    `model = ${tomlString(model.id)}`,
    `max_context_size = ${Math.max(1, Math.trunc(model.context || 128000))}`,
    `max_output_size = ${Math.max(1, Math.trunc(model.output || 32000))}`,
    `capabilities = [ ${caps.map(c => tomlString(c)).join(', ')} ]`,
    `display_name = ${tomlString(`${model.displayName || model.name || model.id} (WorkBuddy)`)}`,
    `reasoning_key = "reasoning_content"`,
  ];
  if (Array.isArray(model.supportedEfforts) && model.supportedEfforts.length) {
    lines.push(`support_efforts = [ ${model.supportedEfforts.map(e => tomlString(e)).join(', ')} ]`);
    const def = model.supportedEfforts.includes(model.defaultEffort) ? model.defaultEffort : model.supportedEfforts[0];
    lines.push(`default_effort = ${tomlString(def)}`);
  }
  return lines.join('\n');
}

function updateDefaultModelLine(text, alias) {
  const line = `default_model = ${tomlString(alias)}`;
  const lines = text.split(/\r?\n/);
  let firstTable = -1;
  for (let i = 0; i < lines.length; i++) {
    if (TABLE_HEADER_RE.test(lines[i])) { firstTable = i; break; }
    if (/^\s*default_model\s*=/.test(lines[i])) {
      lines[i] = line;
      return lines.join('\n');
    }
  }
  if (firstTable === -1) {
    lines.push(line);
    return lines.join('\n') + '\n';
  }
  lines.splice(firstTable, 0, line, '');
  return lines.join('\n');
}

export function installKimiConfig({ models, setDefault = false }) {
  if (!Array.isArray(models) || models.length === 0) throw new Error('至少需要选择一个 WorkBuddy 模型');
  const cfg = readConfig();
  const configPath = getKimiConfigPath();
  const existed = fs.existsSync(configPath);
  let original = existed ? fs.readFileSync(configPath, 'utf8') : '';
  if (existed) {
    try { fs.copyFileSync(configPath, `${configPath}.workbuddy.bak`); } catch {}
  }
  let body = stripWorkbuddySections(original);
  const parts = [];
  parts.push(`[providers.workbuddy]\ntype = "openai"\nbase_url = ${tomlString(`http://127.0.0.1:${cfg.port}/v1`)}\napi_key = ${tomlString(cfg.api_key)}\ndisplay_name = "WorkBuddy"`);
  for (const model of models) parts.push(buildModelBlock(model, 'workbuddy'));
  body = `${body.replace(/\s+$/, '')}\n\n${parts.join('\n\n')}\n`;
  if (setDefault) body = updateDefaultModelLine(body, `workbuddy/${models[0].id}`);
  const tmp = `${configPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, body, 'utf8');
  fs.renameSync(tmp, configPath);
  return {
    configPath,
    provider: 'workbuddy',
    baseUrl: `http://127.0.0.1:${cfg.port}/v1`,
    modelAliases: models.map(m => `workbuddy/${m.id}`),
    setDefault,
  };
}

export function removeKimiConfig() {
  const configPath = getKimiConfigPath();
  if (!fs.existsSync(configPath)) return { configPath, removed: false };
  const original = fs.readFileSync(configPath, 'utf8');
  try { fs.copyFileSync(configPath, `${configPath}.workbuddy.bak`); } catch {}
  const body = stripWorkbuddySections(original);
  const tmp = `${configPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, body, 'utf8');
  fs.renameSync(tmp, configPath);
  return { configPath, removed: true };
}

export function getIntegrationStatus() {
  const configPath = getKimiConfigPath();
  if (!fs.existsSync(configPath)) {
    return { configPath, providerConfigured: false, configuredModels: [], baseUrl: '', baseUrlMatchesRelay: false };
  }
  const text = fs.readFileSync(configPath, 'utf8');
  const providerMatch = text.match(/^\s*\[providers\.workbuddy\]\s*$/m);
  const baseUrlMatch = text.match(/^\s*\[providers\.workbuddy\][\s\S]*?^\s*base_url\s*=\s*"([^"]+)"/m);
  const models = [...text.matchAll(/^\s*\[models\."workbuddy\/([^"]+)"\]\s*$/gm)].map(m => m[1]);
  const cfg = readConfig();
  const baseUrl = baseUrlMatch?.[1] || '';
  return {
    configPath,
    providerConfigured: !!providerMatch,
    configuredModels: [...new Set(models)],
    baseUrl,
    baseUrlMatchesRelay: baseUrl === `http://127.0.0.1:${cfg.port}/v1`,
  };
}

// ---------------------------------------------------------------------------
// Relay lifecycle
// ---------------------------------------------------------------------------

function waitForPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

async function findFreePort(start) {
  for (let p = start; p < start + 80; p++) {
    if (await waitForPortFree(p)) return p;
  }
  throw new Error('找不到可用的本地端口');
}

export async function relayHealth(port, timeoutMs = 1500) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const json = await res.json();
    return json && json.ok ? json : null;
  } catch {
    return null;
  }
}

function nodeSpawnSpec(scriptPath) {
  const base = path.basename(process.execPath).toLowerCase();
  if (base.startsWith('node')) return { command: process.execPath, args: [scriptPath], env: {} };
  if (process.versions.electron || process.env.ELECTRON_RUN_AS_NODE === '1') {
    return { command: process.execPath, args: [scriptPath], env: { ELECTRON_RUN_AS_NODE: '1' } };
  }
  return { command: process.execPath, args: ['__plugin_run_node', scriptPath], env: {} };
}

export async function ensureRelay() {
  const cfg = readConfig();
  let port = cfg.port || DEFAULT_PORT;
  let health = await relayHealth(port);
  if (health && health.name === RELAY_NAME) {
    return { running: true, started: false, port, url: `http://127.0.0.1:${port}/v1`, apiKey: cfg.api_key, health };
  }
  const free = await findFreePort(port);
  if (free !== port) {
    port = free;
    updateConfig({ port });
  }
  const freshCfg = readConfig();
  const relayPath = fileURLToPath(new URL('../relay/server.mjs', import.meta.url));
  const spec = nodeSpawnSpec(relayPath);
  const child = spawn(spec.command, spec.args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...process.env,
      ...spec.env,
      KIMI_CODE_HOME: getKimiHome(),
      WORKBUDDY_RELAY_PORT: String(port),
    },
  });
  child.unref();
  logLine(`spawning relay on port ${port}`);
  for (let i = 0; i < 40; i++) {
    await sleep(200);
    health = await relayHealth(port, 800);
    if (health && health.name === RELAY_NAME) {
      return { running: true, started: true, port, url: `http://127.0.0.1:${port}/v1`, apiKey: freshCfg.api_key, health };
    }
  }
  throw new Error(`本地转发服务未能启动，请查看日志：${stateLogPath()}`);
}

export async function stopRelay() {
  const cfg = readConfig();
  const health = await relayHealth(cfg.port, 800);
  if (health && health.name === RELAY_NAME) {
    try {
      await fetch(`http://127.0.0.1:${cfg.port}/shutdown`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${cfg.api_key}` },
        signal: AbortSignal.timeout(1500),
      });
      await sleep(300);
    } catch {}
  }
}

// ---------------------------------------------------------------------------
// High-level status
// ---------------------------------------------------------------------------

export async function getStatus() {
  const accountsInfo = listAccounts();
  const cfg = readConfig();
  const selected = accountsInfo.accounts.find(a => a.selected) || accountsInfo.accounts[0] || null;
  const loggedIn = accountsInfo.accounts.some(a => a.hasCredential);
  const health = await relayHealth(cfg.port, 1000);
  const relayRunning = !!(health && health.name === RELAY_NAME);
  const kimiConfig = getIntegrationStatus();

  let credits = null;
  let creditsError = null;
  if (loggedIn && selected && selected.hasCredential) {
    try { credits = await getCredits(selected.uid); } catch (err) { creditsError = String(err.message || err); }
  }

  let guidance = '';
  if (!loggedIn) {
    guidance = '未检测到 WorkBuddy 登录状态。请先打开 WorkBuddy 桌面端并登录，然后重新运行 /workbuddy:setup 或再次调用 workbuddy_status。';
  } else if (!kimiConfig.providerConfigured) {
    guidance = '已检测到 WorkBuddy 登录。请继续选择账号和模型并运行 workbuddy_install（或 /workbuddy:setup）完成接入。';
  } else if (!kimiConfig.baseUrlMatchesRelay || !relayRunning) {
    guidance = 'WorkBuddy 模型已配置，但本地转发服务未运行或端口不一致；运行 workbuddy_install 可自动修复。';
  } else {
    guidance = 'WorkBuddy 已就绪，可在 Kimi Code 模型列表中选择 workbuddy/<模型>。';
  }

  return {
    plugin: 'workbuddy',
    version: PLUGIN_VERSION,
    loggedIn,
    desktop: {
      authFile: accountsInfo.authFile,
      activeAccountUid: accountsInfo.desktopActiveUid,
      error: accountsInfo.desktopError,
    },
    selectedAccount: selected,
    accounts: accountsInfo.accounts,
    credits,
    creditsError: creditsError || undefined,
    relay: {
      running: relayRunning,
      port: cfg.port,
      url: `http://127.0.0.1:${cfg.port}/v1`,
      health: relayRunning ? health : null,
    },
    kimiConfig,
    ready: loggedIn && kimiConfig.providerConfigured && kimiConfig.baseUrlMatchesRelay && relayRunning,
    guidance,
  };
}
