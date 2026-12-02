// The Amazon knowledge base jobs must be WATCHED, otherwise a failed backup, a failed staff check or a timer that never fires is visible only as a row in
// server_job_runs and nobody gets a Slack message (review finding, 2026-11-30). Intended behaviour (written before the change, 2026-12-02):
//  - kb/backup and kb/staff-check run daily at 17:00 UTC: each must report a success within 27 h; a failed run is reported by name; a job that never reports
//    after its start (2026-12-02 17:00 UTC) is reported once 12 h of grace have passed (05:00 UTC the next morning);
//  - kb/quarterly runs on the 1st of Jan/Apr/Jul/Oct (longest gap 92 days): it is expected from 2027-01-01 03:00 UTC on, a success must be at most
//    96 days old, and before its first planned run NOTHING is reported (no false alarm in December);
//  - before their start date nothing is reported for any of the three, whatever the rows say (test runs made earlier must not count);
//  - the new entries do not change what is reported for the existing jobs.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { serverJobIssues, SERVER_JOBS } from '../server-job-alerts.mjs';

const H = 3600e3, DAY = 24 * H;
const at = (iso) => Date.parse(iso);
const run = (job, result, finishedIso, extra = {}) => ({ id: Math.round(Math.random() * 1e9), job, kind: 'run', result, exit_status: result === 'success' ? '0' : '1', finished_at: finishedIso, detail: 'SECRET-DETAIL', ...extra });
const only = (jobs) => Object.fromEntries(jobs.map((j) => [j, SERVER_JOBS[j]]));

describe('the three kb jobs are in the watched list with the agreed deadlines', () => {
  test('kb/backup and kb/staff-check: 27 h deadline, 12 h grace, start 2026-12-02 17:00 UTC', () => {
    for (const j of ['kb/backup', 'kb/staff-check']) {
      assert.ok(SERVER_JOBS[j], j + ' must be listed');
      assert.equal(SERVER_JOBS[j].fristH, 27);
      assert.equal(SERVER_JOBS[j].graceH, 12);
      assert.equal(SERVER_JOBS[j].seit, '2026-12-02T17:00:00Z');
    }
  });
  test('kb/quarterly: 96 day deadline, 12 h grace, first planned run 2027-01-01 03:00 UTC', () => {
    assert.ok(SERVER_JOBS['kb/quarterly']);
    assert.equal(SERVER_JOBS['kb/quarterly'].fristH, 96 * 24);
    assert.equal(SERVER_JOBS['kb/quarterly'].graceH, 12);
    assert.equal(SERVER_JOBS['kb/quarterly'].seit, '2027-01-01T03:00:00Z');
  });
});

describe('daily jobs (kb/backup, kb/staff-check)', () => {
  const cfg = only(['kb/backup', 'kb/staff-check']);
  const ok = (day) => [run('kb/backup', 'success', day + 'T17:05:00Z'), run('kb/staff-check', 'success', day + 'T17:07:00Z')];

  test('nothing is reported before the start, even with failed test runs from earlier', () => {
    const rows = [run('kb/backup', 'failed', '2026-12-02T08:00:00Z'), run('kb/staff-check', 'failed', '2026-12-02T08:01:00Z')];
    assert.deepEqual(serverJobIssues(rows, at('2026-12-02T16:00:00Z'), cfg), []);
    assert.deepEqual(serverJobIssues([], at('2026-12-02T16:59:00Z'), cfg), []);
  });
  test('test runs made before the start do not count as the first run', () => {
    const early = [run('kb/backup', 'success', '2026-12-02T08:00:00Z'), run('kb/staff-check', 'success', '2026-12-02T08:01:00Z')];
    const out = serverJobIssues(early, at('2026-12-03T06:00:00Z'), cfg);
    assert.equal(out.length, 2);
    out.forEach((m) => assert.match(m, /noch kein Lauf/));
  });
  test('after the first planned evening both ran fine: nothing', () => {
    assert.deepEqual(serverJobIssues(ok('2026-12-02'), at('2026-12-03T06:00:00Z'), cfg), []);
  });
  test('a timer that never fired: reported once the 12 h grace is over, not before', () => {
    assert.deepEqual(serverJobIssues([], at('2026-12-03T04:30:00Z'), cfg), []);
    const out = serverJobIssues([], at('2026-12-03T05:30:00Z'), cfg);
    assert.equal(out.length, 2);
    assert.match(out.join('\n'), /kb\/backup/);
    assert.match(out.join('\n'), /kb\/staff-check/);
  });
  test('a failed backup is reported by name and result, without log details', () => {
    const rows = [run('kb/backup', 'failed', '2026-12-04T17:03:00Z'), ...ok('2026-12-03'), run('kb/staff-check', 'success', '2026-12-04T17:07:00Z')];
    const out = serverJobIssues(rows, at('2026-12-05T06:00:00Z'), cfg);
    assert.equal(out.length, 1);
    assert.match(out[0], /kb\/backup/);
    assert.match(out[0], /failed/);
    assert.ok(!out[0].includes('SECRET-DETAIL'));
  });
  test('a failure followed by a newer success is cleared', () => {
    const rows = [run('kb/backup', 'success', '2026-12-05T17:04:00Z'), run('kb/backup', 'failed', '2026-12-04T17:03:00Z'), run('kb/staff-check', 'success', '2026-12-05T17:07:00Z')];
    assert.deepEqual(serverJobIssues(rows, at('2026-12-06T06:00:00Z'), cfg), []);
  });
  test('no success for more than 27 h is reported (a missed evening)', () => {
    const rows = [run('kb/backup', 'success', '2026-12-03T17:05:00Z'), run('kb/staff-check', 'success', '2026-12-03T17:07:00Z')];
    assert.deepEqual(serverJobIssues(rows, at('2026-12-04T19:00:00Z'), cfg), []);   // 26 h: still fine
    assert.equal(serverJobIssues(rows, at('2026-12-04T22:30:00Z'), cfg).length, 2); // 29.4 h: both missed
  });
});

describe('kb/quarterly', () => {
  const cfg = only(['kb/quarterly']);
  test('nothing is reported before its first planned run, with or without rows (no false alarm in December)', () => {
    assert.deepEqual(serverJobIssues([], at('2026-12-15T12:00:00Z'), cfg), []);
    assert.deepEqual(serverJobIssues([], at('2027-01-01T10:00:00Z'), cfg), []);          // before 03:00 + 12 h grace = 15:00
    assert.deepEqual(serverJobIssues([run('kb/quarterly', 'failed', '2026-12-10T10:00:00Z')], at('2026-12-15T12:00:00Z'), cfg), []);   // a hand-run test before the start
  });
  test('the first planned run never happened: reported after the grace period', () => {
    const out = serverJobIssues([], at('2027-01-01T16:00:00Z'), cfg);
    assert.equal(out.length, 1);
    assert.match(out[0], /kb\/quarterly/);
  });
  test('a failed run is reported; a success within 96 days is fine; a success older than 96 days is reported', () => {
    assert.equal(serverJobIssues([run('kb/quarterly', 'failed', '2027-01-01T04:00:00Z')], at('2027-01-02T06:00:00Z'), cfg).length, 1);
    const good = [run('kb/quarterly', 'success', '2027-01-01T03:50:00Z')];
    const t0 = at('2027-01-01T03:50:00Z');
    assert.deepEqual(serverJobIssues(good, t0 + 92 * DAY, cfg), []);
    assert.deepEqual(serverJobIssues(good, t0 + 95 * DAY, cfg), []);
    assert.equal(serverJobIssues(good, t0 + 97 * DAY, cfg).length, 1);
  });
});

describe('existing jobs are unaffected', () => {
  test('a healthy night job still raises nothing, with the kb jobs listed', () => {
    const now = at('2026-12-10T06:30:00Z');
    const rows = Object.keys(SERVER_JOBS).map((job) => run(job, 'success', new Date(now - 2 * H).toISOString()));
    assert.deepEqual(serverJobIssues(rows, now), []);
  });
});
