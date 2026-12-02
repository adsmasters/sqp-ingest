// The knowledge base server jobs run from systemd like the other server jobs (deploy/). Intended behaviour (written before the files, 2026-11-30):
//  - kb-daily (timer 17:00 UTC = 22:30 IST, before the 18:00 UTC night chain): backup, then the staff-list check; a failed backup must not skip the check;
//  - kb-quarterly (timer 03:00 UTC = 08:30 IST on the 1st of January, April, July, October): link check + AI suggestions;
//  - every step goes through deploy/server-job.sh (shared lock, hard timeout, one report row per step);
//  - no Slack secret and no API key inside a unit file (secrets live in /opt/sqp-ingest/.env only), a memory cap on every service;
//  - the Anthropic key is NOT on the server at all: the quarterly job reaches the model through the Vercel route set in KB_AI_URL;
//  - the backup directory is outside the code folder (a `git pull` or deploy must never touch backups).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const unit = (n) => fs.readFileSync(path.join(here, '..', 'deploy', 'systemd', n), 'utf8');
const steps = (u) => [...u.matchAll(/^ExecStart=(-?)\/usr\/bin\/bash \/opt\/sqp-ingest\/deploy\/server-job\.sh (\S+) (\d+) (\S+)(.*)$/gm)].map((m) => ({ dash: m[1] === '-', job: m[2], minutes: +m[3], script: m[4], args: m[5].trim() }));

describe('kb-daily', () => {
  const s = unit('kb-daily.service');
  test('runs backup then staff check through server-job.sh; the backup step does not stop the check', () => {
    const st = steps(s);
    assert.deepEqual(st.map((x) => x.job), ['kb/backup', 'kb/staff-check']);
    assert.deepEqual(st.map((x) => x.script), ['kb-backup.mjs', 'kb-staff-check.mjs']);
    assert.equal(st[0].dash, true);
  });
  test('every ExecStart is a server-job.sh step (nothing runs outside the wrapper)', () => {
    const all = [...s.matchAll(/^ExecStart=/gm)].length;
    assert.equal(steps(s).length, all);
  });
  test('time limits are short and a memory cap exists; no secrets in the unit', () => {
    for (const x of steps(s)) assert.ok(x.minutes >= 2 && x.minutes <= 30, x.job);
    assert.match(s, /MemoryMax=\d+M/);
    assert.match(s, /EnvironmentFile=\/opt\/sqp-ingest\/\.env/);
    assert.doesNotMatch(s, /SLACK|ANTHROPIC|SERVICE_KEY|eyJ/i);
  });
  test('backups go to a folder outside the code folder', () => {
    const m = s.match(/^Environment=KB_BACKUP_DIR=(\S+)$/m);
    assert.ok(m, 'KB_BACKUP_DIR must be set');
    assert.ok(!m[1].startsWith('/opt/sqp-ingest/'), m[1]);
    assert.ok(m[1].startsWith('/'));
  });
  test('timer: daily 17:00 UTC, once', () => {
    const t = unit('kb-daily.timer');
    assert.equal((t.match(/^OnCalendar=/gm) || []).length, 1);
    assert.match(t, /^OnCalendar=\*-\*-\* 17:00:00 UTC$/m);
    assert.match(t, /WantedBy=timers\.target/);
  });
  test('the description names the time in UTC and IST', () => {
    assert.match(s + unit('kb-daily.timer'), /17:00 UTC.*22:30 IST/);
  });
});

describe('kb-quarterly', () => {
  const s = unit('kb-quarterly.service');
  test('one step through server-job.sh with a generous hard limit', () => {
    const st = steps(s);
    assert.equal(st.length, 1);
    assert.equal(st[0].job, 'kb/quarterly');
    assert.equal(st[0].script, 'kb-quarterly.mjs');
    assert.ok(st[0].minutes >= 60 && st[0].minutes <= 240);
  });
  test('memory cap, env file, no secrets in the unit, low priority', () => {
    assert.match(s, /MemoryMax=\d+M/);
    assert.match(s, /EnvironmentFile=\/opt\/sqp-ingest\/\.env/);
    assert.doesNotMatch(s, /SLACK|ANTHROPIC_API_KEY=|SERVICE_KEY|eyJ/i);
    assert.match(s, /Nice=\d+/);
  });
  test('timer: 03:00 UTC on the 1st of Jan/Apr/Jul/Oct, once', () => {
    const t = unit('kb-quarterly.timer');
    assert.equal((t.match(/^OnCalendar=/gm) || []).length, 1);
    assert.match(t, /^OnCalendar=\*-01,04,07,10-01 03:00:00 UTC$/m);
    assert.match(t, /03:00 UTC.*08:30 IST/);
  });
  test('the AI route address is set in the unit (https, not a secret) and no Anthropic key is anywhere on the server side', () => {
    assert.match(s, /^Environment=KB_AI_URL=https:\/\/\S+\/api\/kb\/ai$/m);
    assert.doesNotMatch(s, /ANTHROPIC/i);
    for (const f of ['kb-daily.service', 'kb-daily.timer', 'kb-quarterly.timer']) assert.doesNotMatch(unit(f), /ANTHROPIC/i, f);
    const docs = fs.readFileSync(path.join(here, '..', 'deploy', 'KB-JOBS.md'), 'utf8');
    assert.doesNotMatch(docs, /ANTHROPIC_API_KEY=/, 'the docs must not tell anyone to put the key into the server .env');
    assert.match(docs, /ANTHROPIC_API_KEY_KNOWLEDGE_BASE/);
  });
  test('the proposal cap is set in the unit', () => {
    assert.match(s, /^Environment=KB_MAX_PROPOSALS=\d+$/m);
  });
});
