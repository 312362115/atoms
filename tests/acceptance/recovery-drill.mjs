import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {postgresUser,startDedicatedPostgres} from './isolated-postgres.mjs';
import { login, mainFlow, stop } from './flow.mjs';
import { budgetFixture } from './fixture.mjs';
import { createHarness, waitFor } from './harness.mjs';
import { measureReads } from './capacity-probe.mjs';

const docker=promisify(execFile);
const digest=(data)=>createHash('sha256').update(data).digest('hex');

async function readPublished(db,projectId) {
  const {rows:[row]}=await db.query(`SELECT p.current_version,p.published_version,p.generation,d.revision,d.rows
    FROM projects p JOIN app_data d ON d.project_id=p.id AND d.environment='published' WHERE p.id=$1`,[projectId]);
  assert.ok(row,'必须有已发布应用和线上预算');
  return row;
}

function describe(row) {
  return {
    workbenchVersion:row.current_version,
    publishedVersion:row.published_version,
    generation:row.generation,
    revision:row.revision,
    rowCount:row.rows.length,
    rowsSha256:digest(JSON.stringify(row.rows)),
  };
}

async function dumpAtSnapshot(h,container,projectId,archivePath) {
  const tx=await h.pool.connect();
  try {
    await tx.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const {rows:[point]}=await tx.query('SELECT pg_export_snapshot() AS snapshot, clock_timestamp() AS observed_at');
    const source=await readPublished(tx,projectId);
    const start=performance.now();
    const {stdout}=await docker('docker',['exec','-i','--user','postgres',container,'pg_dump',
      '--username='+postgresUser,'--dbname='+h.databaseName,'--format=custom','--snapshot='+point.snapshot],
    {encoding:'buffer',maxBuffer:16*1024*1024,timeout:45000}).catch(()=>{
      throw new Error('无法导出一次性 PostgreSQL 快照');
    });
    await writeFile(archivePath,stdout,{mode:0o600,flag:'wx'});
    await tx.query('COMMIT');
    return {source,observedAt:point.observed_at.toISOString(),
      bytes:stdout.length,sha256:digest(stdout),elapsedMs:Math.round(performance.now()-start)};
  } catch(error) {
    await tx.query('ROLLBACK').catch(()=>{});
    throw error;
  } finally {
    tx.release();
  }
}

async function budgetReader({h,live,link,projectId,version,generation}) {
  const session=(await live.context().cookies(link)).find(cookie=>cookie.name==='__Host-atoms-session');
  assert.ok(session?.secure,'容量探针只能用于验收应用会话');
  return async function read(path='/api/runtime/'+projectId) {
    const response=await h.requestLocalHttps(link,path,{
      headers:{Cookie:session.name+'='+session.value},
      body:{version,generation,operation:'read'},
    });
    const timing=JSON.parse(response.headers['x-atoms-runtime-timing'] || 'null');
    return {status:response.status,timing,body:response.body};
  };
}

async function probeCapacity(scenario) {
  const {h}=scenario;
  const read=await budgetReader(scenario);
  const start=performance.now();
  const {status,timing}=await read();
  h.events.push({check:'isolated-single-read',status,ms:Math.round(performance.now()-start),timing});
  const result=await measureReads(read);
  h.events.push({...result,scope:'local HTTPS fixture, 20 parallel sockets, read-only, Worker stopped',
    configuredRuntimeSlots:5});
}

async function parallelBuildsAndProjectBoundary(scenario) {
  const {h,page,live,link,projectId,version,generation,saveBudget}=scenario;
  const session=(await page.context().cookies(h.origin)).find(cookie=>cookie.name==='__Host-atoms-session');
  assert.ok(session?.secure,'需要工作台会话');
  const cookie={Cookie:session.name+'='+session.value};
  async function submit(path,body) {
    const response=await h.requestLocalHttps(h.origin,path,{headers:{...cookie,'Idempotency-Key':randomUUID()},body});
    assert.equal(response.status,202,'fixture 构建或发布受理失败');
    return JSON.parse(response.body);
  }
  async function finished(taskId) {
    const row=await waitFor(async()=>{
      const {rows:[task]}=await h.pool.query("SELECT id,phase,output_version FROM tasks WHERE id=$1 AND phase IN ('succeeded','failed','cancelled')",[taskId]);
      return task||false;
    },'并行 fixture 任务',45000);
    assert.equal(row.phase,'succeeded');
    return row;
  }
  const fixtures=await Promise.all([1,2].map(number=>
    submit('/api/projects',{prompt:'并行容量验收预算 '+number})));
  assert.notEqual(fixtures[0].projectId,fixtures[1].projectId);
  const monitored=fixtures.map(item=>item.taskId);
  const phaseQuery=()=>h.pool.query("SELECT phase FROM tasks WHERE id=ANY($1::uuid[]) ORDER BY id",[monitored]);
  const active=await waitFor(async()=>{
    const {rows}=await phaseQuery();
    return rows.length===2 && rows.every(row=>['building','checking'].includes(row.phase))?rows.map(row=>row.phase):false;
  },'两个构建同时进入隔离执行');
  const originalRead=await budgetReader(scenario);
  const duringBuilds=await measureReads(originalRead);
  h.events.push({...duringBuilds,check:'published-reads-during-two-builds',
    buildTasks:monitored,phasesAtStart:active,scope:'local HTTPS fixture'});
  const completed=await Promise.all(monitored.map(finished));

  const second=fixtures[0].projectId;
  const secondVersion=completed[0].output_version;
  const publish=await submit('/api/projects/'+second+'/releases',{operation:'publish',targetVersion:secondVersion,generation:0});
  await finished(publish.taskId);
  const detail=await h.requestLocalHttps(h.origin,'/api/projects/'+second,{headers:cookie});
  assert.equal(detail.status,200);
  const otherLink=JSON.parse(detail.body).releaseUrl;
  const other=await h.browser.newPage();
  try {
    await other.goto(otherLink);
    await login(other,h.credential);
    const otherFrame=other.frameLocator('iframe');
    await otherFrame.getByRole('button',{name:'保存预算'}).waitFor();
    await saveBudget(otherFrame,'第二项目私有预算');
    const otherRead=await budgetReader({h,live:other,link:otherLink,projectId:second,version:secondVersion,generation:1});
    const [firstRows,secondRows,rejected]=await Promise.all([
      originalRead(),otherRead(),originalRead('/api/runtime/'+second),
    ]);
    assert.equal(firstRows.status,200);
    assert.equal(secondRows.status,200);
    assert.equal(rejected.status,404);
    assert.deepEqual(JSON.parse(firstRows.body).rows.map(row=>row.name),['线上验收预算']);
    assert.deepEqual(JSON.parse(secondRows.body).rows.map(row=>row.name),['第二项目私有预算']);
    h.events.push({check:'simultaneous-project-reads-isolated',status:'passed',projectIds:[projectId,second],
      versionIds:[version,secondVersion],rejectedCrossProjectStatus:rejected.status});
  } finally { await other.close(); }
}

async function overloadAndRecover(scenario) {
  const {h}=scenario;
  const burst=await measureReads(async()=>{
    const response=await h.probeRunner({artifact:budgetFixture(9),operation:'read',rows:[],input:{}});
    const timing=JSON.parse(response.headers['x-atoms-runner-timing'] || 'null');
    return {status:response.status,timing};
  },{requests:25});
  assert.ok(burst.statuses['429']>0,'超载应明确返回 429');
  assert.equal(burst.statuses['503'] || 0,0,'健康运行器过载应返回 429');
  const read=await budgetReader(scenario);
  const recovered=await read();
  assert.equal(recovered.status,200);
  assert.ok(JSON.parse(recovered.body).rows.some(row=>row.name==='Worker 停机期间新增预算'));
  h.events.push({...burst,check:'runner-overload-and-https-recovery',capacityTarget:burst.status,status:'passed',
    recoveryHttpStatus:recovered.status,scope:'25 independent local Runner reads, then HTTPS budget read'});
}

async function drill({h,worker,live,liveFrame,link,projectId,version,generation,title,saveBudget},container) {
  await stop(worker);
  assert.ok(worker.exitCode!==null || worker.signalCode!==null,'Worker 应已退出');
  await live.reload();
  await liveFrame.getByRole('heading',{name:title,exact:true}).waitFor();
  await liveFrame.getByText('线上验收预算',{exact:true}).waitFor({timeout:16000});
  await saveBudget(liveFrame,'Worker 停机期间新增预算');
  await live.reload();
  await liveFrame.getByText('Worker 停机期间新增预算',{exact:true}).waitFor({timeout:16000});
  const withWorkerDown=await readPublished(h.pool,projectId);
  assert.equal(withWorkerDown.revision,2);
  h.events.push({check:'live-read-write-with-worker-stopped',status:'passed',workerStopped:true,
    visibleAfterReload:true,publishedVersion:version,generation,revision:withWorkerDown.revision});
  const scenario={h,live,link,projectId,version,generation};
  await probeCapacity(scenario);
  if (process.env.ATOMS_LOCAL_CAPACITY_STRESS==='1') await overloadAndRecover(scenario);

  const archivePath=join(h.temporaryDirectory,'opaque-pg-backup.dump');
  const backup=await dumpAtSnapshot(h,container,projectId,archivePath);
  assert.equal(backup.source.published_version,version);
  assert.equal(backup.source.generation,generation);
  assert.equal(backup.source.revision,2);

  const recoveryPointMarker='备份快照之后的预算';
  await saveBudget(liveFrame,recoveryPointMarker);
  const sourceAfter=await readPublished(h.pool,projectId);
  assert.equal(sourceAfter.revision,backup.source.revision+1);
  const {rows:[writeObserved]}=await h.pool.query('SELECT clock_timestamp() AS at');
  assert.ok(sourceAfter.rows.some(row=>row.name===recoveryPointMarker));

  const cutoverStartedAt=new Date().toISOString();
  const cutoverStart=performance.now();
  await h.stopApi();
  assert.equal((await h.requestLocalHttps(link,'/health/live')).status,502,'切换前原 API 应退出');
  const target=await h.createRestoreDatabase();
  assert.notEqual(target.name,h.databaseName);
  const restoring=performance.now();
  try {
    execFileSync('docker',['exec','-i','--user','postgres',container,'pg_restore',
      '--username='+postgresUser,'--dbname='+target.name,'--exit-on-error','--no-owner','--no-privileges'],
      {input:await readFile(archivePath),stdio:['pipe','ignore','ignore'],timeout:45000});
  } catch { throw new Error('无法将逻辑备份恢复到新数据库'); }
  const restoreMs=Math.round(performance.now()-restoring);
  const restored=await readPublished(target.pool,projectId);
  assert.deepEqual(describe(restored),describe(backup.source),'恢复库应与快照内容和版本指针一致');
  assert.ok(!restored.rows.some(row=>row.name===recoveryPointMarker));
  assert.equal((await readPublished(h.pool,projectId)).revision,sourceAfter.revision);

  await h.startRestoredApi();
  await live.reload();
  await liveFrame.getByRole('heading',{name:title,exact:true}).waitFor();
  await liveFrame.getByText('线上验收预算',{exact:true}).waitFor({timeout:16000});
  await liveFrame.getByText('Worker 停机期间新增预算',{exact:true}).waitFor();
  assert.equal(await liveFrame.getByText(recoveryPointMarker,{exact:true}).count(),0);
  assert.equal(live.url(),new URL(link).href);
  const applicationVerifiedAt=new Date().toISOString();
  const cutoverToBrowserMs=Math.round(performance.now()-cutoverStart);
  await live.screenshot({path:join(h.evidence,'published-after-database-restore.png')});
  await saveBudget(liveFrame,'恢复后的预算写入');
  const targetAfter=await readPublished(target.pool,projectId);
  assert.equal(targetAfter.revision,restored.revision+1);
  assert.ok(targetAfter.rows.some(row=>row.name==='恢复后的预算写入'));
  assert.deepEqual(describe(await readPublished(h.pool,projectId)),describe(sourceAfter),'新写入只能落在恢复库');

  h.events.push({check:'postgres-logical-backup-and-new-database-restore',status:'passed',
    scope:'disposable local PostgreSQL 17 cluster, different source and restored databases',
    projectId,differentDatabase:true,fixedHttpsAddress:true,workerStopped:true,
    snapshotObservedAt:backup.observedAt,postSnapshotWriteObservedAt:writeObserved.at.toISOString(),
    cutoverStartedAt,applicationVerifiedAt,
    backupMs:backup.elapsedMs,restoreMs,cutoverToBrowserMs,
    archiveBytes:backup.bytes,archiveSha256:backup.sha256,
    snapshot:describe(backup.source),sourceAfterSnapshot:describe(sourceAfter),
    restored:describe(restored),targetAfterNewWrite:describe(targetAfter),
    postSnapshotWriteExcluded:true,restoredAppWriteVerified:true});
}

let isolated;
let harness;
try {
  isolated=await startDedicatedPostgres();
  process.env.ATOMS_RUNTIME_TIMING='1';
  harness=await createHarness('fixture',{databaseUrl:isolated.databaseUrl});
  await mainFlow(harness,{
    beforeWorkerStop:process.env.ATOMS_LOCAL_CAPACITY_STRESS==='1'?parallelBuildsAndProjectBoundary:undefined,
    afterRelease:scenario=>drill(scenario,isolated.name),
  });
  const capacity=harness.events.find(event=>event.check==='published-budget-read-capacity');
  const underBuilds=harness.events.find(event=>event.check==='published-reads-during-two-builds');
  const meetsTarget=capacity.status==='passed' && (!underBuilds||underBuilds.status==='passed');
  const path=await harness.record({status:meetsTarget?'passed':'passed-with-capacity-gap',
    checks:harness.events,notCovered:['real-model','off-host-backup','wal-pitr','production-rpo-rto',
      'production-capacity-with-build-traffic','production-runsc-isolation','production-host-https']});
  console.log('本机恢复与 Worker 停机检查通过。20 路读取：'+capacity.successful+'/20 成功，整体 p95 '+capacity.p95Ms+' ms。');
  console.log('脱敏记录：'+path);
  if (underBuilds && !meetsTarget) process.exitCode=1;
} catch(error) {
  let message=String(error.message || '恢复演练中止');
  for (const value of [harness?.credential.username,harness?.credential.password,isolated?.databaseUrl]) {
    if (value) message=message.replaceAll(value,'[redacted]');
  }
  const path=await harness?.record({status:'failed',checks:harness.events,error:message}).catch(()=>null);
  if (path) console.error('演练未通过。脱敏记录：'+path);
  console.error(message);
  process.exitCode=1;
} finally {
  try { await harness?.destroy(); }
  catch { console.error('一次性验收资源未完全清理'); process.exitCode=1; }
  try { await isolated?.cleanup(); }
  catch { console.error('一次性 PostgreSQL 资源未完全清理'); process.exitCode=1; }
}
