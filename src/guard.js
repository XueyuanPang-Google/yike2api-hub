/**
 * Outbound guard: request rate limiting, per-IP account caps, and ban risk.
 *
 * The guard protects the *outbound* side of the gateway. Upstream risk control
 * reacts to one egress touching many accounts plus bursts of failed
 * credentials; by the time it reacts the damage is done. This module makes
 * those patterns visible and stoppable from our side.
 *
 * Three independent pieces, all off by default:
 *   1. rate limiting  — sliding window per source IP and per API key, plus a
 *                       per-IP in-flight cap. Denials are 429 with a reset hint.
 *   2. account cap    — how many distinct accounts one IP may touch inside a
 *                       window (default 3).
 *   3. ban risk       — weighted 401/403/429/account-excess signals; crossing
 *                       the threshold blocks the IP for a while.
 *
 * All state is in-process (a restart forgets counters, which is the right
 * meaning for them). Bans are the exception: they persist to
 * `data/guard-bans.json`, otherwise changing the start command would bypass
 * them.
 */
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';

export const DEFAULTS = {
  // Master switch. Off by default: this is new behaviour and an upgraded
  // install must behave exactly as before. Enable with YIKE_GUARD=1 or
  // POST /api/guard/save {"enforce": true}. Bans stay in effect even when the
  // rest of the guard is off.
  enforce: false,
  rate_window_seconds: 60,
  max_requests_per_ip: 120,
  max_requests_per_key: 240,
  max_inflight_per_ip: 16,
  max_accounts_per_ip: 3,
  account_window_seconds: 3600,
  // Loopback is exempt from rate limits (the dashboard, health probes and the
  // test suite all come from 127.0.0.1); bans still apply to it.
  bypass_loopback: true,
  allowlist: [],
  ban_risk: {
    enabled: true,
    window_seconds: 600,
    block_score: 120,
    block_seconds: 900,
    weights: {
      auth_fail: 30,
      upstream_403: 45,
      rate_limited: 10,
      account_excess: 60,
      bad_request: 5,
    },
  },
};

const SETTINGS_FILE = 'guard.json';
const BANS_FILE = 'guard-bans.json';

const state = {
  hits: new Map(),      // `${scope}:${key}` -> number[]
  accounts: new Map(),  // ip -> Map(uid -> ts)
  inflight: new Map(),  // ip -> count
  risk: new Map(),      // ip -> [ts, weight, signal][]
  blocks: new Map(),    // ip -> {until, reason, score, at}
  events: [],
  totals: { allowed: 0, denied: 0, blocked: 0 },
  settingsCache: { mtime: null, at: 0, value: null },
  blocksLoadedAt: 0,
};

const nowMs = () => Date.now();

function settingsPath() {
  return path.join(config.dataDir, SETTINGS_FILE);
}
function bansPath() {
  return path.join(config.dataDir, BANS_FILE);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function deepMerge(base, patch) {
  const out = { ...base };
  for (const [key, value] of Object.entries(patch || {})) {
    if (value && typeof value === 'object' && !Array.isArray(value)
        && out[key] && typeof out[key] === 'object' && !Array.isArray(out[key])) {
      out[key] = deepMerge(out[key], value);
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

function coerce(value, fallback) {
  if (typeof fallback === 'boolean') {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') return /^(1|true|yes|on)$/i.test(value.trim());
    return value == null ? fallback : Boolean(value);
  }
  if (typeof fallback === 'number') {
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(0, Math.trunc(number)) : fallback;
  }
  if (Array.isArray(fallback)) {
    if (!Array.isArray(value)) return fallback;
    return value.map((item) => String(item).trim()).filter(Boolean);
  }
  return value == null ? fallback : value;
}

function normalize(raw) {
  const merged = deepMerge(DEFAULTS, raw && typeof raw === 'object' ? raw : {});
  const out = {};
  for (const [key, fallback] of Object.entries(DEFAULTS)) {
    if (key === 'ban_risk') continue;
    out[key] = coerce(merged[key], fallback);
  }
  const risk = {};
  for (const [key, fallback] of Object.entries(DEFAULTS.ban_risk)) {
    if (key === 'weights') continue;
    risk[key] = coerce(merged.ban_risk[key], fallback);
  }
  risk.weights = {};
  for (const [key, fallback] of Object.entries(DEFAULTS.ban_risk.weights)) {
    risk.weights[key] = coerce(merged.ban_risk.weights[key], fallback);
  }
  out.ban_risk = risk;
  // The environment is the deployer's explicit intent and wins over the file,
  // so a container or start script can toggle it without writing any JSON.
  const flag = process.env.YIKE_GUARD;
  if (flag !== undefined) out.enforce = /^(1|true|yes|on)$/i.test(flag.trim());
  return out;
}

let memorySettings = null;

export async function guardSettings({ force = false } = {}) {
  let mtime = null;
  try {
    const { stat } = await import('node:fs/promises');
    mtime = (await stat(settingsPath())).mtimeMs;
  } catch {
    mtime = null;
  }
  const at = nowMs();
  if (!force && memorySettings && state.settingsCache.mtime === mtime
      && at - state.settingsCache.at < 1000) {
    return memorySettings;
  }
  let raw = {};
  if (mtime !== null) {
    try {
      raw = JSON.parse(await readFile(settingsPath(), 'utf8'));
    } catch {
      raw = {};
    }
  }
  memorySettings = normalize(raw);
  state.settingsCache = { mtime, at, value: memorySettings };
  return memorySettings;
}

export async function saveGuardSettings(patch) {
  const current = await guardSettings({ force: true });
  const value = normalize(deepMerge(current, patch && typeof patch === 'object' ? patch : {}));
  try {
    await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
    const target = settingsPath();
    await writeFile(`${target}.tmp`, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await rename(`${target}.tmp`, target);
  } catch {
    /* an unwritable disk must not cost us the in-memory policy */
  }
  memorySettings = value;
  try {
    const { stat } = await import('node:fs/promises');
    state.settingsCache = { mtime: (await stat(settingsPath())).mtimeMs, at: nowMs(), value };
  } catch {
    state.settingsCache = { mtime: null, at: nowMs(), value };
  }
  return value;
}

// ---------------------------------------------------------------- bans
async function loadBlocks(now = nowMs()) {
  if (state.blocks.size && now - state.blocksLoadedAt < 5000) return state.blocks;
  const loaded = new Map(state.blocks);
  try {
    const raw = JSON.parse(await readFile(bansPath(), 'utf8'));
    for (const [ip, entry] of Object.entries(raw || {})) {
      if (!entry || typeof entry !== 'object') continue;
      const until = Number(entry.until) || 0;
      if (until > now) {
        loaded.set(String(ip), {
          until,
          reason: String(entry.reason || 'risk'),
          score: Number(entry.score) || 0,
          at: Number(entry.at) || now,
        });
      }
    }
  } catch {
    /* no banned-ips file yet */
  }
  for (const [ip, entry] of [...loaded]) {
    if (entry.until <= now) loaded.delete(ip);
  }
  state.blocks = loaded;
  state.blocksLoadedAt = now;
  return state.blocks;
}

async function persistBlocks() {
  try {
    await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
    const target = bansPath();
    const plain = Object.fromEntries(state.blocks);
    await writeFile(`${target}.tmp`, `${JSON.stringify(plain, null, 2)}\n`, { mode: 0o600 });
    await rename(`${target}.tmp`, target);
  } catch {
    /* best effort */
  }
}

export async function blockIp(ip, seconds, reason = 'risk', score = 0) {
  if (!ip || !(Number(seconds) > 0)) return null;
  const at = nowMs();
  const entry = { until: at + Number(seconds) * 1000, reason: String(reason).slice(0, 120), score, at };
  state.blocks.set(String(ip), entry);
  state.totals.blocked += 1;
  pushEvent('block', ip, reason, Number(seconds));
  await persistBlocks();
  return entry;
}

export async function unblockIp(ip) {
  const removed = state.blocks.delete(String(ip));
  if (removed) await persistBlocks();
  return removed;
}

export async function blockedIps(now = nowMs()) {
  await loadBlocks(now);
  const out = {};
  for (const [ip, entry] of state.blocks) {
    if (entry.until > now) out[ip] = { ...entry };
  }
  return out;
}

// ---------------------------------------------------------------- counters
function prune(bucket, cutoff) {
  while (bucket.length && bucket[0] < cutoff) bucket.shift();
}

function countHits(scope, key, now, windowMs) {
  const bucket = state.hits.get(`${scope}:${key}`);
  if (!bucket) return 0;
  prune(bucket, now - windowMs);
  if (!bucket.length) {
    state.hits.delete(`${scope}:${key}`);
    return 0;
  }
  return bucket.length;
}

function touchHits(scope, key, now, windowMs) {
  const id = `${scope}:${key}`;
  let bucket = state.hits.get(id);
  if (!bucket) {
    bucket = [];
    state.hits.set(id, bucket);
  }
  prune(bucket, now - windowMs);
  bucket.push(now);
  return bucket.length;
}

function retryAfter(scope, key, now, windowMs) {
  const bucket = state.hits.get(`${scope}:${key}`);
  if (!bucket?.length) return 1;
  return Math.max(1, Math.ceil((windowMs - (now - bucket[0])) / 1000) + 1);
}

// ---------------------------------------------------------------- risk
function riskScore(ip, now, windowMs) {
  const events = state.risk.get(ip);
  if (!events) return 0;
  while (events.length && events[0][0] < now - windowMs) events.shift();
  if (!events.length) {
    state.risk.delete(ip);
    return 0;
  }
  return events.reduce((sum, [, weight]) => sum + weight, 0);
}

function pushEvent(kind, ip, detail = '', seconds = 0) {
  state.events.push({ at: nowMs(), kind, ip: String(ip || ''), detail: String(detail).slice(0, 160), seconds });
  while (state.events.length > 200) state.events.shift();
}

async function riskEvent(ip, signal, weight) {
  const cfg = await guardSettings();
  const risk = cfg.ban_risk;
  if (!cfg.enforce || !risk.enabled || !ip || !(weight > 0)) return 0;
  const now = nowMs();
  const windowMs = Math.max(1, risk.window_seconds) * 1000;
  let events = state.risk.get(ip);
  if (!events) {
    events = [];
    state.risk.set(ip, events);
  }
  events.push([now, weight, signal]);
  while (events.length > 500) events.shift();
  const score = riskScore(ip, now, windowMs);
  if (risk.block_score > 0 && score >= risk.block_score && !isBlocked(ip, now)) {
    await blockIp(ip, risk.block_seconds, `risk:${signal}`, score);
  }
  return score;
}

function isBlocked(ip, now) {
  const entry = state.blocks.get(ip);
  if (!entry) return null;
  if (entry.until <= now) {
    state.blocks.delete(ip);
    return null;
  }
  return entry;
}

export function riskProfile(ip) {
  const now = nowMs();
  const events = state.risk.get(ip) || [];
  const signals = {};
  for (const [, , signal] of events) signals[signal] = (signals[signal] || 0) + 1;
  const windowMs = Math.max(1, memorySettings?.ban_risk?.window_seconds || 600) * 1000;
  return { score: riskScore(ip, now, windowMs), signals };
}

// ---------------------------------------------------------------- decisions
function isLoopback(ip) {
  const text = String(ip || '');
  return text === '::1' || text === '127.0.0.1' || /^127\./.test(text)
    || text === '::ffff:127.0.0.1';
}

function allowlisted(ip, cfg) {
  const text = String(ip || '');
  return (cfg.allowlist || []).some((entry) => entry === text);
}

function exempt(ip, cfg) {
  if (!cfg.enforce) return true;
  return (cfg.bypass_loopback && isLoopback(ip)) || allowlisted(ip, cfg);
}

/**
 * Decide whether one request may run now. Does not count it; the caller uses
 * beginRequest() when the verdict is allowed, so a request that never reaches
 * upstream does not hold a slot.
 */
export async function evaluate(ip, keyId = '') {
  const cfg = await guardSettings();
  const now = nowMs();
  await loadBlocks(now);
  const ban = isBlocked(ip, now);
  if (ban) {
    return {
      allowed: false,
      status: 403,
      reason: 'ip_blocked',
      message: `this client IP is temporarily blocked (${ban.reason}) until ${new Date(ban.until).toISOString()}`,
      retry_after: Math.max(1, Math.ceil((ban.until - now) / 1000)),
    };
  }
  if (exempt(ip, cfg)) return ALLOW;

  const windowMs = Math.max(1, cfg.rate_window_seconds) * 1000;
  if (cfg.max_requests_per_ip && countHits('ip', ip, now, windowMs) >= cfg.max_requests_per_ip) {
    const wait = retryAfter('ip', ip, now, windowMs);
    return {
      allowed: false,
      status: 429,
      reason: 'ip_rate',
      message: `rate limit: ${cfg.max_requests_per_ip} requests per ${cfg.rate_window_seconds}s per IP exceeded; retry in ${wait}s`,
      retry_after: wait,
    };
  }
  if (keyId && cfg.max_requests_per_key
      && countHits('key', keyId, now, windowMs) >= cfg.max_requests_per_key) {
    const wait = retryAfter('key', keyId, now, windowMs);
    return {
      allowed: false,
      status: 429,
      reason: 'key_rate',
      message: `rate limit: ${cfg.max_requests_per_key} requests per ${cfg.rate_window_seconds}s per API key exceeded; retry in ${wait}s`,
      retry_after: wait,
    };
  }
  if (cfg.max_inflight_per_ip && (state.inflight.get(ip) || 0) >= cfg.max_inflight_per_ip) {
    return {
      allowed: false,
      status: 429,
      reason: 'ip_concurrency',
      message: `concurrency limit: ${cfg.max_inflight_per_ip} in-flight requests per IP reached; retry shortly`,
      retry_after: 2,
    };
  }
  const seen = accountsSeen(ip);
  // Deny only once the cap is exceeded: reusing an account already counted is
  // normal, pulling a new one in is what crosses the line.
  if (cfg.max_accounts_per_ip && seen > cfg.max_accounts_per_ip) {
    return {
      allowed: false,
      status: 403,
      reason: 'ip_account_limit',
      message: `this client IP already used ${seen} different accounts in the window `
        + `(limit ${cfg.max_accounts_per_ip}); raise "max_accounts_per_ip" if this is legitimate`,
      retry_after: cfg.account_window_seconds,
    };
  }
  return ALLOW;
}

const ALLOW = Object.freeze({ allowed: true, status: 200, reason: '', message: '', retry_after: 0 });

/** evaluate() + count the request + take a concurrency slot when allowed. */
export async function beginRequest(ip, keyId = '') {
  const verdict = await evaluate(ip, keyId);
  const cfg = await guardSettings();
  const now = nowMs();
  if (verdict.allowed) {
    if (!exempt(ip, cfg)) {
      const windowMs = Math.max(1, cfg.rate_window_seconds) * 1000;
      touchHits('ip', ip, now, windowMs);
      if (keyId) touchHits('key', keyId, now, windowMs);
      state.inflight.set(ip, (state.inflight.get(ip) || 0) + 1);
    }
    state.totals.allowed += 1;
  } else {
    state.totals.denied += 1;
    pushEvent('deny', ip, verdict.reason);
  }
  return verdict;
}

export function endRequest(ip) {
  const next = (state.inflight.get(ip) || 0) - 1;
  if (next > 0) state.inflight.set(ip, next);
  else state.inflight.delete(ip);
}

/** Score one response status; called from the error funnel, not per route. */
export async function scoreResponse(status, ip) {
  if (!ip) return 0;
  const weights = (await guardSettings()).ban_risk.weights;
  const code = Number(status);
  let signal = null;
  if (code === 401 || code === 403) signal = code === 401 ? 'auth_fail' : 'upstream_403';
  else if (code === 429) signal = 'rate_limited';
  else if (code >= 400 && code < 500) signal = 'bad_request';
  if (!signal) return 0;
  return riskEvent(ip, signal, weights[signal] || 0);
}

/** Record that `ip` touched account `uid`; false when the cap is crossed. */
export async function recordAccountUse(ip, uid) {
  if (!ip || !uid) return true;
  const cfg = await guardSettings();
  if (!cfg.enforce) return true;
  const now = nowMs();
  const windowMs = Math.max(1, cfg.account_window_seconds) * 1000;
  let seen = state.accounts.get(ip);
  if (!seen) {
    seen = new Map();
    state.accounts.set(ip, seen);
  }
  for (const [key, at] of [...seen]) {
    if (at <= now - windowMs) seen.delete(key);
  }
  seen.set(String(uid), now);
  if (cfg.max_accounts_per_ip && seen.size > cfg.max_accounts_per_ip) {
    pushEvent('account_excess', ip, `accounts=${seen.size} cap=${cfg.max_accounts_per_ip}`);
    await riskEvent(ip, 'account_excess', cfg.ban_risk.weights.account_excess || 0);
    return false;
  }
  return true;
}

/** How many distinct accounts this IP used inside the window. */
export function accountsSeen(ip) {
  const seen = state.accounts.get(ip);
  if (!seen) return 0;
  const now = nowMs();
  const windowMs = Math.max(1, memorySettings?.account_window_seconds || 3600) * 1000;
  for (const [key, at] of [...seen]) {
    if (at <= now - windowMs) seen.delete(key);
  }
  if (!seen.size) {
    state.accounts.delete(ip);
    return 0;
  }
  return seen.size;
}

/** Forget every counter and ban (the dashboard's "reset" button). */
export async function clearState() {
  state.hits.clear();
  state.accounts.clear();
  state.inflight.clear();
  state.risk.clear();
  state.blocks.clear();
  state.events.length = 0;
  state.totals = { allowed: 0, denied: 0, blocked: 0 };
  await persistBlocks();
  return boardSnapshot();
}

function pruneState(now) {
  const cfg = memorySettings;
  if (!cfg) return;
  const windowMs = Math.max(1, cfg.rate_window_seconds) * 1000;
  const accountMs = Math.max(1, cfg.account_window_seconds) * 1000;
  const riskMs = Math.max(1, cfg.ban_risk.window_seconds) * 1000;
  for (const [id, bucket] of [...state.hits]) {
    prune(bucket, now - Math.max(windowMs, accountMs));
    if (!bucket.length) state.hits.delete(id);
  }
  for (const [ip, seen] of [...state.accounts]) {
    for (const [key, at] of [...seen]) {
      if (at <= now - accountMs) seen.delete(key);
    }
    if (!seen.size) state.accounts.delete(ip);
  }
  for (const ip of [...state.risk.keys()]) {
    if (!riskScore(ip, now, riskMs)) state.risk.delete(ip);
  }
  for (const [ip, entry] of [...state.blocks]) {
    if (entry.until <= now) state.blocks.delete(ip);
  }
}

/** Everything the dashboard needs in one document. */
export async function boardSnapshot() {
  const cfg = await guardSettings();
  const now = nowMs();
  pruneState(now);
  const tracked = new Set([
    ...state.accounts.keys(), ...state.risk.keys(),
    ...state.blocks.keys(), ...state.inflight.keys(),
  ]);
  const clients = [...tracked].map((ip) => {
    const profile = riskProfile(ip);
    const entry = state.blocks.get(ip);
    return {
      ip,
      risk: profile.score,
      signals: profile.signals,
      accounts: state.accounts.get(ip)?.size || 0,
      inflight: state.inflight.get(ip) || 0,
      blocked_until: entry ? entry.until : 0,
      block_reason: entry ? entry.reason : '',
    };
  }).sort((a, b) => (b.risk - a.risk) || (b.accounts - a.accounts));
  return {
    enforce: cfg.enforce,
    settings: clone(cfg),
    totals: { ...state.totals },
    inflight: Object.fromEntries(state.inflight),
    clients: clients.slice(0, 50),
    blocks: Object.fromEntries(state.blocks),
    events: state.events.slice(-40),
    now,
  };
}

/** The compact block /health exposes: enough to spot abuse without a login. */
export async function guardHealth() {
  const cfg = await guardSettings();
  const now = nowMs();
  const riskMs = Math.max(1, cfg.ban_risk.window_seconds) * 1000;
  let active = 0;
  for (const entry of state.blocks.values()) if (entry.until > now) active += 1;
  let risky = 0;
  for (const ip of [...state.risk.keys()]) if (riskScore(ip, now, riskMs)) risky += 1;
  let inflight = 0;
  for (const value of state.inflight.values()) inflight += value;
  return {
    enforce: cfg.enforce,
    max_requests_per_ip: cfg.max_requests_per_ip,
    max_requests_per_key: cfg.max_requests_per_key,
    max_accounts_per_ip: cfg.max_accounts_per_ip,
    blocked_ips: active,
    risky_ips: risky,
    inflight,
    denied_total: state.totals.denied,
  };
}

/** Test hook: forget in-process state without touching the files on disk. */
export function __resetForTests() {
  state.hits.clear();
  state.accounts.clear();
  state.inflight.clear();
  state.risk.clear();
  state.blocks.clear();
  state.events.length = 0;
  state.totals = { allowed: 0, denied: 0, blocked: 0 };
  state.settingsCache = { mtime: null, at: 0, value: null };
  memorySettings = null;
}
