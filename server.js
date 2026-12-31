// Hevy Adaptive Session — OAuth BFF (registered & deployed 2026-12-16; own-account
// OAuth -> diagnosis -> approved write-back -> read-back verify -> undo verified
// on labelled synthetic seed data). Zero dependencies, Node >= 20.
// Confidential-client OAuth: client_secret and tokens live server-side only.
// Single-instance deployment: durable JSON store + in-process write locks.
'use strict';
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// ---------- config (env only; fail closed in production) ----------
const env = process.env;
const CFG = {
  port: +(env.PORT || 8791), // matches registered localhost redirect
  prod: env.NODE_ENV === 'production',
  clientId: env.HEVY_CLIENT_ID || '',
  clientSecret: env.HEVY_CLIENT_SECRET || '',
  redirectUri: env.HEVY_REDIRECT_URI || '', // exact HTTPS callback registered with Hevy
  authBase: env.HEVY_AUTH_BASE || 'https://hevy.com', // override only for mock tests
  apiBase: env.HEVY_API_BASE || 'https://api.hevyapp.com',
  scopes: (env.HEVY_SCOPES || 'read-workout modify-workout read-routine modify-routine read-exercise read-profile').split(/\s+/), // as registered 2026-12-16
  // TODO-verify: whether/how scopes are passed on the authorize URL (spec lists
  // client_id/redirect_uri/state only). Default: do not send scope param.
  sendScopeParam: env.HEVY_SEND_SCOPE_PARAM === '1',
  tokenKeyB64: env.TOKEN_ENCRYPTION_KEY || '', // base64 32 bytes, from secret store
  publicOrigin: env.PUBLIC_ORIGIN || '', // e.g. https://app.example.com (Origin check)
  tlsCert: env.TLS_CERT_FILE || '', tlsKey: env.TLS_KEY_FILE || '', // local HTTPS / self-hosted
  storeFile: env.STORE_FILE || '', // durable JSON store (single instance); empty = memory only
  secretFile: env.HEVY_SECRET_FILE || '', // setup-written client secret (600); loaded if env secret absent
  setupTokenHash: env.HEVY_SETUP_TOKEN_HASH || '', // sha256 hex of one-time setup code
  setupExpiresAt: +(env.HEVY_SETUP_EXPIRES_AT || 0), // epoch ms
  seedEnabled: env.HEVY_SEED_ENABLED === '1', // own-account test-data seeding, off by default
  seedUsername: env.HEVY_SEED_USERNAME || '', // if set, only this Hevy username may seed
};
// Load setup-written secret (hot-reload target). Never log the value.
function loadSecretFile() {
  if (!CFG.secretFile || !fs.existsSync(CFG.secretFile)) return false;
  try {
    for (const line of fs.readFileSync(CFG.secretFile, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^HEVY_CLIENT_SECRET=(.*)$/);
      if (m && m[1].trim()) { CFG.clientSecret = m[1].trim(); return true; }
    }
  } catch { /* fail closed below */ }
  return false;
}
loadSecretFile();
const setupPending = () => !CFG.clientSecret && !!CFG.setupTokenHash && CFG.setupExpiresAt > Date.now();
if (CFG.prod) {
  for (const k of ['clientId', 'redirectUri', 'tokenKeyB64', 'publicOrigin'])
    if (!CFG[k]) throw new Error(`missing required env for production: ${k}`);
  if (!CFG.clientSecret && !setupPending()) throw new Error('missing required env for production: clientSecret');
  if (!CFG.redirectUri.startsWith('https://')) throw new Error('redirect URI must be HTTPS');
}
const tokenKey = CFG.tokenKeyB64
  ? Buffer.from(CFG.tokenKeyB64, 'base64')
  : crypto.randomBytes(32); // dev/test only: tokens die with the process
if (tokenKey.length !== 32) throw new Error('TOKEN_ENCRYPTION_KEY must decode to 32 bytes');

// ---------- crypto helpers ----------
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const rand = n => crypto.randomBytes(n).toString('base64url');
function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', tokenKey, iv);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), ct].map(b => b.toString('base64url')).join('.');
}
function decrypt(blob) {
  const [iv, tag, ct] = blob.split('.').map(s => Buffer.from(s, 'base64url'));
  const d = crypto.createDecipheriv('aes-256-gcm', tokenKey, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
}
const timingEq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

// ---------- store (interface; swap for durable DB in production) ----------
// Tables: users(hevyUserId -> {encAccess, encRefresh, expiresAt, username, disconnected}),
// sessions(sha256(sessionId) -> {hevyUserId|null, csrf, createdAt}),
// oauthStates(sha256(state) -> {preSessionHash, expiresAt}),
// applies(applyId -> {hevyUserId, routineId, snapshot, postHash, status, createdAt})
const store = { users: new Map(), sessions: new Map(), states: new Map(), applies: new Map(), seeds: new Map() };
// Optional durable store: tokens stay AES-GCM encrypted inside; atomic replace.
// Single-instance only — multi-instance needs a real DB (see DESIGN.md).
function persist() {
  if (!CFG.storeFile) return;
  const data = JSON.stringify(Object.fromEntries(Object.entries(store).map(([k, v]) => [k, [...v]])));
  fs.mkdirSync(path.dirname(CFG.storeFile), { recursive: true });
  const tmp = CFG.storeFile + '.tmp';
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, CFG.storeFile);
}
if (CFG.storeFile && fs.existsSync(CFG.storeFile)) {
  try {
    const data = JSON.parse(fs.readFileSync(CFG.storeFile, 'utf8'));
    for (const k of Object.keys(store)) for (const [key, val] of data[k] || []) store[k].set(key, val);
    const now = Date.now();
    for (const [k, v] of store.states) if (v.expiresAt < now) store.states.delete(k);
  } catch (e) { console.error('store load failed, starting empty:', e.message); }
}
const audit = (event, fields = {}) => { persist();
  console.log(JSON.stringify({ t: new Date().toISOString(), event, ...fields })); }; // never tokens/payloads

// ---------- Hevy upstream ----------
async function upstream(url, opts = {}, { retryGet = false } = {}) {
  const tries = retryGet ? 3 : 1; // never auto-retry writes
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(10_000) });
      if (retryGet && (r.status === 429 || r.status >= 500) && i < tries - 1) {
        await new Promise(res => setTimeout(res, 300 * 2 ** i + Math.random() * 200));
        continue;
      }
      return r;
    } catch (e) { lastErr = e; if (i < tries - 1) await new Promise(res => setTimeout(res, 300 * 2 ** i)); }
  }
  throw lastErr || new Error('upstream failed');
}
async function tokenRequest(form) {
  const r = await upstream(`${CFG.authBase}/api/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CFG.clientId, client_secret: CFG.clientSecret, ...form }),
  });
  if (!r.ok) throw Object.assign(new Error(`token endpoint ${r.status}`), { status: r.status });
  return r.json(); // {access_token, refresh_token, expires_in, user_id, username, ...} TODO-verify field names
}
function saveTokens(hevyUserId, tok, username) {
  store.users.set(hevyUserId, {
    encAccess: encrypt(tok.access_token),
    encRefresh: encrypt(tok.refresh_token),
    expiresAt: Date.now() + (tok.expires_in || 3600) * 1000,
    username: username || store.users.get(hevyUserId)?.username || null,
    disconnected: false,
  });
  persist();
}
// Single-flight refresh per user; rotated refresh token persisted BEFORE the new
// access token is used. Failure => disconnected, reconnect CTA, no retry loop.
const refreshLocks = new Map();
async function accessToken(hevyUserId) {
  const u = store.users.get(hevyUserId);
  if (!u || u.disconnected) throw Object.assign(new Error('not connected'), { status: 401 });
  if (Date.now() < u.expiresAt - 60_000) return decrypt(u.encAccess);
  if (!refreshLocks.has(hevyUserId)) {
    refreshLocks.set(hevyUserId, (async () => {
      try {
        const tok = await tokenRequest({ grant_type: 'refresh_token', refresh_token: decrypt(u.encRefresh) });
        saveTokens(hevyUserId, tok); // atomic persist of rotation first
        audit('token_refreshed', { user: sha256(hevyUserId).slice(0, 8) });
        return decrypt(store.users.get(hevyUserId).encAccess);
      } catch (e) {
        u.disconnected = true; persist();
        audit('token_refresh_failed', { user: sha256(hevyUserId).slice(0, 8) });
        throw Object.assign(new Error('session expired, reconnect Hevy'), { status: 401 });
      } finally { refreshLocks.delete(hevyUserId); }
    })());
  }
  return refreshLocks.get(hevyUserId);
}
async function hevyApi(hevyUserId, method, p, body) {
  const tok = await accessToken(hevyUserId);
  const r = await upstream(`${CFG.apiBase}${p}`, {
    method,
    headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  }, { retryGet: method === 'GET' });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* keep null */ }
  return { status: r.status, json };
}

// ---------- routine canonicalisation / write safety ----------
// TODO-verify field asymmetries on first real account (secondary refs):
// strip response-only index/rpe, map supersets_id -> superset_id, full-replace PUT.
function writableRoutine(routine) {
  const src = routine.routine || routine;
  const strip = (obj, keys) => { const o = JSON.parse(JSON.stringify(obj || {}));
    for (const k of keys) delete o[k]; return o; };
  const out = strip(src, ['id','created_at','updated_at','user_id']);
  out.exercises = (src.exercises || []).map(ex => {
    const e = strip(ex, ['id','index','title','supersets_id']);
    if (ex.supersets_id != null && e.superset_id == null) e.superset_id = ex.supersets_id;
    e.sets = (ex.sets || []).map(set => strip(set, ['id','index','rpe']));
    return e;
  });
  return out;
}
const canonicalHash = obj => sha256(JSON.stringify(obj));
// Server-enforced lever bounds (mirror P2 validateLeverBound; reps/weight only in v1).
function validateChange(routine, change) {
  if (!change || !Number.isInteger(change.exerciseIndex) || change.exerciseIndex < 0) return 'invalid exercise index';
  const ex = routine.exercises[change.exerciseIndex];
  if (!ex) return 'exercise not found';
  if (ex.exercise_template_id !== change.exerciseTemplateId) return 'exercise mismatch (routine changed?)';
  if (!['reps', 'weight_kg'].includes(change.field)) return 'unsupported field';
  if (!Array.isArray(change.setIndexes) || !change.setIndexes.length ||
      change.setIndexes.some(i => !Number.isInteger(i) || i < 0) ||
      new Set(change.setIndexes).size !== change.setIndexes.length) return 'invalid set indexes';
  for (const i of change.setIndexes) {
    const s = ex.sets[i];
    if (!s || s.type !== 'normal') return 'only normal working sets may change';
    if (s[change.field] !== change.from) return 'current value differs from preview (regenerate)';
  }
  if (change.field === 'reps') {
    if (!Number.isInteger(change.from) || !Number.isInteger(change.to) ||
        Math.abs(change.to - change.from) !== 1) return 'reps step must be exactly 1';
  } else {
    if (typeof change.from !== 'number' || !Number.isFinite(change.from) ||
        typeof change.to !== 'number' || !Number.isFinite(change.to)) return 'weight values must be finite numbers';
    const d = Math.abs(change.to - change.from);
    if (!(d > 0) || !(change.from > 0) || !(change.to > change.from) || d > Math.min(2.5, change.from * 0.05) + 1e-9) return 'weight step exceeds min(2.5kg, 5%)';
  }
  return null;
}
function applyChange(routine, change) {
  const out = JSON.parse(JSON.stringify(routine));
  for (const i of change.setIndexes) out.exercises[change.exerciseIndex].sets[i][change.field] = change.to;
  return out;
}
// Diff guard: exactly the intended fields differ, nothing else.
function diffOnlyIntended(before, after, change) {
  const expected = applyChange(before, change);
  return canonicalHash(expected) === canonicalHash(after);
}


// ---------- real-data plateau diagnosis (pure; unit-tested) ----------
const epley = (w, r) => w * (1 + r / 30);
function normalizeWorkouts(json) {
  const arr = Array.isArray(json) ? json : (json?.workouts || []);
  return arr.filter(w => w && Array.isArray(w.exercises));
}
function normalizeRoutines(json) {
  const arr = Array.isArray(json) ? json : (json?.routines || (json?.routine ? [json.routine] : []));
  return arr.filter(r => r && Array.isArray(r.exercises));
}
const reviewCaps = { workouts: { pageSize: 10, maxItems: 200 }, routines: { pageSize: 10, maxItems: 50 } };
async function fetchAllPages(fetchPage, kind) {
  const cap = reviewCaps[kind];
  if (!cap) throw new Error('unsupported pagination collection');
  const items = []; let pages = 0, truncated = false;
  const maxPages = Math.ceil(cap.maxItems / cap.pageSize);
  const resultFn = (ok, status = null) => ({ ok, ...(ok ? { data: items } : {}),
    ...(status == null ? {} : { status }),
    coverage: { pages, items: items.length, truncated, pageSize: cap.pageSize } });
  for (let page = 1; page <= maxPages; page++) {
    const result = await fetchPage(page, cap.pageSize);
    if (result?.status !== 200) return { ...resultFn(false, result?.status || 0) };
    const batch = kind === 'workouts' ? normalizeWorkouts(result.json) : normalizeRoutines(result.json);
    pages++;
    items.push(...batch.slice(0, cap.maxItems - items.length));
    if (batch.length > cap.pageSize || items.length >= cap.maxItems && batch.length >= cap.pageSize) {
      truncated = true; break;
    }
    if (batch.length < cap.pageSize) break;
    if (page === maxPages) truncated = true;
  }
  return resultFn(true);
}
function normalizeTitle(s) { return String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
function exerciseIds(record) { return new Set((record?.exercises || []).map(e => String(e.exercise_template_id || '')).filter(Boolean)); }
function matchWorkoutsToRoutine(workouts, routine) {
  const rid = String(routine?.id ?? '');
  const routineTitle = normalizeTitle(routine?.title);
  const planned = exerciseIds(routine);
  return workouts.map(workout => {
    const wid = String(workout.id ?? '');
    const workoutRoutineId = String(workout.routine_id ?? workout.routineId ?? workout.routine?.id ?? '');
    const overlap = exerciseIds(workout);
    const overlapRatio = planned.size ? [...planned].filter(id => overlap.has(id)).length / planned.size : 0;
    const titleEqual = !!routineTitle && normalizeTitle(workout.title) === routineTitle;
    if (rid && workoutRoutineId === rid) return { workoutId: wid || null, status: 'Confirmed', reason: 'routine_id equals selected routine id', overlap: +overlapRatio.toFixed(3) };
    if (titleEqual && overlapRatio >= 0.5) {
      const alternatives = workouts.filter(other => other !== workout && normalizeTitle(other.title) === normalizeTitle(workout.title) && exerciseIds(other).size && [...exerciseIds(other)].some(id => overlap.has(id)));
      return { workoutId: wid || null, status: alternatives.length ? 'Ambiguous' : 'Estimated', reason: alternatives.length ? 'multiple workouts are plausible for this routine' : 'normalized title matches and exercise-template overlap is at least 0.5', overlap: +overlapRatio.toFixed(3) };
    }
    return { workoutId: wid || null, status: 'Unmatched', reason: 'no routine id match or supported title and exercise overlap', overlap: +overlapRatio.toFixed(3) };
  });
}
function metric(value, sample, rule, limitations) { return { value, sample, rule, limitations }; }
function reviewDate(w) { const t = Date.parse(w.start_time || w.created_at || w.updated_at || ''); return Number.isFinite(t) ? t : null; }
// Read-only next-session evidence for accounts with no usable routine.
// Never infers a routine and never writes. Same abstention discipline as
// the routine review: insufficient comparable evidence => no decision.
function nextSessionEvidence(workouts, opts = {}) {
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  const truncated = !!opts.truncated;
  const byTpl = new Map();
  for (const w of workouts || []) {
    const t = reviewDate(w);
    if (t == null || t > now) continue;
    const perWorkout = new Map();
    for (const ex of w.exercises || []) {
      const tpl = String(ex.exercise_template_id || '');
      if (!tpl) continue;
      let best = null, normalSets = 0;
      for (const set of ex.sets || []) {
        if (set.type && set.type !== 'normal') continue;
        const weight = Number(set.weight_kg), reps = Number(set.reps);
        if (!(weight > 0) || !(reps > 0)) continue;
        normalSets++;
        const est = epley(weight, reps);
        if (!best || est > best.e1rm) best = { e1rm: est, weightKg: weight, reps };
      }
      if (!best) continue;
      const prev = perWorkout.get(tpl);
      if (!prev || best.e1rm > prev.best.e1rm) {
        perWorkout.set(tpl, { title: ex.title || tpl, best, normalSets: (prev?.normalSets || 0) + normalSets });
      } else prev.normalSets += normalSets;
    }
    for (const [tpl, item] of perWorkout) {
      if (!byTpl.has(tpl)) byTpl.set(tpl, { templateId: tpl, title: item.title, sessions: [] });
      const entry = byTpl.get(tpl);
      if (item.title && item.title !== tpl) entry.title = item.title;
      entry.sessions.push({ t, date: new Date(t).toISOString().slice(0, 10),
        e1rm: +item.best.e1rm.toFixed(1), topWeightKg: item.best.weightKg,
        topReps: item.best.reps, normalSets: item.normalSets });
    }
  }
  const items = [...byTpl.values()].map(entry => {
    const sessions = entry.sessions.sort((a, b) => a.t - b.t).slice(-4);
    const latest = sessions[sessions.length - 1];
    const prior = sessions.slice(0, -1);
    const spanDays = sessions.length > 1 ? Math.round((latest.t - sessions[0].t) / 86400000) : 0;
    const ageDays = Math.round((now - latest.t) / 86400000);
    const priorMean = prior.length ? prior.reduce((n, s) => n + s.e1rm, 0) / prior.length : null;
    const changePct = priorMean ? +(((latest.e1rm / priorMean) - 1) * 100).toFixed(1) : null;
    const priorTopReps = prior.map(s => s.topReps).sort((a, b) => a - b);
    const priorMedianReps = priorTopReps.length ? priorTopReps[Math.floor(priorTopReps.length / 2)] : null;
    let decision, reason, suggestedStepKg = null;
    if (sessions.length < 3) {
      decision = 'insufficient_evidence';
      reason = `Only ${sessions.length} comparable weighted session(s) recorded; at least 3 are required.`;
    } else if (ageDays > 56) {
      decision = 'insufficient_evidence';
      reason = `Latest comparable session was ${ageDays} days ago (${latest.date}); evidence older than 56 days is not used for a next-session call.`;
    } else if (!truncated && spanDays >= 14 && changePct !== null && changePct >= 5 &&
        latest.topReps >= priorMedianReps &&
        !(prior.length && latest.e1rm < prior[prior.length - 1].e1rm)) {
      const step = Math.min(2.5, Math.floor(latest.topWeightKg * 0.05 * 2) / 2);
      if (step >= 0.5) {
        decision = 'small_increase_justified';
        suggestedStepKg = step;
        reason = `Latest best-set estimate is ${changePct}% above the mean of the previous ${prior.length} comparable sessions over ${spanDays} days, with top-set reps not lower. Observed performance supports testing a small increase of +${step} kg if technique and effort were comparable.`;
      } else {
        decision = 'hold';
        reason = 'Observed performance rose, but the latest top weight is too light for a 0.5 kg step under the 5% cap, so the rule does not support an increase.';
      }
    } else {
      decision = 'hold';
      reason = truncated
        ? 'Workout coverage is truncated, so an increase is not supported from possibly incomplete history. Hold means only that this rule did not support an increase, not a safety judgement.'
        : (prior.length && latest.e1rm < prior[prior.length - 1].e1rm && changePct !== null && changePct >= 5)
          ? `Latest best-set estimate (${latest.e1rm}) is below the immediately previous comparable session (${prior[prior.length - 1].e1rm}), so an increase is not supported even though the latest estimate is ${changePct}% above the prior mean. Hold means only that this rule did not support an increase, not a safety judgement.`
        : spanDays < 14
          ? `Comparable sessions span only ${spanDays} day(s); at least 14 days are required before an increase can be supported. Hold means only that this rule did not support an increase, not a safety judgement.`
          : `Latest best-set estimate is ${changePct}% versus the mean of the previous ${prior.length} comparable sessions; the rule requires at least +5% with top-set reps not lower. Hold means only that this rule did not support an increase, not a safety judgement.`;
    }
    return { templateId: entry.templateId, title: entry.title, decision, reason,
      sessionsUsed: sessions.length, spanDays, latestDate: latest.date, ageDays,
      latestTopSet: { weightKg: latest.topWeightKg, reps: latest.topReps },
      changePctVsPrior: changePct, suggestedStepKg,
      sessions: sessions.map(({ date, e1rm, topWeightKg, topReps, normalSets }) =>
        ({ date, e1rm, topWeightKg, topReps, normalSets })) };
  }).sort((a, b) => (b.latestDate < a.latestDate ? -1 : b.latestDate > a.latestDate ? 1 : b.sessionsUsed - a.sessionsUsed))
    .slice(0, 6);
  return { readOnly: true, truncated, workoutsRead: (workouts || []).length, items,
    rule: 'Per exercise template, comparable sessions are workouts with at least one normal weighted set (weight and reps recorded); bodyweight and unweighted sets are excluded. A decision needs at least 3 comparable sessions and a latest session within 56 days. A small increase is supported only when sessions span at least 14 days, the latest best-set Epley estimate is at least 5% above the mean of the previous comparable sessions, the latest estimate is not below the immediately previous comparable session, top-set reps are not lower than the prior median, and workout coverage is not truncated. Suggested step is capped at the smaller of 2.5 kg and 5% of the latest top weight, rounded down to 0.5 kg.',
    limitations: ['Read-only evidence only: no routine is inferred and nothing can be written from this card.',
      'Estimates use the Epley formula on the best recorded normal set; they are not measured one-rep maxima.',
      'No effort/RPE, technique, readiness, recovery, sleep, heart-rate, HRV or diet data are available, so this cannot establish that an increase is safe or will succeed.',
      'Hold means only that this rule did not support an increase; it is not a safety or coaching judgement.'] };
}
function buildReview(workouts, routines, opts = {}) {
  const requestedRoutineId = String(opts.routineId ?? '');
  const routine = requestedRoutineId
    ? (routines.find(r => String(r.id ?? '') === requestedRoutineId) || null)
    : (routines[0] || null);
  const routineId = routine ? String(routine.id ?? '') : requestedRoutineId;
  const routineList = routines.map(r => ({ id: String(r.id ?? ''), title: r.title || '' }));
  const days = Math.min(90, Math.max(1, Number(opts.windowDays) || 28));
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  const start = now - days * 86400000, priorStart = start - days * 86400000;
  const matches = routine ? matchWorkoutsToRoutine(workouts, routine) : [];
  const matchById = new Map(matches.map(m => [m.workoutId, m]));
  const allWindow = workouts.filter(w => { const t = reviewDate(w); return t != null && t >= start && t <= now; });
  const current = allWindow.filter(w => matchById.get(String(w.id ?? ''))?.status === 'Confirmed');
  const prior = workouts.filter(w => { const t = reviewDate(w); return t != null && t >= priorStart && t < start && matchById.get(String(w.id ?? ''))?.status === 'Confirmed'; });
  const plannedByTemplate = new Map();
  for (const exercise of routine?.exercises || []) {
    const templateId = String(exercise.exercise_template_id || '');
    if (!templateId) continue;
    const count = (exercise.sets || []).filter(set => !set.type || set.type === 'normal').length;
    plannedByTemplate.set(templateId, (plannedByTemplate.get(templateId) || 0) + count);
  }
  const plannedSets = [...plannedByTemplate.values()].reduce((n, count) => n + count, 0);
  const completedSets = current.reduce((total, workout) => {
    const performedByTemplate = new Map();
    for (const exercise of workout.exercises || []) {
      const templateId = String(exercise.exercise_template_id || '');
      if (!plannedByTemplate.has(templateId)) continue;
      const done = (exercise.sets || []).filter(set => (!set.type || set.type === 'normal') && Number(set.reps) > 0).length;
      performedByTemplate.set(templateId, (performedByTemplate.get(templateId) || 0) + done);
    }
    return total + [...performedByTemplate].reduce((n, [templateId, count]) =>
      n + Math.min(count, plannedByTemplate.get(templateId)), 0);
  }, 0);
  const validCount = xs => xs.reduce((n, w) => n + w.exercises.reduce((m, e) => m + (e.sets || []).filter(s => (!s.type || s.type === 'normal') && Number(s.weight_kg) > 0 && Number(s.reps) > 0).length, 0), 0);
  const volume = xs => xs.reduce((n, w) => n + w.exercises.reduce((m, e) => m + (e.sets || []).reduce((q, s) => q + ((!s.type || s.type === 'normal') && Number(s.weight_kg) > 0 && Number(s.reps) > 0 ? Number(s.weight_kg) * Number(s.reps) : 0), 0), 0), 0);
  const currentN = validCount(current), priorN = validCount(prior);
  const evidence = matches.filter(m => m.status === 'Estimated' || m.status === 'Ambiguous').length;
  const coverage = opts.coverage || { workouts: { pages: 0, items: workouts.length, truncated: false, pageSize: null }, routines: { pages: 0, items: routines.length, truncated: false, pageSize: null } };
  const truncated = !!(coverage.workouts?.truncated || coverage.routines?.truncated);
  let readState = !routine ? 'routine_required' : evidence ? 'needs_confirmation' : truncated ? 'partial_coverage' : current.length < 2 ? 'insufficient_evidence' : 'ready';
  const limitations = ['Only Confirmed workout matches contribute to metrics; estimated and ambiguous matches require confirmation.'];
  const confirmedWorkouts = workouts.filter(w => matchById.get(String(w.id ?? ''))?.status === 'Confirmed');
  const proposals = [];
  if (readState === 'ready' && routine) {
    const diagnosis = diagnose(confirmedWorkouts, [routine]);
    const proposal = diagnosis.proposal;
    const evidenceItem = proposal && diagnosis.exercises.find(item => item.templateId === proposal.change.exerciseTemplateId);
    if (proposal && evidenceItem) {
      proposals.push({
        id: `real-${proposal.routineId}-${proposal.change.exerciseTemplateId}-${proposal.change.field}`,
        routineId: proposal.routineId,
        routineTitle: proposal.routineTitle,
        exerciseTitle: proposal.exerciseTitle,
        baselineHash: proposal.baselineHash,
        change: proposal.change,
        diff: proposal.diff,
        evidence: {
          sessions: evidenceItem.sessions,
          spanDays: evidenceItem.spanDays,
          slopePctPerWeek: evidenceItem.slopePctPerWeek,
          recentVsPriorPct: evidenceItem.recentVsPriorPct,
          verdict: evidenceItem.verdict
        }
      });
    }
  }
  return { readState, sessionState: 'connected', routines: routineList, selectedRoutine: routine ? { id: String(routine.id), title: routine.title || '' } : null, window: { days, start: new Date(start).toISOString(), end: new Date(now).toISOString(), priorStart: new Date(priorStart).toISOString() }, coverage, matches, metrics: {
    executionCoverage: metric(current.length ? +((current.length / Math.max(current.length, allWindow.length)) * 100).toFixed(1) : null, { workouts: current.length, workoutsInWindow: allWindow.length }, 'Selected Routine Match Share: Confirmed selected-routine workouts divided by valid-date workouts in the current window, as percent.', [...limitations, 'This is a selected-routine match share, not calendar adherence or a measure of effort.']),
    setCompletion: metric(current.length && plannedSets ? +((completedSets / (plannedSets * current.length)) * 100).toFixed(1) : null, { completedSets, plannedSetsPerWorkout: plannedSets, workouts: current.length }, 'Matched normal working sets with recorded reps, capped at planned sets per exercise template, divided by planned normal sets across Confirmed workouts.', [...limitations, 'Only matching exercise-template IDs count, and extra performed sets are excluded. A recorded set is treated as completed; partial reps and effort are unavailable.']),
    comparableVolumeTrend: metric(currentN && priorN ? +((volume(current) / currentN / (volume(prior) / priorN) - 1) * 100).toFixed(1) : null, { currentSets: currentN, priorSets: priorN }, 'Percent change in average recorded normal-set kg×reps versus the immediately preceding equal-length window.', [...limitations, 'Compares aggregate recorded kg×reps and does not normalize exercise variants or equipment.']),
    recordedProgress: metric(null, { recordedSets: currentN }, 'No progress estimate is emitted yet; value is reserved until comparable exercise-specific records are available.', [...limitations, 'Current implementation abstains because mixed exercise records are not safely comparable.'])
  }, matchingSummary: { confirmed: matches.filter(m => m.status === 'Confirmed').length, estimated: matches.filter(m => m.status === 'Estimated').length, ambiguous: matches.filter(m => m.status === 'Ambiguous').length, unmatched: matches.filter(m => m.status === 'Unmatched').length }, proposals,
    nextSessionEvidence: routine ? null : nextSessionEvidence(workouts, { now, truncated: !!coverage.workouts?.truncated }) };
}
function exerciseSeries(workouts) {
  const byTpl = new Map();
  for (const w of workouts) {
    const t = Date.parse(w.start_time || w.created_at || w.updated_at || '');
    if (!Number.isFinite(t)) continue;
    for (const ex of w.exercises) {
      const tpl = ex.exercise_template_id; if (!tpl) continue;
      let best = 0, bestReps = 0, nonBestReps = 0;
      for (const set of ex.sets || []) {
        if (set.type && set.type !== 'normal') continue;
        if (set.weight_kg > 0 && set.reps > 0) {
          const est = epley(set.weight_kg, set.reps);
          if (est > best) { nonBestReps += bestReps; best = est; bestReps = set.reps; }
          else nonBestReps += set.reps;
        }
      }
      if (!best) continue;
      if (!byTpl.has(tpl)) byTpl.set(tpl, { templateId: tpl, title: ex.title || tpl, points: [] });
      byTpl.get(tpl).points.push({ t, e1rm: best, nonBestReps });
    }
  }
  for (const v of byTpl.values()) v.points.sort((a, b) => a.t - b.t);
  return [...byTpl.values()];
}
function linSlopePctPerWeek(points) {
  const n = points.length, t0 = points[0].t;
  const xs = points.map(p => (p.t - t0) / 604800000), ys = points.map(p => p.e1rm);
  const mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0, den = 0;
  for (let i = 0; i < n; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
  if (!den || !my) return 0;
  return (num / den) / my * 100;
}
// Plateau: >=6 sessions over >=21 days, e1RM slope <= +0.5%/week and recent-3
// mean within +1.5% of prior-3 mean. Progressing: slope > +0.5%/week.
// Anything else / too little data => maintain (no write proposed).
function diagnose(workouts, routines) {
  const series = exerciseSeries(workouts).map(v => {
    const pts = v.points.slice(-8);
    const spanDays = pts.length > 1 ? (pts[pts.length - 1].t - pts[0].t) / 86400000 : 0;
    const slope = pts.length > 1 ? linSlopePctPerWeek(pts) : 0;
    const mean = a => a.reduce((x, y) => x + y.e1rm, 0) / a.length;
    const recent = pts.slice(-3), prior = pts.slice(-6, -3);
    const recentVsPriorPct = prior.length === 3 ? (mean(recent) / mean(prior) - 1) * 100 : null;
    // Completion-trend gate (2026-12-31 fix, Astra round-4 lever 2): mean
    // non-best-set reps in the recent 3 sessions vs the prior 3. A decline
    // of 10% or more blocks a plateau proposal even when the best set is
    // flat; single-set sessions carry no non-best evidence and skip the gate.
    const meanNb = a => a.reduce((x, y) => x + (y.nonBestReps || 0), 0) / a.length;
    const completionRecentVsPriorPct = (prior.length === 3 && meanNb(prior) > 0)
      ? (meanNb(recent) / meanNb(prior) - 1) * 100 : null;
    const completionDeclining = completionRecentVsPriorPct !== null && completionRecentVsPriorPct <= -10;
    let verdict = 'insufficient';
    if (pts.length >= 6 && spanDays >= 21) {
      verdict = (slope <= 0.5 && recentVsPriorPct !== null && recentVsPriorPct <= 1.5)
        ? (completionDeclining ? 'plateau-completion-declining' : 'plateau')
        : (slope > 0.5 ? 'progressing' : 'maintain');
    }
    return { templateId: v.templateId, title: v.title, sessions: pts.length,
      spanDays: Math.round(spanDays), slopePctPerWeek: +slope.toFixed(2),
      recentVsPriorPct: recentVsPriorPct === null ? null : +recentVsPriorPct.toFixed(2),
      completionRecentVsPriorPct: completionRecentVsPriorPct === null ? null : +completionRecentVsPriorPct.toFixed(2),
      latestE1rm: pts.length ? +pts[pts.length - 1].e1rm.toFixed(1) : null, verdict };
  }).sort((a, b) => b.sessions - a.sessions);
  const plateaus = series.filter(x => x.verdict === 'plateau');
  const plateau = plateaus[0];
  let proposal = null;
  for (const plateau of plateaus) { if (proposal) break;
    for (const routine of routines) {
      const writable = writableRoutine(routine);
      const idx = writable.exercises.findIndex(e => e.exercise_template_id === plateau.templateId);
      if (idx < 0) continue;
      const normalIdx = writable.exercises[idx].sets
        .map((set, i) => set.type === 'normal' ? i : -1).filter(i => i >= 0);
      if (!normalIdx.length) continue;
      const sets = normalIdx.map(i => writable.exercises[idx].sets[i]);
      const uniform = f => sets.every(x => x[f] != null && x[f] === sets[0][f]);
      let change = null;
      if (uniform('reps') && sets[0].reps < 20)
        change = { exerciseIndex: idx, exerciseTemplateId: plateau.templateId, field: 'reps',
          setIndexes: normalIdx, from: sets[0].reps, to: sets[0].reps + 1 };
      else if (uniform('weight_kg') && sets[0].weight_kg > 0) {
        const step = Math.min(2.5, Math.floor(sets[0].weight_kg * 0.05 * 2) / 2);
        if (step >= 0.5) change = { exerciseIndex: idx, exerciseTemplateId: plateau.templateId, field: 'weight_kg',
          setIndexes: normalIdx, from: sets[0].weight_kg, to: +(sets[0].weight_kg + step).toFixed(2) };
      }
      if (change && !validateChange(writable, change)) {
        proposal = { routineId: String(routine.id), routineTitle: writable.title || routine.title || '',
          exerciseTitle: plateau.title, baselineHash: canonicalHash(writable), change,
          diff: normalIdx.map(i => `Set ${i + 1}: ${change.field} ${change.from} -> ${change.to}`) };
        break;
      }
    }
  }
  const status = proposal ? 'plateau' : (plateau ? 'plateau-no-routine-match'
    : series.some(x => x.verdict === 'progressing') ? 'progressing'
    : series.some(x => x.sessions >= 6) ? 'maintain' : 'insufficient');
  return { status, maintain: !proposal, exercises: series.slice(0, 8), proposal,
    rule: 'Rule-based plateau signal (heuristic, not a coaching/medical judgement) = >=6 sessions over >=21 days, e1RM slope <= +0.5%/week, recent-3 within +1.5% of prior-3, and non-best-set completion not declining (recent-3 mean non-best reps within -10% of prior-3; a larger decline yields plateau-completion-declining and no proposal). Insufficient evidence => maintain, no write.' };
}

// ---------- own-account test-data seeding (explicitly labelled, cleanable) ----------
// Marker title on every seeded item; cleanup only touches marker items.
// Gate: HEVY_SEED_ENABLED=1 + connected session + CSRF (+ optional username allowlist).
const SEED_MARKER = '[TEST-DELETE-ME] Adaptive Session Seed 20261216';
function seedPlan(templateId, templateTitle, now = Date.now()) {
  const sets = [{ type: 'warmup', weight_kg: 40, reps: 8 },
    { type: 'normal', weight_kg: 60, reps: 5 }, { type: 'normal', weight_kg: 60, reps: 5 }];
  const routine = { title: SEED_MARKER + ' Routine',
    notes: 'Synthetic test data for Adaptive Session diagnosis/write-back/undo verification. Safe to delete.',
    exercises: [{ exercise_template_id: templateId, sets }] };
  // 8 weekly flat sessions 60x5 => plateau rule (>=6, >=21d, slope 0, recent=prior)
  const workouts = [49, 42, 35, 28, 21, 14, 7, 0].map(daysAgo => {
    const start = new Date(now - 3600e3 - daysAgo * 86400000);
    return { title: `${SEED_MARKER} Workout ${start.toISOString().slice(0, 10)}`,
      description: 'Synthetic test data. Safe to delete.', is_private: true,
      start_time: start.toISOString(), end_time: new Date(start.getTime() + 45 * 60000).toISOString(),
      exercises: [{ exercise_template_id: templateId,
        sets: [{ type: 'normal', weight_kg: 60, reps: 5 }] }] };
  });
  return { marker: SEED_MARKER, templateId, templateTitle, routine, workouts,
    expected: 'diagnosis plateau, proposal reps 5->6 on seeded routine, undo restores 5' };
}
async function findBenchTemplate(hevyUserId) {
  for (let pageNo = 1; pageNo <= 5; pageNo++) {
    const r = await hevyApi(hevyUserId, 'GET', `/v1/exercise_templates?page=${pageNo}&pageSize=100`);
    if (r.status !== 200) return null;
    const arr = r.json?.exercise_templates || r.json?.templates || (Array.isArray(r.json) ? r.json : []);
    const hits = arr.filter(t => /bench press/i.test(t.title || ''));
    const pick = hits.find(t => /barbell/i.test(t.title)) || hits[0];
    if (pick) return pick;
    if (arr.length < 100) break;
  }
  return null;
}
async function listMarkerItems(hevyUserId) {
  const routines = [], workouts = [];
  const rr = await hevyApi(hevyUserId, 'GET', '/v1/routines?page=1&pageSize=10');
  if (rr.status === 200) routines.push(...normalizeRoutines(rr.json).filter(r => (r.title || '').includes(SEED_MARKER)));
  for (let pageNo = 1; pageNo <= 5; pageNo++) {
    const r = await hevyApi(hevyUserId, 'GET', `/v1/workouts?page=${pageNo}&pageSize=10`);
    if (r.status !== 200) break;
    const batch = normalizeWorkouts(r.json);
    workouts.push(...batch.filter(w => (w.title || '').includes(SEED_MARKER)));
    if (batch.length < 10) break;
  }
  return { routines, workouts };
}
const extractId = (json, key) => String(json?.[key]?.id ?? json?.id ?? '');
// Seed UI is shown only while seeding is enabled AND the connected account is
// the allowlisted one (production: demo-user). Server-side gate still applies.
const seedUiVisible = (user, enabled = CFG.seedEnabled, allowed = CFG.seedUsername) =>
  !!(enabled && allowed && user && !user.disconnected && user.username === allowed);
function seedGate(req) {
  const s = getSession(req);
  const err = checkMutation(req, s);
  if (err) return { status: 403, error: err };
  if (!CFG.seedEnabled) return { status: 403, error: 'seeding disabled (set HEVY_SEED_ENABLED=1)' };
  const user = store.users.get(s.hevyUserId);
  if (CFG.seedUsername && user?.username !== CFG.seedUsername)
    return { status: 403, error: 'seeding not allowed for this account' };
  return { session: s };
}

// ---------- HTTP plumbing ----------
function send(res, status, body, headers = {}) {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': typeof body === 'string' ? 'text/html; charset=utf-8' : 'application/json',
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    'cache-control': 'no-store', ...headers,
  });
  res.end(data);
}
const cookie = (name, val, maxAge) =>
  `${name}=${val}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${(CFG.prod || CFG.tlsCert) ? '; Secure' : ''}`;
function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
function getSession(req) {
  const sid = parseCookies(req).sid;
  if (!sid) return null;
  const s = store.sessions.get(sha256(sid));
  return s ? { sid, ...s } : null;
}
function newSession(res, hevyUserId) {
  const sid = rand(32), csrf = rand(32);
  store.sessions.set(sha256(sid), { hevyUserId, csrf, createdAt: Date.now() }); persist();
  res.setHeader('set-cookie', cookie('sid', sid, 30 * 24 * 3600));
  return csrf;
}
async function readJson(req) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > 64 * 1024) throw new Error('body too large'); chunks.push(c); }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}
function checkMutation(req, session) {
  if (!session?.hevyUserId) return 'not connected';
  if (CFG.publicOrigin && req.headers.origin && req.headers.origin !== CFG.publicOrigin) return 'bad origin';
  if (!timingEq(req.headers['x-csrf-token'] || '', session.csrf)) return 'bad csrf token';
  return null;
}

// Read-only proxy allowlist — no generic open proxy, no other write route.
const ALLOW = [
  /^\/v1\/workouts(\?|$)/, /^\/v1\/workouts\/count(\?|$)/,
  /^\/v1\/exercise_history\/[\w-]+(\?|$)/,
  /^\/v1\/routines(\?|$)/, /^\/v1\/routines\/[\w-]+(\?|$)/,
  /^\/v1\/exercise_templates(\?|$)/,
];
function clampPageSize(p) {
  const u = new URL(p, 'http://x');
  const cap = u.pathname.includes('exercise_templates') ? 100 : 10;
  const ps = +(u.searchParams.get('pageSize') || cap);
  u.searchParams.set('pageSize', String(Math.min(Math.max(ps, 1), cap)));
  return u.pathname + u.search;
}

// Serialize writes per routine (apply/undo) to shrink the full-replace race window.
// TODO-verify: use ETag/If-Match conditional write if Hevy supports it; also add
// PKCE if supported (confidential client remains mandatory either way).
const writeLocks = new Map();
async function acquireWriteLock(key) {
  const prev = writeLocks.get(key) || Promise.resolve();
  let release; const cur = new Promise(r => release = r);
  writeLocks.set(key, prev.then(() => cur));
  await prev;
  return release; // caller releases on response finish (covers every return path)
}

// ---------- one-time client-secret setup ----------
let setupFailures = 0;
const setupRate = new Map(); // ip -> {n, until}
function setupPage(msg = '') {
  return '<!doctype html><meta name=viewport content="width=device-width,initial-scale=1">' +
  '<meta name=robots content=noindex><title>Hevy setup</title>' +
  '<main style="font-family:system-ui;max-width:520px;margin:40px auto;padding:0 16px">' +
  '<h1>Hevy client secret setup</h1><p>One-time setup. The secret goes directly to this server, is stored in a 600-permission file, and this page closes permanently after success.</p>' +
  (msg ? `<p style="color:#b00">${msg}</p>` : '') +
  '<form method=POST action=/setup>' +
  '<p><label>One-time setup code<br><input name=code type=password autocomplete=off required style="width:100%;padding:10px"></label></p>' +
  '<p><label>Hevy client secret<br><input name=secret type=password autocomplete=off required style="width:100%;padding:10px"></label></p>' +
  '<p><button style="padding:10px 18px">Save secret</button></p></form></main>';
}
async function readForm(req) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > 16 * 1024) throw new Error('body too large'); chunks.push(c); }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}
function writeSecretFile(secret) {
  if (!CFG.secretFile) throw new Error('secret file not configured');
  fs.mkdirSync(path.dirname(CFG.secretFile), { recursive: true, mode: 0o700 });
  const tmp = CFG.secretFile + '.tmp';
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeSync(fd, `HEVY_CLIENT_SECRET=${secret}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, CFG.secretFile);
  fs.chmodSync(CFG.secretFile, 0o600);
}


const HOME_PAGE = `<!doctype html><html lang=en><head><meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1"><title>Adaptive Session</title>
<style>
:root{--bg:#F7F7F4;--card:#fff;--ink:#11161D;--ink2:#1B222C;--text:#171A18;--mut:#5D645F;--blue:#2563EB;--amber:#F59E0B;--green:#16A34A;--line:#E5E7E0;--r:20px}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font-family:Inter,-apple-system,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif}
.wrap{max-width:480px;margin:0 auto;padding:20px 18px 40px}
.top{display:flex;justify-content:space-between;align-items:center;gap:12px;font-size:13px;color:var(--mut)}
.brand{font-weight:800;color:var(--text);font-size:16px;letter-spacing:-.02em}
.badge{display:inline-block;padding:4px 10px;border-radius:999px;font-size:11px;font-weight:700;letter-spacing:.06em}
.b-demo{background:#FEF3C7;color:#92400E}.b-amber{background:rgba(245,158,11,.18);color:#FBBF24}.b-green{background:#DCFCE7;color:#166534}.b-blue{background:#DBEAFE;color:#1E40AF}
h1{font-size:34px;line-height:1.08;letter-spacing:-.03em;margin:26px 0 8px}
.sub{color:var(--mut);font-size:16px;line-height:1.5;margin:0 0 22px}
.decision{background:var(--ink);color:#fff;border-radius:24px;padding:24px;box-shadow:0 18px 40px rgba(17,22,29,.22)}
.decision h2{font-size:27px;line-height:1.15;letter-spacing:-.02em;margin:12px 0 8px}
.evidence{color:#A7B0BA;font-size:14px;margin:0}
.rec{font-size:13px;font-weight:700;letter-spacing:.04em;color:#fff;margin:16px 0 0}
.seg{display:flex;background:var(--ink2);border-radius:14px;padding:4px;margin:10px 0 6px}
.seg button{flex:1;border:0;background:transparent;color:#A7B0BA;padding:12px 4px;min-height:48px;border-radius:11px;font:inherit;font-weight:700;font-size:14px;cursor:pointer}
.seg button.on{background:#fff;color:var(--ink)}
button:focus-visible,a:focus-visible,summary:focus-visible{outline:3px solid var(--blue);outline-offset:2px}
.why{font-size:14px;line-height:1.55;color:#D6DCE3;margin:12px 2px 20px}
.scope{font-size:12px;color:#A7B0BA;margin:14px 2px 0;line-height:1.5}
.btn{display:block;width:100%;border:0;border-radius:14px;padding:16px;min-height:52px;font:inherit;font-weight:800;font-size:16px;cursor:pointer;text-align:center;text-decoration:none}
.btn-blue{background:var(--blue);color:#fff}.btn-ghost{background:transparent;color:var(--mut);font-weight:600}
.btn:disabled{opacity:.5;cursor:default}
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--r);padding:20px;margin-top:16px}
.card h3{margin:0 0 4px;font-size:15px}.card p{margin:0;color:var(--mut);font-size:14px;line-height:1.55}
.card h2{margin:0 0 8px;font-size:18px;letter-spacing:-.01em}
.nums{display:flex;gap:12px;margin-top:16px}.num{flex:1;background:var(--bg);border-radius:14px;padding:14px;min-width:0}
.num b{display:block;font-size:20px;letter-spacing:-.02em;overflow-wrap:anywhere}.num span{font-size:12px;color:var(--mut)}
.ba{display:flex;align-items:center;gap:12px;margin-top:16px}
.ba .box{flex:1;background:var(--bg);border-radius:14px;padding:14px;text-align:center;min-width:0}
.ba .box b{display:block;font-size:19px;overflow-wrap:anywhere}.ba .box span{font-size:12px;color:var(--mut)}
.arrow{color:var(--blue);font-weight:900;font-size:20px}
.hidden{display:none}.note{font-size:12px;color:var(--mut);text-align:center;margin-top:22px;line-height:1.6}
.mono{font-family:ui-monospace,monospace;white-space:pre-wrap;font-size:13px}
.muted{color:var(--mut)}details{margin-top:14px}summary{cursor:pointer;font-weight:700;font-size:14px;padding:8px 0}
svg{width:100%;height:86px;margin-top:12px}
@media(max-width:390px){h1{font-size:30px}.decision{padding:20px}.ba{gap:8px}.nums{gap:8px}}
</style></head><body><div class=wrap>
<div class=top><span class=brand>Adaptive Session</span><span class="badge b-demo" id=topBadge>SYNTHETIC DEMO</span></div>
<h1>Make your next<br>session count.</h1>
<p class=sub>A clear signal. One considered change.<br>Your approval.</p>

<section class=decision id=screen-decision aria-live=polite>
<span class="badge b-amber" id=stateBadge>PLATEAU SIGNAL</span>
<h2 id=headline>Bench Press has a plateau signal.</h2>
<p class=evidence id=evidenceLine>8 sessions · 49 days · +0.00% / week estimated e1RM</p>
<p class=rec id=recLine>Recommended today: Maintain</p>
<div class=seg role=group aria-label="Today's training mode">
<button type=button data-mode=push aria-pressed=false>Push</button><button type=button data-mode=maintain class=on aria-pressed=true>Maintain</button><button type=button data-mode=lighter aria-pressed=false>Lighter</button>
</div>
<p class=why id=why></p>
<button class="btn btn-blue" id=primaryBtn type=button>Review 1 small change</button>
<p class=scope>Based on training records only. No sleep or heart-rate data, so no recovery score — just what your log can honestly say.</p>
</section>

<section class="card hidden" id=screen-review>
<span class="badge b-demo">BEFORE / AFTER</span>
<h3 style="margin-top:12px">Single-variable preview</h3>
<p id=reviewText>One change only. Nothing is written until you approve.</p>
<div class=ba><div class=box><span>Now</span><b id=baFrom>60 kg × 5</b><span id=baFromSub>working sets</span></div><div class=arrow aria-hidden=true>→</div><div class=box><span>Proposed</span><b id=baTo>60 kg × 6</b><span id=baToSub>working sets</span></div></div>
<p class=mono id=diffText style="margin-top:14px"></p>
<button class="btn btn-blue" id=approve type=button style="margin-top:18px">Approve &amp; write back to Hevy</button>
<button class="btn btn-ghost" id=notToday type=button>Not today</button>
<p id=writeStatus role=status></p>
</section>

<section class="card hidden" id=screen-done>
<span class="badge b-green" id=doneBadge>✓ VERIFIED</span>
<h3 style="margin-top:12px" id=doneTitle>Written to your routine</h3>
<p id=doneText></p>
<button class="btn btn-blue" id=undo type=button style="margin-top:18px">Undo verified change</button>
<p id=undoStatus role=status></p>
</section>

<section class=card id=evidenceCard>
<h3>Why we think so</h3><p id=evidenceText>Rule-based plateau signal from training history. Heuristic only — not a coaching judgement.</p>
<svg id=demoChart viewBox="0 0 320 86" preserveAspectRatio=none role=img aria-label="Synthetic demo trend, flat estimated one-rep max"><polyline points="8,58 52,52 96,55 140,50 184,53 228,51 272,52 312,52" fill=none stroke="#F59E0B" stroke-width=3 stroke-linecap=round/><line x1=8 y1=74 x2=312 y2=74 stroke="#E5E7E0"/></svg>
<div class=nums><div class=num><b id=numSessions>8</b><span>sessions</span></div><div class=num><b id=numDays>49</b><span>days</span></div><div class=num><b id=numSlope>+0.00%</b><span>est. e1RM / week</span></div></div>
<details><summary>Evidence and rule</summary>
<p id=ruleText style="margin-top:8px"></p>
<div id=exerciseList></div>
<p id=realData style="margin-top:10px"></p>
</details>
</section>

<section class=card id=connectCard>
<h2>Step 1: Synthetic demo</h2>
<p>Demo data only, simulated write-back and undo. Nothing is written to any Hevy account.</p>
<h2 style="margin-top:18px">Step 2: Connect your Hevy account</h2>
<p id=conn>Checking connection…</p>
<p id=connectRow hidden><a class="btn btn-blue" href="/auth/hevy/start">Connect Hevy</a></p>
</section>

<section id=seedCard hidden class=card><h2>Seed test data (own account only)</h2>
<p class=muted>Labelled synthetic data ([TEST-DELETE-ME]) for verifying diagnosis, write-back and undo. Dry-run writes nothing; cleanup deletes only marker-labelled items.</p>
<p><button id=seedDry type=button>Seed dry-run</button> <button id=seedRun type=button>Seed test data</button>
<button id=seedCleanup type=button>Cleanup seed data</button></p>
<p id=seedStatus role=status></p><pre id=seedResult class=mono></pre></section>
<p class=note>Independent app · connects to Hevy<br>Your approval is required for any real change.</p>
</div>
<script>
const $=id=>document.getElementById(id);
let csrf=null,proposal=null,applyId=null,isDemo=true,recommended='maintain',viewed='maintain',focusEx=null,diag=null,busy=false;
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const cap=s=>s.charAt(0).toUpperCase()+s.slice(1);
const fmtSlope=v=>(v>0?'+':'')+Number(v||0).toFixed(2)+'%';
async function jget(u){const r=await fetch(u);const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||('HTTP '+r.status));return j;}
async function jpost(u,body){const r=await fetch(u,{method:'POST',headers:{'content-type':'application/json','x-csrf-token':csrf},body:JSON.stringify(body)});
const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||('HTTP '+r.status));return j;}
// Daily decision precedence (frontend-only, backend API unchanged):
// 1 decline signal on focus exercise => Lighter; 2 progressing => Push;
// 3 plateau/insufficient/maintain/no-match => Maintain. Only a real proposal
// from /api/diagnosis can lead to a write; Push/Lighter never invent an edit.
function pickFocus(d){
 const ex=d.exercises||[];
 if(d.proposal){const hit=ex.find(x=>x.title===d.proposal.exerciseTitle);if(hit)return hit;}
 return ex.find(x=>x.verdict==='plateau')||ex.find(x=>x.verdict==='progressing')||ex[0]||null;
}
function deriveMode(d,ex){
 if(!ex||d.status==='insufficient')return'maintain';
 if(ex.slopePctPerWeek<=-1||(ex.recentVsPriorPct!==null&&ex.recentVsPriorPct<=-3))return'lighter';
 if(d.status==='progressing'||ex.verdict==='progressing')return'push';
 return'maintain';
}
function whyCopy(mode){
 const title=focusEx?focusEx.title:'Your training';
 if(mode==='push')return'Today: <b>push</b> means continue your plan as written. '+esc(title)+' is progressing, so no routine edit is proposed — progress is earned, not forced.';
 if(mode==='lighter')return'Today: <b>lighter</b>. '+esc(title)+' is trending down in your log, so easing off protects the next session. No recovery score is claimed.';
 if(diag&&diag.status==='insufficient')return'Today: <b>maintain</b>. Not enough history yet — we need at least 6 sessions over 21 days before any signal is honest. No write proposed.';
 if(diag&&diag.status==='plateau-no-routine-match')return'Today: <b>maintain</b>. A plateau signal exists, but no matching routine was found to edit, so nothing can be written. Keep your plan.';
 if(proposal)return'Today: <b>maintain</b> your session. Your top set has not moved, so we change one small thing — not the whole plan.';
 return'Today: <b>maintain</b>. Keep your current plan; the evidence does not justify a change today.';
}
function renderWhy(){
 let html=whyCopy(viewed);
 if(viewed!==recommended)html+=' <span>(You are viewing '+cap(viewed)+'; the recommendation from your log is '+cap(recommended)+'.)</span>';
 $('why').innerHTML=html;
 document.querySelectorAll('.seg button').forEach(b=>{const on=b.dataset.mode===viewed;b.classList.toggle('on',on);b.setAttribute('aria-pressed',on?'true':'false');});
}
function show(id){['screen-decision','screen-review','screen-done'].forEach(s=>$(s).classList.toggle('hidden',s!==id));window.scrollTo({top:0,behavior:'smooth'});}
function renderDecision(d,demo){
 diag=d;isDemo=!!demo;proposal=d.proposal||null;focusEx=pickFocus(d);
 recommended=deriveMode(d,focusEx);viewed=recommended;
 $('topBadge').textContent=isDemo?'SYNTHETIC DEMO':'CONNECTED';
 $('topBadge').className='badge '+(isDemo?'b-demo':'b-green');
 const badge=$('stateBadge');
 if(recommended==='lighter'){badge.textContent='TRENDING DOWN';badge.className='badge b-amber';}
 else if(recommended==='push'){badge.textContent='PROGRESSING';badge.className='badge b-green';}
 else if(d.status==='plateau'||d.status==='plateau-no-routine-match'){badge.textContent='PLATEAU SIGNAL';badge.className='badge b-amber';}
 else if(d.status==='insufficient'){badge.textContent='NOT ENOUGH HISTORY';badge.className='badge b-blue';}
 else{badge.textContent='MAINTAIN';badge.className='badge b-blue';}
 const title=focusEx?focusEx.title:'Your training';
 $('headline').textContent=recommended==='lighter'?title+' is trending down. Take it lighter.'
  :recommended==='push'?title+' is progressing. Keep pushing.'
  :d.status==='insufficient'?'Not enough history yet.'
  :(d.status==='plateau'||d.status==='plateau-no-routine-match')?title+' has a plateau signal.'
  :'Keep your current plan.';
 $('evidenceLine').textContent=focusEx?focusEx.sessions+' sessions · '+focusEx.spanDays+' days · '+fmtSlope(focusEx.slopePctPerWeek)+' / week estimated e1RM'
  :'Connect Hevy or try the synthetic demo.';
 $('recLine').textContent='Recommended today: '+cap(recommended);
 $('primaryBtn').hidden=!proposal;
 $('primaryBtn').textContent='Review 1 small change';
 $('numSessions').textContent=focusEx?focusEx.sessions:'—';
 $('numDays').textContent=focusEx?focusEx.spanDays:'—';
 $('numSlope').textContent=focusEx?fmtSlope(focusEx.slopePctPerWeek):'—';
 $('demoChart').style.display=isDemo?'':'none';
 $('evidenceText').textContent=isDemo?'Synthetic demo data. Flat estimated one-rep max, same weight, same reps.'
  :'Rule-based plateau signal from your Hevy training history. Heuristic only — not a coaching judgement.'+(focusEx&&focusEx.latestE1rm?' Latest estimated e1RM: '+focusEx.latestE1rm+' kg.':'');
 $('ruleText').textContent=d.rule||'';
 $('exerciseList').innerHTML=(d.exercises||[]).map(x=>'<p style="margin-top:8px">'+esc(x.title)+': '+x.sessions+' sessions over '+x.spanDays+' days, slope '+fmtSlope(x.slopePctPerWeek)+'/week, recent vs prior '+(x.recentVsPriorPct===null?'n/a':fmtSlope(x.recentVsPriorPct))+' — '+esc(x.verdict)+'</p>').join('');
 renderWhy();show('screen-decision');
}
const DEMO={status:'plateau',maintain:false,proposal:{routineTitle:'Demo routine',exerciseTitle:'Bench Press',
 change:{field:'reps',from:5,to:6,setIndexes:[1,2]},diff:['Set 2: reps 5 -> 6','Set 3: reps 5 -> 6']},
 exercises:[{title:'Bench Press',sessions:8,spanDays:49,slopePctPerWeek:0,recentVsPriorPct:0,latestE1rm:70,verdict:'plateau'}],
 rule:'Synthetic demo. Rule-based plateau signal = >=6 sessions over >=21 days, e1RM slope <= +0.5%/week, recent-3 within +1.5% of prior-3.'};
document.querySelectorAll('.seg button').forEach(b=>b.onclick=()=>{viewed=b.dataset.mode;renderWhy();});
$('primaryBtn').onclick=()=>{
 if(!proposal)return;
 const c=proposal.change,n=(c.setIndexes||[]).length;
 $('reviewText').textContent=(isDemo?'Synthetic demo. ':'')+'One change only in '+proposal.routineTitle+' / '+proposal.exerciseTitle+'. Nothing is written until you approve.';
 if(c.field==='reps'){$('baFrom').textContent=c.from+' reps';$('baTo').textContent=c.to+' reps';}
 else{$('baFrom').textContent=c.from+' kg';$('baTo').textContent=c.to+' kg';}
 $('baFromSub').textContent=n+' working set'+(n===1?'':'s');
 $('baToSub').textContent=n+' working set'+(n===1?'':'s');
 $('diffText').textContent=(proposal.diff||[]).join('\\n');
 $('approve').textContent=isDemo?'Approve (simulated)':'Approve & write back to Hevy';
 $('writeStatus').textContent='';show('screen-review');
};
$('notToday').onclick=()=>show('screen-decision');
$('approve').onclick=async()=>{
 if(!proposal||busy)return;busy=true;$('approve').disabled=true;$('writeStatus').textContent=isDemo?'Simulating write-back…':'Writing and verifying…';
 try{
  if(isDemo){applyId='demo';}
  else{const r=await jpost('/api/apply',{routineId:proposal.routineId,baselineHash:proposal.baselineHash,change:proposal.change});applyId=r.applyId;}
  $('doneBadge').textContent=isDemo?'✓ DEMO VERIFIED':'✓ VERIFIED';
  $('doneTitle').textContent=isDemo?'Simulated write complete':'Written to your routine';
  $('doneText').textContent=proposal.exerciseTitle+' change applied'+(isDemo?' in the synthetic demo only. Nothing was written to Hevy.':'. Undo restores the previous routine exactly.');
  $('undo').textContent=isDemo?'Undo (simulated)':'Undo verified change';
  $('undo').disabled=false;$('undoStatus').textContent='';show('screen-done');
 }catch(e){$('writeStatus').textContent='Write not verified: '+e.message+'. The proposed change is still shown — you can retry.';}
 busy=false;$('approve').disabled=false;
};
$('undo').onclick=async()=>{
 if(!applyId||busy)return;busy=true;$('undo').disabled=true;$('undoStatus').textContent=isDemo?'Simulating undo…':'Undoing and verifying…';
 try{
  if(!isDemo)await jpost('/api/undo',{applyId});
  $('doneBadge').textContent=isDemo?'✓ DEMO UNDONE':'✓ UNDO VERIFIED';
  $('doneTitle').textContent='Change undone';
  $('doneText').textContent='Your previous routine is restored.';$('undoStatus').textContent='Undo verified.';
 }catch(e){$('undoStatus').textContent='Undo failed: '+e.message;$('undo').disabled=false;}
 busy=false;
};
async function load(){
 renderDecision(DEMO,true);
 const s=await jget('/api/session');
 if(!s.connected){$('conn').textContent='Not connected yet. The demo above uses synthetic data only.';$('connectRow').hidden=false;return;}
 csrf=s.csrf;$('conn').textContent='Connected'+(s.username?(' as '+s.username):'');
 $('connectRow').hidden=true;$('seedCard').hidden=!s.seedUi;
 try{
  const [wo,ro]=await Promise.all([jget('/api/hevy/v1/workouts?page=1&pageSize=10'),jget('/api/hevy/v1/routines?page=1&pageSize=10')]);
  const workouts=wo.workouts||wo||[],routines=ro.routines||ro||[];
  $('realData').textContent=workouts.length+' recent workout(s), '+routines.length+' routine(s) read via the allowlisted Hevy proxy. Routines: '+(routines.slice(0,5).map(r=>r.title||r.id).join(' · ')||'none');
 }catch(e){$('realData').textContent='Could not read Hevy data: '+e.message;}
 try{renderDecision(await jget('/api/diagnosis'),false);}
 catch(e){$('headline').textContent='Could not read your training signal.';$('evidenceLine').textContent=e.message;$('primaryBtn').hidden=true;}
}
async function seedPost(u,body){const r=await fetch(u,{method:'POST',headers:{'content-type':'application/json','x-csrf-token':csrf},body:JSON.stringify(body)});
const j=await r.json().catch(()=>({}));return{status:r.status,json:j};}
function seedBusy(b){['seedDry','seedRun','seedCleanup'].forEach(id=>$(id).disabled=b);}
function seedShow(label,r){$('seedStatus').textContent=label+' — HTTP '+r.status;
 $('seedResult').textContent=JSON.stringify(r.json,null,2);}
$('seedDry').onclick=async()=>{seedBusy(true);$('seedStatus').textContent='Seed dry-run…';
 try{seedShow('Seed dry-run (nothing written)',await seedPost('/api/seed-test-data',{dryRun:true}));}
 catch(e){$('seedStatus').textContent='Seed dry-run failed: '+e.message;}seedBusy(false);};
$('seedRun').onclick=async()=>{if($('seedRun').dataset.armed!=='1'){$('seedRun').dataset.armed='1';$('seedRun').textContent='Click again to confirm seed';seedBusy(false);return;}$('seedRun').dataset.armed='';$('seedRun').textContent='Seed test data';
 seedBusy(true);$('seedStatus').textContent='Seeding test data…';
 try{const r=await seedPost('/api/seed-test-data',{dryRun:false});seedShow('Seed test data',r);
  if(r.status===200)await load();}
 catch(e){$('seedStatus').textContent='Seed failed: '+e.message;}seedBusy(false);};
$('seedCleanup').onclick=async()=>{seedBusy(true);$('seedStatus').textContent='Checking seed data to clean up…';
 try{const plan=await seedPost('/api/seed-cleanup',{dryRun:true});seedShow('Cleanup preview',plan);
  const n=(plan.json.targets||[]).length;
  if(plan.status===200&&n){if($('seedCleanup').dataset.armed!=='1'){$('seedCleanup').dataset.armed='1';$('seedCleanup').textContent='Click again to confirm cleanup';seedBusy(false);return;}$('seedCleanup').dataset.armed='';$('seedCleanup').textContent='Cleanup seed data';
   const r=await seedPost('/api/seed-cleanup',{dryRun:false});seedShow('Cleanup seed data',r);
   if(r.status===200)await load();}}
 catch(e){$('seedStatus').textContent='Cleanup failed: '+e.message;}seedBusy(false);};
load().catch(e=>{$('conn').textContent='Error: '+e.message;});
</script></body></html>`;

const handler = async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  try {
    if (p === '/healthz') return send(res, 200, { ok: true, tls: !!CFG.tlsCert, configured: !!(CFG.clientId && CFG.clientSecret && CFG.redirectUri), setupRequired: setupPending() });

    if (p === '/setup' && req.method === 'GET') {
      if (!setupPending()) return send(res, 410, '<h1>Setup closed</h1><p>Client secret already configured or setup expired.</p>');
      return send(res, 200, setupPage());
    }
    if (p === '/setup' && req.method === 'POST') {
      if (!setupPending()) return send(res, 410, '<h1>Setup closed</h1>');
      const ip = req.socket.remoteAddress || 'unknown';
      const rl = setupRate.get(ip);
      if (rl && rl.until > Date.now() && rl.n >= 5) return send(res, 429, setupPage('Too many attempts. Try again later.'));
      if (CFG.publicOrigin && req.headers.origin && req.headers.origin !== CFG.publicOrigin)
        return send(res, 403, setupPage('Bad origin.'));
      const form = await readForm(req);
      const code = form.get('code') || '', secret = (form.get('secret') || '').trim();
      const codeOk = /^[0-9a-f]{64}$/.test(CFG.setupTokenHash) && timingEq(sha256(code), CFG.setupTokenHash);
      if (!codeOk || secret.length < 8 || secret.length > 512 || /[\r\n]/.test(secret)) {
        setupFailures++;
        setupRate.set(ip, { n: (rl?.n || 0) + 1, until: Date.now() + 15 * 60_000 });
        if (setupFailures >= 5) { CFG.setupTokenHash = ''; CFG.setupExpiresAt = 0; } // burn code
        audit('setup_failed', { failures: setupFailures });
        return send(res, 403, setupPage('Invalid setup code or secret.'));
      }
      writeSecretFile(secret);
      CFG.clientSecret = secret; // hot-load, no restart needed
      CFG.setupTokenHash = ''; CFG.setupExpiresAt = 0; // permanently close setup
      audit('setup_completed', {});
      return send(res, 200, '<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><main style="font-family:system-ui;max-width:520px;margin:40px auto;padding:0 16px"><h1>Setup complete</h1><p>Hevy client secret saved. This setup page is now closed. <a href="/">Open Adaptive Session</a></p></main>');
    }

    if (p === '/' && req.method === 'GET') return send(res, 200, HOME_PAGE);

    if (p === '/demo' && req.method === 'GET') { // synthetic P2 demo, clearly labelled in-page
      const candidates = [path.join(__dirname, '..', 'hevy-adaptive-p2.html'),
        path.join(__dirname, 'hevy-adaptive-p2.html'), path.join(__dirname, 'demo.html')];
      const file = candidates.find(f => fs.existsSync(f));
      if (!file) return send(res, 404, { error: 'demo not bundled' });
      return send(res, 200, fs.readFileSync(file, 'utf8'));
    }

    if (p === '/app' && req.method === 'GET') {
      const file = path.join(__dirname, 'app.html');
      if (!fs.existsSync(file)) return send(res, 404, { error: 'app not bundled' });
      return send(res, 200, fs.readFileSync(file, 'utf8'));
    }

    // --- OAuth start: single-use state bound to a pre-session ---
    if (p === '/auth/hevy/start' && req.method === 'GET') {
      if (!CFG.clientId || !CFG.redirectUri) return send(res, 503, { error: 'Hevy app not registered yet' });
      const preSid = parseCookies(req).sid && getSession(req) ? parseCookies(req).sid : null;
      if (!preSid) { newSession(res, null); }
      const sidHash = sha256(parseCookies(req).sid || res.getHeader('set-cookie').split(';')[0].split('=')[1]);
      const state = rand(32);
      store.states.set(sha256(state), { sidHash, expiresAt: Date.now() + 10 * 60_000 }); persist();
      const q = new URLSearchParams({ client_id: CFG.clientId, redirect_uri: CFG.redirectUri, state });
      if (CFG.sendScopeParam) q.set('scope', CFG.scopes.join(' '));
      res.writeHead(302, { location: `${CFG.authBase}/oauth/authorize?${q}` });
      return res.end();
    }

    // --- OAuth callback ---
    if ((p === '/oauth/callback' || p === '/auth/hevy/callback') && req.method === 'GET') { // /oauth/callback = registered URI
      const state = u.searchParams.get('state') || '';
      const rec = store.states.get(sha256(state));
      store.states.delete(sha256(state)); persist(); // single-use, consumed whatever happens
      const sid = parseCookies(req).sid;
      if (!rec || rec.expiresAt < Date.now() || !sid || !timingEq(rec.sidHash, sha256(sid)))
        return send(res, 400, '<h1>Connection link expired</h1><p>Please start again from the app.</p>');
      if (u.searchParams.get('error'))
        return send(res, 200, '<h1>Connection declined</h1><p>No access was granted. You can keep using the synthetic demo.</p>');
      const code = u.searchParams.get('code');
      if (!code) return send(res, 400, '<h1>Missing authorization code</h1>');
      const tok = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: CFG.redirectUri });
      const hevyUserId = String(tok.user_id);
      saveTokens(hevyUserId, tok, tok.username);
      store.sessions.delete(sha256(sid)); persist(); // rotate session after login
      newSession(res, hevyUserId);
      audit('oauth_connected', { user: sha256(hevyUserId).slice(0, 8) });
      res.writeHead(302, { location: '/app?connected=1' });
      return res.end();
    }

    if (p === '/api/session' && req.method === 'GET') {
      const s = getSession(req);
      if (!s?.hevyUserId) return send(res, 200, { connected: false });
      const user = store.users.get(s.hevyUserId);
      return send(res, 200, { connected: !!user && !user.disconnected, username: user?.username || null,
        csrf: s.csrf, seedUi: seedUiVisible(user) });
    }

    if (p === '/auth/hevy/disconnect' && req.method === 'POST') {
      const s = getSession(req);
      const err = checkMutation(req, s);
      if (err) return send(res, 403, { error: err });
      store.users.delete(s.hevyUserId);
      for (const [key, session] of store.sessions)
        if (session.hevyUserId === s.hevyUserId) store.sessions.delete(key);
      for (const [key, apply] of store.applies)
        if (apply.hevyUserId === s.hevyUserId) store.applies.delete(key);
      persist();
      audit('disconnected', { user: sha256(s.hevyUserId).slice(0, 8) });
      return send(res, 200, { ok: true }, { 'set-cookie': cookie('sid', '', 0) });
    }

    // --- read-only allowlisted proxy ---
    if (p.startsWith('/api/hevy/') && req.method === 'GET') {
      const s = getSession(req);
      if (!s?.hevyUserId) return send(res, 401, { error: 'not connected' });
      const upstreamPath = p.slice('/api/hevy'.length) + u.search;
      if (!ALLOW.some(rx => rx.test(upstreamPath))) return send(res, 403, { error: 'path not allowed' });
      const r = await hevyApi(s.hevyUserId, 'GET', clampPageSize(upstreamPath));
      return send(res, r.status, r.json ?? { error: 'upstream error' });
    }


    // --- real-data diagnosis (read-only; proposal only, write via /api/apply) ---
    if (p === '/api/diagnosis' && req.method === 'GET') {
      const s = getSession(req);
      if (!s?.hevyUserId) return send(res, 401, { error: 'not connected' });
      const workouts = []; let workoutsTruncated = false;
      for (let pageNo = 1; pageNo <= 20; pageNo++) {
        const r = await hevyApi(s.hevyUserId, 'GET', `/v1/workouts?page=${pageNo}&pageSize=10`);
        if (r.status !== 200) return send(res, 502, { error: 'could not read workouts' });
        const batch = normalizeWorkouts(r.json);
        workouts.push(...batch);
        if (batch.length < 10) break;
        if (pageNo === 20) workoutsTruncated = true;
      }
      const routines = []; let routinesTruncated = false;
      for (let pageNo = 1; pageNo <= 20; pageNo++) {
        const rr = await hevyApi(s.hevyUserId, 'GET', `/v1/routines?page=${pageNo}&pageSize=10`);
        if (rr.status !== 200) return send(res, 502, { error: 'could not read routines' });
        const batch = normalizeRoutines(rr.json);
        routines.push(...batch);
        if (batch.length < 10) break;
        if (pageNo === 20) routinesTruncated = true;
      }
      return send(res, 200, { source: 'real-hevy', workoutsRead: workouts.length,
        routinesRead: routines.length, workoutsTruncated, routinesTruncated,
        ...diagnose(workouts, routines) });
    }

    if (p === '/api/review' && req.method === 'GET') {
      const s = getSession(req);
      if (!s?.hevyUserId) return send(res, 401, { error: 'not connected' });
      const query = new URL(req.url, 'http://localhost').searchParams;
      const routineId = query.get('routineId') || '';
      const requestedDays = Number(query.get('windowDays')) || 28;
      const windowDays = Math.min(90, Math.max(7, requestedDays));
      const fetchCollection = (kind, path) => fetchAllPages(async (pageNo, pageSize) => {
        const result = await hevyApi(s.hevyUserId, 'GET', `${path}?page=${pageNo}&pageSize=${pageSize}`);
        return { status: result.status, json: result.json };
      }, kind);
      const [workoutResult, routineResult] = await Promise.all([
        fetchCollection('workouts', '/v1/workouts'),
        fetchCollection('routines', '/v1/routines')
      ]);
      if (!workoutResult.ok || !routineResult.ok) return send(res, 502, { error: 'could not read review data' });
      return send(res, 200, { source: 'real-hevy', ...buildReview(workoutResult.data, routineResult.data, {
        routineId, windowDays, coverage: { workouts: workoutResult.coverage, routines: routineResult.coverage }
      }) });
    }


    // --- seed own-account test data (marker-labelled; dry-run by default) ---
    if (p === '/api/seed-test-data' && req.method === 'POST') {
      const gate = seedGate(req);
      if (gate.error) return send(res, gate.status, { error: gate.error });
      const { dryRun = true } = await readJson(req);
      const tpl = await findBenchTemplate(gate.session.hevyUserId);
      if (!tpl) return send(res, 502, { error: 'bench press exercise template not found' });
      const plan = seedPlan(String(tpl.id), tpl.title);
      const existing = await listMarkerItems(gate.session.hevyUserId);
      if (dryRun) return send(res, 200, { dryRun: true, plan,
        existing: { routines: existing.routines.length, workouts: existing.workouts.length } });
      const created = { routineId: existing.routines[0] ? String(existing.routines[0].id) : null, workoutIds: [] };
      if (!created.routineId) {
        const r = await hevyApi(gate.session.hevyUserId, 'POST', '/v1/routines', { routine: plan.routine });
        if (r.status < 200 || r.status >= 300)
          return send(res, 502, { error: `create routine failed (${r.status})`, created });
        created.routineId = extractId(r.json, 'routine');
      }
      const haveTitles = new Set(existing.workouts.map(w => w.title));
      for (const w of plan.workouts) {
        if (haveTitles.has(w.title)) continue; // idempotent: never duplicate a seeded date
        const r = await hevyApi(gate.session.hevyUserId, 'POST', '/v1/workouts', { workout: w });
        if (r.status < 200 || r.status >= 300)
          return send(res, 502, { error: `create workout failed (${r.status})`, created,
            note: 'partial seed is marker-labelled; rerun to fill missing dates or run cleanup' });
        created.workoutIds.push(extractId(r.json, 'workout'));
      }
      store.seeds.set(gate.session.hevyUserId, { marker: SEED_MARKER, ...created, createdAt: Date.now() });
      audit('seed_created', { routine: !!created.routineId, workouts: created.workoutIds.length });
      return send(res, 200, { ok: true, marker: SEED_MARKER, created,
        existing: { routines: existing.routines.length, workouts: existing.workouts.length },
        next: 'GET /api/diagnosis -> approve proposal -> POST /api/apply -> POST /api/undo -> POST /api/seed-cleanup' });
    }

    // --- cleanup: delete ONLY marker-labelled seeded items ---
    if (p === '/api/seed-cleanup' && req.method === 'POST') {
      const gate = seedGate(req);
      if (gate.error) return send(res, gate.status, { error: gate.error });
      const { dryRun = true } = await readJson(req);
      const items = await listMarkerItems(gate.session.hevyUserId);
      const targets = [...items.workouts.map(w => ({ kind: 'workout', id: String(w.id), title: w.title })),
        ...items.routines.map(r => ({ kind: 'routine', id: String(r.id), title: r.title }))];
      if (dryRun) return send(res, 200, { dryRun: true, targets });
      const results = [];
      for (const t of targets) { // workouts first, routine last
        const r = await hevyApi(gate.session.hevyUserId, 'DELETE',
          t.kind === 'workout' ? `/v1/workouts/${t.id}` : `/v1/routines/${t.id}`);
        results.push({ ...t, status: r.status, deleted: r.status >= 200 && r.status < 300 });
      }
      const left = await listMarkerItems(gate.session.hevyUserId);
      audit('seed_cleanup', { targets: targets.length, remaining: left.workouts.length + left.routines.length });
      return send(res, 200, { ok: left.workouts.length + left.routines.length === 0, results,
        remaining: { workouts: left.workouts.length, routines: left.routines.length },
        note: 'items that remain can be deleted manually in Hevy by searching the marker title' });
    }

    // --- apply one bounded change (bounded routine change write path) ---
    if (p === '/api/apply-batch' && req.method === 'POST') {
      const s = getSession(req);
      const err = checkMutation(req, s);
      if (err) return send(res, 403, { error: err });
      const { routineId, baselineHash, items } = await readJson(req);
      if (!/^[\w-]+$/.test(routineId || '') || !Array.isArray(items) || items.length > 10)
        return send(res, 400, { error: 'bad request' });
      res.on('finish', await acquireWriteLock(routineId));
      const before = await hevyApi(s.hevyUserId, 'GET', `/v1/routines/${routineId}`);
      if (before.status !== 200) return send(res, 502, { error: 'could not read routine' });
      const baseline = writableRoutine(before.json);
      if (canonicalHash(baseline) !== baselineHash)
        return send(res, 409, { error: 'routine changed since preview; regenerate and re-approve' });
      let payload = baseline;
      const results = [];
      for (const item of items) {
        const invalid = item && item.change ? validateChange(payload, item.change) : 'bad item';
        if (invalid) {
          results.push({ id: item?.id, status: 'validation_failed', reason: invalid });
          continue;
        }
        payload = applyChange(payload, item.change);
        results.push({ id: item.id, status: null });
      }
      if (!results.some(item => item.status === null))
        return send(res, 422, { ok: false, items: results });
      const applyId = rand(16);
      let putStatus = 0;
      try {
        const put = await hevyApi(s.hevyUserId, 'PUT', `/v1/routines/${routineId}`, { routine: payload });
        putStatus = put.status;
      } catch { putStatus = 0; }
      let outcome = 'verified';
      if (putStatus < 200 || putStatus >= 300) {
        const recon = await hevyApi(s.hevyUserId, 'GET', `/v1/routines/${routineId}`).catch(() => null);
        const cur = recon?.status === 200 ? writableRoutine(recon.json) : null;
        if (cur && canonicalHash(cur) === canonicalHash(payload)) outcome = 'verified';
        else if (cur && canonicalHash(cur) === canonicalHash(baseline)) outcome = 'failed-safe';
        else outcome = 'unconfirmed';
      } else {
        const after = await hevyApi(s.hevyUserId, 'GET', `/v1/routines/${routineId}`).catch(() => null);
        const cur = after?.status === 200 ? writableRoutine(after.json) : null;
        if (!cur || canonicalHash(cur) !== canonicalHash(payload)) outcome = 'unconfirmed';
      }
      if (outcome === 'verified' || outcome === 'unconfirmed') {
        const curHash = outcome === 'verified' ? canonicalHash(payload) : undefined;
        store.applies.set(applyId, { hevyUserId: s.hevyUserId, routineId, snapshot: baseline,
          ...(curHash ? { postHash: curHash } : {}), status: outcome, createdAt: Date.now() });
      }
      for (const item of results) if (item.status === null) item.status = outcome;
      if (outcome === 'verified') {
        audit('apply_batch_verified', { applyId, applied: results.filter(item => item.status === 'verified').length, rejected: results.filter(item => item.status === 'validation_failed').length });
        return send(res, 200, { ok: true, applyId, status: outcome, items: results });
      }
      if (outcome === 'failed-safe') {
        audit('apply_batch_failed_safe', { applyId, putStatus });
        return send(res, 502, { ok: false, error: 'write did not take effect; routine unchanged, safe to retry', applyId, status: outcome, items: results });
      }
      audit('apply_batch_unconfirmed', { applyId, putStatus });
      return send(res, 502, { ok: false, error: 'write unconfirmed; re-read before any retry', applyId, status: outcome, items: results });
    }
    if (p === '/api/apply' && req.method === 'POST') {
      const s = getSession(req);
      const err = checkMutation(req, s);
      if (err) return send(res, 403, { error: err });
      const { routineId, baselineHash, change } = await readJson(req);
      if (!/^[\w-]+$/.test(routineId || '') || !change) return send(res, 400, { error: 'bad request' });
      res.on('finish', await acquireWriteLock(routineId));
      const before = await hevyApi(s.hevyUserId, 'GET', `/v1/routines/${routineId}`);
      if (before.status !== 200) return send(res, 502, { error: 'could not read routine' });
      const baseline = writableRoutine(before.json);
      if (canonicalHash(baseline) !== baselineHash)
        return send(res, 409, { error: 'routine changed since preview; regenerate and re-approve' });
      const invalid = validateChange(baseline, change);
      if (invalid) return send(res, 422, { error: invalid });
      const payload = applyChange(baseline, change);
      const applyId = rand(16);
      // Ambiguous PUT outcome (lost response / 5xx) does not prove failure:
      // reconcile by re-reading and comparing to intended post-state vs baseline.
      // Never blindly replay the PUT.
      let putStatus = 0;
      try {
        const put = await hevyApi(s.hevyUserId, 'PUT', `/v1/routines/${routineId}`, { routine: payload }); // TODO-verify envelope
        putStatus = put.status;
      } catch { putStatus = 0; }
      if (putStatus < 200 || putStatus >= 300) {
        const recon = await hevyApi(s.hevyUserId, 'GET', `/v1/routines/${routineId}`).catch(() => null);
        const cur = recon?.status === 200 ? writableRoutine(recon.json) : null;
        if (cur && canonicalHash(cur) === canonicalHash(payload)) {
          store.applies.set(applyId, { hevyUserId: s.hevyUserId, routineId, snapshot: baseline,
            postHash: canonicalHash(cur), status: 'verified', createdAt: Date.now() });
          audit('apply_verified_after_ambiguous_put', { applyId, putStatus });
          return send(res, 200, { ok: true, applyId, status: 'verified', routine: cur });
        }
        if (cur && canonicalHash(cur) === canonicalHash(baseline)) {
          audit('apply_failed_safe', { applyId, putStatus });
          return send(res, 502, { error: 'write did not take effect; routine unchanged, safe to retry', applyId, status: 'failed-safe' });
        }
        store.applies.set(applyId, { hevyUserId: s.hevyUserId, routineId, snapshot: baseline, status: 'unconfirmed', createdAt: Date.now() });
        audit('apply_unconfirmed', { applyId, putStatus });
        return send(res, 502, { error: 'write unconfirmed; re-read before any retry', applyId, status: 'unconfirmed' });
      }
      const after = await hevyApi(s.hevyUserId, 'GET', `/v1/routines/${routineId}`);
      const afterWritable = after.status === 200 ? writableRoutine(after.json) : null;
      if (!afterWritable || !diffOnlyIntended(baseline, afterWritable, change)) {
        store.applies.set(applyId, { hevyUserId: s.hevyUserId, routineId, snapshot: baseline, status: 'unconfirmed', createdAt: Date.now() });
        audit('apply_verify_failed', { applyId });
        return send(res, 502, { error: 'write could not be verified; do not retry blindly', applyId, status: 'unconfirmed' });
      }
      store.applies.set(applyId, {
        hevyUserId: s.hevyUserId, routineId, snapshot: baseline,
        postHash: canonicalHash(afterWritable), status: 'verified', createdAt: Date.now(),
      });
      audit('apply_verified', { applyId });
      return send(res, 200, { ok: true, applyId, status: 'verified', routine: afterWritable });
    }

    // --- undo: only if current == verified post-change state ---
    if (p === '/api/undo' && req.method === 'POST') {
      const s = getSession(req);
      const err = checkMutation(req, s);
      if (err) return send(res, 403, { error: err });
      const { applyId } = await readJson(req);
      const rec = store.applies.get(applyId);
      if (rec) res.on('finish', await acquireWriteLock(rec.routineId));
      if (!rec || rec.hevyUserId !== s.hevyUserId || rec.status !== 'verified')
        return send(res, 404, { error: 'no verified change to undo' });
      const cur = await hevyApi(s.hevyUserId, 'GET', `/v1/routines/${rec.routineId}`);
      if (cur.status !== 200 || canonicalHash(writableRoutine(cur.json)) !== rec.postHash)
        return send(res, 409, { error: 'routine changed since the verified write; undo blocked to protect newer edits' });
      const put = await hevyApi(s.hevyUserId, 'PUT', `/v1/routines/${rec.routineId}`, { routine: rec.snapshot });
      if (put.status < 200 || put.status >= 300) return send(res, 502, { error: 'undo write unconfirmed' });
      const after = await hevyApi(s.hevyUserId, 'GET', `/v1/routines/${rec.routineId}`);
      if (after.status !== 200 || canonicalHash(writableRoutine(after.json)) !== canonicalHash(rec.snapshot))
        return send(res, 502, { error: 'undo could not be verified' });
      rec.status = 'undone';
      audit('undo_verified', { applyId });
      return send(res, 200, { ok: true, status: 'undone-verified' });
    }

    return send(res, 404, { error: 'not found' });
  } catch (e) {
    audit('error', { path: p, message: String(e.message || e).slice(0, 200) });
    return send(res, e.status || 500, { error: e.status === 401 ? e.message : 'internal error' });
  }
};
const server = (CFG.tlsCert && CFG.tlsKey)
  ? https.createServer({ cert: fs.readFileSync(CFG.tlsCert), key: fs.readFileSync(CFG.tlsKey) }, handler)
  : http.createServer(handler); // behind a PaaS/reverse-proxy, TLS terminates upstream

if (require.main === module) server.listen(CFG.port, () =>
  audit('listening', { port: CFG.port, prod: CFG.prod, tls: !!CFG.tlsCert }));
module.exports = { server, store, writableRoutine, canonicalHash, validateChange, applyChange, diffOnlyIntended, diagnose, normalizeWorkouts, normalizeRoutines, seedPlan, SEED_MARKER, seedUiVisible, buildReview, matchWorkoutsToRoutine, fetchAllPages, nextSessionEvidence };
