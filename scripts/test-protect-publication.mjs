import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { protectPublication, redactMapboxSecrets } from './protect-publication.mjs';

const scripts = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(scripts, 'protect-publication.mjs');
// Deliberately fake and unsigned. Never embed a real credential in a fixture.
const privateToken = ['sk', Buffer.from('{"u":"regression-fixture","fake":true}').toString('base64url'), 'x'.repeat(43)].join('.');
const publicToken = privateToken.replace(/^sk/, 'pk');
const execute = promisify(execFile);

function fixture(t) {
  const parent = path.resolve(process.env.VEILLE_IMMO_TEST_TEMP_ROOT || '.cache/mapbox-fix-tests');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'guard-'));
  t.after(() => {
    const relative = path.relative(parent, fs.realpathSync(root));
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test('redacts private Mapbox tokens, including escaped dots, and preserves public tokens', () => {
  for (const dot of ['.', '%2E', String.raw`\u002e`, '&#46;', '&#x2e;']) {
    const encoded = privateToken.replaceAll('.', dot);
    assert.equal(redactMapboxSecrets(`token=${encoded}&keep=yes`), 'token=MAPBOX_SECRET_REMOVED&keep=yes');
  }
  assert.equal(redactMapboxSecrets(publicToken), publicToken);
  assert.equal(redactMapboxSecrets('Maison à vendre - 250000 EUR, sk.example.word'), 'Maison à vendre - 250000 EUR, sk.example.word');
});

test('guards every publication text format, preserves bytes, and records safe field provenance', t => {
  const root = fixture(t);
  const listing = { source: 'Agence locale', url: 'https://agency.example/house?private=ignored', price: 250000, photoUrl: `https://api.mapbox.com/static?access_token=${privateToken}`, photoUrls: [`https://images.example/${publicToken}.jpg`] };
  const payload = { count: 1, listings: [listing], sourceDiagnostics: [{ source: 'Test source', url: 'https://source.example/search?tracking=discarded', message: `Erreur ${privateToken}` }] };
  fs.writeFileSync(path.join(root, 'results.json'), JSON.stringify(payload, null, 2));
  fs.mkdirSync(path.join(root, 'reports'));
  fs.writeFileSync(path.join(root, 'reports', 'latest.html'), `<p>Wavre été</p><!-- ${privateToken} -->\r\n`);
  fs.writeFileSync(path.join(root, 'reports', 'data.csv'), Buffer.from(`price,photo\r\n250000,${privateToken}\r\n`, 'latin1'));
  fs.writeFileSync(path.join(root, 'reports', 'utf16le.txt'), Buffer.from(`\uFEFFété ${privateToken}`, 'utf16le'));
  fs.writeFileSync(path.join(root, 'reports', 'utf16be.txt'), Buffer.from(`\uFEFFété ${privateToken}`, 'utf16le').swap16());
  const cleanBytes = Buffer.from('\uFEFFà préserver\r\n', 'utf8');
  fs.writeFileSync(path.join(root, 'reports', 'clean.html'), cleanBytes);
  const imageBytes = Buffer.from([137, 80, 78, 71, 0, 255]);
  fs.writeFileSync(path.join(root, 'reports', 'image.png'), imageBytes);
  const before = fs.readFileSync(path.join(root, 'results.json'));
  const checked = protectPublication({ root, paths: ['results.json', 'reports'] });
  assert.equal(checked.ok, false);
  assert.equal(checked.detected, 6);
  assert.deepEqual(fs.readFileSync(path.join(root, 'results.json')), before);
  const report = protectPublication({ root, paths: ['results.json', 'reports'], redact: true });
  assert.equal(report.ok, true);
  assert.equal(report.detected, 6);
  assert.ok(!JSON.stringify(report).includes(privateToken));
  const jsonFindings = report.findings.find(item => item.file === 'results.json');
  assert.ok(jsonFindings.fields.some(item => item.jsonPath === '$["listings"][0]["photoUrl"]' && item.source === 'Agence locale' && item.sourceHost === 'agency.example'));
  assert.ok(jsonFindings.fields.some(item => item.jsonPath.includes('sourceDiagnostics') && item.sourceHost === 'source.example'));
  assert.ok(!JSON.stringify(report).includes('tracking=discarded'));
  const safe = JSON.parse(fs.readFileSync(path.join(root, 'results.json'), 'utf8'));
  assert.equal(safe.count, 1);
  assert.equal(safe.listings[0].price, listing.price);
  assert.deepEqual(safe.listings[0].photoUrls, listing.photoUrls);
  assert.deepEqual(fs.readFileSync(path.join(root, 'reports', 'clean.html')), cleanBytes);
  assert.deepEqual(fs.readFileSync(path.join(root, 'reports', 'image.png')), imageBytes);
  assert.equal(fs.readFileSync(path.join(root, 'reports', 'latest.html'), 'utf8'), '<p>Wavre été</p><!-- MAPBOX_SECRET_REMOVED -->\r\n');
  assert.equal(fs.readFileSync(path.join(root, 'reports', 'utf16le.txt'), 'utf16le'), '\uFEFFété MAPBOX_SECRET_REMOVED');
  assert.equal(fs.readFileSync(path.join(root, 'reports', 'utf16be.txt')).swap16().toString('utf16le'), '\uFEFFété MAPBOX_SECRET_REMOVED');
  assert.equal(protectPublication({ root, paths: ['results.json', 'reports'] }).detected, 0);
  const safeBytes = fs.readFileSync(path.join(root, 'results.json'));
  assert.equal(protectPublication({ root, paths: ['results.json', 'reports'], redact: true }).detected, 0);
  assert.deepEqual(fs.readFileSync(path.join(root, 'results.json')), safeBytes);
});

test('actual CLI fails in check mode, redacts without leaking, then passes', t => {
  const root = fixture(t);
  const file = path.join(root, 'results.json');
  fs.writeFileSync(file, JSON.stringify({ message: privateToken }));
  for (const [redact, expectedStatus] of [[false, 1], [true, 0], [false, 0]]) {
    const result = spawnSync(process.execPath, [cli, ...(redact ? ['--redact'] : []), '--root', root, '--', 'results.json'], { encoding: 'utf8' });
    assert.equal(result.status, expectedStatus, result.stderr);
    assert.ok(!`${result.stdout}${result.stderr}`.includes(privateToken));
    assert.equal(JSON.parse(result.stdout).ok, expectedStatus === 0);
  }
});

test('invalid publication paths fail before redaction or publication', t => {
  const root = fixture(t);
  const bytes = Buffer.from(privateToken);
  fs.writeFileSync(path.join(root, 'results.json'), bytes);
  assert.throws(() => protectPublication({ root, paths: ['results.json', '../outside.json'], redact: true }), /outside/);
  assert.deepEqual(fs.readFileSync(path.join(root, 'results.json')), bytes);
  assert.throws(() => protectPublication({ root, paths: ['results.json', 'missing.json'], redact: true }), /ENOENT/);
  assert.deepEqual(fs.readFileSync(path.join(root, 'results.json')), bytes);
});

test('real source extractor propagates an external image token; publication guard removes it', async t => {
  const root = fixture(t);
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (req.url === '/') return res.end('<a href="/maison-a-vendre-wavre-123456">Maison à vendre</a>');
    res.end(`<h1>Maison à vendre Wavre - 250000 EUR</h1><meta property="og:image" content="https://api.mapbox.com/static?access_token=${privateToken}"><script type="application/ld+json">${JSON.stringify({ '@type': 'House', offers: { price: 250000 }, address: { addressLocality: 'Wavre', postalCode: '1300' }, numberOfRooms: 3, floorSize: { value: 120 } })}</script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const site = `http://127.0.0.1:${server.address().port}`;
  const config = { maxPrice: 350000, propertyType: 'maison', locations: [{ name: 'Wavre', postalCode: '1300', latitude: 50.7, longitude: 4.6 }] };
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(root, 'base.json'), JSON.stringify({ count: 0, listings: [], sourceDiagnostics: [{ source: 'Inherited source', url: 'https://source.example/detail', message: privateToken }] }));
  fs.writeFileSync(path.join(root, 'agencies.csv'), `Name,Website\nFixture,${site}/\n`);
  const result = await execute(process.execPath, [path.join(scripts, 'advanced-source-extract.mjs'), '--config', path.join(root, 'config.json'), '--baseResults', path.join(root, 'base.json'), '--outJson', path.join(root, 'results.json'), '--sources', 'agency-sites', '--agencyCsv', path.join(root, 'agencies.csv'), '--agencyMaxCandidatesPerSite', '1', '--agencyMaxSites', '1', '--delayMs', '1'], { timeout: 15000 });
  assert.ok(!result.stdout.includes(privateToken));
  const generated = JSON.parse(fs.readFileSync(path.join(root, 'results.json'), 'utf8'));
  assert.equal(generated.listings.length, 1);
  assert.ok(generated.listings[0].photoUrl.includes(privateToken), 'reproduction: source token must reach generated image fields');
  assert.equal(generated.sourceDiagnostics[0].message, privateToken);
  const report = protectPublication({ root, paths: ['results.json'], redact: true });
  assert.equal(report.detected, 3); // photoUrl, photoUrls[0], inherited diagnostic
  assert.ok(report.findings[0].fields.some(item => item.sourceHost === '127.0.0.1'));
  const safe = JSON.parse(fs.readFileSync(path.join(root, 'results.json'), 'utf8'));
  assert.equal(safe.listings[0].price, 250000);
  assert.equal(safe.listings[0].locality, 'Wavre');
  assert.ok(!JSON.stringify(safe).includes(privateToken));
});
