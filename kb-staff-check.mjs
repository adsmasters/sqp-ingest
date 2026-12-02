// Daily check: is the knowledge base staff list (kb_staff) the same as the ads-dashboard staff list (adsdash_staff)?
// It ONLY reports. It never changes either list. A difference goes to Slack once (via notify.mjs: Slack, or the alert queue the watchdog forwards).
// Run by systemd (deploy/systemd/kb-daily.service) through deploy/server-job.sh; also usable by hand: node kb-staff-check.mjs
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createRest } from './kb-common.mjs';
import { notify as sendNotice } from './notify.mjs';

export function normalizeEmails(list) {
  return [...new Set((list || []).filter((x) => typeof x === 'string').map((x) => x.trim().toLowerCase()).filter(Boolean))].sort();
}
export function compareStaff(kb, ads) {
  const a = normalizeEmails(kb), b = normalizeEmails(ads);
  const inB = new Set(b), inA = new Set(a);
  return { onlyKb: a.filter((e) => !inB.has(e)), onlyAds: b.filter((e) => !inA.has(e)) };
}
export function signature(diff) {
  if (!diff.onlyKb.length && !diff.onlyAds.length) return '';
  return crypto.createHash('sha1').update(JSON.stringify([diff.onlyKb, diff.onlyAds])).digest('hex').slice(0, 16);
}
export function decideAlert({ diff, lastSignature }) {
  const sig = signature(diff);
  if (!sig) return { send: false, newSignature: '' };
  if (sig === lastSignature) return { send: false, newSignature: sig };
  return { send: true, newSignature: sig };
}

const SHOW = 30;
function side(label, emails) {
  if (!emails.length) return `${label}: –`;
  const shown = emails.slice(0, SHOW).join(', ');
  const more = emails.length > SHOW ? ` … und ${emails.length - SHOW} weitere (and ${emails.length - SHOW} more)` : '';
  return `${label}: ${shown}${more}`;
}
export function alertText(diff) {
  return [
    'Amazon Wissensbasis: Die Mitarbeiterlisten stimmen nicht überein. (Knowledge base: the staff lists do not match.)',
    side('Nur in der Wissensbasis (kb_staff) / only in the knowledge base', diff.onlyKb),
    side('Nur im ads-dashboard (adsdash_staff) / only in the ads-dashboard', diff.onlyAds),
    'Es wurde nichts geändert. Bitte prüfen und kb_staff bei Bedarf von Hand anpassen. (Nothing was changed. Please check and adjust kb_staff by hand if needed.)',
  ].join('\n');
}

const DELIVERED = new Set(['slack', 'queued']);
export async function runStaffCheck({ rest, notify, state, log = console.log }) {
  let kb, ads;
  try { kb = (await rest.selectAll('kb_staff', { order: 'email', select: 'email' })).map((r) => r.email); }
  catch (e) { return { ok: false, error: 'kb_staff nicht lesbar: ' + e.message }; }
  try { ads = (await rest.selectAll('adsdash_staff', { order: 'email', select: 'email' })).map((r) => r.email); }
  catch (e) { return { ok: false, error: 'adsdash_staff nicht lesbar: ' + e.message }; }
  const diff = compareStaff(kb, ads);
  const d = decideAlert({ diff, lastSignature: await state.get() });
  if (!d.send) {
    await state.set(d.newSignature);
    log(d.newSignature ? 'Unterschied wie bereits gemeldet – keine neue Meldung.' : `Listen stimmen überein (${normalizeEmails(kb).length} Personen).`);
    return { ok: true, diff, sent: false };
  }
  const outcome = await notify({ text: alertText(diff), job: 'kb/staff-check' });
  if (!DELIVERED.has(outcome)) return { ok: false, error: 'Meldung nicht zugestellt (' + outcome + ') – wird morgen erneut versucht.', diff };
  await state.set(d.newSignature);
  log('Unterschied gemeldet (' + outcome + ').');
  return { ok: true, diff, sent: true };
}

export function fileState(dir) {
  const file = path.join(dir, 'staff-check.json');
  return {
    async get() { try { return JSON.parse(await fs.readFile(file, 'utf8')).signature || ''; } catch { return ''; } },
    async set(sig) { await fs.mkdir(dir, { recursive: true }); await fs.writeFile(file, JSON.stringify({ signature: sig, at: new Date().toISOString() })); },
  };
}

async function main() {
  const rest = createRest();
  const state = fileState(process.env.KB_STATE_DIR || '/var/lib/sqp-kb');
  const r = await runStaffCheck({ rest, notify: sendNotice, state });
  if (!r.ok) { console.log('STAFF-CHECK FEHLGESCHLAGEN: ' + r.error); process.exit(1); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.log('STAFF-CHECK FEHLGESCHLAGEN: ' + e.message); process.exit(1); });
