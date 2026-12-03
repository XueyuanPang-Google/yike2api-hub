import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';

const accountsPath = path.join(config.dataDir, 'accounts.json');
let cache = null;

function publicView(account) {
  return {
    id: account.id,
    uid: account.user?.uid || '',
    nickName: account.user?.nickName || account.user?.realName || '',
    unitName: account.user?.unitName || '',
    stageName: account.user?.stageName || '',
    subjectName: account.user?.subjectName || '',
    photoUrl: account.user?.photoUrl || '',
    status: account.status || 'ok',
    enabled: account.enabled !== false,
    tokenTail: account.token ? account.token.slice(-6) : '',
    createdAt: account.createdAt,
    lastUsedAt: account.lastUsedAt || null,
    lastError: account.lastError || null,
  };
}

async function persist(accounts) {
  cache = accounts;
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  await writeFile(accountsPath, `${JSON.stringify({ accounts }, null, 2)}\n`, { mode: 0o600 });
}

export async function loadAccounts() {
  if (cache) return cache;
  try {
    const raw = JSON.parse(await readFile(accountsPath, 'utf8'));
    cache = Array.isArray(raw.accounts) ? raw.accounts.filter((item) => item?.token) : [];
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    cache = [];
  }
  // 兼容上一版的单账号 auth.json，首次启动自动迁移。
  if (!cache.length) {
    try {
      const auth = JSON.parse(await readFile(path.join(config.dataDir, 'auth.json'), 'utf8'));
      if (auth?.token) {
        cache = [
          {
            id: randomUUID(),
            token: auth.token,
            user: auth.user || null,
            enabled: true,
            status: 'ok',
            createdAt: auth.savedAt || new Date().toISOString(),
          },
        ];
        await persist(cache);
      }
    } catch {
      /* no legacy account */
    }
  }
  return cache;
}

export async function listAccounts() {
  return (await loadAccounts()).map(publicView);
}

export async function accountCount() {
  return (await loadAccounts()).filter((account) => account.enabled !== false).length;
}

export async function upsertAccount(token, user) {
  const accounts = await loadAccounts();
  const uid = user?.uid ? String(user.uid) : '';
  const index = accounts.findIndex(
    (account) => (uid && String(account.user?.uid || '') === uid) || account.token === token,
  );
  const next = {
    id: index >= 0 ? accounts[index].id : randomUUID(),
    token,
    user: user || accounts[index]?.user || null,
    enabled: true,
    status: 'ok',
    lastError: null,
    createdAt: index >= 0 ? accounts[index].createdAt : new Date().toISOString(),
    lastUsedAt: accounts[index]?.lastUsedAt || null,
  };
  if (index >= 0) accounts[index] = next;
  else accounts.push(next);
  await persist(accounts);
  return publicView(next);
}

export async function removeAccount(id) {
  const accounts = await loadAccounts();
  const next = accounts.filter((account) => account.id !== id);
  await persist(next);
  return next.length;
}

export async function clearAccounts() {
  await persist([]);
}

export async function markAccount(id, patch) {
  const accounts = await loadAccounts();
  const account = accounts.find((item) => item.id === id);
  if (!account) return;
  Object.assign(account, patch);
  await persist(accounts);
}

/** Least-recently-used first, so concurrent requests spread across the pool. */
export async function pickAccounts() {
  const accounts = await loadAccounts();
  return accounts
    .filter((account) => account.enabled !== false && account.status !== 'invalid')
    .sort((a, b) => String(a.lastUsedAt || '').localeCompare(String(b.lastUsedAt || '')));
}

export function accountPathForDisplay() {
  return accountsPath;
}
