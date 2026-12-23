const $ = (id) => document.getElementById(id);
const c = $('screen'), g = c.getContext('2d'), url = $('url'), stage = $('stage');
const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
const send = (o) => ws.readyState === 1 && ws.send(JSON.stringify(o));
ws.addEventListener('open', () => send({ t: 'dialogs' })); // this viewer can answer a page's alert, confirm and prompt

// frames
let latest = 0, view = null;
ws.onmessage = async (e) => {
  if (typeof e.data === 'string') return onMeta(JSON.parse(e.data));
  const n = ++latest, bm = await createImageBitmap(e.data);
  send({ t: 'ack' }); // tells the server it may send the next frame
  if (n !== latest) return bm.close();
  // the canvas is the page's size; on a slow link frames come smaller and are drawn scaled up
  if (!view && (c.width !== bm.width || c.height !== bm.height)) { c.width = bm.width; c.height = bm.height; }
  g.drawImage(bm, 0, 0, c.width, c.height); bm.close();
};
ws.onclose = (e) => { document.title = 'Disconnected'; if (e.code !== 4000) { toast('Disconnected · reconnecting'); setTimeout(() => location.reload(), 2000); } else {
  const m = document.createElement('main'), h = document.createElement('h1'), b = document.createElement('button');
  m.className = 'gone'; h.textContent = 'Opened on another device'; b.className = 'btn primary'; b.textContent = 'Use here'; b.onclick = () => location.reload();
  m.append(h, b); document.body.replaceChildren(m); b.focus();
} };

// tabs + address bar (page titles are untrusted: textContent only)
let toastT;
function toast(text, button) {
  const t = $('toast'); clearTimeout(toastT);
  t.replaceChildren(text); if (button) t.append(button); t.hidden = false;
  toastT = setTimeout(() => (t.hidden = true), button ? 15000 : 4000);
}
// The page opened a file picker: choose files here, they go to the page.
function onPick(m) {
  const input = document.createElement('input'); input.type = 'file'; input.multiple = !!m.multiple;
  input.onchange = async () => {
    toast(`Sending ${input.files.length > 1 ? input.files.length + ' files' : input.files[0].name}…`);
    try {
      for (const f of input.files) {
        const r = await fetch('/api/upload', { method: 'POST', headers: { 'x-rb': '1', 'x-name': encodeURIComponent(f.name), 'content-type': f.type || 'application/octet-stream' }, body: f });
        if (!r.ok) throw new Error(await r.text());
      }
      send({ t: 'picked' }); toast('Sent');
    } catch (e) { send({ t: 'picked' }); toast(e.message); }
  };
  const b = document.createElement('button'); b.textContent = m.multiple ? 'Choose files' : 'Choose a file'; b.onclick = () => input.click();
  toast('', b);
}
// Copy out: straight to the clipboard when the browser allows it, otherwise a button (a tap counts as permission).
function onClip(s) {
  navigator.clipboard.writeText(s).then(() => toast('Copied'), () => {
    const b = document.createElement('button'); b.textContent = 'Copy';
    b.onclick = () => navigator.clipboard.writeText(s).then(() => toast('Copied'), () => toast('Copy failed'));
    toast('', b);
  });
}
const DL = { downloading: 'Downloading ', saved: 'Saved to Pyd: ', failed: 'Download failed: ' };
function onMeta(m) {
  if (m.t === 'clip') return onClip(m.s);
  if (m.t === 'view') { view = m; if (c.width !== m.w || c.height !== m.h) { c.width = m.w; c.height = m.h; } return; }
  if (m.t === 'pick') return onPick(m);
  if (m.t === 'dialog') { // the page waits for this answer
    const r = m.kind === 'prompt' ? prompt(m.s, m.v) : m.kind === 'confirm' ? confirm(m.s) : (alert(m.s), true);
    send({ t: 'dialog', ok: r !== null && r !== false, s: typeof r === 'string' ? r : undefined });
    return releaseAll(); // the key that opened it came up in the dialog
  }
  if (m.t === 'dl') return toast(DL[m.state] + (m.state === 'saved' ? m.path : m.name) + (m.error ? ` (${m.error})` : ''));
  if (m.t !== 'tabs') return;
  const nav = $('tabs'); nav.replaceChildren();
  m.tabs.forEach((t, i) => {
    const d = document.createElement('div'), b = document.createElement('button'), x = document.createElement('button');
    d.className = 'tab' + (i === m.active ? ' on' : '');
    b.textContent = t.title || t.url || 'New tab'; b.onclick = () => send({ t: 'tab', i });
    x.textContent = '×'; x.setAttribute('aria-label', 'Close tab'); x.onclick = () => send({ t: 'close', i });
    d.append(b, x); nav.append(d);
  });
  const add = document.createElement('button'); add.textContent = '+'; add.setAttribute('aria-label', 'New tab'); add.onclick = () => send({ t: 'newtab' });
  nav.append(add);
  const a = m.tabs[m.active]; if (a) { document.title = a.title || 'Ryd'; if (document.activeElement !== url) url.value = a.url === 'about:blank' ? '' : a.url; }
}
$('bar').onsubmit = (e) => { e.preventDefault(); send({ t: 'go', url: url.value }); c.focus(); };
$('back').onclick = () => send({ t: 'back' }); $('fwd').onclick = () => send({ t: 'fwd' }); $('reload').onclick = () => send({ t: 'reload' });
url.onfocus = () => url.select();

// size
let rt;
const sendSize = () => send({ t: 'size', w: stage.clientWidth, h: stage.clientHeight });
new ResizeObserver(() => { clearTimeout(rt); rt = setTimeout(sendSize, 250); }).observe(stage);
ws.onopen = () => { sendSize(); c.focus(); };

// mouse
const pt = (e) => { const r = c.getBoundingClientRect(); return { x: (e.clientX - r.left) * c.width / r.width, y: (e.clientY - r.top) * c.height / r.height }; };
const BTN = ['left', 'middle', 'right'];
c.onmousemove = (e) => send({ t: 'move', ...pt(e) });
c.onmousedown = (e) => { c.focus(); send({ t: 'down', ...pt(e), b: BTN[e.button], c: e.detail }); };
c.onmouseup = (e) => send({ t: 'up', ...pt(e), b: BTN[e.button], c: e.detail });

// touch (phones, tablets): tap clicks, one-finger drag scrolls, two quick taps double-click
let touch = null, lastTap = 0;
c.addEventListener('touchstart', (e) => {
  e.preventDefault(); // no synthesized mouse events, no page zoom
  const t = e.changedTouches[0]; touch = { x: t.clientX, y: t.clientY, lx: t.clientX, ly: t.clientY, moved: false };
}, { passive: false });
c.addEventListener('touchmove', (e) => {
  e.preventDefault(); if (!touch) return;
  const t = e.changedTouches[0], r = c.getBoundingClientRect(), k = c.width / r.width;
  if (!touch.moved && Math.hypot(t.clientX - touch.x, t.clientY - touch.y) < 8) return;
  touch.moved = true;
  send({ t: 'wheel', dx: (touch.lx - t.clientX) * k, dy: (touch.ly - t.clientY) * k });
  touch.lx = t.clientX; touch.ly = t.clientY;
}, { passive: false });
c.addEventListener('touchend', (e) => {
  e.preventDefault(); if (!touch || touch.moved) { touch = null; return; }
  const p = pt(e.changedTouches[0]), n = Date.now() - lastTap < 350 ? 2 : 1; lastTap = Date.now(); touch = null;
  send({ t: 'move', ...p }); send({ t: 'down', ...p, b: 'left', c: n }); send({ t: 'up', ...p, b: 'left', c: n });
}, { passive: false });

// on-screen keyboard: touch devices can't type into a canvas, so a hidden field takes the input
const kb = $('kb'), kbin = $('kbin');
if (matchMedia('(pointer: coarse)').matches) kb.hidden = false;
kb.onclick = () => { kbin.value = ''; kbin.focus(); };
kbin.addEventListener('input', (e) => {
  if (e.inputType === 'deleteContentBackward') send({ t: 'key', d: 1, k: 'Backspace' }), send({ t: 'key', d: 0, k: 'Backspace' });
  else if (e.data) send({ t: 'text', s: e.data });
  kbin.value = ' '; // keep one char so Backspace still fires an input event
});
kbin.addEventListener('keydown', (e) => {
  if (['Enter', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
    e.preventDefault(); send({ t: 'key', d: 1, k: e.key }); send({ t: 'key', d: 0, k: e.key });
  }
});
c.oncontextmenu = (e) => e.preventDefault();
c.addEventListener('wheel', (e) => { e.preventDefault(); send({ t: 'wheel', dx: e.deltaX, dy: e.deltaY }); }, { passive: false });

// keyboard: Mac Cmd acts as Ctrl on the remote Linux browser
const held = new Set();
const releaseAll = () => { held.forEach((k) => send({ t: 'key', d: 0, k })); held.clear(); };
c.onkeydown = (e) => {
  const k = e.key === 'Meta' ? 'Control' : e.key;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') return; // let the paste event fire
  e.preventDefault(); held.add(k); send({ t: 'key', d: 1, k });
  if ((e.ctrlKey || e.metaKey) && /^[cx]$/i.test(e.key)) send({ t: 'copy' });
};
c.onkeyup = (e) => {
  e.preventDefault();
  if (e.key === 'Meta') return releaseAll(); // macOS drops keyup for keys pressed under Cmd
  const k = e.key; held.delete(k); send({ t: 'key', d: 0, k });
};
c.onblur = releaseAll;
document.addEventListener('paste', (e) => {
  if (document.activeElement !== c) return;
  e.preventDefault(); send({ t: 'text', s: e.clipboardData.getData('text') });
});
