import assert from 'node:assert/strict';
import fs from 'node:fs';

import worker, {
  buildData,
  findArraySource,
  extractTokens,
  decodeJwt,
  parseNumberMap,
  parseDrmKeys,
} from './worker.js';
import { FALLBACK_MT } from './fallback.js';

const html = fs.readFileSync('test/fixture.html', 'utf8');
const origin = 'https://api.midominio.com';
const data = buildData({ html, fetchedAt: Date.now(), cache: 'TEST' }, origin);

let checks = 0;
const ok = (label) => { checks++; console.log('  ✓', label); };

console.log('Probando extracción desde el código fuente real...');

const arrayText = findArraySource(html);
assert.match(arrayText, /^\s*\[/);
assert.ok(arrayText.includes('edge-live01-cte'));
ok('var mt localizado con escaneo balanceado');

const tokens = extractTokens(arrayText).tokens;
assert.equal(tokens.length, 40, 'deben extraerse 40 tokens');
assert.ok(tokens.every((t) => t.cdn && t.token.startsWith('tok_')));
ok(`${tokens.length} tokens válidos (cdn + token)`);

assert.equal(new Set(tokens.map((t) => t.cdn)).size, tokens.length);
ok('sin CDNs duplicados');

const firstPayload = decodeJwt(tokens[0].token);
assert.ok(firstPayload && firstPayload.url && firstPayload.path);
assert.equal(firstPayload.aud, '258');
ok('JWT decodificado (url, path, aud)');

assert.equal(data.meta.counts.domains, 40);
assert.equal(data.meta.counts.tokens, 40);
assert.equal(data.domains[0].domain, 'edge-live01-cte.cvattv.com.ar');
assert.equal(data.domains[0].channel, 'Metro');
assert.equal(data.domains[0].backendIp, '181.12.36.150');
assert.equal(data.domains[0].type, 'live');
assert.equal(data.domains[0].region, 'cte');
ok('dominio, canal, backend, tipo y región derivados correctamente');

assert.ok(data.domains.some((d) => d.type === 'mix'));
assert.ok(data.groups.byType.live.length + data.groups.byType.mix.length === 40);
assert.ok(Object.keys(data.groups.byRegion).length >= 8);
assert.ok(data.backends.length >= 3);
assert.ok(data.channels.length >= 15);
ok('agrupaciones por tipo, región, backend y canal consistentes');

assert.equal(parseNumberMap(html)['VGVsZWZlSEQ='], 6, 'TelefeHD usa c6eds');
const keys = parseDrmKeys(html);
assert.ok(keys.length > 20);
assert.ok(keys.some((k) => k.channel === 'ESPN4' || k.channel === 'ESPN2HD'));
ok(`mapping de number (${Object.keys(parseNumberMap(html)).length}) y ${keys.length} claves DRM`);

const totalCdns = Object.values(data.groups.byChannel).flat().length;
assert.equal(totalCdns, 40);
ok('todos los CDNs aparecen en las agrupaciones');

const expectedMpd = (d) =>
  `https://${d.cdn}.cvattv.com.ar/${d.token}/live/c${d.number}eds/${d.get}/SA_Live_dash_enc/${d.get}.mpd`;
assert.match(expectedMpd(data.domains[0]), /^https:\/\/edge-live01-cte\.cvattv\.com\.ar\/tok_/);
ok('URL MPD reconstruida bajo el formato original');

console.log('Probando robustez del parser...');

const custom = `
// cambió el formato: comillas simples, otro orden y campo extra
var mt = [
  { token: 'tok_a.b.c', cdn: "edge-prueba-xx", extra: 1 }, // comentario
  {
    cdn: 'edge-otro-yy',
    token: "tok_d.e.f",
  },
];
`;
const customTokens = extractTokens(findArraySource(custom)).tokens;
assert.deepEqual(customTokens.map((t) => t.cdn), ['edge-prueba-xx', 'edge-otro-yy']);
ok('acepta comillas simples/dobles, comentarios y orden distinto');

const fallback = buildData({ directTokens: FALLBACK_MT, html: '', cache: 'FALLBACK' }, origin);
assert.equal(fallback.meta.counts.tokens, 40);
assert.equal(fallback.meta.fallback, true);
ok('fallback responde 40 tokens aunque el origen falle');

const utf8Payload = Buffer.from(JSON.stringify({
  exp: '1797603442',
  path: '/live/c6eds/Cineón_Latino/SA_Live_dash_enc/',
  url: 'https://1.2.3.4',
})).toString('base64url');
const withUtf8 = buildData({
  html: `var mt = [{cdn:'edge-live99-xx', token:'tok_eyJhbGciOiJIUzUxMiJ9.${utf8Payload}.firma'}];`,
}, origin);
assert.equal(withUtf8.domains[0].channel, 'Cineón_Latino');
assert.equal(withUtf8.domains[0].get, Buffer.from('Cineón_Latino').toString('base64'));
ok('canales UTF-8 (tildes) codificados y decodificados correctamente');

console.log('Probando CORS y accesibilidad desde cualquier origen...');

const external = 'https://otro-sitio.example';
const requestTo = (path, init = {}) => new Request(`https://api.midominio.com${path}`, init);

const preflight = await worker.fetch(requestTo('/api', {
  method: 'OPTIONS',
  headers: {
    Origin: external,
    'Access-Control-Request-Method': 'GET',
    'Access-Control-Request-Headers': 'content-type, x-custom',
  },
}), {}, {});
assert.equal(preflight.status, 204);
assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), external);
assert.equal(preflight.headers.get('Access-Control-Allow-Credentials'), 'true');
assert.match(preflight.headers.get('Access-Control-Allow-Headers'), /x-custom/i);
assert.match(preflight.headers.get('Access-Control-Allow-Methods'), /GET/);
assert.equal(preflight.headers.get('Access-Control-Max-Age'), '86400');
ok('preflight OPTIONS refleja origen, método y headers pedidos');

const crossGet = await worker.fetch(requestTo('/api/health', { headers: { Origin: external } }), {}, {});
assert.equal(crossGet.headers.get('Access-Control-Allow-Origin'), external);
assert.equal(crossGet.headers.get('Access-Control-Allow-Credentials'), 'true');
assert.equal(crossGet.headers.get('Cross-Origin-Resource-Policy'), 'cross-origin');
assert.match(crossGet.headers.get('Vary'), /Origin/);
ok('GET cross-origin expone ACAO, credenciales, CORP y Vary');

const methodError = await worker.fetch(requestTo('/api/health', {
  method: 'POST', headers: { Origin: external },
}), {}, {});
assert.equal(methodError.status, 405);
assert.equal(methodError.headers.get('Access-Control-Allow-Origin'), external);
assert.equal((await methodError.json()).ok, false);
ok('respuestas de error (405) también incluyen CORS');

const head = await worker.fetch(requestTo('/api/health', { method: 'HEAD' }), {}, {});
assert.equal(head.status, 200);
assert.equal(await head.text(), '');
assert.equal(head.headers.get('Content-Type'), 'application/json; charset=utf-8');
ok('HEAD responde 200 sin cuerpo pero con headers');

const anonymous = await worker.fetch(requestTo('/api/health'), {}, {});
assert.equal(anonymous.headers.get('Access-Control-Allow-Origin'), '*');
assert.equal(anonymous.headers.get('Access-Control-Allow-Credentials'), null);
ok('sin header Origin usa comodín "*" (acceso desde cualquier lado)');

console.log(`\n✅ ${checks} verificaciones superadas. Todo listo para Cloudflare.`);
