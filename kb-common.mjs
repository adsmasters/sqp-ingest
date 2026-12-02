// Shared database access for the knowledge base server jobs (kb-backup, kb-restore, kb-staff-check, kb-quarterly).
// Talks to Supabase through its REST interface with the service key from /opt/sqp-ingest/.env (same project as the other server jobs).
// - reads whole tables page by page (1000 rows per request);
// - retries only what can pass by itself (network error, 5xx, 429), 3 attempts with growing pauses; a 4xx is final;
// - errors name the table and the HTTP status, never the response body and never the key.
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const RETRYABLE = (status) => status >= 500 || status === 429;
const PAGE = 1000;
const ATTEMPTS = 3;
const PAUSE = [5000, 20000];

export function createRest({ env = process.env, fetchImpl = fetch, sleepImpl = sleep, log = console.log } = {}) {
  const U = env.SUPABASE_URL, K = env.SUPABASE_SERVICE_KEY;
  if (!U || !K) throw new Error('SUPABASE_URL / SUPABASE_SERVICE_KEY fehlen (missing in the environment)');
  const base = U.replace(/\/+$/, '') + '/rest/v1/';
  const headers = (extra) => ({ apikey: K, Authorization: 'Bearer ' + K, ...extra });

  async function request(what, makeCall) {
    let lastError;
    for (let a = 1; a <= ATTEMPTS; a++) {
      let retry = false;
      try {
        const r = await makeCall();
        if (r.ok) return r;
        lastError = new Error(`${what}: HTTP ${r.status}`);
        retry = RETRYABLE(r.status);
      } catch (e) {
        lastError = new Error(`${what}: ${String(e && e.message || e).split(K).join('***')}`);
        retry = true;
      }
      if (!retry || a === ATTEMPTS) break;
      log(`${what}: Versuch ${a}/${ATTEMPTS} fehlgeschlagen, neuer Versuch folgt`);
      await sleepImpl(PAUSE[a - 1]);
    }
    throw lastError;
  }

  return {
    // all rows of a table, ordered by a unique column so pages never skip or repeat rows
    async selectAll(table, { order = 'id', select = '*' } = {}) {
      // The server may answer with fewer rows than asked (its "max rows" setting), so a short page is NOT the end:
      // go on from the number of rows really received and stop only at an empty page. Otherwise a backup could silently miss rows.
      const out = [];
      for (let offset = 0; ;) {
        const url = `${base}${table}?select=${encodeURIComponent(select)}&order=${encodeURIComponent(order)}&limit=${PAGE}&offset=${offset}`;
        const r = await request('Lesen ' + table, () => fetchImpl(url, { headers: headers(), signal: AbortSignal.timeout(60000) }));
        const rows = await r.json();
        if (!rows.length) break;
        out.push(...rows);
        offset += rows.length;
      }
      return out;
    },
    // plain insert (a duplicate is an error: nothing is overwritten)
    async insert(table, rows) {
      if (!rows.length) return;
      await request('Schreiben ' + table, () => fetchImpl(base + table, {
        method: 'POST', headers: headers({ 'Content-Type': 'application/json', Prefer: 'return=minimal' }),
        body: JSON.stringify(rows), signal: AbortSignal.timeout(60000),
      }));
    },
    // insert or replace rows with the same key (used only by the restore)
    async upsert(table, rows, onConflict) {
      if (!rows.length) return;
      await request('Wiederherstellen ' + table, () => fetchImpl(`${base}${table}?on_conflict=${encodeURIComponent(onConflict)}`, {
        method: 'POST', headers: headers({ 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' }),
        body: JSON.stringify(rows), signal: AbortSignal.timeout(60000),
      }));
    },
  };
}
