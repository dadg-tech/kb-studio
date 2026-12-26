import test from 'node:test';
import assert from 'node:assert/strict';
import {loadVault} from '../src/vault.mjs';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';

test('a preview must match project, note digest and HEAD',async t=>{
  const root=fs.mkdtempSync(tmpdir()+'/preview-');
  t.after(()=>{delete process.env.KB_ANSWERS_DIR;fs.rmSync(root,{recursive:true,force:true});});
  process.env.KB_ANSWERS_DIR=root;
  fs.mkdirSync(root+'/adr');
  fs.writeFileSync(root+'/registry.yaml','projects:\n  - slug: studio\n    root_path: '+process.cwd()+'\n');
  fs.writeFileSync(root+'/adr/demo.md','---\nprojects: [studio]\n---\n# demo');
  const vault=await loadVault(root);
  const uri='kb://adr/demo';
  const {hash,answer}=await vault.note(uri);
  assert.equal(answer,null);
  const head=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
  const put=rev=>fs.writeFileSync(root+'/'+hash+'.json',JSON.stringify({schema:'answer/v1',project:'studio',hash,uri,head:rev,text:'<b>test</b>',limit:80}));
  put(head);
  assert.equal((await vault.note(uri)).answer.text,'<b>test</b>');
  put('a'.repeat(40));
  assert.equal((await vault.note(uri)).answer,null);
});
