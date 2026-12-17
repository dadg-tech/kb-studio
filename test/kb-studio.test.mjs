import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createStudioServer } from '../src/server.mjs';
import { estimateTokens, InvalidUri, loadVault } from '../src/vault.mjs';

const project = 'kb://projects/orders';
const contract = 'kb://contracts/events';
const adr = 'kb://adr/outbox';
const gotcha = 'kb://gotchas/<invalid>';
const exampleVault = process.env.KB_STUDIO_EXAMPLE_VAULT ??
  fileURLToPath(new URL('../../local-kb/examples/vault/', import.meta.url));
const cli = fileURLToPath(new URL('../bin/kb-studio.mjs', import.meta.url));

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'kb-studio-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const folder of ['projects', 'contracts', 'adr', 'gotchas', 'repo', 'nongit']) {
    await mkdir(path.join(root, folder));
  }
  await writeFile(path.join(root, 'registry.yaml'), `version: 1
vault_name: Studio test
projects:
  - slug: orders
    name: Orders API
    root_path: ./repo
  - slug: worker
    name: Billing Worker
    root_path: ./does-not-exist
  - slug: local-files
    root_path: ./nongit
`);
  await writeFile(path.join(root, 'projects/orders.md'), ['---', 'id: projects/orders', 'tags: [api, orders]', '---',
    '# Orders API', '', '## Invariants', '- Keep orders durable.', '## Code Pointers', '- src/orders.js'].join('\r\n'));
  await writeFile(path.join(root, 'contracts/events.md'), `---
id: contracts/events
kind: contract
title: Order Events
projects: [orders, worker]
summary: >
  Publish order events
  after a transaction.
watched_paths:
  orders: [src/**]
---
## Wire format
See [outbox](kb://adr/outbox#decision) and [project](kb://projects/orders).
The same [section](kb://outbox#decision) also applies.
Broken link kb://adr/missing.
<svg onload="alert(1)">untrusted text</svg>
`);
  await writeFile(path.join(root, 'adr/outbox.md'), `---
projects:
  - orders
---
# Transactional Outbox

## Decision
Use one transaction.

\`\`\`
## Not a heading
\`\`\`

## Decision
A second decision.
`);
  await writeFile(path.join(root, 'gotchas/tag.md'), '---\nprojects: orders\n---\n# Image Tags\n\nPin the image tag.\n');
  return root;
}

async function requestServer(t, vaultDir) {
  const server = createStudioServer({ vaultDir });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port, address } = server.address();
  const base = 'http://' + address + ':' + port;
  return { port, get: (route, options) => fetch(base + route, options) };
}

function noteRoute(uri) {
  return '/api/note?' + new URLSearchParams({ uri });
}

test('reads the local-kb registry, frontmatter, metadata, and heading anchors', async (t) => {
  const vault = await loadVault(await fixture(t));
  const overview = await vault.overview();
  assert.equal(overview.name, 'Studio test');
  assert.deepEqual({ ...overview.counts }, { project: 3, contract: 1, adr: 1, gotcha: 1 });
  assert.equal(overview.projects.find(({ slug }) => slug === 'worker').repo.status, 'missing');
  assert.equal(overview.projects.find(({ slug }) => slug === 'local-files').repo.status, 'unknown');
  assert.equal((await vault.note('kb://projects/worker')).source, 'registry');
  const events = await vault.note(contract);
  assert.equal(events.summary, 'Publish order events after a transaction.');
  assert.deepEqual(events.watched_paths.orders, ['src/**']);
  assert.equal(events.freshness.status, 'unverified');
  const note = await vault.note('kb://outbox.md#Decision');
  assert.deepEqual(note.sections.map(({ anchor }) => anchor), ['decision', 'decision-2']);
  assert.equal(note.section, 'decision');
  assert.equal((await vault.note(project)).title, 'Orders API');
});

test('extracts project and reference edges, backlinks and unresolved links', async (t) => {
  const vault = await loadVault(await fixture(t));
  assert.deepEqual(vault.graph.edges.filter(({ source, target }) => source === contract && target === adr), [
    { source: contract, target: adr, kind: 'reference', section: 'decision' },
  ]);
  assert.ok(vault.graph.edges.some(({ source, target, kind }) => source === contract && target === project && kind === 'project'));
  assert.ok(vault.graph.edges.some(({ source, target }) => source === contract && target === 'kb://projects/worker'));
  const note = await vault.note(contract);
  assert.ok(note.outgoing.some(({ uri, resolved }) => uri === adr + '#decision' && resolved));
  assert.ok(note.outgoing.some(({ uri, resolved }) => uri === 'kb://adr/missing' && !resolved));
  assert.ok((await vault.note(adr)).incoming.some(({ uri }) => uri === contract));
});

test('ranks and filters search results and totals context estimates', async (t) => {
  const vault = await loadVault(await fixture(t));
  const all = vault.search({ q: 'order' });
  assert.equal(all.results[0].uri, project);
  const filtered = vault.search({ q: 'order', kind: 'contract', project: 'worker' });
  assert.equal(filtered.results.length, 1);
  assert.equal(filtered.results[0].uri, contract);
  assert.deepEqual(filtered.tokens, filtered.results[0].tokens);
  assert.ok(filtered.tokens.L0 <= filtered.tokens.L1);
  assert.ok(filtered.tokens.L1 < filtered.tokens.L2 && filtered.tokens.L2 < filtered.fullVaultTokens);
  assert.equal(vault.search({ q: 'unmatched' }).results.length, 0);
  assert.ok(estimateTokens('привет') > estimateTokens('hello!'));
});

test('rejects traversing and malformed URIs and ignores symlinks', async (t) => {
  const root = await fixture(t);
  await symlink(path.join(root, 'registry.yaml'), path.join(root, 'gotchas/leak.md'));
  await symlink(tmpdir(), path.join(root, 'gotchas/outside'));
  const vault = await loadVault(root);
  for (const uri of ['kb://../registry.yaml', 'kb://projects/%2e%2e/registry', 'kb://%252e%252e/registry', 'kb:///%2Fetc/passwd',
    'kb://projects%5c..%5cregistry', 'kb://%00', 'kb://%', 'file:///etc/passwd', gotcha]) {
    await assert.rejects(vault.note(uri), InvalidUri, uri);
  }
  assert.equal(await vault.note('kb://gotchas/leak'), null);
});

test('detects real git drift for watched paths and reports missing and unknown repos', async (t) => {
  const root = await fixture(t);
  const repo = path.join(root, 'repo');
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Studio Test');
  git('config', 'user.email', 'studio@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.hooksPath', path.join(root, 'absent-hooks'));
  await mkdir(path.join(repo, 'src'));
  await writeFile(path.join(repo, 'src/events.js'), 'original');
  git('add', '.');
  git('commit', '-m', 'initial');
  const verified = git('rev-parse', 'HEAD');
  await writeFile(path.join(root, 'contracts/events.md'), `---
projects: [orders]
verified_commits: {orders: ${verified}}
watched_paths: {orders: [src/**]}
---
# Events
`);
  await writeFile(path.join(root, 'adr/outbox.md'), `---
verified_commits: {worker: ${verified}, local-files: ${verified}}
---
# Outbox
`);
  await writeFile(path.join(repo, 'unrelated'), 'update');
  git('add', '.');
  git('commit', '-m', 'unrelated change');
  let vault = await loadVault(root);
  assert.equal((await vault.note(contract)).freshness.status, 'fresh');
  assert.deepEqual((await vault.note(adr)).freshness.details.map(({ status }) => status), ['missing', 'unknown']);

  await writeFile(path.join(repo, 'src/events.js'), 'changed');
  git('add', '.');
  git('commit', '-m', 'change watched file');
  vault = await loadVault(root);
  const overview = await vault.overview();
  assert.equal(overview.drifted[0].uri, contract);
  assert.equal(overview.projects[0].repo.head, git('rev-parse', 'HEAD'));
  const { status, details } = (await vault.note(contract)).freshness;
  assert.equal(status, 'drifted');
  assert.equal(details[0].commitsBehind, 2);
  assert.deepEqual(details[0].touched, ['src/events.js']);
});

test('serves read-only HTTP endpoints and static assets with local security headers', async (t) => {
  const { get, port } = await requestServer(t, await fixture(t));
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'/);
  assert.match(await page.text(), /Knowledge graph/);
  assert.match((await get('/app.js')).headers.get('content-type'), /javascript/);
  assert.equal((await get('/style.css')).status, 200);
  assert.equal((await (await get('/api/overview')).json()).total, 6);
  assert.ok((await (await get('/api/graph')).json()).edges.length > 0);
  assert.equal((await (await get('/api/search?q=events&kind=contract&project=orders')).json()).results[0].uri, contract);
  const note = await get(noteRoute(contract));
  assert.equal(note.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(note.headers.get('access-control-allow-origin'), null);
  assert.match((await note.json()).body, /<svg onload/);
  assert.equal((await get(noteRoute('kb://projects/../../registry'))).status, 400);
  assert.equal((await get(noteRoute('kb://adr/absent'))).status, 404);
  assert.equal((await get('/registry.yaml')).status, 404);
  assert.equal((await get('/api/search', { method: 'POST' })).status, 405);
  assert.equal((await get('/api/overview', { headers: { Origin: 'https://other.invalid' } })).status, 403);
  const hostRejected = await new Promise((resolve, reject) => {
    http.get({ hostname: '127.0.0.1', port, path: '/api/overview', headers: { Host: 'other.invalid:' + port } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
  });
  assert.equal(hostRejected, 403);
});

test('CLI defaults to loopback, honors environment and reports help and version', { timeout: 10_000 }, async (t) => {
  const root = await fixture(t);
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  assert.match(run('--help'), /--vault/);
  assert.match(run('--version'), /^\d+\.\d+\.\d+\s*$/);
  const child = spawn(process.execPath, [cli, '--port', '0'], {
    env: { ...process.env, KB_VAULT_DIR: root }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'exit');
    }
  });
  const endpoint = await new Promise((resolve, reject) => {
    child.stdout.once('data', (data) => resolve(data.toString().trim().split(' ').at(-1)));
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error('CLI exited with code ' + code)));
  });
  assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+$/);
  const response = await fetch(endpoint + '/api/overview');
  assert.equal((await response.json()).name, 'Studio test');
});

test('live HTTP smoke test against the real local-kb example vault', { skip: !existsSync(exampleVault) }, async (t) => {
  const { get } = await requestServer(t, exampleVault);
  const overview = await (await get('/api/overview')).json();
  assert.equal(overview.name, 'example-vault');
  assert.deepEqual(overview.counts, { project: 2, contract: 1, adr: 1, gotcha: 1 });
  const graph = await (await get('/api/graph')).json();
  assert.equal(graph.nodes.length, 5);
  assert.ok(graph.edges.length >= 4);
  const search = await (await get('/api/search?q=signature&kind=contract&project=orders-api')).json();
  assert.equal(search.results[0].uri, 'kb://contracts/order-events');
  const note = await (await get(noteRoute('kb://projects/orders-api#code-pointers'))).json();
  assert.equal(note.title, 'Orders API');
  assert.equal(note.section, 'code-pointers');
  assert.ok(note.incoming.length >= 3);
});
