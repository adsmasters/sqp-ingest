// Nightly backup of the Amazon knowledge base (all kb_ tables) to compressed JSON files on the server disk.
// Run by systemd (deploy/systemd/kb-daily.service) through deploy/server-job.sh; also usable by hand: node kb-backup.mjs
// Rules (see tests/kb-backup.test.mjs): the new file is written and read back FIRST, old files are deleted only afterwards;
// retention = every day of the last 14 days + the newest file of each of the last 12 calendar months.
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { createRest } from './kb-common.mjs';

export { createRest };

// table -> unique column used for stable paging
export const KB_ORDER = {
  kb_nodes: 'code', kb_topics: 'id', kb_topic_versions: 'id', kb_topic_links: 'id', kb_notes: 'id', kb_questions: 'id',
  kb_replies: 'id', kb_link_checks: 'id', kb_change_proposals: 'id', kb_staff: 'email',
};
export const KB_TABLES = Object.keys(KB_ORDER);

const NAME_RE = /^kb-backup-(\d{4})-(\d{2})-(\d{2})\.json\.gz$/;
export const backupFileName = (day) => `kb-backup-${day}.json.gz`;
export function parseBackupDate(name) {
  const m = NAME_RE.exec(String(name));
  if (!m) return null;
  const [, y, mo, d] = m;
  const dt = new Date(Date.UTC(+y, +mo - 1, +d));
  if (dt.getUTCFullYear() !== +y || dt.getUTCMonth() !== +mo - 1 || dt.getUTCDate() !== +d) return null;
  return `${y}-${mo}-${d}`;
}

// Which of our files may be deleted. Files that are not ours are never listed.
export function filesToDelete(names, today, { dailyDays = 14, months = 12 } = {}) {
  const t = Date.parse(today + 'T00:00:00Z');
  const ours = names.map((n) => ({ n, d: parseBackupDate(n) })).filter((x) => x.d);
  const oldestDaily = t - (dailyDays - 1) * 86400e3;
  const [ty, tm] = today.split('-').map(Number);
  const firstMonth = ty * 12 + (tm - 1) - (months - 1);
  const keep = new Set();
  const newestOfMonth = new Map();
  for (const { n, d } of ours) {
    const ms = Date.parse(d + 'T00:00:00Z');
    if (ms >= oldestDaily) keep.add(n);                                        // inside the daily window (and files from the future)
    const [y, m] = d.split('-').map(Number);
    const idx = y * 12 + (m - 1);
    if (idx >= firstMonth) {
      const key = `${y}-${m}`;
      const cur = newestOfMonth.get(key);
      if (!cur || d > cur.d) newestOfMonth.set(key, { n, d });
    }
  }
  for (const { n } of newestOfMonth.values()) keep.add(n);
  return ours.filter((x) => !keep.has(x.n)).map((x) => x.n);
}

export function buildBackup(data, now = new Date()) {
  const tables = {}, counts = {};
  for (const t of KB_TABLES) { tables[t] = data[t] || []; counts[t] = tables[t].length; }
  return { format: 'kb-backup-v1', created_at: now.toISOString(), counts, tables };
}
export function checkBackup(b) {
  if (!b || b.format !== 'kb-backup-v1' || !b.counts || !b.tables) return { ok: false, error: 'wrong format' };
  for (const t of KB_TABLES) {
    if (!Array.isArray(b.tables[t])) return { ok: false, error: 'table missing: ' + t };
    if (b.counts[t] !== b.tables[t].length) return { ok: false, error: `count mismatch in ${t}` };
  }
  return { ok: true };
}

export async function runBackup({ rest, fs: store, today, now = new Date(), log = console.log }) {
  const data = {};
  for (const t of KB_TABLES) {
    try { data[t] = await rest.selectAll(t, { order: KB_ORDER[t] }); }
    catch (e) { return { ok: false, error: `${t}: ${e.message}` }; }
  }
  const backup = buildBackup(data, now);
  const name = backupFileName(today);
  const tmp = name + '.tmp';
  try {
    await store.write(tmp, zlib.gzipSync(Buffer.from(JSON.stringify(backup))));
    await store.rename(tmp, name);
  } catch (e) { return { ok: false, error: 'write failed: ' + e.message }; }
  // read the file back and compare, before anything old is touched
  let verdict;
  try { verdict = checkBackup(JSON.parse(zlib.gunzipSync(await store.read(name)).toString())); }
  catch (e) { verdict = { ok: false, error: 'unreadable: ' + e.message }; }
  if (!verdict.ok) {
    try { await store.remove(name); } catch { /* nothing more to do */ }
    return { ok: false, error: 'check after writing failed: ' + verdict.error };
  }
  const total = KB_TABLES.reduce((a, t) => a + backup.counts[t], 0);
  log(`Backup ${name}: ${total} Zeilen in ${KB_TABLES.length} Tabellen, geprüft.`);
  // only now delete what the retention rule says
  let pruneErrors = 0, removed = 0;
  try {
    for (const n of filesToDelete(await store.list(), today)) {
      try { await store.remove(n); removed++; } catch (e) { pruneErrors++; log(`Konnte ${n} nicht löschen: ${e.message}`); }
    }
  } catch (e) { pruneErrors++; log('Aufräumen fehlgeschlagen: ' + e.message); }
  if (removed) log(`${removed} alte Sicherung(en) gelöscht.`);
  return { ok: true, file: name, rows: total, removed, pruneErrors };
}

export function diskStore(dir) {
  const p = (n) => path.join(dir, path.basename(n));
  return {
    list: async () => (await fs.readdir(dir)),
    write: (n, buf) => fs.writeFile(p(n), buf, { mode: 0o600 }),
    rename: (a, b) => fs.rename(p(a), p(b)),
    read: (n) => fs.readFile(p(n)),
    remove: (n) => fs.unlink(p(n)),
  };
}

async function main() {
  const dir = process.env.KB_BACKUP_DIR;
  if (!dir) { console.log('KB_BACKUP_DIR fehlt (missing).'); process.exit(1); }
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const rest = createRest();
  const now = new Date();
  const r = await runBackup({ rest, fs: diskStore(dir), today: now.toISOString().slice(0, 10), now });
  if (!r.ok) { console.log('BACKUP FEHLGESCHLAGEN: ' + r.error); process.exit(1); }
  process.exit(0);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.log('BACKUP FEHLGESCHLAGEN: ' + e.message); process.exit(1); });
