// Added after review round 3 (2026-11-30). Two problems the review found in kb-quarterly.mjs, as expectations:
//  1. A run where the AI step failed for EVERY topic (wrong key on the route, key not set in Vercel, route down) must not look like a success:
//     runQuarterly answers ok:false with a reason, so main() exits 1 and server_job_runs shows "failed". Some failures among successes are fine.
//     A full run without KB_AI_URL is a configuration error (ok:false) but still checks the links; --links-only without it is fine.
//  2. The page fingerprint of a link is only "used up" when its topic was really handled (the model answered, with a suggestion or "no change").
//     A topic whose model call failed, that hit the KB_MAX_PROPOSALS cap, that already had an open proposal, or that was only link-checked
//     (--links-only / no AI) keeps NO fingerprint for its links, so the next run looks at it again. Otherwise it would be skipped until Amazon changes the page.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { runQuarterly } from '../kb-quarterly.mjs';

function world(extra = {}) {
  const db = {
    kb_nodes: [{ code: '1', parent_code: null, title: 'Main' }, { code: '1.1', parent_code: '1', title: 'Sub' }],
    kb_topics: [
      { id: 't1', node_code: '1.1', title: 'T1', what: '', when_applies: '', tips: '', deleted_at: null },
      { id: 't2', node_code: '1.1', title: 'T2', what: '', when_applies: '', tips: '', deleted_at: null },
    ],
    kb_topic_links: [
      { id: 'l1', topic_id: 't1', url: 'https://www.amazon.de/help/a', kind: 'amazon', deleted_at: null },
      { id: 'l1b', topic_id: 't1', url: 'https://www.amazon.de/help/a2', kind: 'amazon', deleted_at: null },
      { id: 'l2', topic_id: 't2', url: 'https://www.amazon.de/help/b', kind: 'amazon', deleted_at: null },
    ],
    kb_link_checks: [], kb_change_proposals: [],
    ...extra.db,
  };
  const rest = {
    selectAll: async (t) => JSON.parse(JSON.stringify(db[t] || [])),
    insert: async (t, rows) => { (db[t] = db[t] || []).push(...rows); },
    update: async () => { throw new Error('update must not be used'); },
    remove: async () => { throw new Error('delete must not be used'); },
  };
  const fetchPage = async (url) => ({ status: 200, finalUrl: url, html: '<main><p>Seite ' + url + '</p></main>', error: null });
  return { db, rest, fetchPage };
}
const ENV = { KB_AI_URL: 'https://example.test/api/kb/ai', KB_MAX_PROPOSALS: '40' };
const good = async () => '{"change": true, "field": "what", "proposed_text": "Vorschlag", "reason": "neu"}';
const noChange = async () => '{"change": false}';
const run = (w, o = {}) => runQuarterly({ rest: w.rest, fetchPage: w.fetchPage, callModel: good, sleepImpl: async () => {}, env: ENV, log: () => {}, ...o });
const hashOf = (w, id) => w.db.kb_link_checks.filter((c) => c.link_id === id).map((c) => c.content_hash);
const lastHash = (w, id) => hashOf(w, id).at(-1);
const resetProposals = (w) => { w.db.kb_change_proposals.length = 0; };

describe('a run that did nothing useful must not look like a success', () => {
  test('every model call failed: ok is false with a reason, the links were still checked', async () => {
    const w = world();
    const r = await run(w, { callModel: async () => { throw new Error('KI-Route HTTP 401'); } });
    assert.equal(r.ok, false);
    assert.match(r.problem, /KI|model|alle|all/i);
    assert.equal(w.db.kb_link_checks.length, 3);
    assert.equal(r.proposals, 0);
  });
  test('some model calls failed, others worked: ok', async () => {
    const w = world(); let n = 0;
    const r = await run(w, { callModel: async () => { if (++n === 1) throw new Error('HTTP 529'); return good(); } });
    assert.equal(r.ok, true);
    assert.equal(r.proposals, 1);
    assert.equal(r.modelErrors, 1);
  });
  test('no candidates at all (nothing changed) is fine, also when no call was made', async () => {
    const w = world();
    await run(w);
    resetProposals(w);
    const r = await run(w);
    assert.equal(r.ok, true);
    assert.equal(r.proposals, 0);
  });
  test('a full run without KB_AI_URL is a configuration problem (ok false) but still checks the links; --links-only without it is fine', async () => {
    const w1 = world();
    const r1 = await run(w1, { env: {} });
    assert.equal(r1.ok, false);
    assert.match(r1.problem, /KB_AI_URL/);
    assert.equal(w1.db.kb_link_checks.length, 3);
    const w2 = world();
    const r2 = await run(w2, { env: {}, linksOnly: true });
    assert.equal(r2.ok, true);
  });
  test('a garbage answer or "no change" from a working route is not a failure', async () => {
    const w = world();
    const r = await run(w, { callModel: async () => 'not json at all' });
    assert.equal(r.ok, true);
    assert.equal(r.modelErrors, 0);
  });
});

describe('a topic keeps being looked at until it was really handled', () => {
  test('after a failed model call the links of that topic get no fingerprint, and the next run asks again and succeeds', async () => {
    const w = world();
    await run(w, { callModel: async () => { throw new Error('HTTP 500'); } });
    for (const id of ['l1', 'l1b', 'l2']) assert.equal(lastHash(w, id), null, id);
    const r = await run(w);
    assert.equal(r.proposals, 2);
  });
  test('a topic beyond the KB_MAX_PROPOSALS cap is picked up by the next run', async () => {
    const w = world();
    const r1 = await run(w, { env: { ...ENV, KB_MAX_PROPOSALS: '1' } });
    assert.equal(r1.proposals, 1);
    assert.ok(lastHash(w, 'l1'), 'the handled topic is fingerprinted');
    assert.equal(lastHash(w, 'l2'), null, 'the capped topic is not');
    const r2 = await run(w, { env: { ...ENV, KB_MAX_PROPOSALS: '1' } });
    assert.equal(r2.proposals, 1);                       // t2 now
    assert.equal(w.db.kb_change_proposals.filter((p) => p.topic_id === 't2').length, 1);
  });
  test('--links-only does not use up the changes: the next full run still makes the suggestions', async () => {
    const w = world();
    await run(w, { linksOnly: true });
    for (const id of ['l1', 'l1b', 'l2']) assert.equal(lastHash(w, id), null, id);
    const r = await run(w);
    assert.equal(r.proposals, 2);
  });
  test('a topic that was handled (suggestion made) is not asked again while the page is unchanged', async () => {
    const w = world();
    await run(w);
    resetProposals(w);
    let called = 0;
    const r = await run(w, { callModel: async () => { called++; return good(); } });
    assert.equal(called, 0);
    assert.equal(r.proposals, 0);
  });
  test('"no change" from the model also counts as handled', async () => {
    const w = world();
    await run(w, { callModel: noChange });
    let called = 0;
    await run(w, { callModel: async () => { called++; return good(); } });
    assert.equal(called, 0);
  });
  test('all amazon links of a handled topic are used up together (a second changed link is not asked again next time)', async () => {
    const w = world();
    await run(w);
    assert.ok(lastHash(w, 'l1') && lastHash(w, 'l1b'));
  });
  test('a topic with an open proposal keeps no fingerprint, so it is looked at again once the proposal is decided', async () => {
    const w = world({ db: { kb_change_proposals: [{ id: 'p0', topic_id: 't1', field: 'what', status: 'pending' }] } });
    await run(w);
    assert.equal(lastHash(w, 'l1'), null);
    assert.ok(lastHash(w, 'l2'));
    w.db.kb_change_proposals[0].status = 'rejected';
    const r = await run(w);
    assert.equal(r.proposals, 1);                       // t1 now
  });
  test('an unchanged page keeps its fingerprint and the topic is not touched', async () => {
    const w = world();
    await run(w);
    const first = lastHash(w, 'l2');
    await run(w);
    assert.equal(lastHash(w, 'l2'), first);
  });
});
