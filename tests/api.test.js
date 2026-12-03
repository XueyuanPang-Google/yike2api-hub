import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';

// A stub upstream that speaks the same two routes the real Seewo gateway does:
// /models (JSON) and /chat/completions (SSE only, stream=true required).
const upstream = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://stub');
  if (req.method === 'GET' && url.pathname.endsWith('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'stub-model', provider: 'seewo-openai' }] }));
    return;
  }
  if (req.method === 'POST' && url.pathname.endsWith('/chat/completions')) {
    let body = '';
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body || '{}');
    if (!payload.stream) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'invalid_request', message: 'stream only' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=UTF-8' });
    const send = (delta, extra = {}) => res.write(`data:${JSON.stringify({
      id: 'stub-1', object: 'chat.completion.chunk', model: 'stub-model',
      choices: [{ index: 0, delta }], ...extra,
    })}\n\n`);
    send({ role: 'assistant' });
    send({ content: 'pong' });
    send({}, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    res.write('data:[DONE]\n\n');
    res.end();
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{}');
});

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'yike-api-'));
let base;

before(async () => {
  await mkdir(path.join(dataDir), { recursive: true });
  // One fake account so the pool does not short-circuit with a 401 before the
  // request reaches the stub upstream.
  await writeFile(path.join(dataDir, 'accounts.json'), JSON.stringify({
    accounts: [{ id: 'acc-1', token: 'stub-token', enabled: true, status: 'ok',
      user: { uid: 'uid-1', nickName: 'stub' }, createdAt: new Date().toISOString() }],
  }));
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;
  process.env.YIKE_DATA_DIR = dataDir;
  process.env.YIKE_UPSTREAM = `http://127.0.0.1:${upstreamPort}/v1/ai`;
  delete process.env.YIKE_GUARD;
  const { createServer } = await import('../src/server.js');
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  globalThis.__server = server;
});

after(async () => {
  await new Promise((resolve) => globalThis.__server.close(resolve));
  await new Promise((resolve) => upstream.close(resolve));
  await rm(dataDir, { recursive: true, force: true });
});

async function chat({ headers = {}, stream = false } = {}) {
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ model: 'stub-model', messages: [{ role: 'user', content: 'ping' }], stream }),
  });
  const text = await response.text();
  return { status: response.status, text, headers: response.headers };
}

test('health reports the guard block', async () => {
  const response = await fetch(`${base}/health`);
  const health = await response.json();
  assert.equal(health.status, 'ok');
  assert.ok(health.guard, 'health must carry the guard block');
  assert.equal(typeof health.guard.enforce, 'boolean');
  assert.equal(typeof health.guard.blocked_ips, 'number');
});

test('non-stream chat is aggregated from the upstream SSE', async () => {
  const result = await chat();
  assert.equal(result.status, 200, result.text);
  const payload = JSON.parse(result.text);
  assert.equal(payload.object, 'chat.completion');
  assert.equal(payload.choices[0].message.content, 'pong');
});

test('stream chat passes SSE through', async () => {
  const result = await chat({ stream: true });
  assert.equal(result.status, 200);
  assert.match(result.text, /data:/);
  assert.match(result.text, /\[DONE\]/);
});

test('guard denies over the per-IP limit with 429', async () => {
  const save = await fetch(`${base}/api/guard/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enforce: true, max_requests_per_ip: 2, max_requests_per_key: 0,
      max_inflight_per_ip: 0, max_accounts_per_ip: 0, ban_risk: { enabled: false } }),
  });
  assert.equal(save.status, 200);
  const headers = { 'x-real-ip': '203.0.113.9' };
  for (let i = 0; i < 2; i += 1) {
    const ok = await chat({ headers });
    assert.notEqual(ok.status, 429, ok.text);
  }
  const denied = await chat({ headers });
  assert.equal(denied.status, 429, denied.text);
  assert.equal(JSON.parse(denied.text).error.code, 'rate_limited');
  // Another IP keeps its own bucket.
  const other = await chat({ headers: { 'x-real-ip': '198.51.100.7' } });
  assert.notEqual(other.status, 429);
});

test('guard board exposes counters and can be reset', async () => {
  const board = await (await fetch(`${base}/api/guard`)).json();
  assert.equal(board.enforce, true);
  assert.ok(Array.isArray(board.clients));
  const reset = await (await fetch(`${base}/api/guard/reset`, { method: 'POST' })).json();
  assert.equal(reset.ok, true);
  assert.deepEqual(reset.guard.blocks, {});
});

