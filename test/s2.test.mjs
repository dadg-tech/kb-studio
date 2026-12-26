import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { loadVault } from '../src/vault.mjs';
import { matches } from '../src/drift.mjs';
import { matchGlob, validateRule } from '../src/path-v1.mjs';

test('Studio migration fixtures and release checksum', () => {
  const fixture = JSON.parse(fs.readFileSync(new URL('../src/path-v1.json',import.meta.url)));
  const code = fs.readFileSync(new URL('../src/path-v1.mjs',import.meta.url));
  assert.equal(createHash('sha256').update(code).digest('hex'),fixture.sha256);
  for (const c of fixture.cases) {
    assert.equal(matches(c.file,c.pattern),c.legacy.studio,c.pattern);
    assert.equal(validateRule(c.pattern) ?? matchGlob(c.file,c.pattern),c.v1);
  }
});

test('renames, unknown revisions, isolated reports and stale claims',async t => {
  const root = fs.mkdtempSync(tmpdir()+'/studio-');
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const repo = root+'/repo';
  const reportsDir = root+'/reports';
  for (const dir of [repo,reportsDir,root+'/adr']) fs.mkdirSync(dir);
  const git = (...args) => execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.org',
    '-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null',...args],{cwd:repo,encoding:'utf8'}).trim();
  git('init','-q');
  fs.writeFileSync(repo+'/old.ts','one');
  git('add','.');
  git('commit','-qm','base');
  const base = git('rev-parse','HEAD');
  git('mv','old.ts','new.txt');
  git('commit','-qm','rename');
  const head = git('rev-parse','HEAD');
  fs.writeFileSync(root+'/registry.yaml','projects:\n  - slug: app\n    root_path: '+repo+'\n');
  fs.writeFileSync(root+'/adr/a.md','---\nprojects: [app]\nclaim_id: abc\nverified_commits: {app: '+base+'}\nwatched_paths:\n  app:\n    - "*.{js,ts}"\n---\n# Claim');
  fs.writeFileSync(root+'/adr/b.md','# No pins');
  fs.writeFileSync(root+'/adr/c.md','---\nverified_commits: {app: abcd}\n---\n# Unknown');
  const report = {schema:'finding/v1',status:'compared',run_id:'a'.repeat(64),head,base,project:'app',exitCode:0,
    findings:[{project:'app',finding_id:'b'.repeat(64),claim_id:'abc',status:'invalid',rule:'npm-script',change:'new',
      source:{path:root,line:1},evidence:{path:repo,reason:'script_missing'}}]};
  const put = (file,value) => fs.writeFileSync(reportsDir+'/'+file+'.json',JSON.stringify(value));
  put('now',report);
  put('replay',report);
  put('old',{...report,head:base});
  put('wrong',{...report,schema:'v2'});
  put('badsha',{...report,head:'abcd'});
  put('foreign',{...report,project:'other'});
  fs.writeFileSync(reportsDir+'/bad.json','{');
  fs.writeFileSync(reportsDir+'/large.json',' '.repeat(1048577));
  fs.symlinkSync(root+'/registry.yaml', reportsDir+'/escape.json');
  const vault = await loadVault(root,{reportsDir,pathRules:'v1'});
  const overview = await vault.overview();
  assert.deepEqual(overview.reports,{findings:2,rejected:6});
  const a = await vault.note('kb://adr/a');
  assert.deepEqual(a.freshness.details[0].touched,['old.ts']);
  assert.equal(a.freshness.details[0].head,head);
  assert.deepEqual(a.findings.map(f=>f.revision),['current','stale']);
  assert.ok(!JSON.stringify([a,overview,await vault.note('kb://projects/app')]).includes(root));
  assert.equal((await vault.note('kb://adr/b')).freshness.status,'unverified');
  assert.equal((await vault.note('kb://adr/c')).freshness.status,'unknown');
  assert.deepEqual((await (await loadVault(root,{reportsDir:null})).note('kb://adr/a')).findings,[]);
});

test('root anchors and classes respect directory boundaries',()=>{
  assert.equal(matchGlob('nested/package.json','/package.json'),false);
  assert.equal(matchGlob('package.json','/package.json'),true);
  assert.equal(matchGlob('src/foo/bar.ts','src/foo[!x]bar.ts'),false);
  assert.equal(matchGlob('src/fooZbar.ts','src/foo[A-Z]bar.ts'),true);
});
