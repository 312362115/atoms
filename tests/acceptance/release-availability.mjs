import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace} from './workspace-fixtures.mjs';

const route='/stock-rollup';
const job='availability-rollup',other='nightly-rollup';
const jobTitle='整理线上库存',otherTitle='晚间库存整理';
const secondPrompt='给库存页加上新标题';
const app=page=>page.frameLocator('iframe[title="应用预览"]');
const jobs=page=>page.getByRole('region',{name:'应用后台任务'});
const jobCard=(page,name)=>jobs(page).getByRole('article').filter({has:page.getByRole('heading',{name,exact:true})});
const release=page=>page.getByRole('region',{name:'发布',exact:true});

function artifact(number){
  const source=structuredClone(fullWorkspace);
  const {files}=source.workspace;
  files['index.html']=`<main><h1>库存运行 · V${number}</h1><p id="total"></p><button id="add">增加库存</button><output role="status" id="result"></output></main>`;
  files['src/index.tsx']=`
    const atoms=(window as any).Atoms;
    const total=document.querySelector('#total')!;
    const button=document.querySelector('#add')!;
    const result=document.querySelector('#result')!;
    let revision=0;
    async function read(){
      const data=await atoms.request('read');revision=data.revision;
      total.textContent='库存 '+(data.rows.find((row:any)=>row.id==='stock')?.data.total??0);
    }
    button.addEventListener('click',async()=>{
      try{await atoms.call('POST','${route}',{delta:1},{revision});await read();result.textContent='已更新库存';}
      catch(error){result.textContent=String(error);}
    });
    void read();`;
  files['server/index.ts']=`
    export function handle({operation,rows,input}:any){return {rows:operation==='read'?rows:input.rows};}
    export function rollup({rows,input}:any){
      const total=(rows.find((row:any)=>row.id==='stock')?.data.total??0)+input.delta;
      return {rows:[{id:'stock',collection:'inventory',data:{total}}],data:{total}};
    }`;
  source.workspace.routes=[{method:'POST',path:route,handler:'rollup',mode:'write',input:{delta:'integer'},output:{total:'integer'},
    probe:{input:{delta:1},rows:[]}}];
  source.workspace.jobs=[{id:job,name:jobTitle,cron:'0 7 * * *',timeZone:'UTC',method:'POST',path:route,input:{delta:3}},
    {id:other,name:otherTitle,cron:'0 22 * * *',timeZone:'UTC',method:'POST',path:route,input:{delta:5}}];
  return source;
}

async function action(page,method,path,button,status=202){
  const [response]=await Promise.all([page.waitForResponse(reply=>reply.request().method()===method&&
    new URL(reply.url()).pathname.endsWith(path)),button.click()]);
  const data=await response.json();
  if(response.status()!==status)throw Error(data.code??'AVAILABILITY_HTTP_'+response.status());
  return data;
}

async function finish(h,id){
  const row=await waitFor(async()=>(await h.pool.query(`SELECT phase,error_code,output_version FROM tasks
    WHERE id=$1 AND phase IN ('succeeded','failed','cancelled')`,[id])).rows[0],'发布状态验收任务终态',70000);
  if(row.phase!=='succeeded')throw Error(row.error_code??'AVAILABILITY_TASK_FAILED');
  return row.output_version;
}

async function inventory(page,total){
  await app(page).getByText('库存 '+total,{exact:true}).waitFor();
}

async function change(page,paused){
  return action(page,'PATCH','/availability',release(page).getByRole('button',{name:paused?'暂停应用':'恢复运行',exact:true}),200);
}

let database,h,worker,gate,step='启动独立验收环境';
const checked=[],evidence={};
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const provider=await h.modelServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks));
    const output=artifact(body.messages.some(message=>typeof message.content==='string'&&message.content.includes(secondPrompt))?2:1);
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(output)}}]}));
  });
  worker=await h.worker({OPENAI_BASE_URL:provider,OPENAI_MODEL:'app-availability-fixture'});
  const studio=await h.browser.newPage({viewport:{width:1440,height:960}});
  studio.setDefaultTimeout(24000);
  studio.on('dialog',dialog=>{if(dialog.type()==='confirm')void dialog.accept();else void dialog.dismiss();});
  await studio.goto(h.origin);
  await login(studio,h.credential);
  const liveState=async id=>(await h.pool.query('SELECT published_version,published_paused_at,generation FROM projects WHERE id=$1',[id])).rows[0];

  step='发布应用并保存已有业务数据';
  await studio.getByLabel('描述你的应用').fill('制作库存页面和后台任务，用于暂停恢复验收');
  const created=await action(studio,'POST','/api/projects',studio.getByRole('button',{name:'开始构建',exact:true}));
  const id=created.projectId;
  const v1=await finish(h,created.taskId);
  evidence.project=id;
  await app(studio).getByRole('heading',{name:'库存运行 · V1',exact:true}).waitFor();
  const published=await action(studio,'POST','/releases',studio.getByRole('button',{name:'发布此版本',exact:true}));
  assert.equal(await finish(h,published.taskId),v1);
  const address=await studio.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  await studio.getByRole('button',{name:'后台任务',exact:true}).click();
  await action(studio,'PATCH','/app-jobs/'+other,jobCard(studio,otherTitle).getByRole('button',{name:'暂停',exact:true}),200);
  const live=await h.browser.newPage({viewport:{width:390,height:850}});
  await live.goto(address);
  await login(live,h.credential);
  await inventory(live,0);
  await app(live).getByRole('button',{name:'增加库存',exact:true}).click();
  await inventory(live,1);
  const origin=new URL(address).origin;
  const cookies=(await live.context().cookies(address)).map(item=>item.name+'='+item.value).join('; ');
  const pauseCookie={headers:{Cookie:cookies}};

  step='暂停期间阻止在途写入、重新访问和应用文件请求';
  gate=h.holdNextRoute(route);
  const inFlight=live.waitForResponse(reply=>reply.request().method()==='POST'&&
    new URL(reply.url()).pathname==='/api/runtime/'+id&&reply.request().postDataJSON()?.route?.path===route);
  await app(live).getByRole('button',{name:'增加库存',exact:true}).click();
  await Promise.race([gate.entered,waitFor(()=>false,'线上写入到达隔离运行器',10000)]);
  await studio.getByRole('button',{name:'发布',exact:true}).click();
  const paused=await change(studio,true);
  assert.equal(paused.generation,2);
  assert.equal((await liveState(id)).published_version,v1);
  gate.release();gate=null;
  const denied=await inFlight;
  assert.equal(denied.status(),409);
  assert.equal((await denied.json()).code,'RELEASE_CHANGED');
  const {rows:[saved]}=await h.pool.query("SELECT rows FROM app_data WHERE project_id=$1 AND environment='published'",[id]);
  assert.equal(saved.rows[0].data.total,1);
  await live.bringToFront();
  await live.getByRole('heading',{name:'应用已暂停',exact:true}).waitFor();
  assert.equal(await live.locator('iframe[title="应用预览"]').count(),0);
  const pausedLive=await h.requestLocalHttps(origin,'/api/live',pauseCookie);
  assert.equal(pausedLive.status,503);
  assert.equal(JSON.parse(pausedLive.body).code,'APP_PAUSED');
  const object=await h.requestLocalHttps(origin,'/api/runtime/'+id+'/storage/buckets/uploads?version='+v1+'&generation=2',pauseCookie);
  assert.equal(JSON.parse(object.body).code,'APP_PAUSED');
  const staleReplay=await studio.evaluate(async({id,version})=>{
    const result=await fetch('/api/projects/'+id+'/availability',{method:'PATCH',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({paused:true,version,generation:1})});
    return {status:result.status,generation:(await result.json()).generation};
  },{id,version:v1});
  assert.deepEqual(staleReplay,{status:200,generation:2});
  checked.push('pause-preserves-release-and-fences-an-in-flight-data-write','browser-replaces-loaded-app-with-paused-state',
    'paused-app-refuses-live-document-and-file-api-while-keeping-original-address','same-pause-request-can-be-retried-idempotently');

  step='暂停时继续开发和发布，后台计划及开关保留';
  await studio.getByRole('button',{name:'后台任务',exact:true}).click();
  await jobs(studio).getByText(/线上应用已暂停/).waitFor();
  assert.equal(await jobCard(studio,jobTitle).getByRole('button',{name:'手动运行',exact:true}).isDisabled(),true);
  const direct=await studio.evaluate(async({id,job,key})=>{
    const response=await fetch('/api/projects/'+id+'/app-jobs/'+job+'/runs',{method:'POST',
      headers:{'Content-Type':'application/json','Idempotency-Key':key},body:'{}'});
    return {status:response.status,code:(await response.json()).code};
  },{id,job,key:randomUUID()});
  assert.deepEqual(direct,{status:409,code:'APP_PAUSED'});
  const {rows:held}=await h.pool.query('SELECT job_key,enabled,next_at FROM app_job_schedules WHERE project_id=$1 ORDER BY job_key',[id]);
  assert.equal(held.length,2);assert.ok(held.every(item=>item.next_at===null));
  assert.ok(held.find(item=>item.job_key===job).enabled);
  assert.equal(held.find(item=>item.job_key===other).enabled,false);

  await studio.locator('#change').fill(secondPrompt);
  const revised=await action(studio,'POST','/builds',studio.getByRole('button',{name:'提交需求',exact:true}));
  const v2=await finish(h,revised.taskId);
  await studio.getByRole('button',{name:'预览',exact:true}).click();
  await app(studio).getByRole('heading',{name:'库存运行 · V2',exact:true}).waitFor();
  await inventory(studio,0);
  const promoted=await action(studio,'POST','/releases',studio.getByRole('button',{name:'发布此版本',exact:true}));
  assert.equal(await finish(h,promoted.taskId),v2);
  const staged=await liveState(id);
  assert.equal(staged.published_version,v2);assert.ok(staged.published_paused_at);
  await h.restartApi();
  await live.reload();
  await live.getByRole('heading',{name:'应用已暂停',exact:true}).waitFor();
  await studio.getByRole('button',{name:'发布',exact:true}).click();
  await release(studio).getByText('已暂停 · V2',{exact:true}).waitFor();
  await studio.setViewportSize({width:390,height:850});
  await studio.getByRole('button',{name:'应用与源码',exact:true}).click();
  await release(studio).getByRole('button',{name:'恢复运行',exact:true}).waitFor();
  await studio.screenshot({path:join(h.evidence,'paused-release-mobile.png')});
  await studio.setViewportSize({width:1440,height:960});
  checked.push('jobs-cannot-start-and-their-individual-enabled-settings-survive-pause',
    'preview-remains-available-and-updating-while-paused-preserves-the-pause','paused-state-survives-api-restart');

  step='按原地址恢复版本和数据，重新安排已启用的任务';
  const resumed=await change(studio,false);
  assert.equal(resumed.generation,4);
  assert.equal(await studio.getByRole('link',{name:'打开线上应用'}).getAttribute('href'),address);
  await live.bringToFront();
  await app(live).getByRole('heading',{name:'库存运行 · V2',exact:true}).waitFor();
  await inventory(live,1);
  const oldGeneration=await h.requestLocalHttps(origin,'/api/runtime/'+id,{headers:{Cookie:cookies},
    body:{operation:'read',version:v2,generation:3,input:{}}});
  assert.equal(JSON.parse(oldGeneration.body).code,'RELEASE_CHANGED');
  const {rows:restored}=await h.pool.query('SELECT job_key,enabled,next_at,generation FROM app_job_schedules WHERE project_id=$1 ORDER BY job_key',[id]);
  assert.ok(restored.every(item=>item.generation===4));
  assert.ok(restored.find(item=>item.job_key===job).next_at>Date.now());
  assert.equal(restored.find(item=>item.job_key===other).next_at,null);
  await release(studio).getByText('恢复运行 V2',{exact:true}).waitFor();
  checked.push('resume-restores-the-same-address-and-data-and-rejects-old-generations',
    'enabled-jobs-get-a-new-future-slot-and-disabled-jobs-stay-disabled');

  step='暂停运行中的后台任务，再下线和重新发布';
  await studio.getByRole('button',{name:'后台任务',exact:true}).click();
  gate=h.holdNextRoute(route);
  const running=await action(studio,'POST','/app-jobs/'+job+'/runs',jobCard(studio,jobTitle).getByRole('button',{name:'手动运行',exact:true}));
  await Promise.race([gate.entered,waitFor(()=>false,'后台写入到达隔离运行器',10000)]);
  await studio.getByRole('button',{name:'发布',exact:true}).click();
  await change(studio,true);
  const {rows:[skipped]}=await h.pool.query('SELECT phase,error_code FROM app_job_runs WHERE id=$1',[running.id]);
  assert.deepEqual(skipped,{phase:'skipped',error_code:'APP_PAUSED'});
  gate.release();gate=null;
  const removed=await action(studio,'POST','/releases',release(studio).getByRole('button',{name:'下线应用',exact:true}));
  await finish(h,removed.taskId);
  const unpublished=await liveState(id);
  assert.equal(unpublished.published_version,null);assert.equal(unpublished.published_paused_at,null);
  await studio.getByRole('button',{name:'预览',exact:true}).click();
  const republished=await action(studio,'POST','/releases',studio.getByRole('button',{name:'发布此版本',exact:true}));
  assert.equal(await finish(h,republished.taskId),v2);
  await live.reload();await inventory(live,1);
  assert.equal((await liveState(id)).published_paused_at,null);
  checked.push('running-job-cannot-commit-after-the-app-pauses','unpublish-clears-pause-and-republish-restores-the-original-data');
  evidence.versions={v1,v2};
  evidence.generations={initial:1,paused:paused.generation,resumed:resumed.generation};
  const path=await h.record({status:'passed',target:'published-app-availability',checked,evidence,
    notCovered:['real-model','production-runsc','production-traffic']});
  console.log('应用暂停与恢复验收通过 '+path);
}catch(error){
  const reason=/^[A-Z0-9_]{3,80}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'published-app-availability',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/release-availability\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  gate?.release();
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
}
