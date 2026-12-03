import { mkdir, readFile, rename, writeFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';

const authPath = path.join(config.dataDir, 'auth.json');

async function ensureDataDir() {
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
}

export async function readAuth() {
  try {
    const raw = await readFile(authPath, 'utf8');
    const value = JSON.parse(raw);
    if (!value || typeof value.token !== 'string' || !value.token) return null;
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function writeAuth(auth) {
  await ensureDataDir();
  const tmp = `${authPath}.${process.pid}.${Date.now()}.tmp`;
  const body = JSON.stringify({ ...auth, savedAt: new Date().toISOString() }, null, 2);
  await writeFile(tmp, `${body}\n`, { mode: 0o600 });
  await rename(tmp, authPath);
}

export async function clearAuth() {
  try {
    await unlink(authPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export function authPathForDisplay() {
  return authPath;
}
