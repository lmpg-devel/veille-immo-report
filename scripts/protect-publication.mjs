import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const replacement = 'MAPBOX_SECRET_REMOVED';
const textExtensions = new Set(['.json', '.html', '.csv', '.txt', '.xml', '.svg', '.js', '.mjs', '.css', '.webmanifest']);

// Public pk tokens remain usable. Also cover escaped dots in JSON/HTML/URLs.
function secretPattern() {
  const dot = String.raw`(?:\.|%2[eE]|\\u002[eE]|&#(?:46|[xX]0*2[eE]);)`;
  return new RegExp(String.raw`(?<![A-Za-z0-9_])sk${dot}[A-Za-z0-9_-]{10,}${dot}[A-Za-z0-9_-]{10,}`, 'g');
}

export function redactMapboxSecrets(text) {
  return String(text).replace(secretPattern(), replacement);
}

function sourceContext(value, inherited) {
  const source = typeof value.source === 'string' ? redactMapboxSecrets(value.source).slice(0, 120) : inherited.source;
  let sourceHost = inherited.sourceHost;
  if (typeof value.url === 'string') {
    try { sourceHost = redactMapboxSecrets(new URL(value.url).hostname); }
    catch { sourceHost = ''; }
  }
  return { source, sourceHost };
}

function affectedJsonFields(text) {
  const fields = [];
  function visit(value, jsonPath, context) {
    if (typeof value === 'string' && secretPattern().test(value)) {
      if (fields.length < 50) fields.push({ jsonPath, ...context });
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${jsonPath}[${index}]`, context));
    } else if (value && typeof value === 'object') {
      const childContext = sourceContext(value, context);
      for (const [key, item] of Object.entries(value)) {
        visit(item, `${jsonPath}[${JSON.stringify(redactMapboxSecrets(key))}]`, childContext);
      }
    }
  }
  try { visit(JSON.parse(text.replace(/^\uFEFF/, '')), '$', { source: '', sourceHost: '' }); }
  catch { /* Text files and malformed JSON still receive the byte-level guard. */ }
  return fields;
}

function decodeText(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: bytes.toString('utf16le'), encode: text => Buffer.from(text, 'utf16le') };
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff && bytes.length % 2 === 0) {
    return { text: Buffer.from(bytes).swap16().toString('utf16le'), encode: text => Buffer.from(text, 'utf16le').swap16() };
  }
  // Latin-1 is used only for lossless byte replacement, including legacy CSVs.
  return { text: bytes.toString('latin1'), encode: text => Buffer.from(text, 'latin1'), jsonText: bytes.toString('utf8') };
}

export function protectPublication({ root, paths, redact = false }) {
  const absoluteRoot = fs.realpathSync(root);
  const files = new Set();
  function collect(file) {
    const relative = path.relative(absoluteRoot, file);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error('Publication path is outside the repository');
    }
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) throw new Error('Publication paths must not contain symbolic links');
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(file)) collect(path.join(file, entry));
    } else if (stat.isFile() && textExtensions.has(path.extname(file).toLowerCase())) {
      files.add(file);
    }
  }
  // Resolve and validate every path before modifying any file.
  for (const item of paths) {
    const target = path.resolve(absoluteRoot, item);
    // Check ancestors as well: a symlinked directory must not escape the root.
    let ancestor = target;
    while (ancestor !== absoluteRoot && ancestor !== path.dirname(ancestor)) {
      if (fs.existsSync(ancestor) && fs.lstatSync(ancestor).isSymbolicLink()) {
        throw new Error('Publication paths must not contain symbolic links');
      }
      ancestor = path.dirname(ancestor);
    }
    collect(target);
  }
  const findings = [];
  let detected = 0;
  for (const file of [...files].sort()) {
    const { text, encode, jsonText } = decodeText(fs.readFileSync(file));
    const matches = [...text.matchAll(secretPattern())];
    if (!matches.length) continue;
    detected += matches.length;
    findings.push({
      file: redactMapboxSecrets(path.relative(absoluteRoot, file).split(path.sep).join('/')),
      count: matches.length,
      lines: matches.slice(0, 50).map(match => text.slice(0, match.index).split('\n').length),
      fields: path.extname(file).toLowerCase() === '.json' ? affectedJsonFields(jsonText ?? text) : []
    });
    if (redact) {
      const safeText = redactMapboxSecrets(text);
      if (secretPattern().test(safeText)) throw new Error('Mapbox redaction verification failed');
      fs.writeFileSync(file, encode(safeText));
      if (secretPattern().test(decodeText(fs.readFileSync(file)).text)) {
        throw new Error('Mapbox publication verification failed');
      }
    }
  }
  return { ok: redact || detected === 0, mode: redact ? 'redact' : 'check', scannedFiles: files.size, detected, findings };
}

function main(argv) {
  const separator = argv.indexOf('--');
  const rootIndex = argv.indexOf('--root');
  if (separator < 0 || rootIndex < 0 || rootIndex + 1 >= separator || separator === argv.length - 1) {
    throw new Error('Usage: protect-publication.mjs [--redact] --root <repository> -- <publication paths...>');
  }
  const report = protectPublication({ root: argv[rootIndex + 1], paths: argv.slice(separator + 1), redact: argv.includes('--redact') });
  // Only locations and source hosts are reported. Never print matched values.
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { main(process.argv.slice(2)); }
  catch { console.error('Publication safety check failed; no push is permitted.'); process.exitCode = 1; }
}
