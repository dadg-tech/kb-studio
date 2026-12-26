import {createHash} from 'node:crypto';
import { readReports } from './reports.mjs';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { NOTE_DIRS, parseNote, slugifyHeading, unicodeSlug } from './parser.mjs';
import { parseYaml } from './yaml.mjs';
import { inspectDrift } from './drift.mjs';

const identifier = /^[\p{L}\p{N}_-][\p{L}\p{N}._-]*(?:\/[\p{L}\p{N}_-][\p{L}\p{N}._-]*)*$/u;
const uriPattern = /kb:\/\/[\p{L}\p{N}._%/#~\\-]+/giu;
const relativeId = (file) => file.replace(/\.md$/i, '');
const uriFor = (id) => 'kb://' + id;

export class InvalidUri extends Error {}

export function parseUri(uri) {
  if (typeof uri !== 'string' || !/^kb:\/\//i.test(uri)) throw new InvalidUri('Expected a kb:// note URI.');
  const [, rawId, rawSection = ''] = /^(?:kb:\/\/)([^#]*)(?:#(.*))?$/iu.exec(uri) ?? [];
  let id, section;
  try {
    id = decodeURIComponent(rawId ?? '').replace(/^\.\//, '');
    section = decodeURIComponent(rawSection);
  } catch {
    throw new InvalidUri('Invalid note URI encoding.');
  }
  if (!identifier.test(id) || /[\p{Cc}#]/u.test(section)) throw new InvalidUri('Invalid note URI.');
  return { id: relativeId(id), section };
}

export function findUris(text) {
  return (text.match(uriPattern) ?? []).map((uri) => uri.replace(/\.+$/, ''));
}

export function estimateTokens(text) {
  let total = 0;
  for (const char of text) {
    const code = char.codePointAt(0);
    total += code < 128 ? 1 / 3.5 : code >= 0x400 && code <= 0x4ff ? 1 / 2.2 : 1 / 2;
  }
  return Math.ceil(total);
}

function noteBudget(note, raw) {
  const catalog = [note.title, note.uri, note.projects.join(' '), note.summary].filter(Boolean).join('\n');
  const capsule = [...note.capsule.invariants, ...note.capsule.code_pointers, ...note.capsule.decisions, note.cue, note.evidence];
  return {
    L0: estimateTokens(catalog),
    L1: estimateTokens([catalog, ...capsule.filter(Boolean)].join('\n')),
    L2: estimateTokens(raw),
  };
}

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function readLocal(root, file, limit = Infinity) {
  const actual = await realpath(file);
  if (!inside(root, actual) || !(await lstat(file)).isFile()) return null;
  const handle = await open(actual, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const fdStat = await handle.stat();
    const afterPath = await realpath(file).catch(() => null);
    if (!fdStat.isFile() || !afterPath || !inside(root, afterPath)) return null;
    const afterStat = await lstat(afterPath).catch(() => null);
    if (!afterStat || afterStat.dev !== fdStat.dev || afterStat.ino !== fdStat.ino) return null;
    if (fdStat.size > limit) return null;
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

async function* markdown(root, directory) {
  if (!(await lstat(directory).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  }))?.isDirectory() || !inside(root, await realpath(directory))) return;

  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* markdown(root, file);
    if (entry.isFile() && /\.md$/i.test(entry.name)) yield file;
  }
}

function makeNote(raw, relPath) {
  const note = parseNote(raw, { relPath });
  if (!identifier.test(note.id) || relativeId(note.id) !== note.id) note.id = relativeId(relPath);
  if (!identifier.test(note.id)) return null;
  if (note.kind === 'project' && !note.projects.length) note.projects.push(path.posix.basename(note.id));
  note.uri = uriFor(note.id);
  note.hash = createHash('sha256').update(raw).digest('hex');
  note.tokens = noteBudget(note, raw);
  return note;
}

function registerProjectNotes(projects, notes) {
  const projectUris = new Map();
  for (const note of notes.values()) {
    if (note.kind === 'project') projectUris.set(path.posix.basename(relativeId(note.rel_path)), note.uri);
  }
  for (const project of projects) {
    const id = 'projects/' + project.slug;
    if (projectUris.has(project.slug)) continue;
    const note = notes.get(uriFor(id)) ?? makeNote('', id + '.md');
    if (!notes.has(note.uri)) {
      note.frontmatter = { slug: project.slug, name: project.name, summary: project.summary };
      note.title = String(project.name ?? project.slug);
      note.summary = String(project.summary ?? '');
      note.tokens = noteBudget(note, '');
      note.source = 'registry';
      notes.set(note.uri, note);
    }
    projectUris.set(project.slug, note.uri);
  }
  return projectUris;
}

function createGraph(notes, projectUris, resolve) {
  const edges = [];
  const incoming = new Map();
  const seen = new Set();
  for (const note of notes.values()) {
    note.outgoing = [];
    const refs = new Set([
      ...findUris(note.body),
      ...findUris(JSON.stringify(note.frontmatter)),
      ...note.links.map((link) => /^kb:\/\//i.test(link) ? link : uriFor(link)),
      ...note.supersedes.map((link) => /^kb:\/\//i.test(link) ? link : uriFor(link)),
    ]);
    const add = (target, kind, section = '') => {
      const key = JSON.stringify([note.uri, target.uri, kind, section]);
      if (seen.has(key)) return;
      seen.add(key);
      edges.push({ source: note.uri, target: target.uri, kind, section });
      if (!incoming.has(target.uri)) incoming.set(target.uri, []);
      incoming.get(target.uri).push({ uri: note.uri, title: note.title, kind, section });
    };
    const outgoingSeen = new Set();
    for (const ref of refs) {
      try {
        const { note: target, section } = resolve(ref);
        const uri = target ? target.uri + (section ? '#' + section : '') : ref;
        if (outgoingSeen.has(uri)) continue;
        outgoingSeen.add(uri);
        note.outgoing.push({ uri, title: target?.title ?? ref, resolved: Boolean(target) });
        if (target) add(target, 'reference', section);
      } catch (error) {
        if (!(error instanceof InvalidUri)) throw error;
      }
    }
    for (const slug of note.projects) {
      const target = notes.get(projectUris.get(slug));
      if (target && target !== note) add(target, 'project');
    }
  }
  const nodes = [...notes.values()].map(({ uri, title, kind, projects }) => ({ uri, title, kind, projects }));
  return { nodes, edges, incoming };
}

export async function loadVault(directory, {reportsDir = process.env.KB_REPORTS_DIR, pathRules} = {}) {
  const root = await realpath(directory);
  if (!(await stat(root)).isDirectory()) throw new Error('Vault must be a directory.');
  const registryFile = path.join(root, 'registry.yaml');
  const rawRegistry = await readLocal(root, registryFile).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  }) ?? '';
  const registry = parseYaml(rawRegistry);
  const projects = [...new Map((Array.isArray(registry.projects) ? registry.projects : [])
    .filter((project) => typeof project?.slug === 'string' && !project.slug.includes('/') && identifier.test(project.slug) && relativeId(project.slug) === project.slug)
    .map((project) => [project.slug, {
      ...project, root_path: typeof project.root_path === 'string' ? project.root_path : null,
    }])).values()];

  const notes = new Map();
  const byPath = new Map();
  let fullVaultTokens = estimateTokens(rawRegistry);
  for (const folder of NOTE_DIRS) {
    for await (const file of markdown(root, path.join(root, folder))) {
      const raw = await readLocal(root, file);
      if (raw === null) continue;
      fullVaultTokens += estimateTokens(raw);
      const relPath = path.relative(root, file).split(path.sep).join('/');
      const note = makeNote(raw, relPath);
      if (!note || notes.has(note.uri)) continue;
      notes.set(note.uri, note);
      byPath.set(relativeId(relPath), note);
    }
  }
  const projectUris = registerProjectNotes(projects, notes);
  const basenames = new Map();
  for (const note of notes.values()) {
    for (const basename of new Set([path.posix.basename(note.id), path.posix.basename(relativeId(note.rel_path))])) {
      basenames.set(basename, basenames.has(basename) ? null : note);
    }
  }

  function resolve(uri) {
    const { id, section } = parseUri(uri);
    const note = notes.get(uriFor(id)) ?? byPath.get(id) ?? basenames.get(id);
    const anchor = slugifyHeading(section);
    const match = note?.sections.find(({ anchor: candidate, heading }) =>
      candidate === section || candidate === anchor || unicodeSlug(heading) === section.toLowerCase());
    return { note, section: section ? match?.anchor ?? section : '' };
  }

  const { nodes, edges, incoming } = createGraph(notes, projectUris, resolve);
  let drift;
  const getDrift = () => drift ??= inspectDrift(projects, notes.values(), root, pathRules);
  let reports;
  const getReports = repos => reports ??= readReports(reportsDir, repos, readLocal);

  return {
    graph: { nodes, edges },
    async overview() {
      const { repos, freshness } = await getDrift();
      const report = await getReports(repos);
      const counts = Object.create(null);
      for (const node of nodes) counts[node.kind] = (counts[node.kind] ?? 0) + 1;
      const summaries = nodes.map(node => {
        const note=notes.get(node.uri);
        const meta=note.frontmatter;
        const time=Date.parse(note.verified_at);
        return {...node, freshness:freshness.get(node.uri),owner:String(meta.owner??''),
          severity:String(meta.severity??'unknown'),reads:Number(meta.reads)||0,
          age:Number.isFinite(time)?Math.floor((Date.now()-time)/86400000):null};
      });
      return {
        reports: { findings: report.findings.length, rejected: report.rejected },
        name: registry.vault_name || path.basename(root), counts, total: notes.size, fullVaultTokens,
        projects: projects.map((project) => {
          const related = summaries.filter((note) => note.projects.includes(project.slug));
          return {
            slug: project.slug, name: project.name, summary: project.summary, uri: projectUris.get(project.slug),
            repo: { status: repos.get(project.slug).status, head: repos.get(project.slug).head },
            notes: related.length, drifted: related.filter((note) => note.freshness.status === 'drifted').length,
          };
        }),
        drifted: summaries.filter(note => note.freshness.status === 'drifted')
          .sort((a,b)=>b.reads-a.reads || a.uri.localeCompare(b.uri)),
        freshness: summaries.reduce((counts, note) => {
          const status = note.freshness.status;
          counts[status] = (counts[status] ?? 0) + 1;
          return counts;
        }, {}),
      };
    },
    search({ q = '', kind = '', project = '' } = {}) {
      const terms = [...new Set(q.toLowerCase().trim().split(/\s+/).filter(Boolean))];
      const results = [];
      for (const note of notes.values()) {
        if ((kind && note.kind !== kind) || (project && !note.projects.includes(project))) continue;
        const fields = [
          [note.title.toLowerCase(), 12], [note.id.toLowerCase(), 9],
          [note.tags.join(' ').toLowerCase(), 7], [note.summary.toLowerCase(), 5],
          [note.sections.map(({ heading }) => heading).join(' ').toLowerCase(), 3], [note.body.toLowerCase(), 1],
        ];
        const scores = terms.map((term) => fields.reduce((score, [text, weight]) => score + (text.includes(term) ? weight : 0), 0));
        if (scores.includes(0)) continue;
        const { uri, title, summary, tokens } = note;
        results.push({ uri, title, summary, kind: note.kind, projects: note.projects, tokens, score: scores.reduce((a, b) => a + b, 0) });
      }
      results.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title) || a.uri.localeCompare(b.uri));
      const tokens = { L0: 0, L1: 0, L2: 0 };
      for (const result of results) for (const level of Object.keys(tokens)) tokens[level] += result.tokens[level];
      return { results, tokens, fullVaultTokens };
    },
    async note(uri) {
      const { note, section } = resolve(uri);
      if (!note) return null;
      const { freshness, repos } = await getDrift();
      const report = await getReports(repos);
      const findings = report.findings.filter(f => f.claim === note.frontmatter.claim_id && note.projects.includes(f.project));
      const {root_path, ...frontmatter} = note.frontmatter;
      let answer=null;
      if(process.env.KB_ANSWERS_DIR) {
        try {
          const dir=await realpath(process.env.KB_ANSWERS_DIR);
          const data=JSON.parse(await readLocal(dir,path.join(dir,note.hash+'.json'),1048576));
          if(data.schema==='answer/v1' && data.uri===note.uri && data.hash===note.hash &&
             note.projects.includes(data.project) && data.head && repos.get(data.project)?.head===data.head &&
             typeof data.text==='string' && Number.isSafeInteger(data.limit) && data.limit>0) {
            answer={text:data.text,limit:data.limit,diff:String(data.diff??'').slice(0,4096)};
          }
        } catch { answer=null; }
      }
      return { ...note, frontmatter, findings, answer, decisions:await decisions(note,repos), section, incoming: incoming.get(note.uri) ?? [], freshness: freshness.get(note.uri) };
    },
  };
}

async function decisions(note,repos) {
  const config=process.env.KB_DECISION_SOURCES;
  if(!config) return [];
  const rows=[];
  try {
    const sources=JSON.parse(await readLocal(await realpath(path.dirname(config)),config,65536));
    for(const source of sources) {
      if(source.enabled!==true || !/^[\w.-]{1,60}$/.test(source.id) || !note.projects.includes(source.project) ||
          !repos.get(source.project)?.head || !path.isAbsolute(source.directory)) continue;
      try {
        const root=await realpath(source.directory);
        for(const name of (await readdir(root)).filter(n=>n.endsWith('.decision.json')).sort()) {
          try {
            const d=JSON.parse(await readLocal(root,path.join(root,name),65536));
            if(d.uri!==note.uri || d.project!==source.project || !['confirm','edit','replace','defer'].includes(d.action) ||
              typeof d.reason!=='string' || !/^[a-f0-9]{40,64}$/.test(d.head) ||
              ![d.hash,d.after].every(x=>/^[a-f0-9]{64}$/.test(x))) continue;
            rows.push({source:source.id,author:String(d.author||'unknown'),at:String(d.at||''),action:d.action,
              reason:d.reason.slice(0,500),head:d.head,hash:d.hash,after:d.after});
          } catch {}
        }
      } catch {}
    }
  } catch {return [];}
  return rows.sort((a,b)=>a.at.localeCompare(b.at)||a.hash.localeCompare(b.hash));
}
