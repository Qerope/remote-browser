// End to end with a real Chromium (npm run test:browser): a second viewer takes over, a slow link gets smaller
// frames, a page's file picker gets a file from the viewer, and an unwatched browser restarts with its tabs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { totp } from './totp.js';

const SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// JPEG frame width, from its start-of-frame marker
const jpegWidth = (b) => { for (let i = 2; i < b.length - 8;) { const m = b[i + 1], len = b.readUInt16BE(i + 2); if (m >= 0xc0 && m <= 0xc2) return b.readUInt16BE(i + 7); i += 2 + len; } return 0; };

test('viewer takeover, adaptive frames, file uploads, idle restart', { timeout: 120_000 }, async (t) => {
  const site = http.createServer((q, r) => r.end(`<!doctype html><title>start</title><style>@keyframes s{to{transform:rotate(360deg)}}
    i{position:absolute;left:400px;top:100px;width:200px;height:200px;background:linear-gradient(red,blue);animation:s 1s linear infinite}
    input{position:absolute;left:0;top:0;width:300px;height:100px}</style><input type=file id=f><i></i>
    <script>f.onchange=async()=>{const x=f.files[0];document.title=x.name+':'+(await x.text())}</script>`));
  await new Promise((r) => site.listen(0, '127.0.0.1', r)); t.after(() => site.close());
  const page = `http://127.0.0.1:${site.address().port}/upload`;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-e2e-')), port = 20000 + Math.floor(Math.random() * 20000);
  let out = '';
  const p = spawn('node', ['server.js'], { env: { ...process.env, RB_LISTEN: String(port), RB_PASSWORD: 'pw-pw-pw-pw-pw-pw', RB_TOTP_SECRET: SECRET,
    RB_PROFILE: path.join(dir, 'profile'), RB_SCRIPTS: dir, STATE_DIRECTORY: dir, RB_IDLE_RESTART_MIN: '0.05' } });
  p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d));
  t.after(() => { p.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/style.css'); break; } catch { await sleep(100); } }
  const login = await fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `password=pw-pw-pw-pw-pw-pw&code=${totp(SECRET)}` });
  const cookie = login.headers.get('set-cookie').split(';')[0];

  const open = () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie } });
    const v = { ws, meta: [], frames: [], ackDelay: 0, closed: null };
    ws.on('message', (d, bin) => {
      if (!bin) return v.meta.push(JSON.parse(d));
      v.frames.push(jpegWidth(d));
      setTimeout(() => ws.readyState === 1 && ws.send('{"t":"ack"}'), v.ackDelay);
    });
    ws.on('close', (code) => (v.closed = code));
    return v;
  };
  const until = async (f, ms = 15_000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const x = f(); if (x) return x; } assert.fail('timed out: ' + f + '\n' + out); };
  const send = (v, o) => v.ws.send(JSON.stringify(o));

  // takeover: the first viewer is told it was opened elsewhere
  const a = open(); await until(() => a.frames.length);
  const v = open(); await until(() => v.closed === null && v.frames.length);
  await until(() => a.closed === 4000);

  // the page size comes first, so a scaled-down frame still maps clicks right
  assert.deepEqual(v.meta.find((m) => m.t === 'view'), { t: 'view', w: 1280, h: 720 });
  send(v, { t: 'go', url: page }); await until(() => v.meta.some((m) => m.t === 'tabs' && m.tabs[0]?.url === page));

  // a slow link: frames get smaller
  await until(() => v.frames.filter((w) => w === 1280).length > 3);
  v.ackDelay = 1200; v.frames.length = 0;
  await until(() => v.frames.some((w) => w && w < 1280), 30_000);
  v.ackDelay = 0;

  // the page's file picker gets the viewer's file
  send(v, { t: 'down', x: 50, y: 50 }); send(v, { t: 'up', x: 50, y: 50 });
  await until(() => v.meta.some((m) => m.t === 'pick'));
  const up = await fetch(base + '/api/upload', { method: 'POST', headers: { cookie, 'x-rb': '1', 'x-name': encodeURIComponent('a b.txt'), 'content-type': 'text/plain' }, body: 'hello' });
  assert.equal(up.status, 204);
  assert.equal((await fetch(base + '/api/upload', { method: 'POST', headers: { cookie }, body: 'x' })).status, 401, 'needs the X-RB header');
  send(v, { t: 'picked' }); await sleep(500); send(v, { t: 'tab', i: 0 });
  await until(() => v.meta.some((m) => m.t === 'tabs' && m.tabs[0]?.title === 'a b.txt:hello'));
  assert.equal((await fetch(base + '/api/upload', { method: 'POST', headers: { cookie, 'x-rb': '1' }, body: 'x' })).status, 409, 'no picker open any more');

  // nobody watching: the browser closes, and comes back with the same tab
  v.ws.close(); await until(() => /idle restart: browser closed after .* 1 tabs kept/.test(out), 20_000);
  const w = open(); await until(() => w.meta.some((m) => m.t === 'tabs' && m.tabs[0]?.url === page));
  w.ws.close();
});

test('odd requests, dialogs, slow pages, tabs after a restart', { timeout: 120_000 }, async (t) => {
  const site = http.createServer((q, r) => { if (q.url !== '/never') r.end(`<!doctype html><title>${q.url.slice(1)}</title><style>button,textarea{position:absolute;left:0;width:300px;height:100px}textarea{top:200px}</style>
    <button onclick="document.title='said:'+confirm('Sure?')+prompt('Name','x')">b</button><textarea oninput="document.title='len:'+value.length"></textarea>`); });
  await new Promise((r) => site.listen(0, '127.0.0.1', r)); t.after(() => { site.closeAllConnections(); site.close(); });
  const at = (p) => `http://127.0.0.1:${site.address().port}/${p}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-e2e-')), port = 20000 + Math.floor(Math.random() * 20000), base = `http://127.0.0.1:${port}`;
  let out = '', p, cookie;
  const start = async () => {
    p = spawn('node', ['server.js'], { env: { ...process.env, RB_LISTEN: String(port), RB_PASSWORD: 'pw-pw-pw-pw-pw-pw', RB_TOTP_SECRET: SECRET, RB_PROFILE: path.join(dir, 'profile'), RB_SCRIPTS: dir, STATE_DIRECTORY: dir } });
    p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d));
    for (let i = 0; i < 50; i++) { try { await fetch(base + '/style.css'); break; } catch { await sleep(100); } }
  };
  t.after(() => { p.kill(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  await start();
  const login = await fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `password=pw-pw-pw-pw-pw-pw&code=${totp(SECRET)}` });
  cookie = login.headers.get('set-cookie').split(';')[0];
  const raw = (path, headers = {}) => new Promise((ok) => http.request({ port, host: '127.0.0.1', path, headers: { cookie, ...headers } }, (r) => { r.resume(); ok(r.statusCode); }).on('error', () => ok(0)).end());
  const until = async (f, ms = 15_000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const x = f(); if (x) return x; } assert.fail('timed out: ' + f + '\n' + out); };
  const open = () => { const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie } }), v = { ws, meta: [], code: null, send: (o) => ws.send(JSON.stringify(o)) };
    ws.on('message', (d, bin) => (bin ? ws.readyState === 1 && ws.send('{"t":"ack"}') : v.meta.push(JSON.parse(d)))); ws.on('close', (c) => (v.code = c)); ws.on('error', () => {});
    v.tabs = () => v.meta.filter((m) => m.t === 'tabs').at(-1); v.title = () => { const s = v.tabs(); return s?.tabs[s.active]?.title; }; return v; };

  assert.equal(await raw('//'), 400); assert.equal(await raw('/api/scripts/%zz'), 400);
  await raw('//', { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' });

  const v = open(); await until(() => v.tabs());
  v.send({ t: 'go', url: at('one') }); await until(() => v.title() === 'one');
  // a slow address doesn't hold up the next one
  v.send({ t: 'go', url: at('never') }); await sleep(300); v.send({ t: 'go', url: at('two') }); await until(() => v.title() === 'two', 5000);
  // a viewer that can't show dialogs isn't left hanging: they're a no
  v.send({ t: 'down', x: 50, y: 50 }); v.send({ t: 'up', x: 50, y: 50 }); await sleep(500); v.send({ t: 'tab', i: 0 });
  await until(() => v.title() === 'said:falsenull', 5000); assert.ok(!v.meta.some((m) => m.t === 'dialog'));
  // confirm and prompt are answered by a viewer that can
  v.send({ t: 'dialogs' });
  v.send({ t: 'down', x: 50, y: 50 }); v.send({ t: 'up', x: 50, y: 50 });
  assert.equal((await until(() => v.meta.find((m) => m.kind === 'confirm'))).s, 'Sure?'); v.send({ t: 'dialog', ok: true });
  assert.equal((await until(() => v.meta.find((m) => m.kind === 'prompt'))).v, 'x'); v.send({ t: 'dialog', ok: true, s: 'Ann' });
  await sleep(300); v.send({ t: 'tab', i: 0 }); await until(() => v.title() === 'said:trueAnn');
  // a paste over 1 MB arrives whole; an oversized message closes that connection only
  v.send({ t: 'down', x: 50, y: 250 }); v.send({ t: 'up', x: 50, y: 250 }); v.send({ t: 'text', s: 'a'.repeat(1_200_000) });
  await sleep(1500); v.send({ t: 'tab', i: 0 }); await until(() => v.title() === 'len:1200000');
  // reconnecting comes back to the tab the viewer was on
  v.send({ t: 'newtab' }); await until(() => v.tabs().tabs.length === 2); v.send({ t: 'go', url: at('three') }); await until(() => v.title() === 'three');
  v.ws.send('x'.repeat(17 << 20)); await until(() => v.code);
  const w = open(); await until(() => w.title() === 'three');
  await sleep(1300);
  // a server restart, then a crash: the tabs and the one shown come back
  p.kill(); await until(() => p.exitCode !== null || p.signalCode); await start();
  const x = open(); await until(() => x.tabs()?.tabs.length === 2 && x.title() === 'three' && x.tabs().tabs[0].url === at('two'));
  await sleep(1300); p.kill('SIGKILL'); await sleep(500); try { execFileSync('pkill', ['-9', '-f', '--', path.join(dir, 'profile')]); } catch { /* it went down with the server */ } fs.rmSync(path.join(dir, 'profile', 'SingletonLock'), { force: true }); await start();
  const y = open(); await until(() => y.tabs()?.tabs.length === 2 && y.title() === 'three');
  // a site that can't be reached keeps its place for the next restart
  await until(() => y.tabs().tabs[y.tabs().active].title === 'three'); y.send({ t: 'go', url: 'http://127.0.0.1:1/down' });
  await until(() => JSON.parse(fs.readFileSync(path.join(dir, 'tabs.json'), 'utf8')).urls.join() === [at('two'), 'http://127.0.0.1:1/down'].join());
  y.ws.close(); assert.doesNotMatch(out, /unhandled/);
});

test('page watches: background tab, change notice through Pyd, browser closed again after', { timeout: 120_000 }, async (t) => {
  let value = 'Price: 10';
  const site = http.createServer((q, r) => r.end(q.url === '/watched' ? `<!doctype html><title>w</title><p id=v>${value}</p><p>static</p>`
    : '<!doctype html><title>start</title><p>start</p>'));
  await new Promise((r) => site.listen(0, '127.0.0.1', r)); t.after(() => site.close());
  const sitebase = `http://127.0.0.1:${site.address().port}`;
  const notes = [];
  let meCalls = 0, down = false;
  const pyd = http.createServer((q, r) => { let b = ''; q.on('data', (c) => (b += c)).on('end', () => {
    if (q.url === '/v1/me') { // Qued token q…, Lyd token l…, anything else unknown
      meCalls++; const kind = { q: 'qued', l: 'lyd' }[q.headers.authorization?.[7]];
      r.writeHead(kind ? 200 : 401); return r.end(JSON.stringify(kind ? { device: { kind } } : {}));
    }
    if (down) { r.writeHead(502); return r.end(); }
    notes.push({ auth: q.headers.authorization, path: q.url, ...JSON.parse(b) }); r.end('{"ok":true}'); }); });
  await new Promise((r) => pyd.listen(0, '127.0.0.1', r)); t.after(() => pyd.close());

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-e2e-')), port = 20000 + Math.floor(Math.random() * 20000);
  let out = '';
  const p = spawn('node', ['server.js'], { env: { ...process.env, RB_LISTEN: String(port), RB_PASSWORD: 'pw-pw-pw-pw-pw-pw', RB_TOTP_SECRET: SECRET,
    RB_PROFILE: path.join(dir, 'profile'), RB_SCRIPTS: dir, STATE_DIRECTORY: dir, RB_IDLE_RESTART_MIN: '0.05',
    RB_PYD_URL: `http://127.0.0.1:${pyd.address().port}`, RB_PYD_NOTIFY_TOKEN: 'notify-token',
    RB_PYD_SIGNIN: 'http://pyd.test/sso' } });
  p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d));
  t.after(() => { p.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/style.css'); break; } catch { await sleep(100); } }
  const login = await fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `password=pw-pw-pw-pw-pw-pw&code=${totp(SECRET)}` });
  const cookie = login.headers.get('set-cookie').split(';')[0], H = { cookie, 'x-rb': '1' };
  const until = async (f, ms = 15_000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const x = await f(); if (x) return x; } assert.fail('timed out: ' + f + '\n' + out); };
  const chromes = () => { try { return execFileSync('pgrep', ['-f', '--', path.join(dir, 'profile')]).toString().trim().split('\n').length; } catch { return 0; } }; // no shell: it would match itself

  // a viewer on a page of its own
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie } }), meta = [];
  ws.on('message', (d, bin) => { if (!bin) meta.push(JSON.parse(d)); else ws.send('{"t":"ack"}'); });
  await until(() => meta.some((m) => m.t === 'view'));
  ws.send(JSON.stringify({ t: 'go', url: sitebase + '/start' }));
  await until(() => meta.some((m) => m.t === 'tabs' && m.tabs[0]?.url === sitebase + '/start'));

  const put = (body, h = H) => fetch(base + '/api/watches/w1', { method: 'PUT', headers: { ...h, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await put({ url: sitebase + '/watched', minutes: 5 }, { cookie })).status, 400, 'needs the X-RB header');
  assert.equal((await put({ url: 'file:///etc/passwd', minutes: 5 })).status, 400);
  assert.equal((await put({ name: 'Shop', url: sitebase + '/watched', selector: '#v', minutes: 5 })).status, 204);
  const check = async () => (await fetch(base + '/api/watches/w1/check', { method: 'POST', headers: H })).json();
  assert.deepEqual(await check(), { ok: true, error: '', changed: false });
  value = 'Price: 8';
  assert.deepEqual(await check(), { ok: true, error: '', changed: true });
  assert.equal(notes.length, 1);
  assert.deepEqual(notes[0], { auth: 'Bearer notify-token', path: '/v1/notify', title: 'Shop changed', body: `Price: 8\n${sitebase}/watched` });
  // a change while Pyd is down is told once it's back
  down = true; value = 'Price: 7'; assert.equal((await check()).changed, true); assert.equal(notes.length, 1);
  down = false; assert.equal((await check()).changed, false); assert.equal(notes[1].body, `Price: 7\n${sitebase}/watched`); assert.equal(notes.length, 2);
  value = 'Price: 8'; await check(); assert.equal(notes.length, 3);
  const [w] = await (await fetch(base + '/api/watches', { headers: { cookie } })).json();
  assert.equal(w.preview, 'Price: 8'); assert.ok(!('text' in w) && !('hash' in w) && w.checked > 0);

  assert.equal((await put({ name: 'Items', url: sitebase + '/watched', selector: 'p', minutes: 5 })).status, 204);
  assert.equal((await check()).ok, true);
  assert.equal((await (await fetch(base + '/api/watches', { headers: { cookie } })).json())[0].preview, 'Price: 8\nstatic', 'every match, one line each');
  // the viewer never saw the watch tab: one tab, still its own page
  await sleep(500);
  assert.ok(meta.filter((m) => m.t === 'tabs').every((m) => m.tabs.length === 1 && !m.tabs.some((x) => x.url.endsWith('/watched'))), JSON.stringify(meta.filter((m) => m.t === 'tabs')));

  // unwatched: the browser closes; a check opens it without the user's tabs and closes it again
  ws.close(); await until(() => /idle restart: browser closed after .* 1 tabs kept/.test(out), 20_000);
  await until(() => chromes() === 0);
  assert.equal((await check()).ok, true);
  await until(() => chromes() === 0, 10_000);
  // Qued: a page as this browser sees it, with a Pyd token; Lyd and unknown tokens are refused; Pyd is asked once a token
  const Q = { authorization: 'Bearer ' + 'q'.repeat(40) };
  const read = (h, body = { url: sitebase + '/watched', selector: '#v' }) => fetch(base + '/api/read', { method: 'POST', headers: { 'x-rb': '1', 'content-type': 'application/json', ...h }, body: JSON.stringify(body) });
  assert.deepEqual(await (await read(Q)).json(), { text: 'Price: 8' });
  assert.equal((await read({ authorization: 'Bearer ' + 'l'.repeat(40) })).status, 401);
  assert.equal((await read({ authorization: 'Bearer ' + 'x'.repeat(40) })).status, 401);
  assert.equal((await read({})).status, 401);
  assert.equal((await read({ cookie })).status, 200);
  const miss = await read(Q, { url: sitebase + '/watched', selector: '#none' });
  assert.equal(miss.status, 422); assert.match((await miss.json()).error, /Timeout|waiting/i);
  assert.equal((await read(Q, { url: 'file:///etc/passwd' })).status, 400);
  assert.equal((await fetch(base + '/api/read', { method: 'POST', headers: { ...Q, 'content-type': 'application/json' }, body: '{}' })).status, 400, 'needs the X-RB header');
  assert.equal((await fetch(base + '/api/watches', { headers: Q })).status, 200);
  assert.equal(meCalls, 3, 'one Pyd check per token');
  assert.equal((await read({ authorization: 'Bearer ' + 'y'.repeat(40) })).status, 401);
  assert.equal((await read({ authorization: 'Bearer ' + 'w'.repeat(40) })).status, 401);
  assert.equal((await read({ authorization: 'Bearer ' + 'v'.repeat(40) })).status, 401);
  assert.equal(meCalls, 5, 'no more than 3 unknown tokens checked per 15 minutes'); // x, y, w asked; v not
  await until(() => chromes() === 0, 10_000);
  // the next viewer still gets its tab back
  const ws2 = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie } }), meta2 = [];
  ws2.on('message', (d, bin) => { if (!bin) meta2.push(JSON.parse(d)); else ws2.send('{"t":"ack"}'); });
  await until(() => meta2.some((m) => m.t === 'tabs' && m.tabs.length === 1 && m.tabs[0]?.url === sitebase + '/start'));
  ws2.close();
  assert.equal((await fetch(base + '/api/watches/w1', { method: 'DELETE', headers: H })).status, 204);
  assert.deepEqual(await (await fetch(base + '/api/watches', { headers: { cookie } })).json(), []);
});
