import fs from 'node:fs';import path from 'node:path';import {execFileSync} from 'node:child_process';
import {runDifferentialReplay} from '../nightwatch-final/dist/verifier.js';
import * as iso from '../nightwatch-final/dist/win-process-tree.js';
const root=import.meta.dirname,V=path.resolve(root,'../nightwatch-crew-shift/.nightwatch-crew-20261223-v3/crew-tools/prepared'),BASE='71b7be542490e6b7b342e4cf6873af592fbc1833';
const rev=r=>{try{return execFileSync('git',['-C',path.join(root,'repo'),'rev-parse','--verify','-q',r],{encoding:'utf8'}).trim()}catch{return null}};
const q=[];for(const f of fs.readdirSync(V).filter(f=>f.endsWith('.json'))){const id=f.slice(0,-5),p=JSON.parse(fs.readFileSync(path.join(V,f)));for(const arm of ['plain','crew']){const sha=rev(arm==='plain'?`plain/${id}`:`crew/${id}-a1`);if(!sha||sha===BASE)continue;q.push({id,arm,sha,p})}}
const out=[];await Promise.all([0,1,2,3].map(async w=>{for(let t;(t=q.shift());){const f=t.p.analysis.selectedFinding;const prisma=f.file==='src/lib/prisma.ts';
const files=prisma?[]:[...new Set([...(f.targetTestFile?[f.targetTestFile]:[]),...t.p.analysis.publicTestCoverage.map(c=>c.testFile)])];
let row={id:t.id,arm:t.arm,sha:t.sha,rule:f.ruleId,file:f.file};try{const r=await runDifferentialReplay({runId:t.id,mirrorDir:path.join(root,'state-'+w,'mirror.git'),repoRoot:path.resolve(root,'../umami-reference'),stateDir:path.join(root,'state-'+w),baseCommit:BASE,headCommit:t.sha,evidence:t.p.evidence,protectedTestsAudit:{passed:true,additiveTestFiles:[],modifiedFiles:[],deletedFiles:[]},publicTestFiles:files,processRegistry:new iso.ProcessTreeRegistry()});
row={...row,verdict:r.differentialVerdict,baseShowsIssue:!r.base.independentEvidencePassed,headPassesCheck:r.head.independentEvidencePassed,tests:files,publicTests:r.head.publicTestsOutcome,typeCheck:r.typeScriptCheck?.outcome??null,evidence:r.head.independentEvidenceOutput.slice(0,900),summary:r.head.publicTestsSummary.slice(-500)}}catch(e){row.error=String(e.message).slice(0,200)}
out.push(row);console.log(row.arm.padEnd(5),row.id,row.rule,row.verdict??row.error,'check',row.headPassesCheck,'types',row.typeCheck,'tests',row.publicTests)}}));
fs.writeFileSync(path.join(root,'results','judge.json'),JSON.stringify(out,null,1));
