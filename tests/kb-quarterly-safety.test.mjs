// Added after review round 1 (2026-11-30): the quarterly job must never be led to internal addresses (SSRF).
// Links are typed in by staff and pages can redirect. The job only fetches https addresses that point to the PUBLIC internet, at every hop:
// no localhost, no private / link-local (cloud metadata 169.254.169.254) / carrier-grade NAT / multicast ranges, no internal host names,
// no credentials in the address, and at most 5 redirects, followed by hand so every hop is checked first.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { isPublicAddress, checkUrlSafe, fetchPage } from '../kb-quarterly.mjs';

describe('isPublicAddress', () => {
  test('private, loopback, link-local, reserved and mapped addresses are not public', () => {
    for (const ip of ['127.0.0.1', '127.1.2.3', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '100.127.255.255', '224.0.0.1', '255.255.255.255', '192.0.0.1',
      '::', '::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'febf::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:a9fe:a9fe', '64:ff9b::7f00:1']) {
      assert.equal(isPublicAddress(ip), false, ip);
    }
  });
  test('ordinary public addresses are public', () => {
    for (const ip of ['8.8.8.8', '54.239.28.85', '172.15.255.255', '172.32.0.1', '100.63.255.255', '100.128.0.1', '93.184.216.34', '2a00:1450:4001:81b::200e', '2606:4700::6810:84e5', '::ffff:8.8.8.8']) {
      assert.equal(isPublicAddress(ip), true, ip);
    }
  });
  test('garbage is not public', () => {
    for (const x of ['', 'localhost', 'abc', '999.1.1.1', null, undefined]) assert.equal(isPublicAddress(x), false, String(x));
  });
});

describe('checkUrlSafe', () => {
  const dns = (map) => async (host) => {
    if (!(host in map)) { const e = new Error('getaddrinfo ENOTFOUND ' + host); e.code = 'ENOTFOUND'; throw e; }
    return map[host].map((a) => ({ address: a, family: a.includes(':') ? 6 : 4 }));
  };
  const good = dns({ 'example.com': ['93.184.216.34'], 'www.amazon.de': ['54.239.28.85', '54.239.28.86'], 'evil.example': ['127.0.0.1'], 'mixed.example': ['8.8.8.8', '10.0.0.5'] });
  test('accepts an https address whose name resolves only to public addresses', async () => {
    assert.equal((await checkUrlSafe('https://example.com/a?b=1', good)).ok, true);
    assert.equal((await checkUrlSafe('https://www.amazon.de/help', good)).ok, true);
  });
  test('refuses http, other schemes, credentials and bad addresses', async () => {
    for (const u of ['http://example.com/', 'ftp://example.com/', 'file:///etc/passwd', 'https://user:pw@example.com/', 'not a url', '']) assert.equal((await checkUrlSafe(u, good)).ok, false, u);
  });
  test('refuses localhost, IP literals in private ranges and internal host names without any lookup', async () => {
    let looked = 0; const lookup = async () => { looked++; return [{ address: '8.8.8.8', family: 4 }]; };
    for (const u of ['https://localhost/', 'https://LOCALHOST:8443/x', 'https://127.0.0.1/', 'https://[::1]/', 'https://169.254.169.254/latest/meta-data', 'https://10.0.0.1/', 'https://192.168.0.10:8080/',
      'https://foo.internal/', 'https://printer.local/', 'https://db.localhost/', 'https://[fd00::1]/', 'https://2130706433/', 'https://0x7f000001/']) {
      const r = await checkUrlSafe(u, lookup);
      assert.equal(r.ok, false, u);
    }
    assert.equal(looked, 0, 'literals and internal names are refused before any DNS lookup');
  });
  test('a public-looking name that resolves to ANY private address is refused', async () => {
    assert.equal((await checkUrlSafe('https://evil.example/', good)).ok, false);
    assert.equal((await checkUrlSafe('https://mixed.example/', good)).ok, false);
  });
  test('a name that does not exist reports ENOTFOUND (so the link counts as broken)', async () => {
    const r = await checkUrlSafe('https://nope.example/', good);
    assert.equal(r.ok, false);
    assert.match(r.error, /ENOTFOUND/);
  });
});

describe('fetchPage (safe redirects)', () => {
  const lookup = async (host) => (host === 'sneaky.example' ? [{ address: '169.254.169.254', family: 4 }] : [{ address: '93.184.216.34', family: 4 }]);
  const resp = (status, extra = {}) => ({ status, ok: status >= 200 && status < 300, headers: { get: (k) => (extra.headers || {})[k.toLowerCase()] ?? null }, body: extra.body ?? null });
  const htmlBody = (text) => ({ async *[Symbol.asyncIterator]() { yield Buffer.from(text); }, cancel: async () => {} });
  function server(routes) {
    const seen = [];
    const fetchImpl = async (url, init) => {
      seen.push({ url, redirect: init && init.redirect });
      const r = routes[url];
      if (!r) throw new Error('unexpected request to ' + url);
      return r;
    };
    return { seen, fetchImpl };
  }
  test('a normal page is read; redirects are handled by the job (redirect: manual)', async () => {
    const s = server({ 'https://example.com/a': resp(200, { headers: { 'content-type': 'text/html' }, body: htmlBody('<p>hi</p>') }) });
    const r = await fetchPage('https://example.com/a', { fetchImpl: s.fetchImpl, lookupImpl: lookup });
    assert.equal(r.status, 200);
    assert.match(r.html, /hi/);
    assert.equal(r.finalUrl, 'https://example.com/a');
    assert.ok(s.seen.every((x) => x.redirect === 'manual'));
  });
  test('follows a redirect (also a relative one) and reports the final address', async () => {
    const s = server({
      'https://example.com/a': resp(301, { headers: { location: '/b' } }),
      'https://example.com/b': resp(302, { headers: { location: 'https://www.example.com/c' } }),
      'https://www.example.com/c': resp(200, { headers: { 'content-type': 'text/html' }, body: htmlBody('ok') }),
    });
    const r = await fetchPage('https://example.com/a', { fetchImpl: s.fetchImpl, lookupImpl: lookup });
    assert.equal(r.status, 200);
    assert.equal(r.finalUrl, 'https://www.example.com/c');
    assert.equal(s.seen.length, 3);
  });
  test('a redirect to the cloud metadata address, localhost, http or a name that resolves privately is NOT followed', async () => {
    for (const target of ['http://169.254.169.254/hetzner/v1/metadata', 'https://169.254.169.254/x', 'https://localhost/admin', 'http://example.com/plain', 'https://sneaky.example/x', 'https://10.0.0.1/']) {
      const s = server({ 'https://example.com/a': resp(302, { headers: { location: target } }) });
      const r = await fetchPage('https://example.com/a', { fetchImpl: s.fetchImpl, lookupImpl: lookup });
      assert.equal(r.status, null, target);
      assert.match(r.error, /nicht erlaubt|not allowed/i, target);
      assert.equal(s.seen.length, 1, 'only the first, safe request was made: ' + target);
    }
  });
  test('a start address that is internal is never requested', async () => {
    const s = server({});
    for (const u of ['https://localhost/', 'https://169.254.169.254/', 'http://example.com/', 'https://sneaky.example/']) {
      const r = await fetchPage(u, { fetchImpl: s.fetchImpl, lookupImpl: lookup });
      assert.equal(r.status, null, u);
    }
    assert.equal(s.seen.length, 0);
  });
  test('more than 5 redirects stop with an error; a redirect without Location ends the chain', async () => {
    const routes = {};
    for (let i = 0; i < 10; i++) routes['https://example.com/r' + i] = resp(302, { headers: { location: '/r' + (i + 1) } });
    const r = await fetchPage('https://example.com/r0', { fetchImpl: server(routes).fetchImpl, lookupImpl: lookup });
    assert.equal(r.status, null);
    assert.match(r.error, /redirect/i);
    const r2 = await fetchPage('https://example.com/x', { fetchImpl: server({ 'https://example.com/x': resp(302) }).fetchImpl, lookupImpl: lookup });
    assert.equal(r2.status, 302);
  });
  test('an unreachable page gives an error text, never a throw; ENOTFOUND is kept so the link counts as broken', async () => {
    const r = await fetchPage('https://example.com/boom', { fetchImpl: async () => { throw new Error('fetch failed'); }, lookupImpl: lookup });
    assert.equal(r.status, null);
    const dead = async () => { const e = new Error('getaddrinfo ENOTFOUND nope.example'); e.code = 'ENOTFOUND'; throw e; };
    const r2 = await fetchPage('https://nope.example/', { fetchImpl: async () => { throw new Error('x'); }, lookupImpl: dead });
    assert.match(r2.error, /ENOTFOUND/);
  });
});
