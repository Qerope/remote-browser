const $ = (id) => document.getElementById(id);
let watches = [], cur = null;
const say = (t) => { $('msg').textContent = t; };
const api = (path, opt = {}) => fetch('/api/watches/' + path, { ...opt, headers: { 'x-rb': '1', ...(opt.headers || {}) } });
const when = (t) => (t ? new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : 'never');
const status = (w) => (w.error ? `Failed ${when(w.checked)}: ${w.error}` : w.checked ? `Checked ${when(w.checked)} · changed ${when(w.changed)}` : 'Not checked yet');

function show(w) {
  cur = w;
  $('name').value = w?.name || ''; $('url').value = w?.url || ''; $('selector').value = w?.selector || '';
  $('minutes').value = String(w?.minutes || 60);
  $('check').hidden = $('del').hidden = !w;
  say(w ? status(w) : '');
  $('preview').hidden = !w?.preview; $('preview').textContent = w?.preview || '';
}
async function load(keep) {
  watches = await (await fetch('/api/watches')).json();
  const ul = $('list'); ul.replaceChildren();
  for (const w of watches) {
    const li = document.createElement('li'), b = document.createElement('button');
    b.type = 'button'; b.textContent = w.name; if (w.error) b.className = 'bad';
    b.onclick = () => show(w); li.append(b); ul.append(li);
  }
  const n = document.createElement('li'), nb = document.createElement('button');
  nb.type = 'button'; nb.textContent = '+ New watch'; nb.onclick = () => show(null);
  n.append(nb); ul.append(n);
  show(watches.find((w) => w.id === keep) ?? (keep === undefined ? watches[0] : null) ?? null);
}
$('edit').onsubmit = async (e) => {
  e.preventDefault();
  const id = cur?.id || crypto.getRandomValues(new Uint32Array(2)).reduce((a, x) => a + x.toString(36), '').slice(0, 12);
  const body = { name: $('name').value, url: $('url').value, selector: $('selector').value, minutes: +$('minutes').value };
  const r = await api(id, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) return say(await r.text());
  await load(id); say('Saved');
};
$('check').onclick = async () => {
  const id = cur.id; say('Checking…'); $('check').disabled = true;
  try {
    const r = await (await api(id + '/check', { method: 'POST' })).json();
    await load(id);
    say(r.error ? `Failed: ${r.error}` : r.changed ? 'Changed' : status(cur));
  } finally { $('check').disabled = false; }
};
$('del').onclick = async () => {
  if (!cur || !confirm(`Delete ${cur.name}?`)) return;
  await api(cur.id, { method: 'DELETE' }); await load(null); say('Deleted');
};
load();
