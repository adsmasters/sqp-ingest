// Restores the Amazon knowledge base from a backup file made by kb-backup.mjs. It NEVER deletes anything.
//   node kb-restore.mjs <backup.json.gz>                      dry run: shows what would be written
//   node kb-restore.mjs <backup.json.gz> --apply              upserts rows (rows with the same key are replaced by the backup's version)
//   node kb-restore.mjs <backup.json.gz> --apply --tables kb_topics,kb_notes     only these tables
// Not restored by default: kb_staff (the staff list is managed on purpose), kb_topic_versions and kb_link_checks (history with
// generated ids; they stay as they are). Parents are written before children.
import fs from 'node:fs/promises';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { createRest } from './kb-common.mjs';
import { KB_TABLES, checkBackup } from './kb-backup.mjs';

export const RESTORE_ORDER = ['kb_nodes', 'kb_topics', 'kb_topic_links', 'kb_notes', 'kb_questions', 'kb_replies', 'kb_change_proposals', 'kb_staff'];
const KEY = { kb_nodes: 'code', kb_staff: 'email' };
const NEVER = new Set(['kb_topic_versions', 'kb_link_checks']);   // generated ids: cannot be written back
const DEFAULT_SKIP = new Set(['kb_staff']);
const CHUNK = 500;

export function planRestore(backup, { tables } = {}) {
  let wanted;
  if (tables && tables.length) {
    for (const t of tables) {
      if (!KB_TABLES.includes(t)) throw new Error('unknown table: ' + t);
      if (NEVER.has(t)) throw new Error(t + ' cannot be restored (generated ids)');
    }
    wanted = RESTORE_ORDER.filter((t) => tables.includes(t));
  } else {
    wanted = RESTORE_ORDER.filter((t) => !DEFAULT_SKIP.has(t));
  }
  return wanted.map((t) => ({ table: t, rows: backup.tables[t] || [], onConflict: KEY[t] || 'id' }));
}

export async function runRestore({ backup, rest, apply = false, tables, log = console.log }) {
  const v = checkBackup(backup);
  if (!v.ok) throw new Error('backup is corrupt: ' + v.error + ' (count check)');
  const plan = planRestore(backup, { tables });
  log(`Sicherung vom ${backup.created_at}`);
  for (const p of plan) log(`  ${p.table}: ${p.rows.length} Zeilen`);
  if (!apply) { log('Probelauf: nichts geschrieben. Mit --apply wirklich wiederherstellen.'); return { applied: false, plan: plan.map((p) => ({ table: p.table, count: p.rows.length })) }; }
  for (const p of plan) {
    for (let i = 0; i < p.rows.length; i += CHUNK) await rest.upsert(p.table, p.rows.slice(i, i + CHUNK), p.onConflict);
    if (p.rows.length) log(`  ${p.table}: ${p.rows.length} Zeilen geschrieben`);
  }
  return { applied: true, plan: plan.map((p) => ({ table: p.table, count: p.rows.length })) };
}

async function main() {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith('--'));
  if (!file) { console.log('Aufruf: node kb-restore.mjs <datei.json.gz> [--apply] [--tables a,b]'); process.exit(2); }
  const ti = args.indexOf('--tables');
  const tables = ti >= 0 && args[ti + 1] ? args[ti + 1].split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  const backup = JSON.parse(zlib.gunzipSync(await fs.readFile(file)).toString());
  const apply = args.includes('--apply');
  const rest = apply ? createRest() : null;
  await runRestore({ backup, rest, apply, tables });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.log('WIEDERHERSTELLEN FEHLGESCHLAGEN: ' + e.message); process.exit(1); });
