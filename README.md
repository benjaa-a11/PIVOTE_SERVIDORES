# bestleague-proxy

API **rápida y ligera** (Cloudflare Worker, sin dependencias) que:

1. Hace proxy de `https://bestleague.day/tok.html?get=VGVsZWZlSEQ=`.
2. Analiza el código fuente y extrae **`var mt = [...]`** de forma robusta (escaneo balanceado, tolera comentarios, comillas simples/dobles, cambios de orden y nuevos campos).
3. Decodifica cada JWT para obtener el **backend real**, canal, región, `aud`, `sources`, expiración, etc.
4. Publica **todos los dominios** `${cdn}.cvattv.com.ar` y sus datos, **bien ordenados**, en **JSON bajo tu dominio**.
5. Usa caché de Cloudflare (1 h por defecto), **stale-on-error** y un **fallback embebido** para que nunca devuelva un error HTML.

## Estructura

| Archivo | Uso |
|---|---|
| `worker.js` | Worker completo (parser + caché + rutas). |
| `fallback.js` | Array `mt` embebido, generado automáticamente desde el fuente. |
| `wrangler.toml` | Configuración de despliegue y `CACHE_TTL`. |
| `test.mjs` | 15 verificaciones sin red (usa `test/fixture.html`). |
| `scripts/gen-fallback.mjs` | Regenera `fallback.js` si quieres actualizar el respaldo. |

## Endpoints

Todos bajo el dominio donde despliegues el Worker:

| Ruta | Devuelve |
|---|---|
| `GET /api` o `/api/all` | JSON completo y ordenado (meta, dominios, grupos, backends, canales, claves DRM y `mt` original). |
| `GET /api/domains` | Los 40 dominios enriquecidos, ordenados. |
| `GET /api/tokens` | El array exacto `var mt` (`{ cdn, token }`). |
| `GET /api/backends` | IPs únicas del payload JWT y cuántos CDNs las usan. |
| `GET /api/channels` | Canales únicos con su `get`, `number` y CDNs. |
| `GET /api/keys` | `keyId`/`key` DRM por canal extraídos del mismo fuente. |
| `GET /api/mpd?get=VGVsZWZlSEQ%3D` | MPD reconstruido bajo tu dominio lógico, con todas las alternativas de CDN. También acepta `?channel=TelefeHD` y `?cdn=edge-live01-cte`. |
| `GET /api/health` | Estado del servicio (sin consultar el origen). |

Agrega `?pretty=1` a cualquier ruta para ver el JSON con sangrías.

### Ejemplo de respuesta (`/api`)

```json
{
  "ok": true,
  "meta": {
    "source": "https://bestleague.day/tok.html?get=VGVsZWZlSEQ=",
    "baseDomain": "cvattv.com.ar",
    "origin": "https://tu-dominio.com",
    "cache": "HIT",
    "counts": { "tokens": 40, "domains": 40, "backends": 6, "channels": 22 }
  },
  "domains": [
    {
      "cdn": "edge-live01-cte",
      "domain": "edge-live01-cte.cvattv.com.ar",
      "type": "live",
      "region": "cte",
      "channel": "Meteo",
      "get": "TWV0cm8=",
      "eds": 6,
      "number": 6,
      "backend": "https://181.12.36.150",
      "backendIp": "181.12.36.150",
      "sip": "186.111.70.39",
      "audience": "258",
      "sources": [77, 85, 144, 210, 86, 88],
      "sessionCdnId": "020f7075e06249ec",
      "exp": 1797603442,
      "expiresAt": "2026-12-18T...",
      "token": "tok_eyJhbGci..."
    }
  ],
  "groups": {
    "byType": { "live": ["..."], "mix": ["..."] },
    "byRegion": { "bel": ["..."], "hr": ["..."] },
    "byChannel": { "Meteo": ["edge-live01-cte", "edge-live16-sl"] },
    "byBackend": { "181.12.36.150": ["..."] }
  },
  "backends": [],
  "channels": [],
  "drmKeys": [],
  "tokens": [{ "cdn": "edge-live01-cte", "token": "tok_eyJhbGci..." }]
}
```

## CORS y acceso desde cualquier lado

- `Access-Control-Allow-Origin` **refleja el `Origin`** de quien llama y añade `Access-Control-Allow-Credentials: true`. Si la petición no trae `Origin`, usa `*`.
- El **preflight `OPTIONS`** responde `204` reflejando el método y los headers pedidos, con `Access-Control-Max-Age: 86400` (1 día) para no repetirlo.
- Se permiten `GET`, `HEAD` y `OPTIONS`. `HEAD` devuelve los mismos headers sin cuerpo.
- `Cross-Origin-Resource-Policy: cross-origin` y `Vary: Origin` evitan que el navegador o Cloudflare mezclen respuestas entre dominios.
- Los headers CORS también están presentes en **errores** (400/404/405/502): `fetch()` nunca ve un error CORS opaco.
- `Access-Control-Expose-Headers` publica `X-Proxy-Cache` y `X-Source-Fetched-At`.

```js
const res = await fetch('https://<tu-worker>.workers.dev/api?pretty=1');
const data = await res.json();
```

## Probar en local

```bash
node test.mjs              # 12 verificaciones, sin red
node test/live-smoke.mjs   # prueba contra la página real
node serve.mjs             # http://localhost:8787/api
```

## Despliegue en Cloudflare

### Opción A: Dashboard (la más rápida)

1. Cloudflare → **Workers & Pages** → **Create** → **Worker** → **Hello World**.
2. Pega el contenido de `worker.js` y el de `fallback.js` en dos archivos del editor
   (o usa **Worker + assets** / `wrangler`, opción B).
3. Deploy. Ya puedes usar `https://<tu-worker>.<subdominio>.workers.dev/api`.

### Opción B: Wrangler (recomendado)

```bash
npm install -g wrangler
wrangler login
npm test          # verifica el parser sin red
wrangler deploy
```

Para tu dominio propio, descomenta `[[routes]]` en `wrangler.toml` y ajusta
`pattern` / `zone_name`.

## Configuración

- `CACHE_TTL` (variable en `wrangler.toml`, segundos): 3600 por defecto.
  Si el fuente se actualiza cada pocas horas, 1800–3600 es un buen rango.
- Si el origen falla y existe caché, se sirve esa caché con `"cache": "STALE"`.
- Si no hay caché, se usa `fallback.js` con `"fallback": true`. Nunca hay error HTML.

## Notas

- El Worker solo **lee** el JWT (no verifica firma): es información pública de la página.
- Las IPs de `url`/`sip` y las claves DRM se exponen tal como aparecen en el fuente.
- El fallback se regenera con `node scripts/gen-fallback.mjs` tras actualizar `test/fixture.html`.
