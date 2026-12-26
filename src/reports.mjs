import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const identifier = /^[a-zA-Z0-9_.:-]{1,160}$/;
const maxSize = 1024 * 1024;

function parseReport(raw, repos) {
  const report = JSON.parse(raw);
  const repo = repos.get(report?.project);
  if (typeof report?.base !== 'string' || typeof report.head !== 'string' ||
      typeof report.run_id !== 'string' || ![0, 1].includes(report.exitCode) ||
      report?.schema !== 'finding/v1' || !repo || report.status !== 'compared' ||
      !sha.test(report.head) || !sha.test(report.base) || !/^[a-f0-9]{64}$/.test(report.run_id) ||
      !Array.isArray(report.findings)) throw new Error('Invalid report');
  return report.findings.map(f => {
    const claim = f.claim_id ?? f.finding_id;
    if (typeof f.finding_id !== 'string' || !/^[a-f0-9]{64}$/.test(f.finding_id) ||
        typeof f.source?.path !== 'string' || !Number.isSafeInteger(f.source.line) || f.source.line < 1 ||
        typeof f.evidence?.path !== 'string' || typeof f.evidence.reason !== 'string' ||
        f.project !== report.project || typeof claim !== 'string' || !identifier.test(claim) ||
        !['valid','invalid','candidate','unknown'].includes(f.status) ||
        !['npm-script','instruction-path'].includes(f.rule) ||
        !['new','unchanged','removed','resolved'].includes(f.change)) throw new Error('Invalid finding');
    return { project:report.project, head:report.head, line:f.source.line, claim, status:f.status, rule:f.rule, change:f.change,
      revision:!repo.head ? 'unknown' : repo.head === report.head ? 'current' : 'stale' };
  });
}

export async function readReports(directory, repos, readLocal) {
  const result = { findings:[], rejected:0 };
  const seen = new Set();
  if (!directory) return result;
  try {
    if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid directory');
    const root = await realpath(directory);
    const files = (await readdir(root)).filter(file => file.endsWith('.json')).sort();
    for (const file of files) {
      try {
        const raw = await readLocal(root,path.join(root,file),maxSize);
        if (!raw) throw new Error('Missing file');
        const digest = createHash('sha256').update(raw).digest('hex');
        if (seen.has(digest)) continue;
        result.findings.push(...parseReport(raw,repos));
        seen.add(digest);
      } catch { result.rejected++; }
    }
  } catch { result.rejected++; }
  return result;
}
