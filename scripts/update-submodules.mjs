import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const git=(args,cwd=root)=>execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']});

function getSubmodulePaths(){
 const config=git(['config','--file','.gitmodules','--get-regexp','^submodule\\..*\\.path$']);
 const paths=config.trimEnd().split(/\r?\n/).map(line=>line.replace(/^[^\s]+\s+/,'')).filter(Boolean);
 if(!paths.length)throw Error('No submodule paths found in .gitmodules');
 return paths;
}

const paths=getSubmodulePaths();
const targets=[];
let blocked=false;

for(const submodulePath of paths){
 const absolutePath=path.join(root,submodulePath);
 let topLevel;
 try{topLevel=path.resolve(git(['rev-parse','--show-toplevel'],absolutePath).trim());}
 catch{
  console.error(`NOT INITIALIZED ${submodulePath}`);
  blocked=true;
  continue;
 }
 if(topLevel!==path.resolve(absolutePath)){
  console.error(`NOT INITIALIZED ${submodulePath}`);
  blocked=true;
  continue;
 }
 const status=git(['status','--porcelain=v1','--untracked-files=all'],topLevel).trim();
 if(status){
  console.error(`DIRTY ${submodulePath}`);
  for(const line of status.split(/\r?\n/))console.error(`  ${line}`);
  blocked=true;
 }
}

if(blocked)throw Error('No submodules were updated. Clean and initialize every submodule, then retry.');

for(const submodulePath of paths){
 const cwd=path.join(root,submodulePath);
 try{
  git(['fetch','--quiet','--no-tags','origin','refs/heads/main'],cwd);
  const commit=git(['rev-parse','--verify','FETCH_HEAD^{commit}'],cwd).trim();
  targets.push({submodulePath,cwd,commit});
 }catch(error){
  const detail=error.stderr?.toString().trim()||error.message;
  console.error(`FAILED to fetch main for ${submodulePath}: ${detail}`);
  blocked=true;
 }
}

if(blocked)throw Error('No submodule checkouts were changed because at least one main branch could not be fetched.');

for(const {submodulePath,cwd,commit} of targets){
 const before=git(['rev-parse','HEAD'],cwd).trim();
 if(before===commit){
  console.log(`UP TO DATE ${submodulePath} (${commit.slice(0,12)})`);
  continue;
 }
 git(['checkout','--detach',commit],cwd);
 console.log(`UPDATED ${submodulePath} ${before.slice(0,12)} -> ${commit.slice(0,12)}`);
}
