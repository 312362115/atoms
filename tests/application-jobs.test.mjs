import assert from 'node:assert/strict';
import {test} from 'node:test';
import {artifactDigest,pack,restoreArtifact,sealWorkspace} from '../server/artifact.mjs';
import {jobNext} from '../server/application-jobs.mjs';
import {applyModelResult} from '../server/model-workspace.mjs';
import {fullWorkspace} from './acceptance/workspace-fixtures.mjs';

const make=()=>{
  const source=structuredClone(fullWorkspace);
  source.workspace.routes=[{method:'POST',path:'/monthly-rollup',handler:'rollup',mode:'write',
    input:{limit:'integer'},output:{result:'integer'},probe:{input:{limit:2},rows:[]}}];
  source.workspace.jobs=[{id:'monthly-rollup',name:'月报汇总',cron:'0 9 1 * *',timeZone:'Asia/Shanghai',
    method:'POST',path:'/monthly-rollup',input:{limit:10}}];
  return source;
};

test('application jobs require a declared backend route and valid typed input',()=>{
  const source=make();
  assert.equal(pack(source).workspace.jobs[0].path,'/monthly-rollup');
  source.workspace.jobs[0].input.limit='ten';
  assert.throws(()=>pack(source),/业务路由字段类型不正确/);
  source.workspace.jobs[0].input.limit=10;
  source.workspace.jobs[0].path='/different-route';
  assert.throws(()=>pack(source),/已声明的路由/);
});

test('application job version seals, clearing declarations, and timezone calculation',()=>{
  const source=make();
  const output={js:';',css:'',backend:'export const handle=()=>null;'};
  const toolchain={compiler:'esbuild@0.28.2',runtime:'22.1.0',react:'19.3.1',image:'sha256:'+'a'.repeat(64)};
  const sealed=sealWorkspace(source,output,toolchain);
  assert.equal(artifactDigest(restoreArtifact(JSON.parse(JSON.stringify(sealed)))),artifactDigest(sealed));
  const noJobs=applyModelResult({changes:{jobs:[]}},source);
  assert.equal(noJobs.workspace.jobs,undefined);
  assert.notEqual(artifactDigest(sealWorkspace(noJobs,output,toolchain)),artifactDigest(sealed));
  assert.equal(jobNext(source.workspace.jobs[0],new Date('2026-12-01T02:00:00Z')).toISOString(),'2027-01-01T01:00:00.000Z');
});
