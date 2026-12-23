import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { normUrl } from './url.js';
import { totp } from './totp.js';
import { toRegex, build } from './userscripts.js';
import fs from 'node:fs';
import * as watch from './watch.js';

const SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

test('totp matches the RFC 6238 vector', () => assert.equal(totp(SECRET, 59000), '287082'));

test('userscript match patterns', () => {
  const m = (p, u) => toRegex(p).test(u);
  assert.ok(m('*://*.example.com/*', 'https://www.example.com/a?b'));
  assert.ok(m('*://*.example.com/*', 'http://example.com/'));
  assert.ok(!m('*://*.example.com/*', 'https://evil.com/example.com/'));
  assert.ok(!m('https://a.com/*', 'https://a.com.evil.com/'));
  assert.ok(m('https://a.com/x?y=1', 'https://a.com/x?y=1'));
  assert.equal(build('// no metadata\nalert(1)'), '', 'no @match runs nowhere');
  assert.doesNotThrow(() => new Function(build('// ==UserScript==\n// @match https://a.com/*\n// ==/UserScript==\nGM_addStyle("x")')));
});

test('normUrl allows http(s)/hosts/search and blocks other schemes', () => {
  assert.equal(normUrl('https://a.com/x'), 'https://a.com/x');
  assert.equal(normUrl('example.com'), 'https://example.com');
  assert.equal(normUrl('example.com:8080/x'), 'https://example.com:8080/x');
  assert.match(normUrl('how to cook rice'), /^https:\/\/duckduckgo\.com\/\?q=/);
  for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'chrome://settings', 'view-source:http://a.com', '']) assert.equal(normUrl(bad), undefined, bad);
});

test('watches: a long page names only what changed in the part that is kept', () => {
  const lines = (n) => Array.from({ length: n }, (_, i) => `line number ${i}`), w = { name: 'w', url: 'https://a.b/' };
  assert.equal(watch.record(w, lines(3000).join('\n'), '', 1), null);
  assert.equal(watch.record(w, lines(3000).join('\n'), '', 2), null);
  assert.match(watch.record(w, ['new', ...lines(3000)].join('\n'), '', 3).body, /^new\nhttps/);
  assert.match(watch.record(w, ['new', ...lines(3000), 'end'].join('\n'), '', 4).body, /^Changed\nhttps/);
});

test('auth gates everything that matters', async (t) => {
  const sock = path.join(os.tmpdir(), `rb-test-${process.pid}.sock`);
  // a stand-in app behind /apps/: echoes what it receives, sets a cookie, and echoes on a WebSocket
  const app = http.createServer((q, r) => {
    let b = ''; q.on('data', (c) => (b += c)).on('end', () => { r.writeHead(200, { 'set-cookie': 's=1; Path=/; HttpOnly' }); r.end(JSON.stringify({ url: q.url, method: q.method, cookie: q.headers.cookie || '', host: q.headers.host, body: b })); });
  });
  new WebSocketServer({ server: app }).on('connection', (w, q) => w.on('message', (d) => w.send(q.url + ':' + d)));
  await new Promise((r) => app.listen(0, '127.0.0.1', r)); t.after(() => app.close());
  const appPort = app.address().port;
  const scriptsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-scripts-'));
  const p = spawn('node', ['server.js'], { env: { ...process.env, RB_LISTEN: sock, RB_PASSWORD: 'correct-horse-battery', RB_TOTP_SECRET: SECRET, RB_SCRIPTS: scriptsDir, STATE_DIRECTORY: scriptsDir, RB_VNC: `127.0.0.1:${appPort}`, RB_PING_MS: '100', RB_APPS: `My <App>=http://127.0.0.1:${appPort},Sub=http://127.0.0.1:${appPort}/sub/,Two=http://127.0.0.1:1/a/|http://127.0.0.1:${appPort}/b/` } });
  t.after(() => p.kill());
  const req = (method, url, { body, cookie } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ socketPath: sock, method, path: url, headers: { ...(cookie && { cookie }), ...(body && { 'content-type': 'application/x-www-form-urlencoded' }) } }, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve({ res, d })); });
    r.on('error', reject); r.end(body);
  });
  for (let i = 0; i < 50; i++) { try { await req('GET', '/style.css'); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  assert.match((await req('GET', '/')).d, /type="password"/);
  assert.equal((await req('GET', '/app.js')).res.statusCode, 401);
  const font = await req('GET', '/fonts/lp-text.woff2');
  assert.equal(font.res.statusCode, 200, 'the login page needs the fonts');
  assert.equal(font.res.headers['content-type'], 'font/woff2');
  assert.equal((await req('GET', '/fonts/../server.js')).res.statusCode, 404);
  assert.equal((await req('POST', '/login', { body: 'password=nope&code=000000' })).res.statusCode, 401);
  assert.equal((await req('POST', '/login', { body: 'password=correct-horse-battery&code=000000' })).res.statusCode, 401, 'right password, wrong code');
  const code = totp(SECRET);
  const ok = await req('POST', '/login', { body: `password=correct-horse-battery&code=${code}` });
  assert.equal((await req('POST', '/login', { body: `password=correct-horse-battery&code=${code}` })).res.statusCode, 401, 'code replay');
  assert.equal(ok.res.statusCode, 303);
  const cookie = ok.res.headers['set-cookie'][0].split(';')[0];
  assert.equal((await req('GET', '/app.js', { cookie })).res.statusCode, 200);
  assert.match((await req('GET', '/', { cookie })).d, /id="screen"/);
  assert.match((await req('GET', '/', { cookie })).d, /<a href="\/apps\/my-app\/" target="_blank" rel="noopener">My &#60;App&#62;<\/a>/, 'toolbar link, name escaped');
  assert.equal((await req('GET', '/apps/my-app/x')).res.statusCode, 401, 'apps need the login');
  assert.equal((await req('GET', '/apps/nope/', { cookie })).res.statusCode, 404);
  assert.equal((await req('GET', '/apps/my-app', { cookie })).res.headers.location, '/apps/my-app/');
  const got = await req('GET', '/apps/my-app/api/x?y=1', { cookie: cookie + '; s=abc' });
  const seen = JSON.parse(got.d);
  assert.equal(seen.url, '/api/x?y=1'); assert.equal(seen.cookie, 's=abc', 'the app never sees this login'); assert.equal(seen.host, `127.0.0.1:${appPort}`);
  assert.equal(got.res.headers['set-cookie'][0], 's=1; Path=/apps/my-app/; HttpOnly', 'app cookie scoped to its path');
  const posted = await new Promise((resolve) => { const r = http.request({ socketPath: sock, method: 'PUT', path: '/apps/my-app/up', headers: { cookie } }, (res) => { let d = ''; res.on('data', (c) => (d += c)).on('end', () => resolve(JSON.parse(d))); }); r.end('x'.repeat(5000)); });
  assert.equal(posted.method + posted.body.length, 'PUT5000', 'uploads pass through');
  const echo = await new Promise((resolve) => { const w = new WebSocket(`ws+unix://${sock}:/apps/my-app/audio?q=1`, { headers: { cookie } }); w.on('open', () => w.send('hi')); w.on('message', (d) => { resolve(String(d)); w.close(); }); w.on('error', (e) => resolve('error ' + e.message)); });
  assert.equal(echo, '/audio?q=1:hi', 'WebSocket passes through');
  assert.equal(JSON.parse((await req('GET', '/apps/sub/api/x?y=1', { cookie })).d).url, '/sub/api/x?y=1', 'an app URL with a path keeps it');
  assert.equal(JSON.parse((await req('GET', '/apps/two/x', { cookie })).d).url, '/b/x', 'an unreachable first address falls back to the next');
  const subEcho = await new Promise((resolve) => { const w = new WebSocket(`ws+unix://${sock}:/apps/sub/hid`, { headers: { cookie } }); w.on('open', () => w.send('k')); w.on('message', (d) => { resolve(String(d)); w.close(); }); w.on('error', (e) => resolve('error ' + e.message)); });
  assert.equal(subEcho, '/sub/hid:k', 'and so does its WebSocket');
  const wsDenied = (headers) => new Promise((resolve) => { const w = new WebSocket(`ws+unix://${sock}:/apps/my-app/audio`, { headers }); w.on('open', () => resolve(false)); w.on('error', () => resolve(true)); });
  assert.ok(await wsDenied({}), 'app ws without login'); assert.ok(await wsDenied({ cookie, origin: 'http://evil.example' }), 'app ws cross-origin');
  assert.ok(await wsDenied({ cookie, origin: 'null' }), 'app ws from an opaque origin');
  assert.equal((await req('GET', '/api/scripts')).res.statusCode, 401);
  const put = (name, body, type = 'application/json') => new Promise((resolve) => { const r = http.request({ socketPath: sock, method: 'PUT', path: '/api/scripts/' + name, headers: { cookie, 'content-type': type } }, (res) => { res.resume(); resolve(res.statusCode); }); r.end(body); });
  assert.equal(await put('a.user.js', JSON.stringify({ code: '// @match https://a.com/*' }), 'text/plain'), 415);
  assert.equal(await put('..%2Fevil.user.js', '{"code":"x"}'), 400);
  assert.equal(await put('a.user.js', '{"code":"// @match https://a.com/*"}'), 204);
  assert.deepEqual(JSON.parse((await req('GET', '/api/scripts', { cookie })).d).map((s) => s.name), ['a.user.js']);
  const rejected = (headers) => new Promise((resolve) => { const w = new WebSocket(`ws+unix://${sock}:/ws`, { headers }); w.on('open', () => resolve(false)); w.on('error', () => resolve(true)); });
  assert.ok(await rejected({}), 'ws without cookie');
  assert.ok(await rejected({ cookie, origin: 'http://evil.example' }), 'ws cross-origin');
  assert.ok(await rejected({ cookie, origin: 'null' }), 'ws from an opaque origin');
  assert.equal((await req('GET', '/style.css')).res.statusCode, 200, 'still up after them');
  // a viewer that stops answering pings is let go, one that answers stays
  const viewer = (autoPong) => { const w = new WebSocket(`ws+unix://${sock}:/vnc`, { headers: { cookie }, autoPong }); w.on('error', () => {}); return w; };
  const alive = viewer(true), dead = viewer(false); t.after(() => { alive.terminate(); dead.terminate(); });
  await new Promise((r) => dead.on('close', r));
  await new Promise((r) => setTimeout(r, 300)); assert.equal(alive.readyState, WebSocket.OPEN);
});

test('Pyd sign-in and sessions that survive a restart', async (t) => {
  const sock = path.join(os.tmpdir(), `rb-test2-${process.pid}.sock`), state = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-state-'));
  const app = http.createServer((q, r) => r.end(JSON.stringify({ cookie: q.headers.cookie || '', user: q.headers['x-pyd-user'] || '', key: q.headers['x-rb-proxy'] || '' })));
  await new Promise((r) => app.listen(0, '127.0.0.1', r)); t.after(() => app.close());
  const start = (extra = {}) => { const p = spawn('node', ['server.js'], { env: { ...process.env, RB_LISTEN: sock, RB_PASSWORD: 'correct-horse-battery', RB_TOTP_SECRET: SECRET, STATE_DIRECTORY: state, RB_APPS: `A=http://127.0.0.1:${app.address().port}`, ...extra } }); t.after(() => p.kill()); return p; };
  const req = (method, url, headers = {}, body) => new Promise((resolve, reject) => {
    const r = http.request({ socketPath: sock, method, path: url, headers }, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve({ res, d })); });
    r.on('error', reject); r.end(body);
  });
  const up = async () => { for (let i = 0; i < 50; i++) { try { await req('GET', '/style.css'); return; } catch { await new Promise((r) => setTimeout(r, 100)); } } };
  let p = start(); await up();
  assert.equal((await req('GET', '/app.js', { 'x-pyd-user': 'x' })).res.statusCode, 401, 'X-Pyd-User means nothing unless enabled');
  assert.doesNotMatch((await req('GET', '/')).d, /Sign in with Pyd/);
  const ok = await req('POST', '/login', { 'content-type': 'application/x-www-form-urlencoded' }, `password=correct-horse-battery&code=${totp(SECRET)}`);
  const cookie = ok.res.headers['set-cookie'][0].split(';')[0];
  assert.doesNotMatch(fs.readFileSync(path.join(state, 'sessions.json'), 'utf8'), new RegExp(cookie.slice(3)), 'only hashes on disk');
  p.kill(); await new Promise((r) => p.once('exit', r));
  p = start({ RB_PYD_SIGNIN: 'https://qerope.me/pyd/sso?h=rb.qerope.me&p=/' }); await up();
  assert.equal((await req('GET', '/app.js', { cookie })).res.statusCode, 200, 'session kept across a restart');
  assert.match((await req('GET', '/')).d, /<a class="pyd" href="https:\/\/qerope.me\/pyd\/sso\?h=rb.qerope.me&#38;p=\/">Sign in with Pyd<\/a>/);
  assert.equal((await req('GET', '/app.js', { 'x-pyd-user': 'abc' })).res.statusCode, 200, 'nginx vouched through Pyd');
  assert.equal((await req('GET', '/app.js', { 'x-pyd-user': '' })).res.statusCode, 401);
  const seen = JSON.parse((await req('GET', '/apps/a/x', { 'x-pyd-user': 'abc', cookie: 'pyd_e=secret; s=1' })).d);
  assert.deepEqual(seen, { cookie: 's=1', user: '', key: '' }, 'the proxied app sees neither the Pyd cookie nor the header');
  p.kill(); await new Promise((r) => p.once('exit', r));
  p = start({ RB_APP_KEY: 'k'.repeat(40), RB_PYD_URL: 'https://qerope.me/pyd/' }); await up();
  assert.match((await req('GET', '/style.css')).res.headers['content-security-policy'], /; report-uri https:\/\/qerope.me\/pyd\/v1\/csp-report$/);
  assert.equal(JSON.parse((await req('GET', '/apps/a/x', { cookie, 'x-rb-proxy': 'forged' })).d).key, 'k'.repeat(40), 'apps get the key, never a client-sent one');
  assert.equal((await req('GET', '/apps/a/x', { 'x-rb-proxy': 'k'.repeat(40) })).res.statusCode, 401, 'the key is not a way in to rb');
  p.kill(); await new Promise((r) => p.once('exit', r));
  const SIGNIN = 'https://qerope.me/pyd/sso?h=rb.qerope.me&p=/';
  p = start({ RB_PYD_SIGNIN: SIGNIN, RB_PASSWORD: '', RB_TOTP_SECRET: '', RB_HOSTS: 'rb.qerope.me,ryd.qerope.me' }); await up();
  assert.equal((await req('GET', '/', { host: 'ryd.qerope.me' })).res.headers.location, 'https://qerope.me/pyd/sso?h=ryd.qerope.me&p=/', 'each listed host signs in for itself');
  assert.equal((await req('GET', '/', { host: 'evil.example' })).res.headers.location, SIGNIN, 'an unlisted host gets the configured sign-in');
  const home = await req('GET', '/');
  assert.equal(home.res.statusCode, 303); assert.equal(home.res.headers.location, SIGNIN, 'Pyd only: straight to the Pyd sign-in');
  assert.equal((await req('POST', '/login', { 'content-type': 'application/x-www-form-urlencoded' }, 'password=x&code=1')).res.statusCode, 404, 'no password login');
  assert.equal((await req('GET', '/app.js', { cookie })).res.statusCode, 401, 'old password sessions no longer count');
  assert.equal((await req('GET', '/app.js', { 'x-pyd-user': 'abc' })).res.statusCode, 200);
  assert.doesNotMatch(home.res.headers['content-security-policy'], /report-uri/, 'no Pyd URL, no reports');
  p.kill(); await new Promise((r) => p.once('exit', r));
  const bad = spawn('node', ['server.js'], { env: { ...process.env, RB_LISTEN: sock, RB_PASSWORD: '', RB_TOTP_SECRET: '', RB_PYD_SIGNIN: '', STATE_DIRECTORY: state } });
  assert.equal(await new Promise((r) => bad.once('exit', r)), 1, 'refuses to start with no way to sign in');
});

test('page watches: validation, change detection, failure notice, summary', async () => {
  assert.equal(typeof watch.validate({ url: 'file:///etc/passwd', minutes: 60 }), 'string');
  assert.equal(typeof watch.validate({ url: 'https://a.com', minutes: 1 }), 'string');
  assert.equal(typeof watch.validate({ url: 'not a url', minutes: 60 }), 'string');
  const v = watch.validate({ url: 'https://shop.example/item', minutes: '15', selector: ' .price ' });
  assert.deepEqual(v, { name: 'shop.example', url: 'https://shop.example/item', selector: '.price', minutes: 15, paused: false });
  assert.ok(!watch.due({ ...watch.validate({ url: 'https://a.com', minutes: 60, paused: true }), checked: 0 }, Date.now()));
  assert.equal(watch.tidy('  a \t b \n\n  c  '), 'a b\nc');
  const w = { ...v, id: 'x', checked: 0 };
  assert.ok(watch.due(w, Date.now()) && !watch.due({ ...w, checked: Date.now() }, Date.now()));
  assert.equal(watch.record(w, 'Price: 10', '', 1), null, 'the first check only sets the baseline');
  assert.equal(watch.record(w, 'Price: 10', '', 2), null);
  const n = watch.record(w, 'Price: 8', '', 3);
  assert.equal(n.title, 'shop.example changed'); assert.match(n.body, /^Price: 8\nhttps:\/\/shop\.example\/item$/);
  assert.equal(w.changed, 3);
  assert.equal(watch.record(w, null, 'timeout', 4), null); assert.equal(watch.record(w, null, 'timeout', 5), null);
  assert.equal(watch.record(w, null, 'timeout', 6).title, 'shop.example: the watch keeps failing');
  assert.equal(watch.record(w, null, 'timeout', 7), null, 'said once');
  assert.equal(watch.record(w, 'Price: 8', '', 8), null, 'recovering with the same text is no change'); assert.equal(w.fails, 0);
  // Pyd down: notices wait and go out in order; one it refuses is dropped
  const sent = []; let err = new Error('down'); w.unsent = ['a', 'b'];
  const send = async (n) => { if (err) throw err; sent.push(n); };
  await watch.deliver(w, send, () => {}); assert.deepEqual(w.unsent, ['a', 'b']);
  err = null; await watch.deliver(w, send, () => {}); assert.deepEqual([sent, w.unsent], [['a', 'b'], []]);
  err = Object.assign(new Error('HTTP 401'), { refused: true }); w.unsent = ['c']; await watch.deliver(w, send, () => {}); assert.deepEqual(w.unsent, []);
  assert.equal(watch.summary('a\nb', 'a'), '1 line removed');
  assert.equal(watch.summary('a', 'a\n1\n2\n3\n4\n5'), '1\n2\n3\n… 2 more');
  const f = path.join(os.tmpdir(), `rb-watches-${process.pid}.json`);
  assert.deepEqual(watch.load(f), []); watch.save(f, [w]); assert.equal(watch.load(f)[0].hash, w.hash);
  assert.equal(fs.statSync(f).mode & 0o777, 0o600); fs.rmSync(f);
});
