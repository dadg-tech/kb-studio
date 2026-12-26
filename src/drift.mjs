import { matchGlob, validateRule } from './path-v1.mjs';
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
Object.assign(gitEnv, { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' });

async function git(repo, ...args) {
  const { stdout } = await exec('git', ['-C', repo, ...args], {
    env: gitEnv, timeout: 2500, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
  });
  return stdout;
}

async function projectHead(rootPath, vaultRoot) {
  if (!rootPath) return { path: null, status: 'unknown' };
  const root = path.resolve(vaultRoot, rootPath.replace(/^~(?=\/|$)/, homedir()));
  try {
    if (!(await stat(root)).isDirectory()) return { path: root, status: 'missing' };
  } catch (error) {
    return { path: root, status: error.code === 'ENOENT' ? 'missing' : 'unknown' };
  }
  try {
    // Recognize worktrees and bare repositories without inheriting a parent's HEAD.
    const marker = await stat(path.join(root, '.git')).catch(() => null);
    if (!marker && (await git(root, 'rev-parse', '--is-bare-repository')).trim() !== 'true') {
      return { path: root, status: 'unknown' };
    }
    const head = (await git(root, 'rev-parse', '--verify', 'HEAD^{commit}')).trim();
    return { path: root, status: 'available', head };
  } catch {
    return { path: root, status: 'unknown' };
  }
}

export function matches(file, pattern) {
  const normalized = pattern.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '/**');
  if (normalized.endsWith('/**') && file === normalized.slice(0, -3)) return true;
  const parts = normalized.match(/\*\*\/|\*\*|\*|\?|./gu) ?? [];
  const source = parts.map((part) => {
    if (part === '**/') return '(?:.*/)?';
    if (part === '**') return '.*';
    if (part === '*') return '[^/]*';
    if (part === '?') return '[^/]';
    return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }).join('');
  const test = new RegExp('^' + source + '$', 'u');
  return test.test(file) || (!normalized.includes('/') && test.test(path.posix.basename(file)));
}

async function revisionDiff(repo, verified) {
  try {
    const commit = (await git(repo.path, 'rev-parse', '--verify', '--end-of-options', verified + '^{commit}')).trim();
    if (!commit.startsWith(verified.toLowerCase())) return null;
    const range = commit + '..' + repo.head;
    const [count, names] = await Promise.all([
      git(repo.path, 'rev-list', '--count', range, '--'),
      git(repo.path, 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=none', '--name-only', '-z', range, '--'),
    ]);
    return { commitsBehind: Number(count.trim()), files: names.split('\0').filter(Boolean) };
  } catch {
    return null;
  }
}

export async function inspectDrift(projects, notes, root, rules = process.env.KB_PATH_RULES ?? 'legacy') {
  const repos = new Map();
  for (const project of projects) repos.set(project.slug, await projectHead(project.root_path, root));
  const revisions = new Map();
  const freshness = new Map();

  for (const note of notes) {
    const details = [];
    for (const [project, verified] of Object.entries(note.verified_commits)) {
      const repo = repos.get(project);
      const detail = { project, verified, head: repo?.head ?? null, status: repo?.status ?? 'unknown' };
      details.push(detail);
      detail.reason = detail.status;
      if (repo?.status !== 'available') continue;
      detail.reason = 'unknown_revision';
      detail.status = 'unknown';
      // Only commit hashes are accepted from YAML.
      if (!/^[a-f\d]{4,64}$/i.test(verified)) continue;
      const key = JSON.stringify([repo.path, repo.head, verified]);
      if (!revisions.has(key)) revisions.set(key, await revisionDiff(repo, verified));
      const diff = revisions.get(key);
      if (!diff) continue;

      const patterns = note.watched_paths[project] ?? [];
      const error = rules === 'v1' ? patterns.map(validateRule).find(Boolean)
        : rules === 'legacy' ? null : 'unsupported_version';
      if (error) {
        detail.reason = error;
        continue;
      }
      const match = rules === 'v1' ? matchGlob : matches;
      detail.touched = patterns.length ? diff.files.filter(file => patterns.some(pattern => match(file, pattern))) : diff.files;
      detail.commitsBehind = diff.commitsBehind;
      detail.status = (patterns.length ? detail.touched.length : diff.commitsBehind || detail.touched.length) ? 'drifted' : 'fresh';
      detail.reason = detail.status === 'drifted' ? 'changed' : diff.commitsBehind ? 'unrelated' : 'same_revision';
    }
    const status = ['drifted', 'missing', 'unknown', 'fresh'].find((value) => details.some((item) => item.status === value));
    freshness.set(note.uri, { status: status ?? 'unverified', details });
  }

  return { repos, freshness };
}
