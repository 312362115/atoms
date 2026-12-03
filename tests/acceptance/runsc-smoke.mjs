import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {demoBudget} from './demo-fixtures.mjs';
import {login,stop} from './flow.mjs';
import {measureSessionReads} from './capacity-probe.mjs';

const caddy=process.argv.includes('--caddy');
const sessionName='__Host-atoms-session';

async function accepted(page,suffix,click) {
  const awaited=page.waitForResponse(response =>
    response.request().method()==='POST' && new URL(response.url()).pathname.endsWith(suffix));
  await click();
  const response=await awaited;
  assert.equal(response.status(),202,'受理失败');
  return response.json();
}

async function succeeded(h,id) {
  const task=await waitFor(async()=>{
    const {rows:[row]}=await h.pool.query(
      "SELECT phase,output_version,error_code,error FROM tasks WHERE id=$1 AND phase IN ('succeeded','failed','cancelled')",
      [id]);
    return row||false;
  },'runsc fixture 任务',50000);
  assert.equal(task.phase,'succeeded',task.error||task.error_code||'runsc 任务检查失败');
  return task;
}

async function edit(frame,name,unitPrice,cents) {
  await frame.getByRole('button',{name:'新增预算'}).click();
  const row=frame.locator('[data-atoms-row]').last();
  await row.locator('[data-atoms-field="name"]').fill(name);
  await row.locator('[data-atoms-field="quantity"]').fill('2');
  await row.locator('[data-atoms-field="unitPrice"]').fill(unitPrice);
  await frame.locator('[data-atoms-save-status]').filter({hasText:'已保存'}).waitFor();
  await frame.locator('[data-atoms-total]').filter({hasText:cents}).waitFor();
}

async function verifyProxy(h,desktop,preview,address,projectId) {
  const check=async (url,path,status,options)=>
    assert.equal((await h.requestLocalHttps(url,path,options)).status,status);
  await check(h.origin,'/health/ready',200);
  await check(h.origin,'/api/bootstrap',401);
  await check(preview,'/api/bootstrap',404);
  await check(preview,new URL(preview).pathname,200);
  await check(address,'/api/live',401);
  const studioCookie=(await desktop.context().cookies(h.origin)).find(cookie=>cookie.name===sessionName);
  assert.ok(studioCookie?.secure && studioCookie.httpOnly);
  await check(address,'/api/live',401,{headers:{cookie:sessionName+'='+studioCookie.value}});
  const target=new URL(address);
  assert.equal(target.port,'');
  h.events.push({check:'caddy-private-ca-and-three-origins',status:'passed',
    hostnames:[new URL(h.origin).hostname,new URL(preview).hostname,target.hostname],
    browserCertificatePinning:false,studioReady:200,previewFrame:200,previewApi:404,
    applicationAnonymous:401,studioSessionOnApplication:401});

  const cookies=[];
  for(let i=0;i<4;i++){
    const session=await h.requestLocalHttps(address,'/api/session',{body:h.credential});
    assert.equal(session.status,200);
    const raw=session.headers['set-cookie']?.find(value=>value.startsWith(sessionName+'='));
    assert.ok(raw?.includes('; Secure')&&raw.includes('; HttpOnly'),'生产会话 cookie 属性异常');
    cookies.push(raw.split(';')[0]);
  }
  const bootstrap=await h.requestLocalHttps(address,'/api/bootstrap',{headers:{cookie:cookies[0]}});
  assert.equal(bootstrap.status,200);
  const {mode,project}=JSON.parse(bootstrap.body);
  assert.equal(mode,'published');
  assert.equal(project.id,projectId);
  const probe=()=>measureSessionReads(async cookie=>{
    const response=await h.requestLocalHttps(address,'/api/runtime/'+projectId,{headers:{cookie},
      body:{version:project.version,generation:project.generation,operation:'read'}});
    return response.status;
  },cookies);
  const startedAt=new Date().toISOString();
  const result=await probe();
  h.events.push({...result,startedAt,finishedAt:new Date().toISOString(),parallelBuilds:0});
  assert.equal(result.status,'passed','runsc 私有 HTTPS 四会话容量未达标');

  const builds=await Promise.all([1,2].map(async number=>{
    const start=performance.now();
    const response=await h.requestLocalHttps(h.origin,'/api/projects',{headers:{
      cookie:sessionName+'='+studioCookie.value,'Idempotency-Key':randomUUID()},
      body:{prompt:'并行 runsc 容量预算 '+number,example:'budget'}});
    const admissionMs=Math.round(performance.now()-start);
    assert.equal(response.status,202,'并行任务受理失败');
    return {...JSON.parse(response.body),admissionMs};
  }));
  const ids=builds.map(build=>build.taskId);
  const phases=await waitFor(async()=>{
    const {rows}=await h.pool.query('SELECT phase FROM tasks WHERE id=ANY($1::uuid[]) ORDER BY id',[ids]);
    return rows.length===2 && rows.every(row=>row.phase==='checking');
  },'两个 runsc 构建同时进入候选检查',12000);
  assert.ok(phases);
  const overlapStarted=new Date();
  const underBuilds=await probe();
  const overlapFinished=new Date();
  await Promise.all(ids.map(id=>succeeded(h,id)));
  const {rows:windows}=await h.pool.query(`SELECT task_id AS "taskId",
    min(created_at) FILTER (WHERE phase='checking') AS "checkingAt",
    min(created_at) FILTER (WHERE phase='saving') AS "savingAt"
    FROM task_events WHERE task_id=ANY($1::uuid[]) GROUP BY task_id ORDER BY task_id`,[ids]);
  const overlapped=windows.length===2 && windows.every(window=>window.checkingAt && window.savingAt &&
    window.checkingAt<=overlapStarted && window.savingAt>=overlapFinished);
  h.events.push({...underBuilds,check:'published-budget-reads-during-two-runsc-builds',parallelBuilds:2,
    startedAt:overlapStarted,finishedAt:overlapFinished,overlapped,windows,builds});
  assert.ok(overlapped,'容量采样未完整落在两项候选检查的共同窗口');
  assert.equal(underBuilds.status,'passed','两个候选检查期间四会话容量未达标');
}

async function smoke(h) {
  const seed=await h.modelServer(async(req,res)=>{
    for await (const _chunk of req) { /* Consume the synthetic model request. */ }
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({id:'runsc-smoke-'+randomUUID(),choices:[{message:{content:JSON.stringify(demoBudget(1))}}]}));
  });
  const worker=await h.worker({OPENAI_BASE_URL:seed,OPENAI_API_KEY:'runsc-smoke-fixture',OPENAI_MODEL:'runsc-smoke-fixture'});
  const desktop=await h.browser.newPage({viewport:{width:1280,height:800}});
  desktop.setDefaultTimeout(17000);
  let mobile;
  try {
    desktop.on('dialog',dialog=>void dialog.accept());
    await desktop.goto(h.origin);
    await login(desktop,h.credential);
    await desktop.getByRole('button',{name:'试试活动预算台'}).click();
    const build=await accepted(desktop,'/api/projects',()=>desktop.getByRole('button',{name:'开始构建'}).click());
    const version=await succeeded(h,build.taskId);
    const frame=desktop.frameLocator('iframe[title="应用预览"]');
    await frame.getByRole('heading',{name:'预算测试产物 V1'}).waitFor();
    await edit(frame,'工作台 runsc 样本','22.22','¥44.44');
    const iframeSrc=await desktop.locator('iframe[title="应用预览"]').getAttribute('src');
    assert.equal(new URL(iframeSrc).protocol,'https:');
    assert.notEqual(new URL(iframeSrc).origin,new URL(h.origin).origin);
    const publish=await accepted(desktop,'/releases',()=>desktop.getByRole('button',{name:'发布此版本'}).click());
    assert.equal((await succeeded(h,publish.taskId)).output_version,version.output_version);
    const address=await desktop.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
    assert.equal(new URL(address).protocol,'https:');
    assert.notEqual(new URL(address).origin,new URL(h.origin).origin);

    mobile=await h.browser.newPage({viewport:{width:390,height:780}});
    mobile.setDefaultTimeout(17000);
    await mobile.goto(address);
    await login(mobile,h.credential);
    const deployed=mobile.frameLocator('iframe[title="应用预览"]');
    await deployed.locator('[data-atoms-total]').filter({hasText:'¥0.00'}).waitFor();
    await edit(deployed,'发布 runsc 样本','9.99','¥19.98');
    await mobile.reload();
    await deployed.locator('[data-atoms-total]').filter({hasText:'¥19.98'}).waitFor();
    const {rows}=await h.pool.query('SELECT environment,rows FROM app_data WHERE project_id=$1 ORDER BY environment',[build.projectId]);
    assert.deepEqual(rows.map(row=>[row.environment,row.rows.map(line=>line.name)]),[
      ['preview',['工作台 runsc 样本']],['published',['发布 runsc 样本']],
    ]);
    await mobile.screenshot({path:join(h.evidence,'runsc-published-smoke.png')});
    h.events.push({check:'runsc-private-budget-smoke',status:'passed',projectId:build.projectId,
      buildTask:build.taskId,publishTask:publish.taskId,versionId:version.output_version,
      browserWidths:[1280,390],previewTotalCents:4444,publishedTotalCents:1998,
      separatePreviewOrigin:true,publishedReload:true,isolatedPostgresBudgets:true});
    if(caddy)await verifyProxy(h,desktop,iframeSrc,address,build.projectId);
  } finally {
    await mobile?.close();
    await desktop.close();
    await stop(worker);
  }
}

let isolated,harness;
try {
  if (process.platform!=='linux' || process.env.ATOMS_ACCEPTANCE_SANDBOX!=='runsc') {
    throw new Error('定向验收要求专用 Linux 来宾和 ATOMS_ACCEPTANCE_SANDBOX=runsc');
  }
  isolated=await startDedicatedPostgres();
  harness=await createHarness('fixture',{databaseUrl:isolated.databaseUrl,caddy});
  await smoke(harness);
  const path=await harness.record({status:'passed',target:'runsc-smoke',checks:harness.events,
    notCovered:['real-model','production-deployed-domains-and-trust-chain','production-host-capacity','off-host-WAL-PITR']});
  console.log('runsc 私有 fixture 验收通过。脱敏报告：'+path);
} catch(error) {
  let message=String(error.message||'runsc 验收中断');
  for(const privateValue of [harness?.credential.username,harness?.credential.password,isolated?.databaseUrl]){
    if(privateValue)message=message.replaceAll(privateValue,'[redacted]');
  }
  const path=await harness?.record({status:'failed',target:'runsc-smoke',checks:harness.events,error:message}).catch(()=>null);
  if(path)console.error('runsc 脱敏报告：'+path);
  console.error(message);
  process.exitCode=1;
} finally {
  try{await harness?.destroy();}catch{console.error('验收进程清理失败');process.exitCode=1;}
  try{await isolated?.cleanup();}catch{console.error('隔离数据库清理失败');process.exitCode=1;}
}
