/*
 * Ticket Desk API. One request handler used by the Netlify function.
 *
 * Everything is kept in a Netlify Blobs store:
 *   data                 { v, state, history }   the tickets, settings and recent change history (one document)
 *   user/<name>          an account (name is lower case)
 *   session/<sha256>     a signed-in browser
 *   attempt/<sha256>     failed sign-in counter
 *   init                 marks that the first admin account has been claimed
 *
 * The data document is changed with a read, change, conditional write loop (compare-and-set on the
 * entry's ETag), so two people saving at the same moment both keep their changes.
 */
import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt);

const SESSION_MS = 30 * 24 * 3600 * 1000;
const MAX_TICKETS = 2000;
const MAX_HISTORY = 300;
const MAX_BODY = 300 * 1024;
const KEYS = ['ga', 'ch'];
const ROLES = ['admin', 'editor', 'viewer'];
const COOKIE = 'td_session';

/* ---------- ticket data rules ---------- */
function defaults() {
  return {
    event: 'Winter Show',
    currency: '£',
    cats: {
      ga: { label: 'General Admission', price: 12, cap: 120, prefix: 'GA-', start: 1, perRow: 10 },
      ch: { label: 'Children Admission', price: 6, cap: 60, prefix: 'CH-', start: 1, perRow: 10 }
    },
    sold: { ga: {}, ch: {} }
  };
}
function num(v, d) { const n = parseFloat(v); return isFinite(n) ? n : d; }
function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
function normalize(raw) {
  const d = defaults();
  if (!raw || typeof raw !== 'object') return d;
  if (typeof raw.event === 'string') d.event = raw.event.slice(0, 80);
  if (typeof raw.currency === 'string') d.currency = raw.currency.slice(0, 4);
  KEYS.forEach((k) => {
    const c = (raw.cats && raw.cats[k]) || {};
    const t = d.cats[k];
    t.price = clamp(num(c.price, t.price), 0, 1e7);
    t.cap = clamp(Math.floor(num(c.cap, t.cap)), 1, MAX_TICKETS);
    if (typeof c.prefix === 'string') t.prefix = c.prefix.slice(0, 8);
    t.start = clamp(Math.floor(num(c.start, t.start)), 0, 9999999);
    t.perRow = clamp(Math.floor(num(c.perRow, t.perRow)), 1, 30);
    const s = (raw.sold && raw.sold[k]) || {};
    Object.keys(s).forEach((n) => {
      const ni = parseInt(n, 10);
      const p = Number(s[n]);
      if (isFinite(ni) && isFinite(p) && p >= 0) d.sold[k][ni] = p;
    });
  });
  return d;
}
function lastNo(c) { return c.start + c.cap - 1; }

/* A change is a small patch. A negative sold value means "mark unsold". */
function applyPatch(st, p) {
  st = normalize(st);
  if (!p || typeof p !== 'object') return st;
  if (typeof p.event === 'string') st.event = p.event;
  if (typeof p.currency === 'string') st.currency = p.currency;
  if (p.cats && typeof p.cats === 'object') {
    KEYS.forEach((k) => {
      const c = p.cats[k];
      if (c && typeof c === 'object') ['price', 'cap', 'prefix', 'start', 'perRow'].forEach((f) => { if (c[f] !== undefined) st.cats[k][f] = c[f]; });
    });
  }
  st = normalize(st);
  if (p.sold && typeof p.sold === 'object') {
    KEYS.forEach((k) => {
      const s = p.sold[k];
      if (!s || typeof s !== 'object') return;
      Object.keys(s).slice(0, 5000).forEach((n) => {
        const ni = parseInt(n, 10);
        const v = Number(s[n]);
        if (!isFinite(ni) || !isFinite(v)) return;
        if (ni < st.cats[k].start || ni > lastNo(st.cats[k])) return;
        if (v >= 0) st.sold[k][ni] = v; else delete st.sold[k][ni];
      });
    });
  }
  return st;
}

/* ---------- small helpers ---------- */
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function validUsername(u) { return typeof u === 'string' && /^[A-Za-z0-9._-]{3,32}$/.test(u); }
function validPassword(p) { return typeof p === 'string' && p.length >= 8 && p.length <= 200; }
function publicUser(u) { return { id: u.id, username: u.username, role: u.role }; }
class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(pw, salt, 64);
  return salt.toString('hex') + ':' + hash.toString('hex');
}
async function verifyPassword(pw, stored) {
  try {
    const parts = String(stored).split(':');
    const salt = Buffer.from(parts[0], 'hex');
    const want = Buffer.from(parts[1], 'hex');
    const got = await scrypt(pw, salt, 64);
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  } catch (e) { return false; }
}
let dummyHash = null;

function parseCookies(req) {
  const out = {};
  String(req.headers.get('cookie') || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > 0) { try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch (e) {} }
  });
  return out;
}

/* ---------- the handler ---------- */
export function createHandler(getStore, options) {
  const now = (options && options.now) || Date.now;

  return async function handler(req, context) {
    const store = getStore();
    const url = new URL(req.url);
    const route = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method.toUpperCase();
    const secure = url.protocol === 'https:';
    const extraHeaders = new Headers();

    function json(status, obj) {
      const h = new Headers({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      extraHeaders.forEach((v, k) => { h.append(k, v); });
      return new Response(JSON.stringify(obj), { status, headers: h });
    }
    function setCookie(token, maxAgeSec) {
      extraHeaders.append('Set-Cookie', COOKIE + '=' + token + '; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + maxAgeSec + (secure ? '; Secure' : ''));
    }
    async function readBody() {
      const text = await req.text();
      if (text.length > MAX_BODY) throw new HttpError(413, 'Request too large');
      if (!text) return {};
      try { const b = JSON.parse(text); return b && typeof b === 'object' ? b : {}; }
      catch (e) { throw new HttpError(400, 'Invalid JSON'); }
    }
    const readJson = (key) => store.get(key, { type: 'json' });
    const userKey = (name) => 'user/' + String(name).toLowerCase();

    async function listUsers() {
      const { blobs } = await store.list({ prefix: 'user/' });
      const all = await Promise.all(blobs.map((b) => readJson(b.key)));
      return all.filter(Boolean);
    }
    async function startSession(user) {
      const token = crypto.randomBytes(32).toString('hex');
      await store.set('session/' + sha(token), JSON.stringify({ u: user.username.toLowerCase(), ver: user.sv || 0, exp: now() + SESSION_MS }));
      setCookie(token, Math.floor(SESSION_MS / 1000));
    }
    async function liveSession() {
      const token = parseCookies(req)[COOKIE];
      if (!token) return null;
      const s = await readJson('session/' + sha(token));
      if (!s) return null;
      if (s.exp < now()) { await store.delete('session/' + sha(token)).catch(() => {}); return null; }
      return s;
    }
    async function currentUser() {
      const s = await liveSession();
      if (!s) return null;
      const u = await readJson(userKey(s.u));
      if (!u || (u.sv || 0) !== (s.ver || 0)) return null;
      return u;
    }

    /* the shared document, changed with compare-and-set */
    async function loadData() {
      let e = await store.getWithMetadata('data', { type: 'json' });
      if (!e) {
        await store.set('data', JSON.stringify({ v: 1, state: defaults(), history: [] }), { onlyIfNew: true });
        e = await store.getWithMetadata('data', { type: 'json' });
      }
      return e;
    }
    async function mutateData(fn) {
      for (let attempt = 0; attempt < 10; attempt++) {
        const e = await loadData();
        const doc = e.data && typeof e.data === 'object' ? e.data : { v: 1, state: defaults(), history: [] };
        doc.state = normalize(doc.state);
        doc.history = Array.isArray(doc.history) ? doc.history : [];
        fn(doc);
        if (doc.history.length > MAX_HISTORY) doc.history.splice(0, doc.history.length - MAX_HISTORY);
        const res = await store.set('data', JSON.stringify(doc), { onlyIfMatch: e.etag });
        if (res && res.modified) return;
        await sleep(15 + Math.floor(Math.random() * 60) * (attempt + 1));
      }
      throw new HttpError(503, 'Several people are saving at once. Please try again.');
    }
    function addHistory(doc, user, text, cat) {
      doc.history.push({ at: now(), by: user.username, text: String(text).slice(0, 240), cat: cat === 'ga' || cat === 'ch' ? cat : '' });
    }
    const historyView = (doc, limit) => (doc.history || []).slice(-limit).reverse().map((h) => ({ at: h.at, who: h.by || 'Someone', text: h.text, cat: h.cat || '' }));

    function clientKey(name) {
      const ip = (context && context.ip) || req.headers.get('x-nf-client-connection-ip') || (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown';
      return 'attempt/' + sha(ip + '|' + String(name || '').toLowerCase());
    }

    try {
      if (!route.startsWith('/api/')) return json(404, { error: 'Not found.' });

      if (method !== 'GET' && method !== 'HEAD' && req.headers.get('x-requested-with') !== 'ticketdesk') {
        return json(403, { error: 'Request not allowed.' });
      }

      /* ----- open routes ----- */
      if (route === '/api/session' && method === 'GET') {
        const u = await currentUser();
        if (u) return json(200, { user: publicUser(u), needsSetup: false });
        const init = await store.getMetadata('init');
        return json(200, { user: null, needsSetup: !init });
      }

      if (route === '/api/setup' && method === 'POST') {
        const b = await readBody();
        if (!validUsername(b.username)) return json(400, { error: 'Use 3 to 32 letters, numbers, dots, dashes or underscores for the username.' });
        if (!validPassword(b.password)) return json(400, { error: 'Use a password of at least 8 characters.' });
        const claim = await store.set('init', String(now()), { onlyIfNew: true });
        if (!claim.modified) return json(403, { error: 'Setup is already done. Sign in instead.' });
        try {
          const u = { id: 'u_' + crypto.randomBytes(8).toString('hex'), username: b.username, role: 'admin', pass: await hashPassword(b.password), sv: 0, created: now() };
          const made = await store.set(userKey(b.username), JSON.stringify(u), { onlyIfNew: true });
          if (!made.modified) throw new HttpError(403, 'Setup is already done. Sign in instead.');
          await mutateData((doc) => addHistory(doc, u, 'Created the tracker', ''));
          await startSession(u);
          return json(200, { user: publicUser(u) });
        } catch (err) {
          await store.delete('init').catch(() => {});
          throw err;
        }
      }

      if (route === '/api/login' && method === 'POST') {
        const b = await readBody();
        const key = clientKey(b.username);
        const at = await readJson(key);
        if (at && now() - at.first < 10 * 60 * 1000 && at.n >= 10) return json(429, { error: 'Too many attempts. Wait ten minutes and try again.' });
        const u = typeof b.username === 'string' ? await readJson(userKey(b.username)) : null;
        if (!dummyHash) dummyHash = await hashPassword('not-a-real-password');
        const ok = await verifyPassword(String(b.password || ''), u ? u.pass : dummyHash);
        if (!u || !ok) {
          const fresh = !at || now() - at.first >= 10 * 60 * 1000;
          await store.set(key, JSON.stringify({ n: fresh ? 1 : at.n + 1, first: fresh ? now() : at.first }));
          return json(401, { error: 'Wrong username or password.' });
        }
        if (at) await store.delete(key).catch(() => {});
        await startSession(u);
        return json(200, { user: publicUser(u) });
      }

      if (route === '/api/logout' && method === 'POST') {
        const token = parseCookies(req)[COOKIE];
        if (token) await store.delete('session/' + sha(token)).catch(() => {});
        setCookie('', 0);
        return json(200, { ok: true });
      }

      /* ----- cheap check used for polling: has anything changed? ----- */
      if (route === '/api/rev' && method === 'GET') {
        if (!(await liveSession())) return json(401, { error: 'Sign in to continue.' });
        const m = await store.getMetadata('data');
        return json(200, { rev: (m && m.etag) || '' });
      }

      /* ----- signed-in routes ----- */
      const user = await currentUser();
      if (!user) return json(401, { error: 'Sign in to continue.' });

      if (route === '/api/state' && method === 'GET') {
        const e = await loadData();
        const doc = e.data || {};
        return json(200, { state: normalize(doc.state), rev: e.etag || '', history: historyView(doc, 100), user: publicUser(user) });
      }

      if (route === '/api/change' && method === 'POST') {
        if (user.role === 'viewer') return json(403, { error: 'Your account can view but not change tickets.' });
        const b = await readBody();
        await mutateData((doc) => {
          doc.state = applyPatch(doc.state, b.patch);
          (Array.isArray(b.log) ? b.log : []).slice(0, 50).forEach((l) => {
            if (l && typeof l.text === 'string' && l.text.trim()) addHistory(doc, user, l.text, l.cat);
          });
        });
        return json(200, { ok: true });
      }

      if (route === '/api/password' && method === 'POST') {
        const b = await readBody();
        if (!(await verifyPassword(String(b.current || ''), user.pass))) return json(400, { error: 'Your current password is not right.' });
        if (!validPassword(b.next)) return json(400, { error: 'Use a new password of at least 8 characters.' });
        user.pass = await hashPassword(b.next);
        user.sv = (user.sv || 0) + 1; /* signs out every other browser */
        await store.set(userKey(user.username), JSON.stringify(user));
        await startSession(user);
        return json(200, { ok: true });
      }

      if (route === '/api/users' && (method === 'GET' || method === 'POST')) {
        if (user.role !== 'admin') return json(403, { error: 'Only an admin can manage accounts.' });
        if (method === 'GET') {
          const all = await listUsers();
          return json(200, { users: all.sort((a, b) => a.created - b.created).map(publicUser) });
        }
        const b = await readBody();
        if (!validUsername(b.username)) return json(400, { error: 'Use 3 to 32 letters, numbers, dots, dashes or underscores for the username.' });
        if (!validPassword(b.password)) return json(400, { error: 'Use a password of at least 8 characters.' });
        if (ROLES.indexOf(b.role) < 0) return json(400, { error: 'Choose admin, editor or viewer.' });
        const u = { id: 'u_' + crypto.randomBytes(8).toString('hex'), username: b.username, role: b.role, pass: await hashPassword(b.password), sv: 0, created: now() };
        const made = await store.set(userKey(b.username), JSON.stringify(u), { onlyIfNew: true });
        if (!made.modified) return json(400, { error: 'That username is taken.' });
        await mutateData((doc) => addHistory(doc, user, 'Added the ' + b.role + ' account ' + u.username, ''));
        return json(200, { user: publicUser(u) });
      }

      const m = /^\/api\/users\/([A-Za-z0-9_]+)$/.exec(route);
      if (m && (method === 'PATCH' || method === 'DELETE')) {
        if (user.role !== 'admin') return json(403, { error: 'Only an admin can manage accounts.' });
        const all = await listUsers();
        const target = all.find((u) => u.id === m[1]);
        if (!target) return json(404, { error: 'No such account.' });
        const admins = all.filter((u) => u.role === 'admin').length;
        if (method === 'DELETE') {
          if (target.id === user.id) return json(400, { error: 'You cannot delete your own account.' });
          if (target.role === 'admin' && admins < 2) return json(400, { error: 'Keep at least one admin.' });
          await store.delete(userKey(target.username));
          await mutateData((doc) => addHistory(doc, user, 'Removed the account ' + target.username, ''));
          return json(200, { ok: true });
        }
        const b = await readBody();
        const notes = [];
        if (b.role !== undefined) {
          if (ROLES.indexOf(b.role) < 0) return json(400, { error: 'Choose admin, editor or viewer.' });
          if (target.role === 'admin' && b.role !== 'admin' && admins < 2) return json(400, { error: 'Keep at least one admin.' });
          if (target.role !== b.role) { target.role = b.role; notes.push('Changed ' + target.username + ' to ' + b.role); }
        }
        if (b.password !== undefined) {
          if (!validPassword(b.password)) return json(400, { error: 'Use a password of at least 8 characters.' });
          target.pass = await hashPassword(b.password);
          target.sv = (target.sv || 0) + 1;
          notes.push('Reset the password for ' + target.username);
        }
        await store.set(userKey(target.username), JSON.stringify(target));
        if (target.id === user.id && b.password !== undefined) await startSession(target);
        if (notes.length) await mutateData((doc) => notes.forEach((t) => addHistory(doc, user, t, '')));
        return json(200, { user: publicUser(target) });
      }

      return json(404, { error: 'Not found.' });
    } catch (e) {
      if (e && e.status) return json(e.status, { error: e.message });
      console.error(e);
      return json(500, { error: 'Something went wrong on the server.' });
    }
  };
}
