import { config } from './config.js';
import { readAuth, writeAuth } from './store.js';
import { markAccount, pickAccounts } from './accounts.js';
import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const modelsCachePath = path.join(config.dataDir, 'models.json');
let modelsCache = { at: 0, data: null };

/** Build the exact credential envelope the official desktop client uses. */
function gatewayHeaders(token, { stream = false } = {}) {
  return {
    cookie: `x-auth-token=${token}; x-auth-app=${config.gatewayAppCode}`,
    'x-auth-app': config.gatewayAppCode,
    accept: stream ? 'text/event-stream, application/json' : 'application/json',
    'user-agent': 'Yike/1.0.1.3167 (Windows NT 10.0; Win64; x64)',
  };
}

export async function requireAccount() {
  const accounts = await pickAccounts();
  if (!accounts.length) {
    const error = new Error('账号池为空或全部失效，请先在控制台扫码登录希沃账号');
    error.code = 'YIKE_LOGIN_REQUIRED';
    error.status = 401;
    throw error;
  }
  return accounts[0];
}

export async function requireToken() {
  return (await requireAccount()).token;
}

async function upstreamFetch(pathname, { token, method = 'GET', body, signal, stream = false }) {
  const url = `${config.upstreamBase}${pathname}`;
  const response = await fetch(url, {
    method,
    headers: {
      ...gatewayHeaders(token, { stream }),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body,
    redirect: 'error',
    signal,
  });
  return response;
}

export async function upstreamRequest(pathname, options = {}) {
  const account = await requireAccount();
  const response = await upstreamFetch(pathname, { ...options, token: account.token });
  return { response, token: account.token, account };
}

/** Try accounts in LRU order; 401/403/429 accounts are cooled down and skipped. */
export async function upstreamRequestPooled(pathname, options = {}) {
  const accounts = await pickAccounts();
  if (!accounts.length) {
    const error = new Error('账号池为空或全部失效，请先在控制台扫码登录希沃账号');
    error.code = 'YIKE_LOGIN_REQUIRED';
    error.status = 401;
    throw error;
  }
  let last = null;
  for (const account of accounts) {
    const response = await upstreamFetch(pathname, { ...options, token: account.token });
    if (response.status === 401 || response.status === 403 || response.status === 429) {
      const bodyText = await response.text().catch(() => '');
      await markAccount(account.id, {
        status: response.status === 429 ? 'limited' : 'invalid',
        lastError: `HTTP ${response.status}`,
        lastUsedAt: new Date().toISOString(),
      });
      last = { response, token: account.token, account, bodyText };
      continue;
    }
    await markAccount(account.id, { status: 'ok', lastError: null, lastUsedAt: new Date().toISOString() });
    return { response, token: account.token, account };
  }
  return last;
}

function normalizeModel(entry) {
  if (typeof entry === 'string') {
    return { id: entry, object: 'model', created: 0, owned_by: 'seewo' };
  }
  if (!entry || typeof entry !== 'object') return null;
  const id = entry.id ?? entry.modelId ?? entry.model ?? entry.name;
  if (!id) return null;
  return {
    ...entry,
    id: String(id),
    object: entry.object ?? 'model',
    created: entry.created ?? entry.createdAt ?? 0,
    owned_by: entry.owned_by ?? entry.ownedBy ?? entry.provider ?? 'seewo',
  };
}

export function normalizeModels(raw) {
  if (Array.isArray(raw)) {
    return { object: 'list', data: raw.map(normalizeModel).filter(Boolean) };
  }
  if (raw && Array.isArray(raw.data)) {
    return { ...raw, object: raw.object ?? 'list', data: raw.data.map(normalizeModel).filter(Boolean) };
  }
  if (raw && Array.isArray(raw.models)) {
    return { object: 'list', data: raw.models.map(normalizeModel).filter(Boolean) };
  }
  return { object: 'list', data: [] };
}

export async function listModels({ refresh = false } = {}) {
  const accounts = await pickAccounts();
  if (!accounts.length) {
    const error = new Error('账号池为空或全部失效，请先在控制台扫码登录希沃账号');
    error.code = 'YIKE_LOGIN_REQUIRED';
    error.status = 401;
    throw error;
  }
  if (!refresh && modelsCache.data && Date.now() - modelsCache.at < 60_000) {
    return modelsCache.data;
  }
  try {
    const { response } = await upstreamRequestPooled('/models', { method: 'GET' });
    const text = await response.text();
    if (!response.ok) {
      const error = new Error(`获取模型列表失败（HTTP ${response.status}）`);
      error.status = response.status;
      error.body = text;
      throw error;
    }
    let raw;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error('模型列表返回了非 JSON 响应');
    }
    const normalized = normalizeModels(raw);
    modelsCache = { at: Date.now(), data: normalized };
    // Persist a best-effort copy for offline /v1/models.
    try {
      await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
      await writeFile(modelsCachePath, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 });
    } catch {
      /* cache is optional */
    }
    return normalized;
  } catch (error) {
    if (error.status === 401 || error.code === 'YIKE_LOGIN_REQUIRED') throw error;
    if (modelsCache.data) return modelsCache.data;
    try {
      const cached = JSON.parse(await readFile(modelsCachePath, 'utf8'));
      if (cached && Array.isArray(cached.data)) {
        modelsCache = { at: 0, data: cached };
        return cached;
      }
    } catch {
      /* no cache */
    }
    throw error;
  }
}

export async function defaultModelId() {
  if (config.defaultModel) return config.defaultModel;
  try {
    const models = await listModels();
    return models.data?.[0]?.id || '';
  } catch {
    return '';
  }
}

/** Persist a refreshed copy of the auth record (used when user profile changes). */
export async function touchAuth(patch) {
  const auth = await readAuth();
  if (!auth) return null;
  const next = { ...auth, ...patch };
  await writeAuth(next);
  return next;
}
