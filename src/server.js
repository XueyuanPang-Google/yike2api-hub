import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { clearAuth, readAuth } from './store.js';
import { LoginManager, fetchUser, saveToken } from './auth.js';
import { defaultModelId, listModels, requireAccount, upstreamRequestPooled } from './upstream.js';
import { clearAccounts, listAccounts, removeAccount } from './accounts.js';
import * as guard from './guard.js';
import { sseEvents, parseSseError } from './sse.js';
import { aggregateChat, aggregateResponses } from './aggregate.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, '..', 'public');
const MAX_BODY = 64 * 1024 * 1024;
const loginManager = new LoginManager();
const startedAt = Date.now();

function corsHeaders() {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type, x-api-key, openai-organization',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-expose-headers': 'x-ai-call-id, x-ai-request-id, x-request-id',
  };
}

function sendJson(res, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    ...corsHeaders(),
  });
  res.end(body);
}

function openaiError(res, status, message, code = 'yike_error', type = 'invalid_request_error') {
  sendJson(res, status, { error: { message, type, code } });
}

async function readBody(req, limit = MAX_BODY) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const error = new Error('请求体超过 64MB 限制');
      error.status = 413;
      throw error;
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function authorized(req) {
  if (!config.apiKey) return true;
  const header = req.headers.authorization || '';
  const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
  const key = bearer || req.headers['x-api-key'] || '';
  const left = Buffer.from(String(key));
  const right = Buffer.from(config.apiKey);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * The real client address behind one request.
 * X-Real-IP / X-Forwarded-For are trusted only when the peer is loopback (a
 * local reverse proxy); otherwise a public client could pick its own bucket by
 * forging the header.
 */
function clientIpOf(req) {
  const peer = req.socket?.remoteAddress || '127.0.0.1';
  const loopback = peer === '::1' || peer === '::ffff:127.0.0.1' || /^127\./.test(peer);
  if (loopback) {
    const real = String(req.headers['x-real-ip'] || '').trim();
    if (/^[0-9a-fA-F:.]+$/.test(real) && real.length <= 45) return real;
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (/^[0-9a-fA-F:.]+$/.test(forwarded) && forwarded.length <= 45) return forwarded;
  }
  return peer;
}

/** Request key id for per-key limits: the bearer token's first 12 chars. */
function keyIdOf(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : (req.headers['x-api-key'] || '');
  return token ? String(token).slice(0, 12) : '';
}

function parseUpstreamError(status, text) {
  let detail = text;
  try {
    const parsed = JSON.parse(text);
    detail = parsed?.error?.message || parsed?.message || parsed?.error || text;
    if (typeof detail !== 'string') detail = JSON.stringify(detail);
  } catch {
    /* keep text */
  }
  if (status === 401 || status === 403) {
    return {
      status,
      message: `希沃登录状态无效或已过期（HTTP ${status}），请重新扫码登录。${detail ? `上游信息：${detail}` : ''}`,
      code: 'yike_token_invalid',
    };
  }
  if (status === 429) {
    return { status, message: `请求过于频繁或额度不足（HTTP 429）。${detail}`, code: 'yike_rate_limited' };
  }
  return {
    status: status >= 400 ? status : 502,
    message: `希沃模型网关返回错误（HTTP ${status}）${detail ? `：${detail}` : ''}`,
    code: 'yike_upstream_error',
  };
}

function writeChunk(res, chunk) {
  if (res.write(chunk)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onDrain = () => {
      res.off('error', onError);
      resolve();
    };
    const onError = (error) => {
      res.off('drain', onDrain);
      reject(error);
    };
    res.once('drain', onDrain);
    res.once('error', onError);
  });
}

/** Stream SSE through, but fail fast with JSON if the upstream's first event is an error. */
async function streamWithGuard(body, res, status, headers) {
  const reader = body.getReader();
  let buffered = Buffer.alloc(0);
  let ended = false;
  while (buffered.length < 64 * 1024) {
    const { done, value } = await reader.read();
    if (done) {
      ended = true;
      break;
    }
    buffered = Buffer.concat([buffered, Buffer.from(value)]);
    if (buffered.includes('\n\n')) break;
  }
  const upstreamError = parseSseError(buffered.toString('utf8'));
  if (upstreamError) {
    await reader.cancel().catch(() => {});
    return openaiError(res, 502, `希沃模型网关调用失败：${upstreamError.message}`, upstreamError.code, 'api_error');
  }
  res.writeHead(status, headers);
  res.flushHeaders();
  if (buffered.length) await writeChunk(res, buffered);
  while (!ended) {
    const { done, value } = await reader.read();
    if (done) break;
    await writeChunk(res, Buffer.from(value));
  }
  res.end();
}

async function proxyModelRoute(req, res, pathname) {
  const ip = clientIpOf(req);
  const verdict = await guard.beginRequest(ip, keyIdOf(req));
  if (!verdict.allowed) {
    await guard.scoreResponse(verdict.status, ip);
    const status = verdict.status;
    return openaiError(res, status, verdict.message,
      status === 429 ? 'rate_limited' : 'ip_not_allowed',
      status === 429 ? 'rate_limit_error' : 'invalid_request_error');
  }
  try {
    return await proxyModelRouteInner(req, res, pathname, ip);
  } finally {
    guard.endRequest(ip);
  }
}

async function proxyModelRouteInner(req, res, pathname, ip) {
  const raw = await readBody(req);
  if (!raw.length) return openaiError(res, 400, '请求体不能为空', 'invalid_json');

  let payload;
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch {
    return openaiError(res, 400, '请求体不是合法 JSON', 'invalid_json');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return openaiError(res, 400, '请求体必须是 JSON 对象', 'invalid_json');
  }
  if (!payload.model) {
    const fallback = await defaultModelId();
    if (fallback) payload.model = fallback;
  }
  if (!payload.model) {
    return openaiError(res, 400, '缺少 model 字段，且无法自动选择模型', 'model_required');
  }

  const clientStream = Boolean(payload.stream);
  // 希沃模型网关的 /chat/completions 与 /responses 都只接受 stream=true。
  payload.stream = true;
  const body = Buffer.from(JSON.stringify(payload));

  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  req.once('aborted', onClose);
  res.once('close', onClose);

  let upstream;
  try {
    upstream = await upstreamRequestPooled(pathname, {
      method: 'POST',
      body,
      stream: true,
      signal: controller.signal,
    });
  } catch (error) {
    if (error.code === 'YIKE_LOGIN_REQUIRED') {
      req.removeListener('aborted', onClose);
      res.removeListener('close', onClose);
      return openaiError(res, 401, error.message, 'yike_login_required', 'authentication_error');
    }
    req.removeListener('aborted', onClose);
    res.removeListener('close', onClose);
    return openaiError(res, 502, `连接希沃模型网关失败：${error.message}`, 'yike_network_error', 'api_error');
  }

  const { response } = upstream;
  if (!response.ok) {
    const text = upstream.bodyText ?? (await response.text().catch(() => ''));
    const mapped = parseUpstreamError(response.status, text);
    req.removeListener('aborted', onClose);
    res.removeListener('close', onClose);
    await guard.scoreResponse(mapped.status, ip);
    return openaiError(res, mapped.status, mapped.message, mapped.code, response.status === 401 ? 'authentication_error' : 'api_error');
  }

  const headers = {
    'content-type': response.headers.get('content-type') || 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    'x-accel-buffering': 'no',
    ...corsHeaders(),
  };
  for (const name of ['x-ai-call-id', 'x-ai-request-id', 'x-request-id', 'x-apm-traceid']) {
    const value = response.headers.get(name);
    if (value) headers[name] = value;
  }

  if (!response.body) {
    req.removeListener('aborted', onClose);
    res.removeListener('close', onClose);
    return openaiError(res, 502, '希沃模型网关返回了空响应', 'yike_empty_response', 'api_error');
  }

  // 流式请求：原样透传 SSE；先检查首个事件，避免把上游错误伪装成空流。
  if (clientStream) {
    try {
      await streamWithGuard(response.body, res, response.status, headers);
    } catch (error) {
      if (!controller.signal.aborted) {
        console.error('[proxy] stream failed:', error.message);
        res.destroy(error);
      }
    } finally {
      req.removeListener('aborted', onClose);
      res.removeListener('close', onClose);
    }
    return;
  }

  // 非流式请求：上游仍然返回 SSE，这里聚合成一个完整 JSON。
  try {
    const events = sseEvents(Readable.fromWeb(response.body));
    const result =
      pathname === '/responses'
        ? aggregateResponses(events)
        : aggregateChat(events, payload.model);
    const value = await result;
    if (!res.destroyed) sendJson(res, 200, value);
  } catch (error) {
    if (!res.destroyed) {
      openaiError(res, 502, `希沃模型网关调用失败：${error.message}`, error.code || 'yike_stream_error', 'api_error');
    }
  } finally {
    req.removeListener('aborted', onClose);
    res.removeListener('close', onClose);
  }
}

async function serveStatic(res, file, type = 'text/html; charset=utf-8') {
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': type, 'content-length': body.length, 'cache-control': 'no-store' });
    res.end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  }
}

async function statusPayload(req) {
  const auth = await readAuth();
  const accounts = await listAccounts();
  const host = req?.headers?.host || `${config.host}:${config.port}`;
  return {
    loggedIn: accounts.length > 0,
    user: accounts[0] ?? null,
    accounts,
    accountCount: accounts.length,
    savedAt: auth?.savedAt ?? accounts[0]?.createdAt ?? null,
    apiKeyConfigured: Boolean(config.apiKey),
    baseUrl: `http://${host}/v1`,
    defaultModel: config.defaultModel || null,
    upstream: config.upstreamBase,
    guard: await guard.guardHealth(),
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    version: '0.1.0',
  };
}

export function createServer() {
  return http.createServer(async (req, res) => {
    const started = Date.now();
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    const method = req.method || 'GET';

    if (method === 'OPTIONS') {
      res.writeHead(204, corsHeaders());
      res.end();
      return;
    }

    try {
      // ---- OpenAI-compatible surface ----
      if (pathname.startsWith('/v1/')) {
        if (!authorized(req)) {
          await guard.scoreResponse(401, clientIpOf(req));
          return openaiError(res, 401, '本地 API Key 无效，请检查 Authorization 头', 'invalid_api_key', 'authentication_error');
        }
        if (pathname === '/v1/models' && method === 'GET') {
          try {
            const models = await listModels({ refresh: url.searchParams.get('refresh') === '1' });
            return sendJson(res, 200, models);
          } catch (error) {
            if (error.code === 'YIKE_LOGIN_REQUIRED' || error.status === 401) {
              return openaiError(
                res,
                401,
                error.code === 'YIKE_LOGIN_REQUIRED' ? '尚未登录，请先在控制台扫码登录希沃账号' : '希沃登录状态无效或已过期，请重新扫码登录',
                error.code === 'YIKE_LOGIN_REQUIRED' ? 'yike_login_required' : 'yike_token_invalid',
                'authentication_error',
              );
            }
            return openaiError(res, 502, `获取模型列表失败：${error.message}`, 'yike_upstream_error', 'api_error');
          }
        }
        if (pathname.startsWith('/v1/models/') && method === 'GET') {
          const id = decodeURIComponent(pathname.slice('/v1/models/'.length));
          try {
            const models = await listModels();
            const model = models.data.find((item) => item.id === id);
            if (!model) return openaiError(res, 404, `模型 ${id} 不存在`, 'model_not_found');
            return sendJson(res, 200, model);
          } catch (error) {
            return openaiError(res, 502, `获取模型失败：${error.message}`, 'yike_upstream_error', 'api_error');
          }
        }
        if (pathname === '/v1/chat/completions' && method === 'POST') {
          return await proxyModelRoute(req, res, '/chat/completions');
        }
        if (pathname === '/v1/responses' && method === 'POST') {
          return await proxyModelRoute(req, res, '/responses');
        }
        if (pathname === '/v1/embeddings' && method === 'POST') {
          return openaiError(res, 404, '希沃模型网关不支持 embeddings', 'not_supported');
        }
        return openaiError(res, 404, `未知接口 ${method} ${pathname}`, 'not_found');
      }

      // ---- Admin / dashboard API ----
      if (pathname === '/health' && method === 'GET') {
        return sendJson(res, 200, { status: 'ok', ...(await statusPayload(req)) });
      }
      if (pathname === '/api/status' && method === 'GET') {
        return sendJson(res, 200, await statusPayload(req));
      }
      if (pathname === '/api/models' && method === 'GET') {
        try {
          return sendJson(res, 200, await listModels({ refresh: url.searchParams.get('refresh') === '1' }));
        } catch (error) {
          return sendJson(res, error.status === 401 ? 401 : 502, { error: error.message });
        }
      }
      // Outbound guard: read the board, change policy, clear counters + bans.
      if (pathname === '/api/guard' && method === 'GET') {
        return sendJson(res, 200, await guard.boardSnapshot());
      }
      if (pathname === '/api/guard/save' && method === 'POST') {
        const raw = await readBody(req, 64 * 1024);
        let patch;
        try {
          patch = JSON.parse(raw.toString('utf8'));
        } catch {
          return sendJson(res, 400, { error: '请求体必须是 JSON 对象' });
        }
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
          return sendJson(res, 400, { error: '请求体必须是 JSON 对象' });
        }
        await guard.saveGuardSettings(patch);
        return sendJson(res, 200, { ok: true, guard: await guard.boardSnapshot() });
      }
      if (pathname === '/api/guard/reset' && method === 'POST') {
        return sendJson(res, 200, { ok: true, guard: await guard.clearState() });
      }
      if (pathname === '/api/login' && method === 'POST') {
        try {
          return sendJson(res, 200, await loginManager.start());
        } catch (error) {
          return sendJson(res, 502, { error: `创建登录二维码失败：${error.message}` });
        }
      }
      if (pathname.startsWith('/api/login/') && method === 'GET') {
        const id = pathname.slice('/api/login/'.length);
        const view = loginManager.view(id);
        if (!view) return sendJson(res, 404, { error: '登录会话不存在或已过期' });
        return sendJson(res, 200, view);
      }
      if (pathname.startsWith('/api/login/') && method === 'DELETE') {
        loginManager.cancel(pathname.slice('/api/login/'.length));
        return sendJson(res, 200, { ok: true });
      }
      if (pathname === '/api/accounts' && method === 'GET') {
        return sendJson(res, 200, { accounts: await listAccounts() });
      }
      if (pathname.startsWith('/api/accounts/') && method === 'DELETE') {
        const id = pathname.slice('/api/accounts/'.length);
        await removeAccount(id);
        return sendJson(res, 200, { ok: true });
      }
      if (pathname === '/api/logout' && method === 'POST') {
        await clearAuth();
        await clearAccounts();
        return sendJson(res, 200, { ok: true });
      }
      if (pathname === '/api/verify' && method === 'POST') {
        try {
          const account = await requireAccount();
          const user = await fetchUser(account.token);
          await saveToken(account.token, { source: 'verify' });
          return sendJson(res, 200, { ok: true, user });
        } catch (error) {
          return sendJson(res, 401, { error: error.message });
        }
      }
      if (pathname === '/api/token' && method === 'POST') {
        const raw = await readBody(req, 64 * 1024);
        let token = '';
        try {
          token = String(JSON.parse(raw.toString('utf8'))?.token || '').trim();
        } catch {
          return sendJson(res, 400, { error: '请求体必须是 {"token":"..."}' });
        }
        if (!token) return sendJson(res, 400, { error: 'token 不能为空' });
        try {
          const user = await saveToken(token, { source: 'manual' });
          return sendJson(res, 200, { ok: true, user });
        } catch (error) {
          return sendJson(res, 401, { error: error.message });
        }
      }

      // ---- Dashboard ----
      if ((pathname === '/' || pathname === '/index.html') && method === 'GET') {
        return serveStatic(res, path.join(publicDir, 'index.html'));
      }
      if (pathname === '/favicon.ico') {
        res.writeHead(204);
        return res.end();
      }
      return sendJson(res, 404, { error: 'Not Found' });
    } catch (error) {
      console.error('[server]', error);
      if (!res.headersSent) {
        sendJson(res, error.status || 500, { error: error.message || 'Internal Server Error' });
      } else {
        res.destroy();
      }
    } finally {
      const ms = Date.now() - started;
      if (pathname.startsWith('/v1/')) {
        console.log(`${method} ${pathname} ${res.statusCode} ${ms}ms`);
      }
    }
  });
}

export function startServer() {
  const localHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
  if (!localHosts.has(config.host) && !config.apiKey) {
    console.error('拒绝启动：绑定到非本机地址时必须设置 YIKE_API_KEY，避免账号被局域网内其他人使用。');
    process.exit(1);
  }
  const server = createServer();
  server.listen(config.port, config.host, () => {
    console.log('');
    console.log('  yike2api 已启动');
    console.log(`  控制台:    http://${config.host}:${config.port}/`);
    console.log(`  OpenAI:    http://${config.host}:${config.port}/v1`);
    console.log(`  上游:      ${config.upstreamBase}`);
    console.log('');
  });
  const shutdown = () => {
    console.log('\n正在关闭...');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return server;
}
