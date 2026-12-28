import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFileSync,spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {renderEvolution} from './render-site.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const read=name=>fs.readFile(path.join(root,name),'utf8');

test('front page lists every tutorial with escaped JSON text',async()=>{
 const data=JSON.parse(await read('data/evolution.json'));
 data.intro='<b>&';
 const page=renderEvolution(await read('templates/evolution.html'),data);
 assert.equal(data.tutorials.length,6);
 for(const tutorial of data.tutorials){assert(page.includes(`href="${tutorial.site}"`));assert(page.includes(`href="${tutorial.repo}"`));}
 assert(page.includes('&lt;b&gt;&amp;'));
 assert(!page.includes('{{')&&!page.includes('<script'));
});

test('publishing takes evolution/index.html and no gitlink',async t=>{
 const temp=await fs.mkdtemp(path.join(os.tmpdir(),'publish-'));
 t.after(()=>fs.rm(temp,{recursive:true,force:true}));
 const repo=path.join(temp,'repo'),remote=path.join(temp,'remote.git');
 const env={...process.env,GIT_AUTHOR_NAME:'t',GIT_AUTHOR_EMAIL:'t@example.invalid',GIT_COMMITTER_NAME:'t',GIT_COMMITTER_EMAIL:'t@example.invalid',GIT_TERMINAL_PROMPT:'0'};
 const git=(...args)=>execFileSync('git',args,{cwd:repo,env,encoding:'utf8'}).trim();
 execFileSync('git',['init','--bare',remote],{env});
 for(const name of ['index.html','assets/a.css','data/a.json','images/a.png','evolution/index.html','evolution/notes.txt','scripts/publish-pages.mjs']){
  const target=path.join(repo,name);
  await fs.mkdir(path.dirname(target),{recursive:true});
  await fs.writeFile(target,name.startsWith('scripts/')?await read(name):name);
 }
 git('init');git('add','.');
 git('update-index','--add','--cacheinfo','160000,'+'1'.repeat(40)+',evolution/child');
 git('-c','commit.gpgsign=false','commit','-m','fixture');
 git('remote','add','origin',remote);
 execFileSync(process.execPath,['scripts/publish-pages.mjs','--publish'],{cwd:repo,env});
 const published=execFileSync('git',['ls-tree','-r','--name-only','gh-pages'],{cwd:remote,env,encoding:'utf8'}).trim().split('\n');
 assert.deepEqual(published.sort(),['.nojekyll','assets/a.css','data/a.json','evolution/index.html','images/a.png','index.html']);
});

test('local server exposes the front page and no submodule content',async t=>{
 const child=spawn(process.execPath,['scripts/serve.mjs'],{cwd:root,env:{...process.env,PORT:'0'}});
 t.after(()=>child.kill());
 const base=await new Promise((resolve,reject)=>{child.on('error',reject);child.stdout.once('data',chunk=>resolve(String(chunk).match(/http:\S+/)[0]));});
 assert.equal((await fetch(base+'/evolution/')).status,200);
 assert.equal((await fetch(base+'/evolution/index.html')).status,200);
 assert.equal((await fetch(base+'/evolution/bus-evolution/index.html')).status,404);
});
