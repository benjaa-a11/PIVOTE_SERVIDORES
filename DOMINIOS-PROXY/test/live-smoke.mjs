// Prueba opcional contra la página real: node test/live-smoke.mjs
import assert from 'node:assert/strict';
import worker from '../worker.js';

const ctx = { waitUntil: () => {} };
const env = { CACHE_TTL: '3600' };
const call = async (path) => {
  const res = await worker.fetch(new Request(`https://api.midominio.com${path}`), env, ctx);
  return { status: res.status, cache: res.headers.get('X-Proxy-Cache'), body: await res.json() };
};

console.log('Health:', (await call('/api/health')).body);

const all = await call('/api');
assert.equal(all.status, 200);
assert.equal(all.body.ok, true);
assert.equal(all.body.meta.counts.tokens, 40);
assert.equal(all.body.domains.length, 40);
console.log('API completa:', {
  cache: all.cache,
  fetchedAt: all.body.meta.fetchedAt,
  counts: all.body.meta.counts,
  first: all.body.domains[0].domain,
  last: all.body.domains.at(-1).domain,
});
assert.ok(all.body.domains.every((d) => d.token.startsWith('tok_') && d.domain.endsWith('.cvattv.com.ar')));

const mpd = await call('/api/mpd?get=VGVsZWZlSEQ%3D');
assert.equal(mpd.status, 200);
assert.equal(mpd.body.channel, 'TelefeHD');
assert.equal(mpd.body.number, 6);
assert.match(mpd.body.mpd, /^https:\/\/edge-live01-cte\.cvattv\.com\.ar\/tok_/);
assert.equal(mpd.body.matchedBy, 'number');
assert.equal(mpd.body.alternatives.length, all.body.domains.filter((d) => d.eds === 6).length);
console.log('MPD:', { channel: mpd.body.channel, number: mpd.body.number, alternativas: mpd.body.alternatives.length });

const tokens = await call('/api/tokens');
const domains = await call('/api/domains');
const backends = await call('/api/backends');
const channels = await call('/api/channels');
const keys = await call('/api/keys');
assert.equal(tokens.body.mt.length, 40);
assert.equal(domains.body.domains.length, 40);
assert.ok(backends.body.backends.length > 0);
assert.ok(channels.body.channels.length > 0);
assert.ok(keys.body.drmKeys.length > 0);
console.log('Rutas secundarias OK:', {
  tokens: tokens.body.count,
  domains: domains.body.count,
  backends: backends.body.count,
  channels: channels.body.count,
  drmKeys: keys.body.count,
});

console.log('\n✅ Prueba en vivo superada.');
