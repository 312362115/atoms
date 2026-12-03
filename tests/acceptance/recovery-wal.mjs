import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {promisify} from 'node:util';
import pg from 'pg';
import {createHarness,waitFor} from './harness.mjs';
import {postgresImage,postgresUser,startDedicatedPostgres} from './isolated-postgres.mjs';
import {demoBudget} from './demo-fixtures.mjs';
import {login,stop} from './flow.mjs';

const run=promisify(execFile);
const docker=(args,timeout=15000)=>run('docker',args,{timeout});
let database,h,recoveryContainer,recoveryPool,step='启动本机专用 PostgreSQL';

async function submit(page,path,action){
  const [reply]=await Promise.all([page.waitForResponse(response=>response.request().method()==='POST'&&
    new URL(response.url()).pathname.endsWith(path)),action()]);
  assert.equal(reply.status(),202);
  return reply.json();
}
async function built(id){
  const task=await waitFor(async()=>{
    const {rows:[row]}=await h.pool.query("SELECT phase,output_version,error_code FROM tasks "+
      "WHERE id=$1 AND phase IN ('succeeded','failed','cancelled')",[id]);
    return row||false;
  },'构建或发布任务结束',40000);
  assert.equal(task.phase,'succeeded',task.error_code);
  return task.output_version;
}
function workspace(edition){
  const {kind,html,css,js,backend}=demoBudget(edition);
  return {kind,workspace:{profile:'node-web-v1',entries:{html:'index.html',frontend:'app.js',styles:'style.css',backend:'backend.mjs'},
    files:{'index.html':html,'app.js':js,'style.css':css,'backend.mjs':backend}}};
}
const frame=page=>page.frameLocator('iframe[title="应用预览"]');
async function save(page,name,price){
  await frame(page).locator('[data-atoms-add]').click();
  const row=frame(page).locator('[data-atoms-row]').last();
  await row.locator('[data-atoms-field="name"]').fill(name);
  await row.locator('[data-atoms-field="category"]').fill('验收');
  await row.locator('[data-atoms-field="quantity"]').fill('1');
  await row.locator('[data-atoms-field="unitPrice"]').fill(price);
  await frame(page).getByRole('button',{name:'保存预算',exact:true}).click();
  await frame(page).getByText('已保存',{exact:true}).waitFor();
}

async function visibleName(page,name){
  await frame(page).getByRole('heading',{level:1}).first().waitFor();
  await waitFor(()=>frame(page).locator('[data-atoms-field="name"]').evaluateAll((inputs,value)=>
    inputs.some(input=>input.value===value),name),'浏览器读回已保存预算');
}

try{
  database=await startDedicatedPostgres({wal:true});
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  let produced=0;
  const model=await h.modelServer(async(req,res)=>{
    for await(const _chunk of req){ /* Consume the disposable model input. */ }
    res.writeHead(200,{'Content-Type':'application/json'})
      .end(JSON.stringify({choices:[{message:{content:JSON.stringify(workspace(++produced))}}]}));
  });
  const worker=await h.worker({OPENAI_MODEL:'wal-workspace-fixture',OPENAI_BASE_URL:model});
  const page=await h.browser.newPage({viewport:{width:1280,height:850}});
  page.setDefaultTimeout(18000);
  page.on('dialog',dialog=>void dialog.accept());
  await page.goto(h.origin);
  await login(page,h.credential);
  await page.getByRole('button',{name:'试试活动预算台',exact:true}).click();
  const created=await submit(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建',exact:true}).click());
  const v1=await built(created.taskId);
  const published=await submit(page,'/releases',()=>page.getByRole('button',{name:'发布此版本',exact:true}).click());
  assert.equal(await built(published.taskId),v1);
  const link=page.getByRole('link',{name:'打开线上应用',exact:true});
  await link.waitFor();
  const url=await link.getAttribute('href');
  const live=await h.browser.newPage({viewport:{width:390,height:840}});
  live.setDefaultTimeout(18000);
  await live.goto(url);
  await login(live,h.credential);
  await save(live,'基础备份时的预算','10');

  step='使用 pg_basebackup 获取在线物理基础备份';
  const backupStart=performance.now();
  await docker(['exec','--user','postgres',database.name,'pg_basebackup','--username',postgresUser,
    '--no-password','--checkpoint=fast','--wal-method=stream','--pgdata=/atoms-pitr/base'],50000);
  const baseBackupMs=Math.round(performance.now()-backupStart);
  step='记录恢复点前预算和源库快照';
  await save(live,'基础备份之后且在恢复点之前','20');
  const sourceUrl=new URL(database.databaseUrl);
  sourceUrl.pathname='/'+h.databaseName;
  const snapshot=join(h.temporaryDirectory,'expected-restore-state.json');
  const capture=await run(process.execPath,['scripts/verify-restored.mjs','capture',snapshot],
    {env:{...process.env,DATABASE_URL:sourceUrl.href,ATOMS_RESTORE_PROJECT:created.projectId}}).catch(error=>{
    console.error(String(error.stderr??'').trim());
    throw error;
  });
  const expected=JSON.parse(capture.stdout);
  assert.equal(expected.version,v1);
  assert.equal(expected.rowCount,2);
  assert.equal(expected.revision,2);
  const {rows:[point]}=await h.pool.query("SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS.US')||'+00:00' AS target");

  step='写入目标点后预算并发布第二版';
  await save(live,'恢复点之后应排除的预算','30');
  await page.getByLabel('描述修改').fill('恢复点之后发布第二版');
  const update=await submit(page,'/builds',()=>page.getByRole('button',{name:'提交需求',exact:true}).click());
  const v2=await built(update.taskId);
  const updated=await submit(page,'/releases',()=>page.getByRole('button',{name:'发布此版本',exact:true}).click());
  assert.equal(await built(updated.taskId),v2);
  assert.notEqual(v1,v2);
  await live.reload();
  await frame(live).getByRole('heading',{name:'预算测试产物 V2',exact:true}).waitFor();
  await visibleName(live,'恢复点之后应排除的预算');
  const {rows:[wal]}=await h.pool.query('SELECT pg_walfile_name(pg_current_wal_insert_lsn()) AS segment');
  assert.match(wal.segment,/^[0-9A-F]{24}$/);
  await h.pool.query('SELECT pg_switch_wal()');
  await waitFor(()=>docker(['exec',database.name,'test','-s','/atoms-pitr/archive/'+wal.segment],6000).then(()=>true,()=>false),
    '归档含目标点之后写入的 WAL',25000);

  step='在独立 PostgreSQL 实例重放归档 WAL 并暂停在时间点';
  recoveryContainer=database.name+'-recovered';
  const replayStarted=performance.now();
  await docker(['run','--detach','--rm','--pull=never','--name',recoveryContainer,
    '--label','atoms.acceptance=backup-drill','--network',database.network,'--publish','127.0.0.1::5432',
    '--tmpfs','/var/lib/postgresql/data:rw,size=512m','--mount','type=volume,source='+database.archive+',target=/atoms-pitr,readonly',
    '--entrypoint','/bin/sh',postgresImage,'-ec',
    'cp -a /atoms-pitr/base/. "$PGDATA" && touch "$PGDATA/recovery.signal" && '+
    'chown -R postgres:postgres "$PGDATA" && chmod 700 "$PGDATA" && '+
    'exec gosu postgres postgres -c listen_addresses=\'*\' -c archive_mode=off '+
    '-c \'restore_command=cp "/atoms-pitr/archive/%f" "%p"\' -c recovery_target_action=pause -c "recovery_target_time=$1"',
    'atoms-pitr',point.target],20000);
  const {stdout:binding}=await docker(['port',recoveryContainer,'5432/tcp']);
  const port=/^127\.0\.0\.1:(\d+)$/m.exec(binding)?.[1];
  assert.ok(port);
  const targetUrl=new URL(sourceUrl.href);
  targetUrl.port=port;
  recoveryPool=new pg.Pool({connectionString:targetUrl.href,connectionTimeoutMillis:800});
  recoveryPool.on('error',()=>{});
  const paused=await waitFor(async()=>{
    try{
      const {rows:[state]}=await recoveryPool.query("SELECT pg_is_in_recovery() AS recovering,pg_get_wal_replay_pause_state() AS state,"+
        "pg_last_xact_replay_timestamp()::text AS replay_time,pg_last_wal_replay_lsn()::text AS replay_lsn");
      return state.recovering&&state.state==='paused'?state:false;
    }catch{return false;}
  },'归档恢复到指定时间并暂停',35000);
  const replayToPauseMs=Math.round(performance.now()-replayStarted);
  const verify=path=>run(process.execPath,['scripts/verify-restored.mjs','verify',path],
    {env:{...process.env,DATABASE_URL:targetUrl.href,ATOMS_RESTORE_EXPECT_PAUSED:'1'}});
  const proof=JSON.parse((await verify(snapshot)).stdout);
  assert.equal(proof.rowsSha256,expected.rowsSha256);
  assert.equal(proof.artifactHash,expected.artifactHash);
  const wrong=join(h.temporaryDirectory,'wrong-restore-state.json');
  const wrongData=JSON.parse(await readFile(snapshot,'utf8'));
  await writeFile(wrong,JSON.stringify({...wrongData,rowsSha256:'0'.repeat(64)}),{mode:0o600});
  await assert.rejects(verify(wrong),{code:1});

  step='同一 HTTPS 入口接入恢复库并验证恢复后写入';
  const cutoverStarted=performance.now();
  await h.stopApi();
  await stop(worker);
  await recoveryPool.query('SELECT pg_wal_replay_resume()');
  await waitFor(async()=>!(await recoveryPool.query('SELECT pg_is_in_recovery() AS recovery')).rows[0].recovery,
    '恢复库可以写入',10000);
  await h.startRestoredApi(targetUrl.href);
  await live.reload();
  await frame(live).getByRole('heading',{name:'预算测试产物 V1',exact:true}).waitFor();
  await visibleName(live,'基础备份之后且在恢复点之前');
  assert.equal(live.url(),new URL(url).href);
  assert.equal(await frame(live).locator('[data-atoms-row]').count(),2);
  const cutoverToBrowserMs=Math.round(performance.now()-cutoverStarted);
  await save(live,'恢复后的新预算','40');
  await live.reload();
  await visibleName(live,'恢复后的新预算');
  const {rows:[recovered]}=await recoveryPool.query("SELECT revision,rows FROM app_data WHERE project_id=$1 AND environment='published'",[created.projectId]);
  const {rows:[original]}=await h.pool.query("SELECT revision,rows FROM app_data WHERE project_id=$1 AND environment='published'",[created.projectId]);
  assert.equal(recovered.revision,expected.revision+1);
  assert.ok(recovered.rows.some(row=>row.name==='恢复后的新预算'));
  assert.ok(!recovered.rows.some(row=>row.name==='恢复点之后应排除的预算'));
  assert.ok(original.rows.some(row=>row.name==='恢复点之后应排除的预算'));
  assert.ok(!original.rows.some(row=>row.name==='恢复后的新预算'));
  const report=await h.record({status:'passed',target:'postgres-wal-physical-recovery',checked:[
    'base-backup-precedes-a-visible-budget-write-recovered-from-wal',
    'later-wal-is-archived-but-its-budget-write-and-release-are-excluded-at-target',
    'paused-recovery-matches-workspace-artifact-and-data-digests',
    'original-https-session-survives-cutover-and-new-writes-stay-on-restored-cluster',
  ],evidence:{projectId:created.projectId,targetTime:point.target,replayTime:paused.replay_time,replayLsn:paused.replay_lsn,
    sourceVersionAfterTarget:v2,restoredVersion:proof.version,restoredRevision:proof.revision,artifactHash:proof.artifactHash,
    rowsSha256:proof.rowsSha256,revisionAfterCutover:recovered.revision,baseBackupMs,replayToPauseMs,cutoverToBrowserMs},
    notCovered:['off-host-repository','pgbackrest-toolchain','production-rpo-rto','production-runsc']});
  console.log('PostgreSQL WAL 时间点恢复验收通过 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,75}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'postgres-wal-physical-recovery',step,reason}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/recovery-wal\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  await h?.destroy();
  await recoveryPool?.end();
  if(recoveryContainer)await docker(['rm','-f',recoveryContainer]).catch(error=>{
    if(!String(error.stderr).includes('No such container'))throw error;
  });
  await database?.cleanup();
}
