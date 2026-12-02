// Tests for kb-staff-check.mjs (daily): compares the knowledge base staff list (kb_staff) with the ads-dashboard staff list (adsdash_staff).
// Intended behaviour (written before the code, 2026-11-30):
//  - it ONLY reports; it never changes either list;
//  - emails are compared without regard to upper/lower case or surrounding spaces; blanks and duplicates are ignored;
//  - identical lists: no message; a difference: ONE message naming the emails that are only on one side;
//  - the same difference the next day: no second message; a changed difference: a new message; a resolved difference clears the memory;
//  - the difference is only remembered AFTER the message was really delivered (to Slack or the alert queue), so a lost message is repeated next day;
//  - if either list cannot be read, the job fails loudly (exit 1) and never claims "same";
//  - the message is German (with the English meaning), never longer than 30 emails per side.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeEmails, compareStaff, signature, decideAlert, alertText, runStaffCheck } from '../kb-staff-check.mjs';

describe('compareStaff', () => {
  test('identical lists (any case/order/spaces/duplicates) have no difference', () => {
    const d = compareStaff(['A@x.de', ' b@x.de ', 'a@x.de'], ['B@X.DE', 'a@x.de', '']);
    assert.deepEqual(d, { onlyKb: [], onlyAds: [] });
  });
  test('names the emails that are only on one side, sorted', () => {
    const d = compareStaff(['a@x.de', 'z@x.de', 'only-kb@x.de'], ['a@x.de', 'only-ads2@x.de', 'only-ads1@x.de', 'z@x.de']);
    assert.deepEqual(d.onlyKb, ['only-kb@x.de']);
    assert.deepEqual(d.onlyAds, ['only-ads1@x.de', 'only-ads2@x.de']);
  });
  test('normalizeEmails drops blanks, non-strings and duplicates', () => {
    assert.deepEqual(normalizeEmails([' A@x.de', 'a@x.de', '', null, undefined, 5]), ['a@x.de']);
  });
  test('an empty list on one side shows everything of the other side', () => {
    assert.deepEqual(compareStaff([], ['a@x.de']), { onlyKb: [], onlyAds: ['a@x.de'] });
  });
});

describe('signature and decideAlert', () => {
  const diff = { onlyKb: ['k@x.de'], onlyAds: ['a@x.de'] };
  test('signature is empty without a difference and stable with one', () => {
    assert.equal(signature({ onlyKb: [], onlyAds: [] }), '');
    assert.equal(signature(diff), signature({ onlyKb: ['k@x.de'], onlyAds: ['a@x.de'] }));
    assert.notEqual(signature(diff), signature({ onlyKb: ['k@x.de'], onlyAds: [] }));
  });
  test('no difference: nothing to send, memory cleared', () => {
    const r = decideAlert({ diff: { onlyKb: [], onlyAds: [] }, lastSignature: 'abc' });
    assert.deepEqual({ send: r.send, newSignature: r.newSignature }, { send: false, newSignature: '' });
  });
  test('new difference: send once', () => {
    const r = decideAlert({ diff, lastSignature: '' });
    assert.equal(r.send, true);
    assert.equal(r.newSignature, signature(diff));
  });
  test('same difference as already reported: do not send again', () => {
    assert.equal(decideAlert({ diff, lastSignature: signature(diff) }).send, false);
  });
  test('a changed difference is reported again', () => {
    assert.equal(decideAlert({ diff: { onlyKb: ['k@x.de', 'k2@x.de'], onlyAds: [] }, lastSignature: signature(diff) }).send, true);
  });
});

describe('alertText', () => {
  test('German text names both sides, says it changed nothing, includes the English meaning', () => {
    const t = alertText({ onlyKb: ['k@x.de'], onlyAds: ['a@x.de'] });
    assert.match(t, /Wissensbasis/);
    assert.match(t, /k@x\.de/);
    assert.match(t, /a@x\.de/);
    assert.match(t, /nichts geändert|nichts veraendert|nichts verändert/i);
    assert.match(t, /Knowledge base/i);
  });
  test('lists at most 30 emails per side and says how many more', () => {
    const many = Array.from({ length: 45 }, (_, i) => `u${String(i).padStart(2, '0')}@x.de`);
    const t = alertText({ onlyKb: many, onlyAds: [] });
    assert.ok(t.includes('u29@x.de') && !t.includes('u30@x.de'));
    assert.match(t, /15/);
  });
});

describe('runStaffCheck', () => {
  const lists = (kb, ads) => ({
    rest: { selectAll: async (t) => (t === 'kb_staff' ? kb : ads).map((email) => ({ email })) },
  });
  function memState(initial = '') { let v = initial; return { get: async () => v, set: async (x) => { v = x; }, peek: () => v }; }

  test('identical lists: exit 0, no message', async () => {
    const sent = []; const st = memState('old');
    const r = await runStaffCheck({ ...lists(['a@x.de'], ['A@x.de']), notify: async (m) => { sent.push(m); return 'slack'; }, state: st, log: () => {} });
    assert.equal(r.ok, true);
    assert.equal(sent.length, 0);
    assert.equal(st.peek(), '');
  });
  test('difference: one message, remembered after delivery; second run is silent', async () => {
    const sent = []; const st = memState();
    const deps = { ...lists(['a@x.de', 'k@x.de'], ['a@x.de']), notify: async ({ text }) => { sent.push(text); return 'queued'; }, state: st, log: () => {} };
    const r1 = await runStaffCheck(deps);
    const r2 = await runStaffCheck(deps);
    assert.equal(sent.length, 1);
    assert.equal(r1.ok, true); assert.equal(r2.ok, true);
    assert.match(sent[0], /k@x\.de/);
  });
  test('message not delivered (queue failed / log only): not remembered, exit 1, retried next day', async () => {
    for (const outcome of ['queue-failed', 'slack-failed', 'log-only']) {
      const st = memState();
      const r = await runStaffCheck({ ...lists(['k@x.de'], []), notify: async () => outcome, state: st, log: () => {} });
      assert.equal(r.ok, false, outcome);
      assert.equal(st.peek(), '', outcome);
    }
  });
  test('a list that cannot be read: fail loudly, never "same", no message about a difference', async () => {
    const sent = [];
    const rest = { selectAll: async (t) => { if (t === 'adsdash_staff') throw new Error('HTTP 500'); return []; } };
    const r = await runStaffCheck({ rest, notify: async (m) => { sent.push(m); return 'slack'; }, state: memState(), log: () => {} });
    assert.equal(r.ok, false);
    assert.match(r.error, /adsdash_staff/);
    assert.equal(sent.length, 0);
  });
  test('it only reads: no write method is ever used on the lists', async () => {
    const used = [];
    const rest = new Proxy({ selectAll: async () => [] }, { get: (t, k) => { used.push(String(k)); return t[k]; } });
    await runStaffCheck({ rest, notify: async () => 'slack', state: memState(), log: () => {} });
    assert.ok(used.every((k) => k === 'selectAll'), used.join(','));
  });
});
