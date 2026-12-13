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

let dirty=0,uninitialized=0;
for(const submodulePath of getSubmodulePaths()){
 let topLevel;
 try{topLevel=path.resolve(git(['rev-parse','--show-toplevel'],path.join(root,submodulePath)).trim());}
 catch{console.log(`NOT INITIALIZED ${submodulePath}`);uninitialized++;continue;}
 if(topLevel!==path.resolve(root,submodulePath)){
  console.log(`NOT INITIALIZED ${submodulePath}`);
  uninitialized++;
  continue;
 }
 const status=git(['status','--porcelain=v1','--untracked-files=all'],topLevel).trim();
 if(status){
  console.log(`DIRTY ${submodulePath}`);
  for(const line of status.split(/\r?\n/))console.log(`  ${line}`);
  dirty++;
 }
}

if(dirty===0&&uninitialized===0)console.log('All initialized submodule worktrees are clean.');
else console.log(`Found ${dirty} dirty and ${uninitialized} uninitialized submodule(s).`);
if(dirty||uninitialized)process.exitCode=1;
