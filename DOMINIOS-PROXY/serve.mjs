// Servidor local opcional, sin dependencias: node serve.mjs
import http from 'node:http';
import worker from './worker.js';

const port = Number(process.env.PORT) || 8787;
const env = { CACHE_TTL: process.env.CACHE_TTL || '3600' };

http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);

  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const request = new Request(url, {
    method: req.method,
    headers: req.headers,
    body: ['GET', 'HEAD'].includes(req.method || '') ? undefined : Buffer.concat(chunks),
  });

  try {
    const response = await worker.fetch(request, env, { waitUntil: () => {} });
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: String(error) }));
  }
}).listen(port, () => {
  console.log(`Proxy listo en http://localhost:${port}/api`);
  console.log(`Documentación: http://localhost:${port}/`);
});
