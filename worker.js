/**
 * Proxy API ligero para bestleague.day/tok.html
 * ------------------------------------------------------------------
 * - Scrapea el código fuente y extrae `var mt = [...]` de forma robusta.
 * - Decodifica cada JWT para obtener el backend real, canal, región, etc.
 * - Publica TODO bajo TU dominio (el dominio del Worker) como JSON ordenado.
 * - Caché en Cloudflare (Cache API) + respuesta stale/fallback si falla el origen.
 * - Cero dependencias externas.
 */

import { FALLBACK_MT } from './fallback.js';

const SOURCE_URL = 'https://bestleague.day/tok.html?get=VGVsZWZlSEQ=';
const BASE_DOMAIN = 'cvattv.com.ar'; // dominio que arma la página original
const DEFAULT_TTL = 3600; // 1 hora: el fuente cambia cada pocas horas
const CACHE_URL = 'https://bestleague-proxy.internal/__source';

/* ------------------------------------------------------------------ */
/* Utilidades                                                          */
/* ------------------------------------------------------------------ */

/** Headers CORS válidos para cualquier origen (incluye credenciales y preflight). */
function corsHeaders(request) {
  const origin = request && request.headers ? request.headers.get('Origin') : null;
  const explicit = Boolean(origin && origin !== 'null');
  const headers = {
    'Access-Control-Allow-Origin': explicit ? origin : '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With',
    'Access-Control-Max-Age': '86400',
    'Access-Control-Expose-Headers': 'X-Proxy-Cache, X-Source-Fetched-At',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    Vary: 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers',
  };
  if (explicit) headers['Access-Control-Allow-Credentials'] = 'true';
  return headers;
}

function send(data, status = 200, headers = {}, pretty = false, request = null) {
  const base = {
    'Content-Type': 'application/json; charset=utf-8',
    ...corsHeaders(request),
    'Cache-Control': 'public, max-age=300',
  };
  return new Response(pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data), {
    status,
    headers: { ...base, ...headers },
  });
}

function fail(message, status = 502, pretty = false, request = null) {
  return send(
    { ok: false, error: String(message) },
    status,
    { 'Cache-Control': 'no-store' },
    pretty,
    request,
  );
}

function unescapeJs(value) {
  return value
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '')
    .replace(/\\t/g, '\t')
    .replace(/\\(['"\\])/g, '$1');
}

/** Extrae un bloque equilibrado respetando strings y comentarios. */
function extractBalanced(text, start, open, close) {
  let depth = 0;
  let quote = null;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;

  for (let i = start; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];

    if (lineComment) {
      if (c === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (c === '*' && n === '/') { blockComment = false; i++; }
      continue;
    }
    if (quote) {
      if (escaped) { escaped = false; continue; }
      if (c === '\\') { escaped = true; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '/' && n === '/') { lineComment = true; i++; continue; }
    if (c === '/' && n === '*') { blockComment = true; i++; continue; }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }

    if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/** Localiza `var mt = [` (o let/const/window.mt) en el HTML. */
function findArraySource(html) {
  const marker =
    /(?:var|let|const)\s+mt\s*=\s*\[/.exec(html) ||
    /\bmt\s*=\s*\[/.exec(html);
  if (!marker) throw new Error('No se encontró "var mt = [" en el código fuente');

  const start = html.indexOf('[', marker.index + marker[0].length - 1);
  const array = extractBalanced(html, start, '[', ']');
  if (!array) throw new Error('El array "mt" no tiene cierre válido');
  return array;
}

/** Parsea los objetos { cdn, token, ... } dentro del array. */
function parseObjects(arrayText) {
  const objects = [];
  const objectStart = /\{/g;
  let match;

  while ((match = objectStart.exec(arrayText))) {
    const body = extractBalanced(arrayText, match.index, '{', '}');
    if (!body) continue;

    const obj = {};
    const pairRe = /([\w$]+)\s*:\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s,}]+))/g;
    let pair;
    while ((pair = pairRe.exec(body))) {
      const key = pair[1];
      if (pair[2] !== undefined) obj[key] = unescapeJs(pair[2]);
      else if (pair[3] !== undefined) obj[key] = unescapeJs(pair[3]);
      else obj[key] = pair[4];
    }
    objects.push(obj);
    objectStart.lastIndex = match.index + body.length;
  }
  return objects;
}

function extractTokens(arrayText) {
  let skipped = 0;
  let duplicates = 0;
  const seen = new Set();
  const tokens = [];

  for (const obj of parseObjects(arrayText)) {
    const cdn = typeof obj.cdn === 'string' ? obj.cdn.trim() : '';
    const token = typeof obj.token === 'string' ? obj.token.trim() : '';
    if (!cdn || !token) { skipped++; continue; }
    const key = cdn.toLowerCase();
    if (seen.has(key)) { duplicates++; continue; }
    seen.add(key);
    tokens.push({ cdn, token });
  }

  if (!tokens.length) throw new Error('No se extrajeron tokens válidos de "var mt"');
  return { tokens, skipped, duplicates };
}

/** Decodifica el payload JWT (base64url) sin verificar firma (solo lectura). */
function decodeJwt(token) {
  const raw = String(token || '').replace(/^tok_/, '');
  const parts = raw.split('.');
  if (parts.length < 2) return null;

  let b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  try {
    const binary = atob(b64);
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(String(text));
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function base64ToUtf8(value) {
  let b64 = String(value || '').trim().replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  const binary = atob(b64);
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/** Mapeo getURL(base64) -> number usado por la página para /c{number}eds/. */
function parseNumberMap(html) {
  const map = {};
  const re = /(?:else\s+if|if)\s*\(\s*getURL\s*==\s*([\s\S]*?)\)\s*(?:\r?\n)?\s*number\s*=\s*(\d+)/g;
  let match;
  while ((match = re.exec(html))) {
    const codes = match[1].match(/["']([^"']+)["']/g) || [];
    for (const code of codes) map[code.slice(1, -1)] = Number(match[2]);
  }
  return map;
}

/** Claves DRM (keyId/key) que la página asocia a cada canal. */
function parseDrmKeys(html) {
  const keys = [];
  const seen = new Set();
  const re = /(?:else\s+if|if)\s*\(\s*getURL\s*==\s*(["'])([^"']+)\1\s*\)\s*(?:\/\/[^\n]*\n)?\s*\{?\s*keyId\s*=\s*(["'])([a-f0-9]+)\3\s*;\s*key\s*=\s*(["'])([a-f0-9]+)\5/gi;
  let match;
  while ((match = re.exec(html))) {
    const get = match[2];
    if (seen.has(get)) continue;
    seen.add(get);
    let channel = '';
    try { channel = base64ToUtf8(get); } catch { /* canal opcional */ }
    keys.push({ get, channel, keyId: match[4], key: match[6] });
  }
  return keys;
}

function sortKeys(obj) {
  return Object.fromEntries(Object.entries(obj).sort((a, b) =>
    a[0].localeCompare(b[0], 'es', { numeric: true })
  ));
}

/* ------------------------------------------------------------------ */
/* Construcción de la respuesta ordenada                               */
/* ------------------------------------------------------------------ */

function buildData(snapshot, origin) {
  const html = snapshot.html || '';
  const extracted = snapshot.directTokens
    ? { tokens: snapshot.directTokens, skipped: 0, duplicates: 0 }
    : extractTokens(findArraySource(html));

  const numberMap = parseNumberMap(html);
  const drmKeys = parseDrmKeys(html);
  const typeOrder = { live: 0, mix: 1, other: 2 };

  const domains = extracted.tokens.map((item) => {
    const payload = decodeJwt(item.token) || {};
    const path = typeof payload.path === 'string' ? payload.path : '';
    const segments = path.split('/').filter(Boolean);
    const channel = segments[2] || '';
    const eds = path.match(/\/c(\d+)eds\//);

    const liveMix = /^edge-(live|mix)(\d+)-([a-z]+)$/.exec(item.cdn);
    const plainEdge = /^edge(\d+)-([a-z]+)$/.exec(item.cdn);
    const type = liveMix
      ? liveMix[1]
      : item.cdn.startsWith('edge-live') ? 'live'
      : item.cdn.startsWith('edge-mix') ? 'mix'
      : plainEdge ? 'live' : 'other';
    const index = liveMix ? Number(liveMix[2]) : plainEdge ? Number(plainEdge[1]) : 0;
    const region = liveMix ? liveMix[3] : plainEdge ? plainEdge[2] : (item.cdn.split('-').pop() || 'otro');

    const backend = typeof payload.url === 'string' ? payload.url : '';
    const exp = Number(payload.exp) || 0;
    let expiresAt = null;
    if (exp > 0 && Number.isFinite(exp)) {
      const date = new Date(exp * 1000);
      if (!Number.isNaN(date.getTime())) expiresAt = date.toISOString();
    }

    return {
      cdn: item.cdn,
      domain: `${item.cdn}.${BASE_DOMAIN}`,
      type,
      region,
      index,
      channel,
      get: channel ? utf8ToBase64(channel) : '',
      eds: eds ? Number(eds[1]) : null,
      number: numberMap[channel ? utf8ToBase64(channel) : ''] ?? (eds ? Number(eds[1]) : 3),
      backend,
      backendIp: backend.replace(/^https?:\/\//, '').replace(/\/+$/, ''),
      sip: payload.sip || '',
      audience: payload.aud || '',
      sources: Array.isArray(payload.sources) ? payload.sources : [],
      sessionCdnId: payload.session_cdn_id || '',
      exp,
      expiresAt,
      token: item.token,
    };
  });

  domains.sort((a, b) =>
    (typeOrder[a.type] - typeOrder[b.type]) ||
    (a.index - b.index) ||
    a.cdn.localeCompare(b.cdn, 'es', { numeric: true })
  );

  const group = (fn) => {
    const result = {};
    for (const d of domains) {
      const key = fn(d) || 'desconocido';
      if (!result[key]) result[key] = [];
      result[key].push(d.cdn);
    }
    return sortKeys(result);
  };

  const backendMap = new Map();
  const channelMap = new Map();
  for (const d of domains) {
    if (d.backendIp) {
      if (!backendMap.has(d.backendIp)) {
        backendMap.set(d.backendIp, { url: d.backend, ip: d.backendIp, count: 0, cdns: [] });
      }
      const entry = backendMap.get(d.backendIp);
      entry.count++;
      entry.cdns.push(d.cdn);
    }
    if (d.channel) {
      if (!channelMap.has(d.channel)) {
        channelMap.set(d.channel, {
          channel: d.channel, get: d.get, number: d.number, eds: d.eds, count: 0, cdns: [],
        });
      }
      const entry = channelMap.get(d.channel);
      entry.count++;
      entry.cdns.push(d.cdn);
    }
  }

  const backends = [...backendMap.values()].sort((a, b) => b.count - a.count || a.ip.localeCompare(b.ip));
  const channels = [...channelMap.values()].sort((a, b) =>
    a.channel.localeCompare(b.channel, 'es')
  );

  const counts = {
    tokens: domains.length,
    domains: domains.length,
    backends: backends.length,
    channels: channels.length,
    types: Object.keys(group((d) => d.type)).length,
    regions: Object.keys(group((d) => d.region)).length,
    drmKeys: drmKeys.length,
  };

  return {
    ok: true,
    meta: {
      service: 'bestleague-proxy',
      version: '1.0.0',
      generatedAt: new Date().toISOString(),
      source: SOURCE_URL,
      baseDomain: BASE_DOMAIN,
      origin,
      fetchedAt: snapshot.fetchedAt || null,
      cache: snapshot.cache || 'MISS',
      stale: Boolean(snapshot.stale),
      fallback: Boolean(snapshot.fallback || snapshot.directTokens),
      skipped: extracted.skipped,
      duplicates: extracted.duplicates,
      counts,
      endpoints: {
        all: `${origin}/api`,
        domains: `${origin}/api/domains`,
        tokens: `${origin}/api/tokens`,
        backends: `${origin}/api/backends`,
        channels: `${origin}/api/channels`,
        drmKeys: `${origin}/api/keys`,
        mpd: `${origin}/api/mpd?get=VGVsZWZlSEQ%3D`,
        health: `${origin}/api/health`,
      },
    },
    domains,
    groups: {
      byType: group((d) => d.type),
      byRegion: group((d) => d.region),
      byChannel: group((d) => d.channel),
      byBackend: group((d) => d.backendIp),
    },
    backends,
    channels,
    drmKeys,
    tokens: extracted.tokens,
    numberMap,
  };
}

/* ------------------------------------------------------------------ */
/* Obtención del fuente (proxy + caché)                                */
/* ------------------------------------------------------------------ */

async function getSource(env, ctx, ttl) {
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = new Request(CACHE_URL, { method: 'GET' });
  let cached = null;

  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) cached = await hit.json();
    } catch { cached = null; }
  }

  if (cached && cached.html && Date.now() - cached.fetchedAt < ttl * 1000) {
    return { html: cached.html, fetchedAt: cached.fetchedAt, cache: 'HIT' };
  }

  try {
    const response = await fetch(SOURCE_URL, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; bestleague-proxy/1.0)' },
      cf: { cacheTtl: ttl },
    });
    if (!response.ok) throw new Error(`Origen respondió HTTP ${response.status}`);

    const html = await response.text();
    if (!/\bmt\s*=\s*\[/.test(html)) throw new Error('El origen no contiene el array "mt"');

    const fetchedAt = Date.now();
    if (cache) {
      const stored = new Response(JSON.stringify({ fetchedAt, html }), {
        headers: { 'Cache-Control': `max-age=${ttl}` },
      });
      if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(cache.put(cacheKey, stored));
      else await cache.put(cacheKey, stored);
    }
    return { html, fetchedAt, cache: cached ? 'STALE-REVALIDATED' : 'MISS' };
  } catch (error) {
    if (cached && cached.html) {
      return { html: cached.html, fetchedAt: cached.fetchedAt, cache: 'STALE', stale: true };
    }
    return {
      directTokens: FALLBACK_MT,
      fetchedAt: null,
      cache: 'FALLBACK',
      fallback: true,
      stale: true,
      upstreamError: String(error && error.message ? error.message : error),
    };
  }
}

/* ------------------------------------------------------------------ */
/* Router                                                              */
/* ------------------------------------------------------------------ */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const pretty = ['1', 'true', 'yes'].includes((url.searchParams.get('pretty') || '').toLowerCase());
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const origin = url.origin;
    const method = request.method || 'GET';

    // Respuestas sin cuerpo para HEAD, con los mismos headers que GET.
    const strip = (response) =>
      method === 'HEAD' ? new Response(null, { status: response.status, headers: response.headers }) : response;
    const reply = (data, status = 200, extra = {}) =>
      strip(send(data, status, extra, pretty, request));
    const bad = (message, status) =>
      strip(fail(message, status, pretty, request));

    // Preflight CORS: refleja exactamente los headers/método que pide el navegador.
    if (method === 'OPTIONS') {
      const requestedHeaders = (request.headers.get('Access-Control-Request-Headers') || '')
        .split(',').map((h) => h.trim()).filter(Boolean);
      const allowHeaders = [...new Set([
        'Content-Type', 'Authorization', 'X-Requested-With', ...requestedHeaders,
      ])].join(', ');
      const requestedMethod = (request.headers.get('Access-Control-Request-Method') || 'GET').toUpperCase();
      const allowMethods = ['GET', 'HEAD', 'OPTIONS'].includes(requestedMethod)
        ? [...new Set(['GET', 'HEAD', 'OPTIONS', requestedMethod])].join(', ')
        : 'GET, HEAD, OPTIONS';

      return new Response(null, {
        status: 204,
        headers: {
          ...corsHeaders(request),
          'Access-Control-Allow-Methods': allowMethods,
          'Access-Control-Allow-Headers': allowHeaders,
          'Access-Control-Max-Age': '86400',
        },
      });
    }

    if (method !== 'GET' && method !== 'HEAD') return bad('Método no permitido', 405);

    if (path === '/api/health') {
      return reply({ ok: true, service: 'bestleague-proxy', time: new Date().toISOString() });
    }

    try {
      const ttl = Number(env.CACHE_TTL) > 0 ? Number(env.CACHE_TTL) : DEFAULT_TTL;
      const snapshot = await getSource(env, ctx, ttl);
      const data = buildData(snapshot, origin);
      const extraHeaders = {
        'X-Proxy-Cache': data.meta.cache,
        'X-Source-Fetched-At': data.meta.fetchedAt ? new Date(data.meta.fetchedAt).toISOString() : 'n/a',
      };

      switch (path) {
        case '/':
        case '/api':
        case '/api/all':
          return reply({ ...data, numberMap: undefined }, 200, extraHeaders);

        case '/api/domains':
          return reply({
            ok: true,
            count: data.domains.length,
            domains: data.domains.map(({ token, ...rest }) => rest),
          }, 200, extraHeaders);

        case '/api/tokens':
          return reply({
            ok: true,
            variable: 'var mt',
            count: data.tokens.length,
            mt: data.tokens,
          }, 200, extraHeaders);

        case '/api/backends':
          return reply({ ok: true, count: data.backends.length, backends: data.backends }, 200, extraHeaders);

        case '/api/channels':
          return reply({ ok: true, count: data.channels.length, channels: data.channels }, 200, extraHeaders);

        case '/api/keys':
          return reply({ ok: true, count: data.drmKeys.length, drmKeys: data.drmKeys }, 200, extraHeaders);

        case '/api/mpd': {
          const rawGet = url.searchParams.get('get') || '';
          const byName = url.searchParams.get('channel') || '';
          const get = rawGet || (byName ? utf8ToBase64(byName) : '');
          if (!get) return bad('Falta ?get=<base64> o ?channel=<canal>', 400);

          let channel;
          try { channel = base64ToUtf8(get); }
          catch { return bad('El parámetro "get" no es base64 válido', 400); }

          const exact = data.domains.filter((d) => d.channel === channel || d.get === get);
          const number = data.numberMap[get] ?? exact[0]?.number ?? 3;

          // `mt` es un pool genérico: la página usa cualquier token con el canal pedido.
          // Si el canal no está en los paths, preferimos CDNs con el mismo `number`.
          let candidates = exact.length ? exact : data.domains.filter((d) => d.eds === number);
          if (!candidates.length) candidates = data.domains;

          const requested = url.searchParams.get('cdn');
          const chosen = candidates.find((d) => d.cdn === requested) || candidates[0];
          const mpdFor = (d) =>
            `https://${d.cdn}.${BASE_DOMAIN}/${d.token}/live/c${number}eds/${get}/SA_Live_dash_enc/${get}.mpd`;

          return reply({
            ok: true,
            channel,
            get,
            number,
            matchedBy: exact.length ? 'channel' : 'number',
            selected: { cdn: chosen.cdn, domain: chosen.domain },
            mpd: mpdFor(chosen),
            alternatives: candidates.map((d) => ({ cdn: d.cdn, domain: d.domain, mpd: mpdFor(d) })),
          }, 200, extraHeaders);
        }

        default:
          return bad('Ruta no encontrada. Prueba /api o /api/domains', 404);
      }
    } catch (error) {
      return bad(error && error.message ? error.message : String(error), 502);
    }
  },
};

export { buildData, findArraySource, extractTokens, decodeJwt, parseNumberMap, parseDrmKeys };
