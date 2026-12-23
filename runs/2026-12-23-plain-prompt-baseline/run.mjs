import fs from 'node:fs';import path from 'node:path';import {spawn,execFileSync} from 'node:child_process';
import {buildIsolatedWorkerEnv} from '../nightwatch-final/dist/isolation.js';import {resolveExecutable} from '../nightwatch-final/dist/executable-resolver.js';
const root=path.resolve(import.meta.dirname),V=path.resolve(root,'../nightwatch-crew-shift/.nightwatch-crew-20261223-v3/crew-tools/prepared');
const BASE='71b7be542490e6b7b342e4cf6873af592fbc1833',MODEL='claude-haiku-4-5-20251001';
const jobs=fs.readdirSync(V).filter(f=>f.endsWith('.json')).map(f=>({id:f.slice(0,-5),f:JSON.parse(fs.readFileSync(path.join(V,f))).analysis.selectedFinding}));
const git=(d,...a)=>execFileSync('git',['-C',d,...a],{encoding:'utf8'});
async function one({id,f}){const wt=path.join(root,'wt',id);git(path.join(root,'repo'),'worktree','add','-q','--detach',wt,BASE);
const prompt=`Fix this SonarQube issue in this repository.\nRule: ${f.ruleId}\nMessage: ${f.title}\nFile: ${f.file}\nLine: ${f.line}`;
const out=path.join(root,'results',id+'.result.json');
const args=['-C',wt,'--build-base-model',MODEL,'--mode','build','--access','workspace','--shell-sandbox','required',...['read_*','*edit*','write_file','apply_*','list_*','glob*','grep*','search*','find_*'].flatMap(t=>['--allow-tool',t]),...['shell*','*bash*','web_*','browser_*','computer_*','mcp_*'].flatMap(t=>['--deny-tool',t]),'--no-subagents','--no-memory-auto-save','--in-process','--ephemeral','--max-model-requests','12','--timeout','120','--prompt-permission-mode','fail-on-ask','--format','result-json','--result-file',out,'--prompt',prompt];
const t=Date.now();const r=await new Promise(res=>{const c=spawn(resolveExecutable('tirion'),args,{cwd:wt,windowsHide:true,stdio:['ignore','pipe','pipe'],env:buildIsolatedWorkerEnv(process.env,{TZ:'UTC',TIRION_BUILD_PROVIDER_PROFILE:'claude_code',TIRION_SESSION_COST_CAP_USD:'0.3500'})});let e='';c.stderr.on('data',d=>e+=d);c.stdout.on('data',()=>{});c.on('close',code=>res({code,e}));c.on('error',x=>res({code:-1,e:String(x)}))});
git(wt,'add','-A');const diff=git(wt,'diff','--cached');fs.writeFileSync(path.join(root,'results',id+'.diff'),diff);
const row={id,rule:f.ruleId,file:f.file,line:f.line,prompt,exit:r.code,ms:Date.now()-t,diffLines:diff?diff.split('\n').filter(l=>/^[+-](?![+-])/.test(l)).length:0,files:git(wt,'diff','--cached','--name-only').trim().split('\n').filter(Boolean),stderrTail:r.e.slice(-300)};
fs.writeFileSync(path.join(root,'results',id+'.row.json'),JSON.stringify(row,null,1));console.log(id,f.ruleId,'exit',r.code,row.ms+'ms','lines',row.diffLines,row.files.join(','))}
const q=[...jobs];await Promise.all([0,1,2].map(async()=>{for(let j;(j=q.shift());)try{await one(j)}catch(e){console.log('ERR',j.id,e.message)}}));console.log('done');
