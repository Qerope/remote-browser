// End to end with a real Chromium (npm run test:browser): a second viewer takes over, a slow link gets smaller
// frames, a page's file picker gets a file from the viewer, and an unwatched browser restarts with its tabs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-e2e-')), port = 20000 + (process.pid % 20000);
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
