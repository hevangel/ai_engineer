import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const vocabulary=JSON.parse(await fs.readFile(path.join(root,'data/stages.json'),'utf8'));
const syncConfig=JSON.parse(await fs.readFile(path.join(root,'data/sync.json'),'utf8'));
const validStages=vocabulary.stages.map(stage=>stage.id);
const http=value=>{try{return ['https:','http:'].includes(new URL(value).protocol);}catch{return false;}};
function verifyRecord(record,human=false){return record&&http(record.evidence)&&Number.isFinite(Date.parse(record.at))&&(!human||typeof record.reviewer==='string'&&record.reviewer.trim().length>0);}
export function normalizeIssue(issue,projectStatus=null){
 const matches=[...(issue.body||'').matchAll(/```timeline-status\s*\n([\s\S]*?)\n```/g)];
 if(matches.length>1)throw Error('Only one timeline-status block is allowed');
 let meta={};if(matches.length){try{meta=JSON.parse(matches[0][1]);}catch{throw Error('Invalid timeline-status JSON');}}
 const labels=(issue.labels||[]).map(l=>typeof l==='string'?l:l.name);
 const marked=labels.filter(l=>l.startsWith('timeline:')).map(l=>l.slice(9));
 if(marked.length>1)throw Error('Multiple timeline stage labels');
 /* The GitHub project Status is ground truth when it maps to a timeline stage; unmapped values such as Blocked fall back to the issue. */
 const projectStage=syncConfig.projectStages[projectStatus]||null;
 const fromProject=projectStage!==null;
 const stage=projectStage||meta.stage||marked[0]||'planned';
 if(!validStages.includes(stage))throw Error('Unknown timeline stage: '+stage);
 if(meta.stage&&marked.length&&meta.stage!==marked[0])throw Error('Stage block and label disagree');
 let coverage={collected:null,cleaned:null,total:null,percent:null};
 if(meta.sources){const {collected,cleaned,total}=meta.sources;if(![collected,cleaned,total].every(Number.isSafeInteger)||total<=0||cleaned<0||collected<cleaned||collected>total)throw Error('Source counts must satisfy 0 <= cleaned <= collected <= total, total > 0');coverage={collected,cleaned,total,percent:Math.round(cleaned/total*100)};}
 if(stage==='sources_ready'&&(coverage.total===null||coverage.cleaned!==coverage.total))throw Error('Sources ready requires explicit 100% cleaned source coverage');
 if(!fromProject&&stage==='ai_verified'&&!verifyRecord(meta.verification?.ai))throw Error('AI verification needs evidence URL and timestamp');
 if(!fromProject&&stage==='human_verified'&&!verifyRecord(meta.verification?.human,true))throw Error('Human verification needs reviewer, evidence URL and timestamp');
 return {stage,coverage,verification:{ai:verifyRecord(meta.verification?.ai)?{evidence:meta.verification.ai.evidence,at:meta.verification.ai.at}:null,human:verifyRecord(meta.verification?.human,true)?{evidence:meta.verification.human.evidence,at:meta.verification.human.at,reviewer:meta.verification.human.reviewer}:null},issueState:issue.state,projectStatus,blocked:projectStatus==='Blocked',updatedAt:issue.updated_at,issueUrl:issue.html_url};
}
function gh(args){return JSON.parse(execFileSync('gh',args,{encoding:'utf8',maxBuffer:32*1024*1024}));}
/* The project's Path field is "<repo>/<repository-relative path>"; map the short repo name through data/sync.json. */
export function implementationLink(value,config=syncConfig){
 const match=/^([\w.-]+)\/([\w.-]+(?:\/[\w.-]+)*)$/.exec(typeof value==='string'?value.trim():'');
 const repo=match&&!match[2].split('/').some(segment=>/^\.+$/.test(segment))&&config.pathRepositories?.[match[1]];
 return repo?{path:match[0],repo,subpath:match[2],url:`https://github.com/${repo}/tree/${config.pathBranch}/${match[2]}`}:null;
}
const pathChecks=new Map();
function pathExists(link){
 if(!pathChecks.has(link.url)){let found=true;try{execFileSync('gh',['api',`repos/${link.repo}/contents/${link.subpath}?ref=${syncConfig.pathBranch}`,'--silent'],{stdio:'ignore'});}catch{found=false;console.warn('Path not on '+syncConfig.pathBranch+', keeping issue link: '+link.path);}pathChecks.set(link.url,found);}
 return pathChecks.get(link.url);
}
function applyImplementationPath(status,project){
 delete status.implementationPath;delete status.implementationUrl;
 const link=implementationLink(project?.path);
 if(link&&pathExists(link)){status.implementationPath=link.path;status.implementationUrl=link.url;}
}
export async function main(args=process.argv.slice(2)){
 const catalog=JSON.parse(await fs.readFile(path.join(root,'data/catalog.json'),'utf8'));
 const software=JSON.parse(await fs.readFile(path.join(root,'data/software.json'),'utf8'));const only=args.includes('--only')?new Set(args[args.indexOf('--only')+1].split(',')):null,softwareOnly=args.includes('--software-only')||!!only,tracked=only?[...catalog.entries,...software.entries].filter(entry=>only.has(entry.id)):softwareOnly?software.entries:[...catalog.entries,...software.entries];
 const seen=new Set();for(const entry of tracked){if(seen.has(entry.id)||!/^[-a-z0-9_]+$/.test(entry.id))throw Error('Duplicate/invalid catalog id');seen.add(entry.id);if(!/^[\w.-]+\/[\w.-]+$/.test(entry.issue.repo)||!Number.isSafeInteger(entry.issue.number))throw Error('Invalid issue reference');}
 if(args.includes('--check')){const snapshot=JSON.parse(await fs.readFile(path.join(root,'data/status.json'),'utf8'));for(const entry of tracked){const status=snapshot.statuses[entry.id];if(!status||!validStages.includes(status.stage))throw Error('Missing/invalid status for '+entry.id);const fromProject=Boolean(syncConfig.projectStages[status.projectStatus]);if(!fromProject&&status.stage==='ai_verified'&&!verifyRecord(status.verification?.ai))throw Error('Unsubstantiated AI status');if(!fromProject&&status.stage==='human_verified'&&!verifyRecord(status.verification?.human,true))throw Error('Unsubstantiated human status');if(status.coverage.percent!==null&&(status.coverage.percent<0||status.coverage.percent>100))throw Error('Invalid coverage');if(status.implementationUrl!==undefined||status.implementationPath!==undefined){const link=implementationLink(status.implementationPath);if(!link||link.url!==status.implementationUrl)throw Error('Invalid implementation path for '+entry.id);}}console.log('Validated '+seen.size+' catalog/status records');return;}
 /* Issue data and project fields both come from the local cache written by dump-github-issues.mjs; nothing is read live. */
 const cachePath=path.resolve(root,args.includes('--cache')?args[args.indexOf('--cache')+1]:'github_issues/ai_engineer-issues.json');
 const cache=JSON.parse(await fs.readFile(cachePath,'utf8'));
 if(cache.schemaVersion!==2)throw Error('Issue cache must be schema 2; refresh it with scripts/dump-github-issues.mjs');
 if(args.includes('--project'))throw Error('Project fields now come from the issue cache; refresh it with scripts/dump-github-issues.mjs');
 const projectItems=cache.issues.filter(record=>record.projectItem).map(record=>({...record.projectItem,content:{number:record.number,repository:record.repository}}));
 const dest=path.join(root,'data/status.json'),temp=dest+'.tmp';
 const writeStatus=async result=>{try{await fs.writeFile(temp,JSON.stringify(result,null,2)+'\n');await fs.rename(temp,dest);}catch(error){await fs.rm(temp,{force:true});throw error;}};
 const projectFor=entry=>projectItems.find(i=>i.content?.number===entry.issue.number&&i.content?.repository===entry.issue.repo);
 if(args.includes('--paths-only')){if(!projectItems.length)throw Error('--paths-only needs project fields in the issue cache');const current=JSON.parse(await fs.readFile(dest,'utf8'));let linked=0;for(const entry of tracked){const status=current.statuses[entry.id];if(!status)throw Error('Missing status for '+entry.id);applyImplementationPath(status,projectFor(entry));if(status.implementationUrl)linked++;}await writeStatus(current);console.log('Synced implementation paths: '+linked+' of '+tracked.length+' entries link to a path; stages and timestamps unchanged');return;}
 const issues=new Map();for(const record of cache.issues)issues.set(record.repository+'#'+record.number,record.issue);
 console.log('Issue data from '+path.relative(root,cachePath)+' (repositories synced: '+Object.keys(cache.sync).sort().join(', ')+')');
 let statuses={};for(const entry of tracked){const issue=issues.get(entry.issue.repo+'#'+entry.issue.number);if(!issue)throw Error('Issue not in issue cache (refresh it with dump-github-issues.mjs): '+entry.id);const project=projectFor(entry);try{statuses[entry.id]=normalizeIssue(issue,project?.status||null);applyImplementationPath(statuses[entry.id],project);}catch(error){throw Error(`${entry.issue.repo}#${issue.number}: ${error.message}`);}}
 let syncedAt=new Date().toISOString();
 if(softwareOnly){const current=JSON.parse(await fs.readFile(path.join(root,'data/status.json'),'utf8'));Object.assign(current.statuses,statuses);statuses=current.statuses;syncedAt=current.syncedAt;}
 const result={schemaVersion:1,syncedAt,source:syncConfig.statusSource+(projectItems.length?syncConfig.projectSourceSuffix:''),statuses};
 await writeStatus(result);console.log('Synced '+Object.keys(statuses).length+' timeline entries; no issue bodies or credentials exported');
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(error=>{console.error(error.message);process.exitCode=1;});
