import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import { config } from './config.js';
import { readAuth, writeAuth } from './store.js';
import { upsertAccount } from './accounts.js';

const QR_TTL_MS = 180_000;
const POLL_TIMEOUT_MS = 70_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function cookieHeader(cookies) {
  return Object.entries(cookies)
    .filter(([, value]) => value)
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
}

function collectCookies(response, into = {}) {
  const values = response.headers.getSetCookie?.() ?? [];
  for (const header of values) {
    const pair = /^\s*([^\s,;=]+)=([^\s,;]*)/.exec(header);
    if (pair) into[pair[1]] = pair[2];
  }
  return into;
}

async function readJson(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`上游返回了非 JSON 响应（HTTP ${response.status}）`);
  }
}

/** Create a login QR. `data` is the URL encoded in the QR image; `qrkey` is the poll key. */
export async function createQrSession() {
  const url = new URL('/scan/qrcode', config.identityOrigin);
  url.searchParams.set('oriSys', config.authAppCode);
  url.searchParams.set('type', 'text');
  const response = await fetch(url, {
    headers: { accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  const cookies = collectCookies(response);
  if (!response.ok) throw new Error(`获取登录二维码失败（HTTP ${response.status}）`);
  const body = await readJson(response);
  const data = body?.data;
  const key = body?.qrkey;
  if (typeof data !== 'string' || !data || typeof key !== 'string' || !key) {
    throw new Error('登录二维码响应格式异常');
  }
  const qrDataUrl = await QRCode.toDataURL(data, {
    errorCorrectionLevel: 'M',
    margin: 1,
    width: 360,
    color: { dark: '#111827', light: '#ffffff' },
  });
  return { qrkey: key, qrData: data, qrDataUrl, cookies };
}

/**
 * One long-poll against the QR status endpoint.
 * Mirrors the official client: 202/200 = still waiting, 201 = scanned,
 * 200 (+token) after scan = confirmed, 300/501 = expired.
 */
export async function pollQrOnce(session, confirmed) {
  const url = new URL('/scan/pcCheckQrcode', config.identityOrigin);
  url.searchParams.set('type', 'long');
  const response = await fetch(url, {
    headers: {
      accept: 'application/json',
      cookie: cookieHeader({ qrkey: session.qrkey, ...session.cookies }),
    },
    redirect: 'error',
    signal: AbortSignal.timeout(POLL_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`轮询扫码状态失败（HTTP ${response.status}）`);
  const body = await readJson(response);
  const data = body?.data ?? {};
  if (typeof data.statusCode !== 'number') throw new Error('扫码状态响应格式异常');
  return {
    status: data.statusCode,
    message: typeof data.message === 'string' ? data.message : '',
    token: typeof data.token === 'string' ? data.token : undefined,
  };
}

/** Validate an x-auth-token and return the Seewo user profile. */
export async function fetchUser(token) {
  const url = new URL('/api/v1/auth/users/info', config.serviceOrigin);
  const response = await fetch(url, {
    headers: {
      accept: 'application/json',
      cookie: `x-token=${token}; x-auth-token=${token}; x-auth-app=${config.authAppCode}`,
      'x-auth-app': config.authAppCode,
      'x-auth-token': token,
    },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`校验登录状态失败（HTTP ${response.status}）`);
  const body = await readJson(response);
  const code = body?.error_code ?? body?.errorCode;
  if (code !== undefined && code !== 0) {
    const reason = code === 4001 || code === 4011 ? '登录已失效' : `业务错误 ${code}`;
    throw new Error(reason);
  }
  const data = body?.data;
  if (!data || typeof data !== 'object' || data.uid === undefined) {
    throw new Error('用户信息响应格式异常');
  }
  return {
    uid: String(data.uid),
    nickName: data.nickName || data.realName || data.username || '',
    realName: data.realName || '',
    unitName: data.unitName || '',
    stageName: data.stageName || '',
    subjectName: data.subjectName || '',
    photoUrl: data.photoUrl || '',
  };
}

export async function saveToken(token, extra = {}) {
  if (!/^[\x21-\x7e]+$/.test(token) || /[;"\\]/.test(token)) {
    throw new Error('token 格式不合法');
  }
  const user = await fetchUser(token);
  await writeAuth({ token, user, ...extra });
  await upsertAccount(token, user);
  return user;
}

/** A single in-process QR login session with a background poll loop. */
export class LoginManager {
  constructor() {
    this.sessions = new Map();
  }

  async start() {
    const qr = await createQrSession();
    const session = {
      id: randomUUID(),
      status: 'waiting',
      message: '等待扫码',
      qrkey: qr.qrkey,
      qrData: qr.qrData,
      qrDataUrl: qr.qrDataUrl,
      cookies: qr.cookies,
      createdAt: Date.now(),
      expiresAt: Date.now() + QR_TTL_MS,
      user: null,
      error: null,
    };
    this.sessions.set(session.id, session);
    // Keep only the latest handful of sessions.
    while (this.sessions.size > 8) {
      this.sessions.delete(this.sessions.keys().next().value);
    }
    this.loop(session).catch((error) => {
      session.status = 'error';
      session.message = error.message;
      session.error = error.message;
    });
    return this.publicView(session);
  }

  async loop(session) {
    let confirmed = false;
    while (Date.now() < session.expiresAt) {
      if (session.status === 'success' || session.status === 'cancelled') return;
      let result;
      try {
        result = await pollQrOnce(session, confirmed);
      } catch (error) {
        if (Date.now() >= session.expiresAt) break;
        session.message = error.message;
        await sleep(800);
        continue;
      }
      if ((!confirmed && result.status === 202) || (confirmed && result.status === 200 && result.token)) {
        if (!result.token) {
          session.status = 'error';
          session.message = '扫码验证失败，请重新扫码';
          return;
        }
        session.status = 'verifying';
        session.message = '正在校验登录状态';
        try {
          const user = await saveToken(result.token, { source: 'qr' });
          session.user = user;
          session.status = 'success';
          session.message = '登录成功';
        } catch (error) {
          session.status = 'error';
          session.message = `登录校验失败：${error.message}`;
          session.error = error.message;
        }
        return;
      }
      if ((!confirmed && result.status === 300) || (confirmed && result.status === 501)) {
        session.status = 'expired';
        session.message = '二维码已过期，请刷新';
        return;
      }
      if (!confirmed && result.status === 201) {
        confirmed = true;
        session.status = 'scanned';
        session.message = '已扫码，请在手机上确认';
        continue;
      }
      if (!((!confirmed && result.status === 200) || (confirmed && result.status === 300))) {
        session.status = 'error';
        session.message = result.message || '扫码失败，请刷新重试';
        return;
      }
      if (confirmed && result.status === 300) {
        session.status = 'error';
        session.message = '手机端取消了登录';
        return;
      }
      await sleep(500);
    }
    if (session.status !== 'success') {
      session.status = 'expired';
      session.message = '二维码已过期，请刷新';
    }
  }

  view(id) {
    const session = this.sessions.get(id);
    return session ? this.publicView(session) : null;
  }

  cancel(id) {
    const session = this.sessions.get(id);
    if (session) session.status = 'cancelled';
  }

  publicView(session) {
    return {
      id: session.id,
      status: session.status,
      message: session.message,
      qrData: session.qrData,
      qrDataUrl: session.qrDataUrl,
      expiresAt: session.expiresAt,
      user: session.user,
      error: session.error,
    };
  }
}

export async function currentAuth() {
  const auth = await readAuth();
  return auth;
}
