import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { chromium } from 'playwright-core';
import { WebSocketServer } from 'ws';
import { normUrl } from './url.js';
import { totp } from './totp.js';
import { build } from './userscripts.js';
import * as watch from './watch.js';

const LISTEN = process.env.RB_LISTEN || '/run/remote-browser/sock'; // unix path, or a port on 127.0.0.1
const PROFILE = process.env.RB_PROFILE || './profile';
const SCRIPTS = process.env.RB_SCRIPTS || './scripts';
// Optional SOCKS5 exits as host:port[,host:port…], tried in order (e.g. two Macs on the same home connection).
// No direct fallback: a flipping IP mid-session triggers captchas and logouts.
const PROXIES = (process.env.RB_PROXY || '').split(',').map((s) => s.trim()).filter(Boolean);
if (PROXIES.some((p) => !/^[\w.-]+:\d+$/.test(p))) { console.error('RB_PROXY must be host:port[,host:port…]'); process.exit(1); }
const PROXY = PROXIES.length > 0;
const PAC = `function FindProxyForURL(){return "${PROXIES.map((p) => 'SOCKS5 ' + p).join('; ')}"}`;
const PASSWORD = process.env.RB_PASSWORD || '';
const TOTP = process.env.RB_TOTP_SECRET || '';
// VNC servers to proxy (optional): [Name=]host:port[,[Name=]host:port…], e.g. "Studio=10.147.20.2:5900,Laptop=10.147.20.98:5900".
const VNCS = (process.env.RB_VNC || '').split(',').map((s) => s.trim()).filter(Boolean).map((s, i) => {
  const [name, addr] = s.includes('=') ? s.split('=', 2) : [`Mac ${i + 1}`, s];
  const c = addr.lastIndexOf(':');
  if (c < 1 || !/^\d+$/.test(addr.slice(c + 1))) { console.error('RB_VNC entries must be [Name=]host:port'); process.exit(1); }
  return { name: name.trim(), host: addr.slice(0, c), port: +addr.slice(c + 1) };
});
const VNC = VNCS.length > 0;
// Web apps on private addresses (optional), served under /apps/<name>/ behind this login:
// "Name=http(s)://host:port[,Name=…]", e.g. "Mini=https://10.147.20.79:8443". The app must use relative URLs.
// "Name=url|url…" lists fallbacks: every 10 s the first address that takes a TCP connection within 3 s is used.
const esc = (t) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const APPS = new Map((process.env.RB_APPS || '').split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
  const [name, u] = s.split(/=(.*)/s);
  const urls = (u || '').split('|').map((x) => { try { return new URL(x); } catch { return null; } });
  if (!name?.trim() || urls.some((x) => !x || !/^https?:$/.test(x.protocol))) { console.error('RB_APPS entries must be Name=http(s)://host:port[|http(s)://host:port]'); process.exit(1); }
  return [name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''), { name: name.trim(), urls, url: urls[0] }];
}));
const reach = (u) => new Promise((ok) => {
  const c = net.connect(+(u.port || (u.protocol === 'https:' ? 443 : 80)), u.hostname), done = (v) => { c.destroy(); ok(v); };
  c.setTimeout(3000, () => done(false)); c.on('connect', () => done(true)).on('error', () => done(false));
});
async function pickApps() {
  for (const a of APPS.values()) if (a.urls.length > 1) for (const u of a.urls) if (await reach(u)) {
    if (a.url !== u) console.log(`${a.name}: now through ${u.host}`);
    a.url = u; break;
  }
}
if ([...APPS.values()].some((a) => a.urls.length > 1)) { pickApps(); setInterval(pickApps, 10_000).unref(); }
// Pyd sign-in (optional): nginx asks Pyd who the browser is (auth_request) and passes it as X-Pyd-User, which then
// counts as signed in. RB_PYD_SIGNIN is where the login page's Pyd button goes. Only set it when nginx always
// overwrites X-Pyd-User (see deploy/nginx.conf): anyone who can reach the socket directly could send it.
const PYD_SIGNIN = process.env.RB_PYD_SIGNIN || '';
const APP_KEY = process.env.RB_APP_KEY || ''; // sent to apps as X-RB-Proxy: they trust a request that carries it as signed in here
// Downloads (optional): each finished download is uploaded to Pyd under Downloads/ with a token that can only add files there.
const PYD_URL = (process.env.RB_PYD_URL || '').replace(/\/$/, ''), DROP_TOKEN = process.env.RB_PYD_DROP_TOKEN || '';
const DOWNLOADS = !!(PYD_URL && DROP_TOKEN);
const NOTIFY_TOKEN = process.env.RB_PYD_NOTIFY_TOKEN || ''; // a Pyd `cli` token: page watches notify through it
const MAX_PICK = 50 << 20; // Playwright's limit for files handed over in memory
const MAX_DOWNLOAD = 95 << 20; // Cloudflare refuses request bodies over 100 MB
const STATE = process.env.STATE_DIRECTORY || '.'; // systemd StateDirectory
const LINKS = [...APPS].map(([slug, a]) => `<a href="/apps/${slug}/" target="_blank" rel="noopener">${esc(a.name)}</a>`).join('\n  ');
// Pyd only: with RB_PYD_SIGNIN set and no RB_PASSWORD, the password + TOTP login doesn't exist; signing in is Pyd's job.
const PYD_ONLY = !!PYD_SIGNIN && !PASSWORD;
if (!PYD_ONLY && (PASSWORD.length < 12 || !/^[A-Z2-7]{16,}$/i.test(TOTP))) { console.error('Set RB_PYD_SIGNIN (Pyd sign-in only), or RB_PASSWORD (12+ chars) and RB_TOTP_SECRET (base32, 16+ chars)'); process.exit(1); }

const sha = (s) => crypto.createHash('sha256').update(s).digest();
// rb can answer on more than one name (RB_HOSTS, e.g. rb.qerope.me,ryd.qerope.me): each signs in for itself, so the
// Pyd cookie lands on the host the user is on. Hosts outside the list get RB_PYD_SIGNIN unchanged.
const HOSTS = new Set((process.env.RB_HOSTS || '').split(',').map((h) => h.trim()).filter(Boolean));
const signinFor = (req) => (PYD_SIGNIN && HOSTS.has(req.headers.host) ? PYD_SIGNIN.replace(/([?&]h=)[^&]*/, `$1${encodeURIComponent(req.headers.host)}`) : PYD_SIGNIN);
const loginPage = (req) => pub('login.html').toString().replace('<!--pyd-->', PYD_SIGNIN ? `<a class="pyd" href="${esc(signinFor(req))}">Sign in with Pyd</a>` : '');
const pub = (f) => fs.readFileSync(new URL('./public/' + f, import.meta.url));
const FILES = { '/watches.html': ['watches.html', 'text/html', true], '/watches.js': ['watches.js', 'text/javascript', true], '/app.js': ['app.js', 'text/javascript', true], '/vnc.js': ['vnc.js', 'text/javascript', true], '/scripts.js': ['scripts.js', 'text/javascript', true], '/scripts.html': ['scripts.html', 'text/html', true], '/vnc.html': ['vnc.html', 'text/html', true], '/style.css': ['style.css', 'text/css', false] };
for (const f of fs.readdirSync(new URL('./public/fonts/', import.meta.url))) if (f.endsWith('.woff2')) FILES['/fonts/' + f] = ['fonts/' + f, 'font/woff2', false];
const NOVNC = new URL('./node_modules/@novnc/novnc/', import.meta.url).pathname.replace(/\/$/, '');
const HEAD = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'" + (PYD_URL ? `; report-uri ${PYD_URL}/v1/csp-report` : ''),
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store',
};

// ---- auth: password + TOTP (or Pyd, above), sessions kept on disk as hashes, per-IP login throttle ----
const SESSIONS = path.join(STATE, 'sessions.json');
const sessions = new Map(); // sha256(token) hex -> expiry
try { for (const [h, exp] of Object.entries(JSON.parse(fs.readFileSync(SESSIONS, 'utf8')))) if (exp > Date.now()) sessions.set(h, exp); } catch {}
const saveSessions = () => { try { fs.writeFileSync(SESSIONS + '.tmp', JSON.stringify(Object.fromEntries(sessions)), { mode: 0o600 }); fs.renameSync(SESSIONS + '.tmp', SESSIONS); } catch (e) { console.error('sessions not saved:', e.message); } };
const fails = new Map(); // ip -> failure timestamps
let lastStep = 0; // a TOTP code works once, for everyone: a code seen on screen can't be replayed (apps sign in through Pyd instead)
const same = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const codeOk = (code) => {
  for (const d of [-1, 0, 1]) {
    const step = Math.floor(Date.now() / 30000) + d;
    if (step > lastStep && same(totp(TOTP, step * 30000), code)) { lastStep = step; return true; }
  }
  return false;
};
const authed = (req) => {
  if (PYD_SIGNIN && req.headers['x-pyd-user']) return true;
  if (PYD_ONLY) return false;
  const t = /(?:^|; )rb=([a-f0-9]{64})/.exec(req.headers.cookie || '')?.[1];
  return !!t && (sessions.get(sha(t).toString('hex')) ?? 0) > Date.now();
};

// Bearer: a Pyd app or Qued token, for Qued's bridge on the user's machine (/api/read, /api/watches). Pyd checks it
// over its public address (this service can't reach loopback). Pyd locks an address out after 10 failures within 15
// minutes, and to Pyd every check comes from this server, so at most 3 unknown tokens are asked about per 15 minutes.
// shortcut: answers are kept 5 minutes, so a revoked token works that much longer; drop the cache if that matters.
const PYD_ME = process.env.RB_PYD_ME || (PYD_URL ? PYD_URL + '/v1/me' : '');
const bearers = new Map();
let misses = [];
async function bearerOk(req) {
  const t = /^Bearer ([A-Za-z0-9_-]{32,200})$/.exec(req.headers.authorization || '')?.[1];
  if (!t || !PYD_SIGNIN || !PYD_ME) return false;
  const k = sha(t).toString('hex'), c = bearers.get(k), now = Date.now();
  if (c && c.until > now) return c.ok;
  misses = misses.filter((x) => now - x < 900_000);
  if (misses.length >= 3) return false;
  const r = await fetch(PYD_ME, { headers: { authorization: `Bearer ${t}` }, signal: AbortSignal.timeout(5000) }).catch(() => null);
  if (!r || r.status === 429 || r.status >= 500) return false; // Pyd down or locked: not cached
  const kind = r.ok ? (await r.json().catch(() => ({})))?.device?.kind : null, ok = kind === 'app' || kind === 'qued';
  if (!r.ok) misses.push(now);
  if (bearers.size > 1000) bearers.clear();
  bearers.set(k, { ok, until: now + 300_000 });
  return ok;
}

function appFor(reqUrl) {
  const m = /^\/apps\/([a-z0-9-]+)(\/.*)?$/s.exec(reqUrl), a = m && APPS.get(m[1]);
  return a && { ...a, slug: m[1], rest: m[2] || '', base: a.url.pathname.replace(/\/$/, '') }; // an app URL may carry a path: Name=https://host:port/sub
}
// What the app gets: its own host, and every cookie except this login's
function upHeaders(req, u) {
  const h = { ...req.headers, host: u.host };
  const c = (h.cookie || '').split(/; */).filter((x) => x && !x.startsWith('rb=') && !x.startsWith('pyd_e=')).join('; ');
  if (c) h.cookie = c; else delete h.cookie;
  delete h['x-real-ip']; delete h['x-forwarded-proto']; delete h['x-pyd-user']; delete h['x-rb-proxy'];
  if (APP_KEY) h['x-rb-proxy'] = APP_KEY;
  return h;
}
const cookiePath = (c, slug) => /;\s*path=/i.test(c) ? c.replace(/;\s*path=[^;]*/i, `; Path=/apps/${slug}/`) : `${c}; Path=/apps/${slug}/`;

const pathOf = (u) => { try { return new URL(u, 'http://x').pathname; } catch { return ''; } }; // "//" is no URL
const server = http.createServer((req, res) => respond(req, res).catch((e) => { // also a client that hung up mid-request
  if (!req.destroyed) console.error('request failed:', e.message);
  if (res.headersSent) res.destroy(); else { res.writeHead(500, HEAD); res.end('failed'); }
}));
async function respond(req, res) {
  const send = (code, body, type = 'text/html; charset=utf-8', extra = {}) => { res.writeHead(code, { ...HEAD, 'content-type': type, ...extra }); res.end(body); };
  const url = pathOf(req.url);
  if (!url) return send(400, 'bad request', 'text/plain');
  if (req.method === 'POST' && url === '/login') {
    if (PYD_ONLY) return send(404, 'not found', 'text/plain');
    let body = '';
    for await (const c of req) if ((body += c).length > 1024) return send(413, 'too large');
    const now = Date.now(), ip = req.headers['x-real-ip'] || 'local'; // set by nginx; the socket is not reachable otherwise
    const recent = (fails.get(ip) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= 5) return send(429, 'Too many attempts, wait a minute.');
    const form = new URLSearchParams(body);
    if (!(same(form.get('password') ?? '', PASSWORD) && codeOk((form.get('code') ?? '').replace(/\s/g, '')))) {
      fails.set(ip, [...recent, now]); if (fails.size > 1000) fails.clear();
      return send(401, loginPage(req).replace('<!--err-->', '<p>Wrong password or code.</p>'));
    }
    const token = crypto.randomBytes(32).toString('hex');
    for (const [h, exp] of sessions) if (exp < now) sessions.delete(h);
    sessions.set(sha(token).toString('hex'), now + 7 * 864e5); saveSessions();
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    return send(303, '', 'text/plain', { location: '/', 'set-cookie': `rb=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800${secure}` });
  }
  if (url.startsWith('/apps/')) {
    const app = appFor(req.url);
    if (!app || !authed(req)) return send(app ? 401 : 404, app ? 'unauthorized' : 'not found', 'text/plain');
    if (!app.rest) return send(301, '', 'text/plain', { location: `/apps/${app.slug}/` });
    const { url: u } = app, secure = u.protocol === 'https:';
    // shortcut: an https app's certificate is not checked (self-signed apps); the path is a private network such as ZeroTier, pin the cert if that changes
    const up = (secure ? https : http).request({ host: u.hostname, port: u.port || (secure ? 443 : 80), method: req.method, path: app.base + app.rest, headers: upHeaders(req, u), rejectUnauthorized: false }, (r) => {
      const h = { ...r.headers, 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY' };
      if (h['set-cookie']) h['set-cookie'] = h['set-cookie'].map((c) => cookiePath(c, app.slug));
      res.writeHead(r.statusCode, h); r.pipe(res); r.on('aborted', () => res.destroy());
    });
    up.on('error', () => res.headersSent ? res.destroy() : send(502, `${app.name} is not reachable`, 'text/plain'));
    return req.pipe(up);
  }
  if (url === '/api/upload') { // a file for the page's open file picker (sent in the request body, one file each)
    if (req.method !== 'POST' || !authed(req) || req.headers['x-rb'] !== '1') return send(401, 'unauthorized', 'text/plain');
    const v = viewer; if (!v?.chooser) { req.resume(); return send(409, 'No file picker is open', 'text/plain'); }
    const name = (() => { try { return decodeURIComponent(req.headers['x-name'] || ''); } catch { return ''; } })().replace(/[\\/\x00-\x1f]/g, '_').slice(0, 200) || 'file';
    let n = v.picked.reduce((a, f) => a + f.buffer.length, 0); const chunks = [];
    for await (const c of req) { if ((n += c.length) > MAX_PICK) { req.resume(); return send(413, 'Too large: 50 MB in all', 'text/plain'); } chunks.push(c); }
    v.picked.push({ name, mimeType: String(req.headers['content-type'] || 'application/octet-stream').slice(0, 100), buffer: Buffer.concat(chunks) });
    return send(204, '', 'text/plain');
  }
  if (url.startsWith('/api/scripts')) {
    if (!authed(req)) return send(401, 'unauthorized', 'text/plain');
    const name = (() => { try { return decodeURIComponent(url.slice(13)); } catch { return '%'; } })();
    if (req.method === 'GET' && !name) return send(200, JSON.stringify(listScripts()), 'application/json');
    if (!/^\w[\w .-]{0,58}\.user\.js$/.test(name)) return send(400, 'bad name', 'text/plain');
    const file = path.join(SCRIPTS, name);
    if (req.method === 'PUT') {
      if (req.headers['content-type'] !== 'application/json') return send(415, '', 'text/plain');
      let b = ''; for await (const c of req) if ((b += c).length > 200_000) return send(413, 'too large', 'text/plain');
      let code; try { code = JSON.parse(b).code; } catch {}
      if (typeof code !== 'string') return send(400, 'bad body', 'text/plain');
      fs.mkdirSync(SCRIPTS, { recursive: true }); fs.writeFileSync(file, code);
    } else if (req.method === 'DELETE') fs.rmSync(file, { force: true });
    else return send(405, '', 'text/plain');
    applyAll();
    return send(204, '', 'text/plain');
  }
  if (url === '/api/read') { // a page as this browser sees it (signed in), as text: for Qued
    if (!authed(req) && !(await bearerOk(req))) return send(401, 'unauthorized', 'text/plain');
    if (req.method !== 'POST' || req.headers['x-rb'] !== '1' || req.headers['content-type'] !== 'application/json') return send(400, 'bad request', 'text/plain');
    let b = ''; for await (const c of req) if ((b += c).length > 10_000) return send(413, 'too large', 'text/plain');
    let v; try { v = watch.validate({ ...JSON.parse(b), minutes: watch.MIN_MINUTES }); } catch { v = 'bad body'; }
    if (typeof v === 'string') return send(400, v, 'text/plain');
    try { return send(200, JSON.stringify({ text: (await inQueue(() => inBackground((p) => watch.read(p, v)))).slice(0, 200_000) }), 'application/json'); }
    catch (e) { return send(422, JSON.stringify({ error: e.message.split('\n')[0] }), 'application/json'); } // not 502: Cloudflare swaps those for its own page
  }
  if (url.startsWith('/api/watches')) {
    if (!authed(req) && !(await bearerOk(req))) return send(401, 'unauthorized', 'text/plain');
    const [, id, action] = /^\/api\/watches\/?([a-z0-9]{0,20})\/?(check)?$/.exec(url) || [];
    if (id === undefined) return send(404, 'not found', 'text/plain');
    if (req.method === 'GET' && !id) return send(200, JSON.stringify(watches.map(({ text, hash, unsent, ...w }) => ({ ...w, preview: (text || '').slice(0, 400) }))), 'application/json');
    if (!id || req.headers['x-rb'] !== '1') return send(400, 'bad request', 'text/plain');
    const i = watches.findIndex((w) => w.id === id);
    if (req.method === 'PUT') {
      if (req.headers['content-type'] !== 'application/json') return send(415, '', 'text/plain');
      let b = ''; for await (const c of req) if ((b += c).length > 10_000) return send(413, 'too large', 'text/plain');
      let v; try { v = watch.validate(JSON.parse(b)); } catch { v = 'bad body'; }
      if (typeof v === 'string') return send(400, v, 'text/plain');
      const old = watches[i], same = old && old.url === v.url && old.selector === v.selector;
      const w = same ? Object.assign(old, v) : { checked: 0, ...v, id }; // same: a check that's running keeps its result
      if (i < 0) watches.push(w); else watches[i] = w;
      watch.save(WATCHES, watches);
      if (!same) runSoon(w);
      return send(204, '', 'text/plain');
    }
    if (i < 0) return send(404, 'not found', 'text/plain');
    if (req.method === 'DELETE') { watches.splice(i, 1); watch.save(WATCHES, watches); return send(204, '', 'text/plain'); }
    if (req.method === 'POST' && action) { const r = await runSoon(watches[i]); return send(200, JSON.stringify(r), 'application/json'); }
    return send(405, '', 'text/plain');
  }
  if (req.method !== 'GET') return send(405, '');
  if (url === '/') return authed(req) ? send(200, pub('index.html').toString().replace('<!--links-->', LINKS))
    : PYD_ONLY ? send(303, '', 'text/plain', { location: signinFor(req) }) : send(200, loginPage(req));
  if (url.startsWith('/novnc/')) { // noVNC library files only
    const f = path.join(NOVNC, url.slice(7));
    if (!authed(req) || !/^(core|vendor)\//.test(path.relative(NOVNC, f)) || !f.endsWith('.js') || !fs.existsSync(f)) return send(404, 'not found', 'text/plain');
    return send(200, fs.readFileSync(f), 'text/javascript; charset=utf-8');
  }
  const f = FILES[url];
  if (url.startsWith('/vnc') && !VNC) return send(404, 'VNC is not configured', 'text/plain');
  if (url === '/api/vnc') return authed(req) ? send(200, JSON.stringify(VNCS.map((v) => v.name)), 'application/json') : send(401, 'unauthorized', 'text/plain');
  if (!f) return send(404, 'not found', 'text/plain');
  if (f[2] && !authed(req)) return send(401, 'unauthorized', 'text/plain');
  if (f[1] === 'font/woff2') return send(200, pub(f[0]), f[1], { 'cache-control': 'public, max-age=604800' });
  send(200, pub(f[0]), f[1] + '; charset=utf-8');
}

// ---- browser: one persistent profile, one viewer at a time ----
let ctxP, viewer = null;
const bg = new WeakSet(); let quietNext = 0; // watch tabs: never shown, listed or remembered
const shown = (ctx) => ctx.pages().filter((p) => !bg.has(p));
const listScripts = () => (fs.existsSync(SCRIPTS) ? fs.readdirSync(SCRIPTS) : []).filter((n) => n.endsWith('.user.js')).sort()
  .map((name) => ({ name, code: fs.readFileSync(path.join(SCRIPTS, name), 'utf8') }));
const hooks = new WeakMap(); // page -> { cdp, ids } for registered userscripts
async function applyScripts(p) {
  let h = hooks.get(p);
  if (!h) {
    const cdp = await p.context().newCDPSession(p);
    await cdp.send('Page.enable'); // without it, addScriptToEvaluateOnNewDocument silently does nothing
    hooks.set(p, (h = { cdp, ids: [] }));
  }
  for (const identifier of h.ids.splice(0)) await h.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => {});
  for (const s of listScripts()) {
    const source = build(s.code);
    if (source) await h.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source }).then((r) => h.ids.push(r.identifier), () => {});
  }
}
const applyAll = () => ctxP?.then((ctx) => ctx.pages().forEach((p) => applyScripts(p).catch(() => {}))); // takes effect on the next page load
// Headless Chromium announces itself as 'HeadlessChrome' in its user agent, which is what bot checks look for.
const chromeMajor = () => { try { return /(\d+)\./.exec(execFileSync(chromium.executablePath(), ['--version']))[1]; } catch {} };
function getCtx({ quiet = false } = {}) {
  if (ctxP) return ctxP;
  const major = chromeMajor(), born = Date.now();
  return (ctxP = chromium.launchPersistentContext(PROFILE, {
    // Full Chromium in new-headless mode and without automation flags, so sites see an ordinary browser (fewer captchas).
    channel: 'chromium', headless: true, chromiumSandbox: true, acceptDownloads: DOWNLOADS, viewport: { width: 1280, height: 720 },
    locale: 'en-US', ignoreDefaultArgs: ['--enable-automation'], args: ['--disable-blink-features=AutomationControlled', ...(PROXY ? ['--proxy-pac-url=data:application/x-ns-proxy-autoconfig;base64,' + Buffer.from(PAC).toString('base64')] : [])],
    ...(major && { userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36` }),
  }).then(async (ctx) => {
    // Copy out: what a page puts on the clipboard (Copy buttons) goes to the viewer.
    await ctx.exposeBinding('__rbClip', ({ page }, text) => { if (viewer?.page === page && typeof text === 'string') sendJson(viewer, { t: 'clip', s: text.slice(0, 100_000) }); });
    await ctx.addInitScript(CLIP_HOOK);
    const tick = setInterval(() => exportCookies(ctx), 30 * 60_000);
    ctx.on('close', () => {
      ctxP = undefined; clearInterval(tick);
      if (Date.now() - born > 60_000) reopen ??= open; // it crashed: the tabs come back, unless they crashed it right away
    });
    ctx.pages().forEach(wire);
    ctx.on('page', (p) => { if (quietNext > 0) { quietNext--; bg.add(p); return; } wire(p); if (viewer) attach(viewer, p); });
    if (!quiet) await restoreTabs(ctx);
    return ctx;
  }, (e) => { ctxP = undefined; throw e; }));
}
async function restoreTabs(ctx) { // the tabs that were open before a restart of the browser or the server
  const r = reopen; reopen = null;
  if (!r?.urls.length) return;
  const [first, ...rest] = r.urls, pages = [shown(ctx)[0] ?? await ctx.newPage()];
  pages[0].asked = first; await pages[0].goto(first, { waitUntil: 'commit', timeout: 10_000 }).catch(() => {});
  for (const u of rest) { const p = await ctx.newPage(); pages.push(p); p.asked = u; p.goto(u, { waitUntil: 'commit' }).catch(() => {}); }
  last = pages[r.active] ?? pages[0];
}
const TABS = path.join(STATE, 'tabs.json');
let open = null, last = null, quitting = false, tabsT; // { urls, active } as last written, and the page the viewer was on
function saveTabs(ctx) {
  if (reopen) return; // the earlier tabs aren't back yet
  // a page that didn't load (no home exit, site down) keeps the address it was asked for or last had
  for (const p of shown(ctx)) if (/^https?:/.test(p.url())) p.asked = p.url();
  const pages = shown(ctx).filter((p) => p.asked);
  open = { urls: pages.map((p) => p.asked), active: Math.max(0, pages.indexOf(last)) };
  try { fs.writeFileSync(TABS + '.tmp', JSON.stringify(open), { mode: 0o600 }); fs.renameSync(TABS + '.tmp', TABS); } catch (e) { console.error('tabs not saved:', e.message); }
}
const tabsChanged = () => { clearTimeout(tabsT); tabsT = setTimeout(async () => { const ctx = await ctxP?.catch(() => null); if (ctx) saveTabs(ctx); }, 1000); tabsT.unref(); };
// Runs in every page before its own scripts. The page can't tell the difference: its writes still succeed.
const CLIP_HOOK = `(() => {
  const out = (t) => { try { if (t) window.__rbClip(String(t)); } catch {} };
  const sel = () => { const a = document.activeElement; return a && typeof a.selectionStart === 'number' && a.value != null ? a.value.slice(a.selectionStart, a.selectionEnd) : String(getSelection() || ''); };
  const cb = navigator.clipboard;
  if (cb) { const w = cb.writeText?.bind(cb); if (w) cb.writeText = (t) => { out(t); return w(t).catch(() => {}); }; }
  const ex = document.execCommand.bind(document);
  document.execCommand = (c, ...a) => { if (/^(copy|cut)$/i.test(c)) out(sel()); return ex(c, ...a); };
  document.addEventListener('copy', (e) => { setTimeout(() => out(e.clipboardData?.getData('text/plain') || sel())); }, true);
})()`;
// Ctrl+C in the viewer: the selection on the remote page.
const copySelection = (p) => p.evaluate(() => { const a = document.activeElement; return a && typeof a.selectionStart === 'number' && a.value != null ? a.value.slice(a.selectionStart, a.selectionEnd) : String(getSelection() || ''); }).catch(() => '');

// Chromium only grows over days: with nobody watching for an hour it's closed, and opened again with the same tabs
// (cookies and logins live in the profile) when someone connects.
const IDLE_RESTART = +(process.env.RB_IDLE_RESTART_MIN ?? 60) * 60_000;
let idleT, downloading = 0;
let reopen = (() => { try { const r = JSON.parse(fs.readFileSync(path.join(STATE, 'tabs.json'), 'utf8')); return Array.isArray(r.urls) ? r : null; } catch { return null; } })();
function idleRestart() {
  clearTimeout(idleT);
  if (!IDLE_RESTART) return;
  idleT = setTimeout(async () => {
    if (viewer || !ctxP) return;
    if (downloading || checking) return idleRestart();
    const ctx = await ctxP.catch(() => null); if (!ctx || viewer) return;
    clearTimeout(tabsT); saveTabs(ctx);
    const used = () => os.totalmem() - os.freemem(), before = used();
    await exportCookies(ctx);
    await ctx.close().catch(() => {});
    if (!viewer) reopen ??= open;
    console.log(`idle restart: browser closed after ${IDLE_RESTART / 60_000} min unwatched, ${(reopen ?? open)?.urls.length ?? 0} tabs kept, ${Math.round((before - used()) / 2 ** 20)} MB freed`);
  }, IDLE_RESTART);
}
// YouTube sign-in for the Lyd server (RB_YT_COOKIES): this browser's Google and YouTube cookies in the Netscape format
// yt-dlp reads, written when the viewer leaves, every 30 min while the browser runs, and before it closes. Only when
// signed in, so a signed-out browser never replaces a good file.
const YT_COOKIES = process.env.RB_YT_COOKIES || '';
async function exportCookies(ctx) {
  if (!YT_COOKIES || !ctx) return;
  const cs = (await ctx.cookies().catch(() => [])).filter((c) => /(^|\.)(youtube|google)\.com$/.test(c.domain));
  if (!cs.some((c) => /^(SID|__Secure-[13]PSID)$/.test(c.name))) return;
  const line = (c) => [(c.httpOnly ? '#HttpOnly_' : '') + c.domain, c.domain.startsWith('.') ? 'TRUE' : 'FALSE', c.path,
    c.secure ? 'TRUE' : 'FALSE', Math.max(0, Math.round(c.expires)), c.name, c.value].join('\t');
  try {
    fs.writeFileSync(YT_COOKIES + '.tmp', '# Netscape HTTP Cookie File\n' + cs.map(line).join('\n') + '\n', { mode: 0o600 });
    fs.renameSync(YT_COOKIES + '.tmp', YT_COOKIES);
  } catch (e) { console.error('cookie export failed:', e.message); }
}
async function saveDownload(d) {
  downloading++;
  try { await saveDownload1(d); } finally { downloading--; }
}
async function saveDownload1(d) {
  const name = d.suggestedFilename().replace(/[\\/\x00-\x1f]/g, '_').slice(0, 200) || 'download';
  const tell = (state, extra = {}) => viewer && sendJson(viewer, { t: 'dl', name, state, ...extra });
  tell('downloading');
  try {
    const f = await d.path(); // waits for the download to finish
    if (!f) throw new Error(await d.failure() || 'download failed');
    const size = fs.statSync(f).size;
    if (size > MAX_DOWNLOAD) throw new Error('too large for the upload (over 95 MB)');
    const hash = crypto.createHash('sha256'); for await (const c of fs.createReadStream(f)) hash.update(c);
    const hex = hash.digest('hex'), auth = { authorization: `Bearer ${DROP_TOKEN}` };
    const put = await fetch(`${PYD_URL}/v1/blobs/${hex}`, { method: 'PUT', headers: auth, body: fs.createReadStream(f), duplex: 'half' });
    if (!put.ok) throw new Error(`Pyd upload: HTTP ${put.status}`);
    const r = await fetch(`${PYD_URL}/v1/files/commit`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ path: `Downloads/${name}`, sha: hex }) });
    if (!r.ok) throw new Error(`Pyd: HTTP ${r.status}`);
    tell('saved', { path: (await r.json()).path });
  } catch (e) { tell('failed', { error: e.message }); console.error('download failed:', e.message); }
  finally { d.delete().catch(() => {}); }
}
function wire(p) {
  applyScripts(p).catch(() => {});
  if (DOWNLOADS) p.on('download', saveDownload);
  // A page's file picker: the viewer is asked for the files, which are handed to the page from memory (Playwright
  // cleans up after itself, nothing of ours stays on disk).
  p.on('filechooser', (fc) => {
    if (viewer?.page !== p) return;
    viewer.chooser = fc; viewer.picked = [];
    sendJson(viewer, { t: 'pick', multiple: fc.isMultiple() });
  });
  // alert, confirm and prompt go to the viewer. The page waits for the answer, so without a viewer that shows them (the iPhone app doesn't yet) it's a no.
  p.on('dialog', (d) => {
    if (d.type() === 'beforeunload') return d.accept().catch(() => {});
    if (viewer?.page !== p || !viewer.dialogs) return d.dismiss().catch(() => {});
    viewer.dialog = d;
    sendJson(viewer, { t: 'dialog', kind: d.type(), s: d.message().slice(0, 5000), v: d.defaultValue() });
  });
  const upd = () => { tabsChanged(); if (viewer) tabs(viewer).catch(() => {}); };
  p.on('domcontentloaded', upd); p.on('framenavigated', upd); p.on('load', upd);
  p.on('close', async () => {
    if (quitting) return;
    if (viewer?.page !== p) return upd();
    try {
      const ctx = await getCtx(), page = shown(ctx).at(-1) ?? await ctx.newPage();
      if (viewer) attach(viewer, page);
    } catch (e) { console.error('no tab to show:', e.message); viewer?.ws.close(1011, 'browser failed'); }
  });
}
const sendJson = (v, o) => v.ws.readyState === 1 && v.ws.send(JSON.stringify(o));
async function tabs(v) {
  const pages = shown(await getCtx());
  sendJson(v, { t: 'tabs', active: pages.indexOf(v.page), tabs: await Promise.all(pages.map(async (p) => ({ title: await p.title().catch(() => ''), url: p.url() }))) });
}
async function detach(v) {
  clearTimeout(v.idle);
  const c = v.cdp; v.cdp = null;
  await c?.send('Page.stopScreencast').catch(() => {}); await c?.detach().catch(() => {});
}
// Serialized: overlapping attaches used to leak a screencast per page, so old tabs kept streaming over new ones.
const attach = (v, page) => (v.lock = v.lock.then(() => doAttach(v, page)).catch(() => {}));
async function sharpen(v, cdp, seq) {
  if (v.cdp !== cdp || v.seq !== seq || v.inflight > 1 || v.ws.readyState !== 1) return;
  const r = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 88 }).catch(() => null);
  if (r && v.cdp === cdp && v.seq === seq && v.ws.readyState === 1) { v.ws.send(Buffer.from(r.data, 'base64')); v.inflight++; v.sent.push(Date.now()); }
}
// Frame quality follows the link: the time from sending a frame to its ack. A slow link gets smaller, rougher frames
// (the viewer scales them up) so the picture keeps up; a pause then sends one sharp full-size frame as before.
const LEVELS = [{ q: 50, k: 1 }, { q: 40, k: 1 }, { q: 35, k: 0.75 }, { q: 30, k: 0.5 }];
const cast = (v) => ({ format: 'jpeg', quality: LEVELS[v.level].q, maxWidth: Math.round(v.w * LEVELS[v.level].k), maxHeight: Math.round(v.h * LEVELS[v.level].k) });
function adapt(v, cdp) {
  const want = v.rtt > 900 ? 3 : v.rtt > 450 ? 2 : v.rtt > 200 ? 1 : 0;
  // one step at a time, worse quickly (2 s) and better slowly (8 s)
  const next = want > v.level ? v.level + 1 : want < v.level ? v.level - 1 : v.level;
  if (next === v.level || Date.now() - v.levelAt < (next > v.level ? 2000 : 8000)) return;
  v.level = next; v.levelAt = Date.now();
  // Chromium keeps a running screencast's settings: stop it and start again with the new ones
  cdp.send('Page.stopScreencast').then(() => v.cdp === cdp && cdp.send('Page.startScreencast', cast(v))).catch(() => {});
}
async function doAttach(v, page) {
  await detach(v);
  v.page = last = page; tabsChanged();
  await page.setViewportSize({ width: v.w, height: v.h }).catch(() => {});
  sendJson(v, { t: 'view', w: v.w, h: v.h });
  const cdp = (v.cdp = await page.context().newCDPSession(page));
  v.inflight = 0; v.deferred = []; v.seq = 0; v.sent = []; v.rtt ??= 100; v.level ??= 0; v.levelAt = Date.now();
  // Pacing: the client acks every frame it receives; Chromium is only told to continue while <3 frames are unacked,
  // so a slow link lowers the frame rate instead of building up seconds of lag.
  const ack = (f) => cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
  v.release = () => {
    v.inflight = Math.max(0, v.inflight - 1); const f = v.deferred.shift(); if (f) ack(f);
    const t = v.sent.shift(); if (t) { v.rtt = 0.8 * v.rtt + 0.2 * (Date.now() - t); adapt(v, cdp); }
  };
  cdp.on('Page.screencastFrame', (f) => {
    if (v.cdp !== cdp || v.ws.readyState !== 1) return;
    v.ws.send(Buffer.from(f.data, 'base64')); v.inflight++; v.seq++; v.sent.push(Date.now());
    if (v.inflight < 3) ack(f); else v.deferred.push(f);
    clearTimeout(v.idle); const seq = v.seq;
    v.idle = setTimeout(() => sharpen(v, cdp, seq), 300); // motion frames are low quality; once still, send one crisp frame
  });
  await cdp.send('Page.startScreencast', cast(v));
  await page.bringToFront().catch(() => {});
  tabs(v);
}

const num = (x, lo, hi) => Math.min(hi, Math.max(lo, Number.isFinite(+x) ? +x : lo));
const BTN = { left: 1, middle: 1, right: 1 };
async function handle(v, m) {
  const p = v.page, ctx = await getCtx();
  if (m.t === 'size') { v.w = num(m.w, 200, 4096); v.h = num(m.h, 200, 4096); return attach(v, p); }
  if (m.t === 'newtab') return void (await ctx.newPage());
  if (m.t === 'tab') return attach(v, shown(ctx)[m.i] ?? p);
  if (m.t === 'close') return void (await shown(ctx)[m.i]?.close());
  if (m.t === 'picked') {
    const fc = v.chooser, files = v.picked ?? []; v.chooser = null; v.picked = [];
    if (fc && files.length) await fc.setFiles(fc.isMultiple() ? files : files.slice(0, 1)).catch((e) => sendJson(v, { t: 'dl', state: 'failed', name: 'upload', error: e.message }));
    return;
  }
  const btn = BTN[m.b] ? m.b : 'left', x = num(m.x, 0, 4096), y = num(m.y, 0, 4096);
  switch (m.t) {
    case 'move': return p.mouse.move(x, y);
    case 'down': await p.mouse.move(x, y); return p.mouse.down({ button: btn, clickCount: num(m.c, 1, 3) });
    case 'up': await p.mouse.move(x, y); return p.mouse.up({ button: btn, clickCount: num(m.c, 1, 3) });
    case 'wheel': return p.mouse.wheel(num(m.dx, -5000, 5000), num(m.dy, -5000, 5000));
    case 'key': return typeof m.k === 'string' && m.k.length <= 20 && (m.d ? p.keyboard.down(m.k) : p.keyboard.up(m.k));
    case 'text': return p.keyboard.insertText(String(m.s).slice(0, 4_000_000));
    // not awaited: a slow page must not hold up clicks and keys, or the next address
    case 'go': { const u = normUrl(m.url); if (u) { p.asked = u; p.goto(u, { waitUntil: 'commit' }).catch(() => {}); } return; }
    case 'back': return void p.goBack({ waitUntil: 'commit' }).catch(() => {});
    case 'fwd': return void p.goForward({ waitUntil: 'commit' }).catch(() => {});
    case 'reload': return void p.reload({ waitUntil: 'commit' }).catch(() => {});
    case 'copy': { const s = await copySelection(p); if (s) sendJson(v, { t: 'clip', s: s.slice(0, 100_000) }); return; }
  }
}

// "Origin: null" (sandboxed frames, file: pages) is no URL: new URL() threw and took the server down
const sameOrigin = (o, host) => { if (!o) return true; try { return new URL(o).host === host; } catch { return false; } };
const PING = +(process.env.RB_PING_MS || 30_000); // Cloudflare drops a connection that's quiet for 100 s
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 << 20, perMessageDeflate: false });
server.on('upgrade', (req, sock, head) => {
  const o = req.headers.origin;
  const p = pathOf(req.url);
  sock.on('error', () => sock.destroy());
  if (p.startsWith('/apps/')) { // raw byte pipe to the app's own WebSocket, after this login and an Origin check
    const app = appFor(req.url);
    if (!app?.rest || !authed(req) || !sameOrigin(o, req.headers.host)) { sock.write('HTTP/1.1 403 Forbidden\r\n\r\n'); return sock.destroy(); }
    const u = app.url, secure = u.protocol === 'https:', port = +(u.port || (secure ? 443 : 80));
    const up = secure ? tls.connect({ host: u.hostname, port, servername: net.isIP(u.hostname) ? '' : u.hostname, rejectUnauthorized: false }) : net.connect(port, u.hostname);
    up.once(secure ? 'secureConnect' : 'connect', () => {
      up.setNoDelay(true); sock.setNoDelay(true);
      up.write(`GET ${app.base}${app.rest} HTTP/1.1\r\n` + Object.entries(upHeaders(req, u)).map(([k, v]) => `${k}: ${v}\r\n`).join('') + '\r\n');
      if (head.length) up.write(head);
      sock.pipe(up).pipe(sock);
    });
    up.on('error', () => sock.destroy()); sock.on('error', () => up.destroy()); up.on('close', () => sock.destroy()); sock.on('close', () => up.destroy());
    return;
  }
  if (!(p === '/ws' || (p === '/vnc' && VNC)) || !authed(req) || !sameOrigin(o, req.headers.host)) { sock.write('HTTP/1.1 403 Forbidden\r\n\r\n'); return sock.destroy(); }
  const target = VNCS[+(new URL(req.url, 'http://x').searchParams.get('m') || 0)] ?? VNCS[0];
  wss.handleUpgrade(req, sock, head, (ws) => {
    ws.on('error', (e) => console.error('viewer connection:', e.message)); // too big a message, a broken frame: it closes by itself
    let missed = 0;
    const beat = setInterval(() => (missed++ < 2 ? ws.ping() : ws.terminate()), PING);
    ws.on('pong', () => (missed = 0)); ws.on('close', () => clearInterval(beat));
    p === '/vnc' ? onVnc(ws, target) : onConnect(ws);
  });
});
// Raw RFB bytes between the browser (noVNC) and the VNC server, no inspection.
function onVnc(ws, { host, port }) {
  const tcp = net.connect(port, host);
  tcp.setNoDelay(true);
  tcp.on('data', (d) => { // pause the Mac while the browser's link is backed up, instead of queueing stale frames
    ws.send(d, () => tcp.isPaused() && ws.bufferedAmount < 1 << 20 && tcp.resume());
    if (ws.bufferedAmount > 4 << 20) tcp.pause();
  }).on('close', () => ws.close()).on('error', () => ws.close());
  ws.on('message', (d) => tcp.write(d)).on('close', () => tcp.destroy());
}

function answer(v, ok, text) {
  const d = v.dialog; v.dialog = null;
  if (d) (ok ? d.accept(typeof text === 'string' ? text : undefined) : d.dismiss()).catch(() => {});
}
async function onConnect(ws) {
  viewer?.ws.close(4000, 'opened elsewhere');
  const v = (viewer = { ws, page: null, cdp: null, w: 1280, h: 720, q: Promise.resolve(), lock: Promise.resolve(), pend: {} });
  clearTimeout(idleT);
  ws.on('close', () => { detach(v); answer(v, false); if (viewer === v) { viewer = null; idleRestart(); ctxP?.then(exportCookies, () => {}); } });
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'ack') return v.release?.();
    if (m.t === 'dialogs') return void (v.dialogs = true);
    if (m.t === 'dialog') return answer(v, m.ok === true, m.s); // not queued: the click that opened it is still waiting
    if (m.t === 'move' || m.t === 'wheel') { // coalesce bursts: only the latest position / the summed scroll matters
      const q = v.pend[m.t];
      if (q) { if (m.t === 'move') Object.assign(q, m); else { q.dx = (+q.dx || 0) + (+m.dx || 0); q.dy = (+q.dy || 0) + (+m.dy || 0); } return; }
      v.pend[m.t] = { ...m };
    }
    v.q = v.q.then(() => { // serialize so input order is kept
      const mm = m.t === 'move' || m.t === 'wheel' ? v.pend[m.t] : m;
      if (mm !== m) v.pend[m.t] = null;
      return v.page && handle(v, mm);
    }).catch(() => {});
  });
  v.q = (async () => {
    try {
      const ctx = await getCtx();
      await restoreTabs(ctx); // the browser may already be open for a watch, without them
      await attach(v, shown(ctx).find((p) => p === last) ?? shown(ctx)[0] ?? await ctx.newPage());
    } catch (e) { console.error('browser start failed:', e.message); ws.close(1011, 'browser failed'); }
  })();
}

// ---- page watches: one at a time, in a background tab of the same signed-in profile ----
const WATCHES = path.join(STATE, 'watches.json');
const watches = watch.load(WATCHES);
let checking = 0, watchQ = Promise.resolve();
const inQueue = (fn) => (watchQ = watchQ.then(fn, fn)); // background pages open one at a time
const runSoon = (w) => inQueue(() => runWatch(w));
// fn(page) on a page the viewer doesn't see. A browser started only for this is closed again afterwards.
async function inBackground(fn) {
  checking++;
  const wasOpen = !!ctxP;
  try {
    const ctx = await getCtx({ quiet: true });
    quietNext = 1;
    let p; try { p = await ctx.newPage(); } finally { quietNext = 0; }
    bg.add(p);
    try { return await fn(p); } finally { await p.close().catch(() => {}); }
  } finally {
    checking--;
    if (!wasOpen && !viewer && !downloading && !checking) {
      const ctx = await ctxP?.catch(() => null);
      if (ctx && !viewer) { await exportCookies(ctx); await ctx.close().catch(() => {}); }
    }
  }
}
const saveWatches = () => { try { watch.save(WATCHES, watches); } catch (e) { console.error('watches not saved:', e.message); } };
const deliver = (w) => watch.deliver(w, (note) => watch.notify(PYD_URL, NOTIFY_TOKEN, note), saveWatches);
async function runWatch(w) {
  if (!watches.includes(w)) return { error: 'deleted' };
  let text = null, error = '';
  try { text = await inBackground((p) => watch.read(p, w)); } catch (e) { error = e.message.split('\n')[0]; }
  if (!watches.includes(w)) return { error: 'changed meanwhile' };
  const note = watch.record(w, text, error, Date.now());
  if (note) w.unsent = [...(w.unsent ?? []), note].slice(-10);
  saveWatches();
  await deliver(w);
  return { ok: !error, error, changed: !!note && text !== null };
}
const queued = new Set();
setInterval(() => { const now = Date.now(); for (const w of watches) if ((watch.due(w, now) || w.unsent?.length) && !queued.has(w)) { queued.add(w); (watch.due(w, now) ? runSoon(w) : inQueue(() => deliver(w))).finally(() => queued.delete(w)); } }, 60_000).unref();

if (isNaN(LISTEN)) { fs.rmSync(LISTEN, { force: true }); server.listen(LISTEN, () => fs.chmodSync(LISTEN, 0o660)); }
else server.listen(+LISTEN, '127.0.0.1');
process.on('unhandledRejection', (e) => console.error('unhandled:', e?.stack || e)); // one failed page call isn't worth everyone's tabs
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, async () => { const c = await ctxP?.catch(() => null); quitting = true; if (c) saveTabs(c); clearTimeout(tabsT); await exportCookies(c); await c?.close().catch(() => {}); process.exit(0); });
