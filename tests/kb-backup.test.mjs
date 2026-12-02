// Tests for the knowledge base server jobs: shared database helper, nightly backup, restore.
// Intended behaviour (written before the code, 2026-11-30):
//  - the helper reads whole tables page by page (1000 rows), retries only on network errors / 5xx / 429, never on 4xx, and never leaks the key in an error;
//  - the nightly backup writes ONE compressed JSON file per day with every kb_ table, checks it by reading it back, and only THEN deletes old files
//    (insert first, delete second: a failed backup must never cost an older backup);
//  - retention: the newest 14 daily files, plus the newest file of each of the last 12 calendar months (current month included); nothing else
//    is kept, and files that are not ours are never touched;
//  - the restore never deletes anything: by default it only reports (dry run); with --apply it upserts in a parent-before-child order.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import {
  createRest, KB_TABLES, backupFileName, parseBackupDate, filesToDelete, buildBackup, checkBackup, runBackup,
} from '../kb-backup.mjs';
import { RESTORE_ORDER, planRestore, runRestore } from '../kb-restore.mjs';

const env = { SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_KEY: 'SECRET-SERVICE-KEY' };
const noSleep = async () => {};
const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });

describe('createRest.selectAll', () => {
  test('reads pages of 1000 and stops at an EMPTY page (a short page is not the end, see the max-rows test below)', async () => {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(url);
      const from = Number(new URL(url).searchParams.get('offset'));
      const n = from === 0 ? 1000 : from === 1000 ? 1000 : from === 2000 ? 5 : 0;
      return json(200, Array.from({ length: n }, (_, i) => ({ id: from + i })));
    };
    const rest = createRest({ env, fetchImpl, sleepImpl: noSleep, log: () => {} });
    const rows = await rest.selectAll('kb_topics', { order: 'id' });
    assert.equal(rows.length, 2005);
    assert.equal(calls.length, 4);              // 1000 + 1000 + 5 + the empty page that proves the end
    assert.ok(calls.every((u) => u.includes('order=id')));
  });
  test('a server that returns fewer rows per page than asked (lower max-rows setting) still gives ALL rows', async () => {
    const TOTAL = 1730, CAP = 500;
    const fetchImpl = async (url) => {
      const u = new URL(url);
      const offset = Number(u.searchParams.get('offset'));
      const n = Math.max(0, Math.min(CAP, Number(u.searchParams.get('limit')), TOTAL - offset));
      return json(200, Array.from({ length: n }, (_, i) => ({ id: offset + i })));
    };
    const rest = createRest({ env, fetchImpl, sleepImpl: noSleep, log: () => {} });
    const rows = await rest.selectAll('kb_topics', { order: 'id' });
    assert.equal(rows.length, TOTAL);
    assert.deepEqual(rows.map((r) => r.id), Array.from({ length: TOTAL }, (_, i) => i));
  });
  test('retries a 503 and then succeeds', async () => {
    let n = 0;
    const fetchImpl = async (url) => (++n < 3 ? json(503, {}) : json(200, new URL(url).searchParams.get('offset') === '0' ? [{ id: 1 }] : []));
    const rest = createRest({ env, fetchImpl, sleepImpl: noSleep, log: () => {} });
    assert.equal((await rest.selectAll('kb_nodes', { order: 'code' })).length, 1);
    assert.equal(n, 4);   // two 503s, the good page, and the empty page that proves the end
  });
  test('does not retry a 401/404 and the error never contains the key', async () => {
    let n = 0;
    const fetchImpl = async () => { n++; return json(401, { message: 'bad key SECRET-SERVICE-KEY' }); };
    const rest = createRest({ env, fetchImpl, sleepImpl: noSleep, log: () => {} });
    await assert.rejects(() => rest.selectAll('kb_nodes', { order: 'code' }), (e) => /401/.test(e.message) && !/SECRET-SERVICE-KEY/.test(e.message));
    assert.equal(n, 1);
  });
  test('gives up after 3 attempts on a network error', async () => {
    let n = 0;
    const fetchImpl = async () => { n++; throw new Error('ECONNRESET'); };
    const rest = createRest({ env, fetchImpl, sleepImpl: noSleep, log: () => {} });
    await assert.rejects(() => rest.selectAll('kb_nodes', { order: 'code' }), /ECONNRESET/);
    assert.equal(n, 3);
  });
  test('missing environment is a clear error', () => {
    assert.throws(() => createRest({ env: {}, fetchImpl: async () => {}, log: () => {} }), /SUPABASE_URL/);
  });
});

describe('file names and retention', () => {
  test('name and date round trip; foreign names are ignored', () => {
    assert.equal(backupFileName('2026-11-30'), 'kb-backup-2026-11-30.json.gz');
    assert.equal(parseBackupDate('kb-backup-2026-11-30.json.gz'), '2026-11-30');
    for (const bad of ['kb-backup-2026-11-30.json', 'notes.txt', 'kb-backup-2026-13-45.json.gz', 'kb-backup-2026-11-30.json.gz.tmp', '../kb-backup-2026-11-30.json.gz']) assert.equal(parseBackupDate(bad), null, bad);
  });
  const days = (start, n) => Array.from({ length: n }, (_, i) => { const d = new Date(Date.parse(start) + i * 86400e3); return backupFileName(d.toISOString().slice(0, 10)); });
  test('fewer than 15 files: nothing is deleted', () => {
    assert.deepEqual(filesToDelete(days('2026-11-17', 14), '2026-11-30'), []);
  });
  test('40 daily files in a row: newest 14 kept, plus the newest file of each older month', () => {
    const files = days('2026-10-22', 40); // 2026-10-22 .. 2026-11-30
    const del = new Set(filesToDelete(files, '2026-11-30'));
    const kept = files.filter((f) => !del.has(f));
    // newest 14 days: 2026-11-17 .. 2026-11-30; October's newest file is 2026-10-31
    assert.ok(kept.includes(backupFileName('2026-11-30')) && kept.includes(backupFileName('2026-11-17')));
    assert.ok(!kept.includes(backupFileName('2026-11-16')));
    assert.ok(kept.includes(backupFileName('2026-10-31')));
    assert.equal(kept.length, 15);
  });
  test('monthly keepers: one per month for the last 12 months, older months go', () => {
    // one file on the 20th of every month for 16 months back from 2026-11, plus today's
    const months = [];
    for (let i = 0; i < 16; i++) { const d = new Date(Date.UTC(2026, 10 - i, 20)); months.push(d.toISOString().slice(0, 10)); }
    const files = [...months.map(backupFileName), backupFileName('2026-11-30')];
    const del = new Set(filesToDelete(files, '2026-11-30'));
    const kept = files.filter((f) => !del.has(f));
    // window: 2025-12 .. 2026-11 = 12 months; 2026-11 keeps the 30th (newest, also daily) and the 20th is within 14 days
    assert.ok(kept.includes(backupFileName('2025-12-20')));
    assert.ok(!kept.includes(backupFileName('2025-11-20')));
    assert.ok(!kept.includes(backupFileName('2025-10-20')));
  });
  test('today\'s file and foreign files are never deleted; order of the list does not matter', () => {
    const files = [...days('2026-01-01', 60), 'readme.txt', 'kb-backup-2026-11-30.json.gz.tmp'];
    const a = filesToDelete(files, '2026-03-01');
    const b = filesToDelete([...files].reverse(), '2026-03-01');
    assert.deepEqual([...a].sort(), [...b].sort());
    assert.ok(!a.includes('readme.txt') && !a.includes('kb-backup-2026-11-30.json.gz.tmp'));
    assert.ok(!a.includes(backupFileName('2026-03-01')));
  });
  test('two files for the same day count as one day (newest name wins is irrelevant, none deleted by the daily rule alone)', () => {
    const files = [backupFileName('2026-11-30'), backupFileName('2026-11-29')];
    assert.deepEqual(filesToDelete(files, '2026-11-30'), []);
  });
});

describe('buildBackup / checkBackup', () => {
  const data = Object.fromEntries(KB_TABLES.map((t) => [t, [{ id: 1 }, { id: 2 }]]));
  test('covers every kb_ table incl. staff, proposals and link checks, with counts', () => {
    for (const t of ['kb_nodes', 'kb_topics', 'kb_topic_versions', 'kb_topic_links', 'kb_notes', 'kb_questions', 'kb_replies', 'kb_link_checks', 'kb_change_proposals', 'kb_staff']) assert.ok(KB_TABLES.includes(t), t);
    const b = buildBackup(data, new Date('2026-11-30T17:00:00Z'));
    assert.equal(b.format, 'kb-backup-v1');
    assert.equal(b.created_at, '2026-11-30T17:00:00.000Z');
    for (const t of KB_TABLES) assert.equal(b.counts[t], 2);
  });
  test('a file whose counts do not match its rows is rejected', () => {
    const b = buildBackup(data);
    assert.equal(checkBackup(b).ok, true);
    b.tables.kb_topics.pop();
    assert.equal(checkBackup(b).ok, false);
    assert.equal(checkBackup({}).ok, false);
    assert.equal(checkBackup(null).ok, false);
  });
});

describe('runBackup', () => {
  function fakeFs(initial = {}) {
    const files = { ...initial };
    return {
      files,
      list: async () => Object.keys(files),
      write: async (name, buf) => { files[name] = buf; },
      rename: async (a, b) => { files[b] = files[a]; delete files[a]; },
      read: async (name) => files[name],
      remove: async (name) => { delete files[name]; },
    };
  }
  const okRest = (rowsPerTable = 3) => ({ selectAll: async (t) => Array.from({ length: rowsPerTable }, (_, i) => ({ id: i, t })) });
  const old = (d) => backupFileName(d);

  test('writes a verified file, then deletes only what the retention rule says', async () => {
    const initial = {};
    for (let i = 1; i <= 20; i++) initial[old('2026-11-' + String(i).padStart(2, '0'))] = Buffer.from('x');
    initial['unrelated.txt'] = Buffer.from('keep');
    const fs = fakeFs(initial);
    const r = await runBackup({ rest: okRest(), fs, today: '2026-11-30', now: new Date('2026-11-30T17:00:00Z'), log: () => {} });
    assert.equal(r.ok, true);
    assert.ok(fs.files[old('2026-11-30')]);
    const b = JSON.parse(zlib.gunzipSync(fs.files[old('2026-11-30')]).toString());
    assert.equal(b.counts.kb_topics, 3);
    assert.ok(fs.files['unrelated.txt']);
    assert.ok(!fs.files[old('2026-11-01')]);              // older than 14 days, not the newest of its month
    assert.ok(fs.files[old('2026-11-20')]);               // inside the newest 14
    assert.ok(Object.keys(fs.files).every((n) => !n.endsWith('.tmp')));
  });
  test('a failing table read: no file written, nothing deleted, error reported', async () => {
    const fs = fakeFs({ [old('2026-01-01')]: Buffer.from('x'), [old('2026-11-29')]: Buffer.from('x') });
    const before = Object.keys(fs.files).sort();
    const rest = { selectAll: async (t) => { if (t === 'kb_notes') throw new Error('HTTP 500'); return []; } };
    const r = await runBackup({ rest, fs, today: '2026-11-30', log: () => {} });
    assert.equal(r.ok, false);
    assert.match(r.error, /kb_notes/);
    assert.deepEqual(Object.keys(fs.files).sort(), before);
  });
  test('a file that fails the read-back check is removed and nothing else is deleted', async () => {
    const fs = fakeFs({ [old('2026-01-01')]: Buffer.from('x') });
    fs.read = async () => zlib.gzipSync(JSON.stringify({ format: 'kb-backup-v1', counts: { kb_topics: 99 }, tables: { kb_topics: [] } }));
    const r = await runBackup({ rest: okRest(), fs, today: '2026-11-30', log: () => {} });
    assert.equal(r.ok, false);
    assert.ok(fs.files[old('2026-01-01')]);
    assert.ok(!fs.files[old('2026-11-30')]);
  });
  test('a failing delete does not fail the backup', async () => {
    const initial = {};
    for (let i = 1; i <= 20; i++) initial[old('2026-11-' + String(i).padStart(2, '0'))] = Buffer.from('x');
    const fs = fakeFs(initial);
    fs.remove = async () => { throw new Error('EPERM'); };
    const r = await runBackup({ rest: okRest(), fs, today: '2026-11-30', log: () => {} });
    assert.equal(r.ok, true);
    assert.ok(r.pruneErrors > 0);
  });
  test('running twice on the same day replaces that day\'s file (same name) and stays valid', async () => {
    const fs = fakeFs();
    await runBackup({ rest: okRest(2), fs, today: '2026-11-30', log: () => {} });
    await runBackup({ rest: okRest(4), fs, today: '2026-11-30', log: () => {} });
    const b = JSON.parse(zlib.gunzipSync(fs.files[old('2026-11-30')]).toString());
    assert.equal(b.counts.kb_nodes, 4);
    assert.equal(Object.keys(fs.files).length, 1);
  });
});

describe('restore', () => {
  const backup = buildBackup(Object.fromEntries(KB_TABLES.map((t) => [t, [{ id: 'a' }, { id: 'b' }]])));
  test('parents come before children', () => {
    const pos = (t) => RESTORE_ORDER.indexOf(t);
    assert.ok(pos('kb_nodes') < pos('kb_topics'));
    assert.ok(pos('kb_topics') < pos('kb_topic_links') && pos('kb_topics') < pos('kb_notes') && pos('kb_topics') < pos('kb_questions'));
    assert.ok(pos('kb_questions') < pos('kb_replies'));
    assert.ok(pos('kb_topics') < pos('kb_change_proposals'));
  });
  test('history tables (generated ids) and the staff list are not restored unless asked', () => {
    const plan = planRestore(backup, {});
    const names = plan.map((p) => p.table);
    for (const t of ['kb_topic_versions', 'kb_link_checks', 'kb_staff']) assert.ok(!names.includes(t), t);
    assert.ok(planRestore(backup, { tables: ['kb_staff'] }).some((p) => p.table === 'kb_staff'));
  });
  test('an unknown table name is refused', () => {
    assert.throws(() => planRestore(backup, { tables: ['pg_user'] }), /unknown table/i);
  });
  test('dry run (default) sends no write at all', async () => {
    const calls = [];
    const rest = { upsert: async (...a) => { calls.push(a); } };
    const r = await runRestore({ backup, rest, apply: false, log: () => {} });
    assert.equal(calls.length, 0);
    assert.equal(r.applied, false);
    assert.ok(r.plan.length > 0);
  });
  test('--apply upserts every planned table in order, in chunks, and never deletes', async () => {
    const calls = [];
    const rest = { upsert: async (table, rows, onConflict) => { calls.push({ table, n: rows.length, onConflict }); }, remove: async () => { throw new Error('delete called'); } };
    const big = buildBackup({ ...Object.fromEntries(KB_TABLES.map((t) => [t, []])), kb_topics: Array.from({ length: 1200 }, (_, i) => ({ id: 'id' + i })) });
    await runRestore({ backup: big, rest, apply: true, log: () => {} });
    const topicCalls = calls.filter((c) => c.table === 'kb_topics');
    assert.equal(topicCalls.reduce((a, c) => a + c.n, 0), 1200);
    assert.ok(topicCalls.every((c) => c.n <= 500));
    assert.equal(topicCalls[0].onConflict, 'id');
    assert.equal(calls.find((c) => c.table === 'kb_nodes') === undefined, true, 'empty tables send nothing');
  });
  test('a corrupt backup is refused before anything is written', async () => {
    const calls = [];
    const bad = JSON.parse(JSON.stringify(backup)); bad.tables.kb_topics.pop();
    await assert.rejects(() => runRestore({ backup: bad, rest: { upsert: async () => calls.push(1) }, apply: true, log: () => {} }), /corrupt|count/i);
    assert.equal(calls.length, 0);
  });
});
