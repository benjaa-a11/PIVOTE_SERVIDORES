import fs from 'node:fs';

const html = fs.readFileSync('test/fixture.html', 'utf8');
const marker = /(?:var|let|const)\s+mt\s*=\s*\[/.exec(html);
if (!marker) throw new Error('No se encontró var mt en el fixture');

const start = html.indexOf('[', marker.index + marker[0].length - 1);
let depth = 0;
let quote = null;
let escaped = false;
let lineComment = false;
let blockComment = false;

for (let i = start; i < html.length; i++) {
  const c = html[i];
  const n = html[i + 1];

  if (lineComment) { if (c === '\n') lineComment = false; continue; }
  if (blockComment) { if (c === '*' && n === '/') { blockComment = false; i++; } continue; }
  if (quote) {
    if (escaped) { escaped = false; continue; }
    if (c === '\\') { escaped = true; continue; }
    if (c === quote) quote = null;
    continue;
  }
  if (c === '/' && n === '/') { lineComment = true; i++; continue; }
  if (c === '/' && n === '*') { blockComment = true; i++; continue; }
  if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
  if (c === '[') depth++;
  else if (c === ']') {
    depth--;
    if (depth === 0) {
      const arrayText = html.slice(start, i + 1);
      fs.writeFileSync(
        'fallback.js',
        '// Respaldo generado automáticamente desde el código fuente de bestleague.day\n' +
        '// Se usa solo si la página original falla y no hay caché.\n' +
        `export const FALLBACK_MT = ${arrayText};\n`,
        'utf8',
      );
      console.log('fallback.js generado:', fs.statSync('fallback.js').size, 'bytes');
      process.exit(0);
    }
  }
}
throw new Error('Array mt sin cierre');
