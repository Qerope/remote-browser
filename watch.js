// Page watches: a page (or one element of it) loaded in the signed-in browser every N minutes; a change in its text
// sends a notification through Pyd. Stored in STATE/watches.json.
import fs from 'node:fs';
import crypto from 'node:crypto';

export const MIN_MINUTES = 5;
const KEEP = 20_000; // characters of the last text kept, to say what changed

export function load(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return []; }
}
export function save(file, list) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(list, null, 1), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
}

// A watch from the editor's JSON, or an error message.
export function validate(b) {
  if (!b || typeof b !== 'object') return 'bad body';
  let u; try { u = new URL(String(b.url)); } catch { return 'Give a full https:// address'; }
  if (!/^https?:$/.test(u.protocol)) return 'Only http and https pages';
  const minutes = Math.round(+b.minutes);
  if (!(minutes >= MIN_MINUTES && minutes <= 7 * 1440)) return `Every ${MIN_MINUTES} minutes to 7 days`;
  const name = String(b.name || u.hostname).trim().slice(0, 80), selector = String(b.selector || '').trim().slice(0, 500);
  return { name, url: u.href, selector, minutes, paused: b.paused === true };
}

export const tidy = (s) => String(s).replace(/[ \t ]+/g, ' ').split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
export const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
export const due = (w, now) => !w.paused && now - (w.checked || 0) >= w.minutes * 60_000;

// "3 new lines: …" from the old and new text.
export function summary(before, after) {
  const old = new Set(before.split('\n')), now = new Set(after.split('\n')), added = after.split('\n').filter((l) => !old.has(l));
  const gone = before.split('\n').filter((l) => l && !now.has(l)).length;
  if (!added.length) return gone ? `${gone} line${gone > 1 ? 's' : ''} removed` : 'Changed';
  return added.slice(0, 3).map((l) => l.slice(0, 160)).join('\n') + (added.length > 3 ? `\n… ${added.length - 3} more` : '');
}

// Applies one check's result to the watch; returns the notification to send, if any. `text` is null on failure.
export function record(w, text, error, now) {
  w.checked = now;
  if (text === null) {
    w.error = String(error).slice(0, 300); w.fails = (w.fails || 0) + 1;
    return w.fails === 3 ? { title: `${w.name}: the watch keeps failing`, body: w.error } : null;
  }
  // Only the kept part can be compared; a change further down says "Changed" instead of listing everything after it.
  const was = w.text || '', cut = (t) => t.slice(0, KEEP).replace(/\n[^\n]*$/, ''), long = was.length >= KEEP;
  const h = hash(text), first = !w.hash;
  const note = !first && h !== w.hash ? { title: `${w.name} changed`, body: summary(long ? cut(was) : was, long ? cut(text) : text) + '\n' + w.url } : null;
  if (h !== w.hash) { w.hash = h; w.changed = now; }
  w.text = text.slice(0, KEEP); w.error = ''; w.fails = 0;
  return note;
}

// The page's text (or the selector's matches), after it has settled. `page` is a Playwright page.
export async function read(page, w) {
  await page.goto(w.url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
  if (w.selector) { // several matches (a list of items): one line each, so a notice names the items that changed
    const all = page.locator(w.selector);
    await all.first().waitFor({ timeout: 15_000 });
    const texts = (await all.allInnerTexts()).map(tidy).filter(Boolean);
    return texts.length === 1 ? texts[0] : texts.map((t) => t.replace(/\n/g, ' · ')).join('\n');
  }
  return tidy(await page.evaluate(() => document.body?.innerText || ''));
}

export async function notify(pydUrl, token, note) {
  if (!pydUrl || !token) return;
  const r = await fetch(`${pydUrl}/v1/notify`, { method: 'POST', signal: AbortSignal.timeout(15_000), headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: note.title.slice(0, 200), body: note.body?.slice(0, 2000) }) });
  if (!r.ok) throw Object.assign(new Error(`Pyd notify: HTTP ${r.status}`), { refused: r.status < 500 && r.status !== 429 });
}

// Sends the watch's waiting notices in order. While Pyd is down they stay for the next minute; one it refuses is dropped,
// because repeating a bad token would lock this server's address out of Pyd.
export async function deliver(w, send, saved) {
  while (w.unsent?.length) {
    try { await send(w.unsent[0]); } catch (e) { console.error('watch notify:', e.message); if (!e.refused) return; }
    w.unsent.shift(); saved();
  }
}
