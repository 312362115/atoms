import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {unzipSync} from 'fflate';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace} from './workspace-fixtures.mjs';

const key='inventory-rollup';
const title='整理线上库存';
const route='/inventory-rollup';
const prompt='创建库存页面并自动汇总线上库存';
const update='每次后台整理时将累计值额外加十';
const frame=page=>page.frameLocator('iframe[title="应用预览"]');
const panel=page=>page.getByRole('region',{name:'应用后台任务'});
const card=page=>panel(page).getByRole('article').filter({has:page.getByRole('heading',{name:title,exact:true})});
const phase=async(h,id,expected)=>{
  const finished=await waitFor(async()=>(await h.pool.query(`SELECT * FROM app_job_runs
    WHERE id=$1 AND phase IN ('succeeded','failed','skipped')`,[id])).rows[0],'后台执行终态',45000);
  assert.equal(finished.phase,expected,finished.error_code);
  return finished;
};

function workspace(version){
  const artifact=structuredClone(fullWorkspace);
  const files=artifact.workspace.files;
  files['index.html']=`<main><h1>库存后台 · V${version}</h1><p id="total"></p>
    <button id="reload">刷新库存</button><button id="block">设置任务失败条件</button><p id="status" role="status"></p></main>`;
  files['src/index.tsx']=`
    const atoms=(window as any).Atoms;
    const total=document.querySelector('#total')!;
    async function read(){
      const data=await atoms.request('read');
      total.textContent='累计 '+(data.rows.find((row:any)=>row.id==='rollup')?.data.total??0);
    }
    document.querySelector('#reload')!.addEventListener('click',()=>void read());
    document.querySelector('#block')!.addEventListener('click',async()=>{
      const snapshot=await atoms.request('read');
      await atoms.request('save',{revision:snapshot.revision,rows:[...snapshot.rows.filter((row:any)=>row.id!=='condition'),
        {id:'condition',collection:'job-control',data:{blocked:true}}]});
      document.querySelector('#status')!.textContent='失败条件已保存';
    });
    void read();
  `;
  files['server/index.ts']=`
    export function handle({operation,rows,input}:any){return {rows:operation==='read'?rows:input.rows};}
    export function inventoryRollup({rows,input}:any){
      if(rows.some((row:any)=>row.id==='condition'&&row.data.blocked))throw new Error('库存汇总暂不可用');
      const total=(rows.find((row:any)=>row.id==='rollup')?.data.total??0)+input.delta;
      const next=[...rows.filter((row:any)=>row.id!=='rollup'),{id:'rollup',collection:'inventory-summary',data:{total}}];
      return {rows:next,data:{total}};
    }
  `;
  artifact.workspace.routes=[{method:'POST',path:route,handler:'inventoryRollup',mode:'write',
    input:{delta:'integer'},output:{total:'integer'},probe:{input:{delta:1},rows:[]}}];
  artifact.workspace.jobs=[{id:key,name:title,cron:'0 8 * * *',timeZone:'UTC',method:'POST',path:route,input:{delta:version===1?1:10}}];
  return artifact;
}
async function send(page,method,path,button,status=202){
  const [response]=await Promise.all([
    page.waitForResponse(reply=>reply.request().method()===method&&new URL(reply.url()).pathname.endsWith(path)),
    button.click(),
  ]);
  if(response.status()!==status)throw Error('APP_JOB_HTTP_'+response.status());
  return response.json();
}
async function built(h,task){
  const row=await waitFor(async()=>{
    const {rows:[row]}=await h.pool.query('SELECT phase,error_code,output_version FROM tasks WHERE id=$1',[task]);
    if(row?.phase==='failed')throw Error(row.error_code||'APP_JOB_BUILD_FAILED');
    return row?.phase==='succeeded'?row:false;
  },'应用任务完成',90000);
  return row.output_version;
}
async function launch(page,version){
  await page.getByRole('button',{name:'预览',exact:true}).click();
  await frame(page).getByRole('heading',{name:'库存后台 · V'+version,exact:true}).waitFor();
  return send(page,'POST','/releases',page.getByRole('button',{name:'发布此版本'}));
}
async function total(page,value){
  await frame(page).locator('#total').filter({hasText:new RegExp('^累计 '+value+'$')}).waitFor();
}
async function due(h,project,when){
  const answer=await h.pool.query('UPDATE app_job_schedules SET next_at=$3 WHERE project_id=$1 AND job_key=$2',[project,key,when]);
  assert.equal(answer.rowCount,1);
}
async function publishedTotal(h,project){
  const {rows:[state]}=await h.pool.query("SELECT rows FROM app_data WHERE project_id=$1 AND environment='published'",[project]);
  return state?.rows.find(item=>item.id==='rollup')?.data.total??0;
}

let database,h,worker,stopGate,step='通过对话生产后台任务清单并检查发布边界';
const checked=[],evidence={};
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const provider=await h.modelServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const input=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const context=JSON.parse(input.messages[1].content);
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({id:'app-job-fixture-'+randomUUID(),choices:[{message:{content:JSON.stringify(workspace(context.requirement===update?2:1))}}]}));
  });
  const workerEnv={OPENAI_BASE_URL:provider,OPENAI_MODEL:'app-job-fixture'};
  worker=await h.worker(workerEnv);
  const studio=await h.browser.newPage({viewport:{width:1440,height:960},acceptDownloads:true});
  studio.setDefaultTimeout(20000);
  studio.on('dialog',dialog=>void dialog.accept());
  await studio.goto(h.origin);
  await login(studio,h.credential);
  await studio.getByLabel('描述你的应用').fill(prompt);
  const initial=await send(studio,'POST','/api/projects',studio.getByRole('button',{name:'开始构建',exact:true}));
  evidence.project=initial.projectId;
  evidence.first=await built(h,initial.taskId);
  await studio.getByRole('button',{name:'后台任务',exact:true}).click();
  await panel(studio).getByText('工作台 V1 的计划',{exact:true}).waitFor();
  await panel(studio).getByText(title,{exact:true}).waitFor();
  assert.equal(await panel(studio).getByRole('button',{name:'手动运行'}).count(),0);
  const {rows:[before]}=await h.pool.query('SELECT count(*)::int AS count FROM app_job_runs WHERE project_id=$1',[initial.projectId]);
  assert.equal(before.count,0);
  await built(h,(await launch(studio,1)).taskId);
  const address=await studio.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  const live=await h.browser.newPage();
  await live.goto(address);
  await login(live,h.credential);
  await total(live,0);
  const reserved=await live.evaluate(project=>fetch('/api/projects/'+project+'/app-jobs').then(reply=>reply.status),initial.projectId);
  assert.equal(reserved,404);
  checked.push('model-can-declare-a-job-that-remains-dormant-before-publish','published-sessions-cannot-operate-the-studio-job-manager');

  step='到点自动执行并对计划时段去重';
  const slot=new Date(Math.floor(Date.now()/1000)*1000-3000);
  await due(h,initial.projectId,slot);
  const scheduled=await waitFor(async()=>(await h.pool.query(
    "SELECT id FROM app_job_runs WHERE project_id=$1 AND trigger='scheduled'",[initial.projectId])).rows[0],'已到期计划入队');
  const completed=await phase(h,scheduled.id,'succeeded');
  assert.deepEqual(completed.result,{total:1});
  await live.reload();
  await total(live,1);
  await total(studio,0);
  await due(h,initial.projectId,slot);
  await waitFor(async()=>{
    const {rows:[job]}=await h.pool.query('SELECT next_at FROM app_job_schedules WHERE project_id=$1 AND job_key=$2',[initial.projectId,key]);
    return +job.next_at>+slot;
  },'同一计划时段去重后推进');
  const {rows:[duplicates]}=await h.pool.query('SELECT count(*)::int AS count FROM app_job_runs WHERE project_id=$1 AND scheduled_at=$2',[initial.projectId,slot]);
  assert.equal(duplicates.count,1);
  assert.equal(await publishedTotal(h,initial.projectId),1);
  checked.push('due-job-runs-without-an-app-browser-request-and-writes-only-published-data','scheduled-slot-is-consumed-once');

  step='暂停未来执行，允许手动任务跨 Worker 重启执行';
  await studio.getByRole('button',{name:'后台任务',exact:true}).click();
  await send(studio,'PATCH','/app-jobs/'+key,card(studio).getByRole('button',{name:'暂停',exact:true}),200);
  await card(studio).getByText('已暂停',{exact:true}).waitFor();
  await stop(worker);
  worker=null;
  const manual=await send(studio,'POST','/app-jobs/'+key+'/runs',card(studio).getByRole('button',{name:'手动运行',exact:true}));
  assert.equal(manual.phase,'queued');
  worker=await h.worker(workerEnv);
  assert.deepEqual((await phase(h,manual.id,'succeeded')).result,{total:2});
  await card(studio).getByText('成功',{exact:true}).waitFor();
  await card(studio).getByRole('button',{name:'启用',exact:true}).waitFor();
  assert.equal(await publishedTotal(h,initial.projectId),2);
  checked.push('paused-schedule-stays-paused-while-explicit-manual-run-is-accepted','queued-manual-run-survives-worker-restart');

  step='旧版本执行期间更新，丢弃旧结果并沿用暂停设置';
  await studio.locator('#change').fill(update);
  const change=await send(studio,'POST','/builds',studio.getByRole('button',{name:'提交需求',exact:true}));
  evidence.second=await built(h,change.taskId);
  await frame(studio).getByRole('heading',{name:'库存后台 · V2',exact:true}).waitFor();
  await studio.getByRole('button',{name:'后台任务',exact:true}).click();
  stopGate=h.holdNextRoute(route);
  const stale=await send(studio,'POST','/app-jobs/'+key+'/runs',card(studio).getByRole('button',{name:'手动运行',exact:true}));
  await Promise.race([stopGate.entered,waitFor(()=>false,'发布前旧版本已到达 Runner',10000)]);
  await built(h,(await launch(studio,2)).taskId);
  assert.equal((await phase(h,stale.id,'skipped')).error_code,'APP_JOB_RELEASE_CHANGED');
  stopGate.release();
  stopGate=null;
  await studio.getByRole('button',{name:'后台任务',exact:true}).click();
  await card(studio).getByText('已暂停',{exact:true}).waitFor();
  const v2=await send(studio,'POST','/app-jobs/'+key+'/runs',card(studio).getByRole('button',{name:'手动运行',exact:true}));
  assert.deepEqual((await phase(h,v2.id,'succeeded')).result,{total:12});
  await live.reload();
  await total(live,12);
  checked.push('publishing-while-a-job-is-running-fences-the-previous-generation-write','new-version-runs-new-code-and-preserves-the-pause-setting');

  step='同一地址回滚后执行旧任务，并记录实际后端失败';
  await studio.getByRole('button',{name:'历史',exact:true}).click();
  const old=studio.locator('.versions article').filter({has:studio.getByText('V1',{exact:true})});
  await built(h,(await send(studio,'POST','/releases',old.getByRole('button',{name:'回滚线上',exact:true}))).taskId);
  assert.equal(await studio.getByRole('link',{name:'打开线上应用'}).getAttribute('href'),address);
  await studio.getByRole('button',{name:'后台任务',exact:true}).click();
  const reverted=await send(studio,'POST','/app-jobs/'+key+'/runs',card(studio).getByRole('button',{name:'手动运行',exact:true}));
  assert.deepEqual((await phase(h,reverted.id,'succeeded')).result,{total:13});
  await live.reload();
  await total(live,13);
  await frame(live).getByRole('button',{name:'设置任务失败条件',exact:true}).click();
  await frame(live).getByRole('status').filter({hasText:'失败条件已保存'}).waitFor();
  const failed=await send(studio,'POST','/app-jobs/'+key+'/runs',card(studio).getByRole('button',{name:'手动运行',exact:true}));
  assert.ok((await phase(h,failed.id,'failed')).error);
  assert.equal(await publishedTotal(h,initial.projectId),13);
  await card(studio).locator('.app-job-history li').filter({hasText:'失败'}).first().waitFor();
  await h.pool.query(`INSERT INTO app_job_runs(id,project_id,job_key,version_id,generation,trigger,request_key,requested_at,phase,error)
    SELECT gen_random_uuid(),$1,$2,$3,1,'manual',gen_random_uuid(),now()-n*interval '1 day','failed','分页验收记录 '||n
    FROM generate_series(1,45) AS n`,[initial.projectId,key,evidence.first]);
  await card(studio).getByRole('button',{name:'更早记录',exact:true}).click();
  await card(studio).getByText('分页验收记录 45',{exact:true}).waitFor();
  await card(studio).getByRole('button',{name:'较新记录',exact:true}).click();
  await card(studio).locator('.app-job-history li').filter({hasText:'失败'}).first().waitFor();
  await studio.screenshot({path:join(h.evidence,'app-job-history.png')});
  checked.push('rollback-restores-the-earlier-job-without-replacing-data-or-address','failed-handler-preserves-data-and-is-visible-in-history',
    'run-history-can-page-to-older-records-and-return-to-the-current-page');

  step='验证 ZIP 保存计划定义和下线后暂停执行';
  await studio.getByRole('button',{name:'源码',exact:true}).click();
  const [download]=await Promise.all([studio.waitForEvent('download'),studio.getByRole('link',{name:'下载项目',exact:true}).click()]);
  const archive=unzipSync(await readFile(await download.path()));
  const manifest=JSON.parse(Buffer.from(archive['atoms-project.json']));
  assert.deepEqual(manifest.jobs,workspace(2).workspace.jobs);
  await studio.getByRole('button',{name:'发布',exact:true}).click();
  await built(h,(await send(studio,'POST','/releases',studio.getByRole('button',{name:'下线应用',exact:true}))).taskId);
  await studio.getByRole('button',{name:'后台任务',exact:true}).click();
  await card(studio).getByText('当前版本未启用',{exact:true}).waitFor();
  assert.equal(await card(studio).getByRole('button',{name:'手动运行',exact:true}).count(),0);
  assert.equal(await publishedTotal(h,initial.projectId),13);
  checked.push('zip-retains-versioned-schedule-declarations','unpublishing-keeps-history-and-stops-future-scheduling');
  const report=await h.record({target:'application-jobs',status:'passed',checked,evidence,notCovered:['real-model','production-runsc','standalone-zip-scheduling']});
  console.log('应用后台任务验收通过 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,75}$/.test(error.message)?error.message:error.name;
  await h?.record({target:'application-jobs',status:'failed',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/application-jobs\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  stopGate?.release();
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
}
