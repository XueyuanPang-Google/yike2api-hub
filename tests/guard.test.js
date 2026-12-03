import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, readFile } from 'node:fs/promises';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'yike-guard-'));
process.env.YIKE_DATA_DIR = dataDir;
delete process.env.YIKE_GUARD;

const guard = await import('../src/guard.js');

const IP = '203.0.113.9';
const OTHER = '198.51.100.7';

async function reset(patch = {}) {
  guard.__resetForTests();
  const base = {
    enforce: false,
    max_requests_per_ip: 0,
    max_requests_per_key: 0,
    max_inflight_per_ip: 0,
    max_accounts_per_ip: 0,
    ban_risk: { enabled: false },
  };
  await guard.saveGuardSettings({ ...base, ...patch });
  guard.__resetForTests();
}

after(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

test('default is off: no limits, no scoring, no bans', async () => {
  await guard.saveGuardSettings({ enforce: false });
  guard.__resetForTests();
  for (let i = 0; i < 500; i += 1) {
    const verdict = await guard.beginRequest(IP, 'k');
    assert.equal(verdict.allowed, true);
    guard.endRequest(IP);
  }
  const health = await guard.guardHealth();
  assert.equal(health.enforce, false);
  assert.equal(health.blocked_ips, 0);
});

test('YIKE_GUARD=1 turns it on, =0 turns it off', async () => {
  process.env.YIKE_GUARD = '1';
  guard.__resetForTests();
  assert.equal((await guard.guardSettings()).enforce, true);
  process.env.YIKE_GUARD = '0';
  guard.__resetForTests();
  assert.equal((await guard.guardSettings()).enforce, false);
  delete process.env.YIKE_GUARD;
});

test('per-IP rate limit returns 429 with a retry hint', async () => {
  await reset({ enforce: true, max_requests_per_ip: 3 });
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await guard.beginRequest(IP, 'k')).allowed, true);
    guard.endRequest(IP);
  }
  const denied = await guard.beginRequest(IP, 'k');
  assert.equal(denied.allowed, false);
  assert.equal(denied.status, 429);
  assert.equal(denied.reason, 'ip_rate');
  assert.ok(denied.retry_after >= 1);
  // Another IP has its own bucket.
  assert.equal((await guard.beginRequest(OTHER, 'k')).allowed, true);
  guard.endRequest(OTHER);
});

test('per-key rate limit is independent of the IP bucket', async () => {
  await reset({ enforce: true, max_requests_per_key: 2 });
  for (let i = 0; i < 2; i += 1) {
    assert.equal((await guard.beginRequest(IP, 'secret')).allowed, true);
    guard.endRequest(IP);
  }
  const denied = await guard.beginRequest(OTHER, 'secret');
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, 'key_rate');
});

test('in-flight cap frees up after endRequest', async () => {
  await reset({ enforce: true, max_inflight_per_ip: 2 });
  assert.equal((await guard.beginRequest(IP)).allowed, true);
  assert.equal((await guard.beginRequest(IP)).allowed, true);
  const denied = await guard.beginRequest(IP);
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, 'ip_concurrency');
  guard.endRequest(IP);
  assert.equal((await guard.beginRequest(IP)).allowed, true);
});

test('account cap counts distinct accounts per IP', async () => {
  await reset({ enforce: true, max_accounts_per_ip: 2 });
  assert.equal(await guard.recordAccountUse(IP, 'uid-a'), true);
  assert.equal(await guard.recordAccountUse(IP, 'uid-b'), true);
  assert.equal(guard.accountsSeen(IP), 2);
  // Exactly at the cap is still fine: reusing a counted account is normal.
  assert.equal((await guard.evaluate(IP)).allowed, true);
  assert.equal(await guard.recordAccountUse(IP, 'uid-c'), false);
  const denied = await guard.evaluate(IP);
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, 'ip_account_limit');
  assert.equal(denied.status, 403);
  // Other IPs are unaffected.
  assert.equal((await guard.evaluate(OTHER)).allowed, true);
});

test('risk score blocks the IP across the threshold and expires', async () => {
  await reset({
    enforce: true,
    ban_risk: { enabled: true, block_score: 90, block_seconds: 120,
      weights: { auth_fail: 30, upstream_403: 45, rate_limited: 10,
        account_excess: 60, bad_request: 5 } },
  });
  await guard.scoreResponse(401, IP);
  await guard.scoreResponse(401, IP);
  assert.equal(guard.riskProfile(IP).score, 60);
  assert.deepEqual(await guard.blockedIps(), {});
  await guard.scoreResponse(401, IP);
  const blocked = await guard.blockedIps();
  assert.ok(blocked[IP].until > Date.now());
  const denied = await guard.evaluate(IP);
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, 'ip_blocked');
  assert.equal(denied.status, 403);
});

test('bans persist to disk and survive a restart', async () => {
  await reset({ enforce: true });
  await guard.blockIp(IP, 60, 'test');
  const raw = JSON.parse(await readFile(path.join(dataDir, 'guard-bans.json'), 'utf8'));
  assert.ok(raw[IP].until > Date.now());
  // Simulate a restart: in-process state is gone, the file is not.
  guard.__resetForTests();
  const blocked = await guard.blockedIps();
  assert.ok(blocked[IP], 'ban should reload from guard-bans.json');
});

test('loopback bypasses rate limits but not bans', async () => {
  await reset({ enforce: true, max_requests_per_ip: 1 });
  for (let i = 0; i < 20; i += 1) {
    assert.equal((await guard.beginRequest('127.0.0.1')).allowed, true);
    guard.endRequest('127.0.0.1');
  }
  await guard.blockIp('127.0.0.1', 60, 'test');
  const denied = await guard.beginRequest('127.0.0.1');
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, 'ip_blocked');
});

test('settings merge, clamp and fall back on bad JSON', async () => {
  await reset();
  await guard.saveGuardSettings({ max_requests_per_ip: 30 });
  await guard.saveGuardSettings({ max_accounts_per_ip: -5 });
  guard.__resetForTests();
  const cfg = await guard.guardSettings({ force: true });
  assert.equal(cfg.max_requests_per_ip, 30);
  assert.equal(cfg.max_accounts_per_ip, 0);
  assert.equal(cfg.rate_window_seconds, 60);

  const { writeFile } = await import('node:fs/promises');
  await writeFile(path.join(dataDir, 'guard.json'), '{ not json');
  guard.__resetForTests();
  const fallback = await guard.guardSettings({ force: true });
  assert.equal(fallback.enforce, false);
  assert.equal(fallback.max_requests_per_ip, 120);
});
