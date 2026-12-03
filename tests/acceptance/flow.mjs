import assert from 'node:assert/strict';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { waitFor } from './harness.mjs';
import { budgetFixture } from './fixture.mjs';
import {demoBudget} from './demo-fixtures.mjs';
import {checkBudgetCategories,checkBudgetPreview,checkPublishedBudget,expectBudgetAmount} from './budget-checks.mjs';

export function realModelEnvironment(){
  const legacy=new Set(['OPENAI_API_KEY','OPENAI_MODEL','OPENAI_BASE_URL','ATOMS_MODEL_PROFILES_FILE','ATOMS_MODEL_TOKEN_LIMIT_FIELD',
    'ATOMS_MODEL_STREAM_USAGE','ATOMS_MODEL_TOKENS_PER_HOUR','ATOMS_MODEL_COST_MICROS_PER_HOUR','ATOMS_MODEL_MAX_INPUT_TOKENS',
    'ATOMS_MODEL_INPUT_PRICE_MICROS_PER_MILLION','ATOMS_MODEL_OUTPUT_PRICE_MICROS_PER_MILLION']);
  return Object.fromEntries(Object.entries(process.env).filter(([name,value])=>value&&
    (legacy.has(name)||/^ATOMS_MODEL_KEY_[A-Z0-9_]{1,48}$/.test(name))));
}

export async function stop(proc, signal='SIGTERM') {
  if (proc.exitCode!==null || proc.signalCode!==null) return;
  const exited=once(proc,'exit');
  proc.kill(signal);
  const timer=setTimeout(()=>proc.kill('SIGKILL'),3200);
  try { await exited; } finally { clearTimeout(timer); }
}

function call(page, path, method='GET', body) {
  return page.evaluate(async ({path,method,body}) => {
    const response=await fetch(path,{method,...(body?{headers:{'content-type':'application/json'},body:JSON.stringify(body)}:{})});
    return {status:response.status};
  },{path,method,body});
}

export async function login(page, credential, wrong=false) {
  await page.getByLabel('验收账号').fill(credential.username);
  await page.getByLabel('密码').fill(wrong?'invalid-acceptance-password':credential.password);
  await page.getByRole('button',{name:'登录',exact:true}).click();
  if (wrong) await page.getByRole('alert').getByText('账号或密码不正确').waitFor();
  else await page.getByRole('button',{name:'退出',exact:true}).waitFor();
}

const terminal = new Set(['succeeded','failed','cancelled']);

async function buildModelRequests(h,ids){
  const {rows}=await h.pool.query(`SELECT id,task_id,model,stage,state,result_kind,http_status,response_hash
    FROM task_model_requests WHERE task_id=ANY($1::uuid[]) ORDER BY started_at,id`,[ids]);
  for(const task of ids){
    assert.ok(rows.some(row=>row.task_id===task&&row.stage==='build'&&row.state==='completed'&&
      row.result_kind==='answer'&&/^[a-f0-9]{64}$/.test(row.response_hash)));
  }
  return rows;
}

async function taskAfter(h, projectId, kind, seen, expected='succeeded') {
  const row=await waitFor(async()=>{
    const {rows:[latest]}=await h.pool.query(`SELECT id,phase,kind,error_code,output_version,diagnostic FROM tasks
      WHERE project_id=$1 ORDER BY created_at DESC LIMIT 1`,[projectId]);
    return latest && latest.kind===kind && !seen.has(latest.id) && terminal.has(latest.phase) ? latest : false;
  },'任务 '+kind, h.mode==='real'?160000:35000);
  seen.add(row.id);
  assert.equal(row.phase,expected,'任务 '+kind+' 终态不符');
  return row;
}

async function saveBudget(frame,name) {
  const add=frame.locator('[data-atoms-add]');
  const sdkLayout=await add.count()>0;
  if (sdkLayout) await add.first().click();
  const row=sdkLayout?frame.locator('[data-atoms-row]').last():frame;
  const nameInput=sdkLayout?row.locator('[data-atoms-field="name"]'):row.getByRole('textbox',{name:'预算名称',exact:true});
  const quantity=sdkLayout?row.locator('[data-atoms-field="quantity"]'):row.getByLabel('数量',{exact:true});
  const price=sdkLayout?row.locator('[data-atoms-field="unitPrice"]'):row.getByLabel('单价',{exact:true});
  await nameInput.fill(name);
  if (await quantity.count()) await quantity.fill('2');
  if (await price.count()) await price.fill('30');
  await frame.getByRole('button',{name:'保存预算',exact:true}).click();
  await frame.getByText('已保存',{exact:true}).waitFor({timeout:16000});
}
async function expectBudgetName(frame,name) {
  await frame.getByRole('heading',{level:1}).first().waitFor({timeout:16000});
  await waitFor(async()=>{
    if (await frame.getByText(name,{exact:true}).count()) return true;
    return frame.locator('[data-atoms-field="name"]').evaluateAll(
      (inputs,expected)=>inputs.some(input=>input.value===expected),name);
  },'已保存的预算名称',16000);
}
const firstPrompt='做一个中文活动预算台，由生成后端保存和读取预算。页面用主标题“活动预算台”，用可见标签“预算名称”、“数量”、“单价”输入一行预算。提供可点击的“保存预算”按钮，点击后调用 Atoms SDK 写入，保存成功时显示独立的“已保存”提示。重开后用可见的列表显示每一条已保存记录的预算名称。默认分类为活动。新增行保留已保存行。';
const secondPrompt='请将页面主标题改为“活动预算台 V2”，并增加分类汇总。保留预算名称、数量、单价输入和“保存预算”按钮，保留“已保存”提示，且从同一后端重新读取所有保存记录。';
const detailedSecondPrompt=secondPrompt+' 保留手机卡片布局，主标题用深蓝色 #123970。分类区域标题为“分类小计”，每项显示分类名称和金额，并标记 data-atoms-category。';

async function submitNew(page) {
  await page.getByRole('button',{name:'开始构建',exact:true}).click();
  await page.waitForURL(/\?project=/);
  return new URL(page.url()).searchParams.get('project');
}

async function missingModel(h,page) {
  const worker=await h.worker({OPENAI_API_KEY:'',OPENAI_MODEL:''});
  try {
    const seen=new Set();
    await page.getByRole('button',{name:'试试活动预算台'}).click();
    const id=await submitNew(page);
    const task=await taskAfter(h,id,'build',seen,'failed');
    assert.equal(task.error_code,'MODEL_NOT_CONFIGURED');
    await page.getByRole('alert').filter({hasText:'模型尚未配置'}).waitFor();
    await page.reload();
    await page.getByRole('alert').filter({hasText:'模型尚未配置'}).waitFor();
    assert.equal(task.output_version,null);
    h.events.push({check:'missing-model-failure-survives-reload',status:'passed',taskId:task.id});
    await page.getByRole('button',{name:'返回首页',exact:true}).click();
  } finally { await stop(worker); }
}

export async function mainFlow(h, {beforeWorkerStop,afterRelease,fixtureBudgetContract=false}={}) {
  const {browser,credential,mode,origin}=h;
  const detailedBudget=mode==='real'||fixtureBudgetContract;
  const studio=await browser.newContext({viewport:{width:1280,height:800}});
  const page=await studio.newPage();
  const pageErrors=[];
  page.on('pageerror', error=>pageErrors.push(error.name));
  page.on('dialog',dialog=>dialog.accept());
  await page.goto(origin);
  assert.equal((await call(page,'/api/bootstrap')).status,401,'未登录工作台拒绝访问');
  await login(page,credential,true);
  await login(page,credential);
  const studioCookie=(await studio.cookies(origin)).find(cookie=>cookie.name==='__Host-atoms-session');
  assert.ok(studioCookie?.secure && studioCookie.httpOnly && studioCookie.sameSite==='Strict');

  let generated=0,wrongTotals=false;
  let modelEnv;
  if (mode==='fixture') {
    await missingModel(h,page);
    const endpoint=await h.modelServer(async(req,res)=>{
      for await (const _chunk of req) { /* Consume the request without logging it. */ }
      generated++;
      res.setHeader('content-type','application/json');
      const artifact=fixtureBudgetContract?demoBudget(wrongTotals?2:generated):budgetFixture(generated);
      if(wrongTotals){
        const precise="document.querySelector('[data-atoms-total]').textContent=totals.total;";
        assert.ok(artifact.js.includes(precise));
        artifact.js=artifact.js.replace(precise,
          "const sum=rows.reduce((value,row)=>value+Number(row.quantity)*Number(row.unitPrice),0);"+
          "document.querySelector('[data-atoms-total]').textContent='¥'+(Math.round((sum+Number.EPSILON)*100)/100).toFixed(2);");
      }
      res.end(JSON.stringify({id:'local-fixture-'+generated,choices:[{message:{content:JSON.stringify(artifact)}}]}));
    });
    modelEnv={OPENAI_API_KEY:'fixture-local-only',OPENAI_MODEL:'acceptance-fixture',OPENAI_BASE_URL:endpoint};
  } else {
    modelEnv=realModelEnvironment();
  }

  const worker=await h.worker(modelEnv);
  try {
    const seen=new Set();
    const v1Title=mode==='real'?'活动预算台':fixtureBudgetContract?'预算测试产物 V1':'预算集成样本 1';
    const v2Title=mode==='real'?'活动预算台 V2':fixtureBudgetContract?'预算测试产物 V2':'预算集成样本 2';
    const input=page.getByLabel('描述你的应用');
    if(detailedBudget){
      await page.getByRole('button',{name:'试试活动预算台'}).click();
      await input.fill(await input.inputValue()+' '+firstPrompt);
    }else await input.fill(firstPrompt);
    const projectId=await submitNew(page);
    const v1=await taskAfter(h,projectId,'build',seen);
    const frame=page.frameLocator('iframe');
    await frame.getByRole('heading',{name:v1Title,exact:true}).waitFor();
    if(detailedBudget){
      const preview=await checkBudgetPreview(h,page,frame,projectId);
      h.events.push({check:'budget-preview-desktop-and-mobile',status:'passed',...preview});
    }else await saveBudget(frame,'本地验收预算');
    await page.reload();
    await expectBudgetName(frame,'本地验收预算');
    if(detailedBudget)await expectBudgetAmount(frame,'120.00');
    await page.screenshot({path:join(h.evidence,'workbench.png')});

    await page.getByRole('button',{name:'发布此版本'}).click();
    const first=await taskAfter(h,projectId,'publish',seen);
    assert.equal(first.output_version,v1.output_version);
    const link=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
    assert.ok(link?.startsWith('https://'));
    const appUrl=new URL(link);
    assert.notEqual(appUrl.hostname,new URL(origin).hostname);
    const application=await browser.newContext({viewport:{width:390,height:780}});
    const live=await application.newPage();
    live.on('pageerror', error=>pageErrors.push(error.name));
    await live.goto(link);
    assert.equal((await call(live,'/api/live')).status,401,'未登录应用拒绝访问');
    await application.addCookies([{name:studioCookie.name,value:studioCookie.value,url:link,
      secure:true,httpOnly:true,sameSite:'Strict'}]);
    assert.equal((await call(live,'/api/live')).status,401,'工作台会话不能访问应用域');
    await application.clearCookies();
    await login(live,credential);
    const appCookie=(await application.cookies(link)).find(cookie=>cookie.name==='__Host-atoms-session');
    assert.ok(appCookie?.secure && appCookie.httpOnly && appCookie.sameSite==='Strict');
    assert.ok(appCookie.value!==studioCookie.value,'应用会话独立签发');
    assert.equal((await call(live,'/api/projects/'+projectId)).status,404);
    assert.equal((await call(live,'/api/projects/'+projectId+'/versions/'+v1.output_version)).status,404);
    assert.equal((await call(live,'/api/projects/'+projectId+'/releases','POST',{operation:'unpublish'})).status,404);
    const extraneous=await browser.newContext();
    await extraneous.addCookies([{name:appCookie.name,value:appCookie.value,url:origin,
      secure:true,httpOnly:true,sameSite:'Strict'}]);
    const impersonating=await extraneous.newPage();
    await impersonating.goto(origin+'/?project='+projectId);
    assert.equal((await call(impersonating,'/api/projects/'+projectId)).status,401,'应用会话不能访问工作台域');
    await extraneous.clearCookies();
    await login(impersonating,credential);
    await impersonating.getByRole('link',{name:'打开线上应用'}).waitFor();
    await extraneous.close();

    const liveFrame=live.frameLocator('iframe');
    await liveFrame.getByRole('heading',{name:v1Title,exact:true}).waitFor();
    if(detailedBudget){
      const published=await checkPublishedBudget(h,live,liveFrame,projectId);
      h.events.push({check:'published-budget-add-edit-delete-postgres-and-reload',status:'passed',version:v1.output_version,...published});
    }else await saveBudget(liveFrame,'线上验收预算');
    await live.getByRole('button',{name:'退出',exact:true}).click();
    await live.getByRole('button',{name:'登录',exact:true}).waitFor();
    assert.equal((await call(live,'/api/live')).status,401,'未登录应用拒绝访问');
    await application.addCookies([{name:appCookie.name,value:appCookie.value,url:link,
      secure:true,httpOnly:true,sameSite:'Strict'}]);
    assert.equal((await call(live,'/api/live')).status,401,'退出后的原会话经过撤销');
    await application.clearCookies();
    await login(live,credential);
    await expectBudgetName(liveFrame,'线上验收预算');
    h.events.push({check:'https-session-boundary-and-relogin',status:'passed'});

    await page.getByLabel('描述修改').fill(detailedBudget?detailedSecondPrompt:secondPrompt);
    await page.getByRole('button',{name:'提交需求'}).click();
    const v2=await taskAfter(h,projectId,'build',seen);
    assert.notEqual(v2.output_version,v1.output_version);
    await frame.getByRole('heading',{name:v2Title,exact:true}).waitFor();
    if(detailedBudget){
      const rounding=await checkBudgetCategories(h,frame,projectId);
      assert.equal(await frame.getByRole('heading',{name:v2Title,exact:true}).evaluate(node=>getComputedStyle(node).color),'rgb(18, 57, 112)');
      h.events.push({check:'budget-iterated-per-line-rounding-and-category-balancing',status:'passed',version:v2.output_version,...rounding});
    }else if(mode==='fixture'){
      async function openVersion(number) {
        await page.getByRole('button',{name:'历史',exact:true}).click();
        const versionCard=page.locator('.versions article').filter({has:page.getByText('V'+number,{exact:true})});
        await versionCard.getByRole('button',{name:'预览',exact:true}).click();
      }
      await openVersion(1);
      await frame.getByRole('heading',{name:v1Title,exact:true}).waitFor();
      await saveBudget(frame,'历史临时预算');
      await page.getByRole('button',{name:'源码',exact:true}).click();
      await page.locator('pre').getByText(v1Title,{exact:false}).waitFor();
      await openVersion(2);
      await frame.getByRole('heading',{name:v2Title,exact:true}).waitFor();
      await frame.getByText('本地验收预算',{exact:true}).waitFor();
      assert.equal(await frame.getByText('历史临时预算',{exact:true}).count(),0);
      h.events.push({check:'history-preview-source-and-temporary-data',status:'passed'});
    }
    await live.reload();
    await liveFrame.getByRole('heading',{name:v1Title,exact:true}).waitFor();
    if (mode==='fixture') {
      h.failNextCandidate();
      await page.getByRole('button',{name:'发布此版本'}).click();
      const failed=await taskAfter(h,projectId,'publish',seen,'failed');
      assert.equal(failed.output_version,null);
      await live.reload();
      await liveFrame.getByRole('heading',{name:v1Title,exact:true}).waitFor();
      await expectBudgetName(liveFrame,'线上验收预算');
      h.events.push({check:'failed-update-keeps-live-v1',status:'passed',taskId:failed.id});
    }

    await page.getByRole('button',{name:'发布此版本'}).click();
    const update=await taskAfter(h,projectId,'publish',seen);
    assert.equal(update.output_version,v2.output_version);
    const stale=await call(live,'/api/runtime/'+projectId,'POST',{version:v1.output_version,generation:1,
      operation:'save',key:randomUUID(),input:{revision:1,rows:[]}});
    assert.equal(stale.status,409,'旧发布代次不能写入');
    await live.reload();
    await liveFrame.getByRole('heading',{name:v2Title,exact:true}).waitFor();
    await expectBudgetName(liveFrame,'线上验收预算');
    if(detailedBudget)await expectBudgetAmount(liveFrame,'70.00');
    assert.equal(await liveFrame.getByText('本地验收预算',{exact:true}).count(),0);
    await page.getByRole('button',{name:'历史',exact:true}).click();
    await page.getByRole('button',{name:'回滚线上'}).click();
    const rollback=await taskAfter(h,projectId,'rollback',seen);
    assert.equal(rollback.output_version,v1.output_version);
    await live.reload();
    await liveFrame.getByRole('heading',{name:v1Title,exact:true}).waitFor();
    await expectBudgetName(liveFrame,'线上验收预算');
    if(detailedBudget)await expectBudgetAmount(liveFrame,'70.00');
    assert.equal(new URL(live.url()).origin,appUrl.origin);
    if(detailedBudget){
      await page.getByRole('button',{name:'历史',exact:true}).click();
      const v1Card=page.locator('.versions article').filter({has:page.getByText('V1',{exact:true})});
      await v1Card.getByRole('button',{name:'恢复',exact:true}).click();
      const v3=await taskAfter(h,projectId,'restore',seen);
      await frame.getByRole('heading',{name:v1Title,exact:true}).waitFor();
      await expectBudgetName(frame,'本地验收预算');
      await expectBudgetAmount(frame,'3.47');
      assert.equal(await frame.getByRole('heading',{name:'分类小计',exact:true}).count(),0);
      await page.getByRole('button',{name:'历史',exact:true}).click();
      await page.locator('.versions article').filter({has:page.getByText('V2',{exact:true})})
        .getByRole('button',{name:'再次应用'}).click();
      const v4=await taskAfter(h,projectId,'restore',seen);
      await frame.getByRole('heading',{name:v2Title,exact:true}).waitFor();
      await expectBudgetName(frame,'本地验收预算');
      await expectBudgetAmount(frame,'3.47');
      await frame.getByRole('heading',{name:'分类小计',exact:true}).waitFor();
      const {rows:lineage}=await h.pool.query('SELECT number,id,restored_from FROM versions WHERE project_id=$1 ORDER BY number',[projectId]);
      assert.equal(lineage.length,4);
      assert.equal(lineage[2].restored_from,v1.output_version);
      assert.equal(lineage[3].restored_from,v2.output_version);
      assert.equal(lineage[2].id,v3.output_version);
      assert.equal(lineage[3].id,v4.output_version);
      h.events.push({check:'budget-restore-and-reapply',status:'passed',lineage});
    }
    await live.screenshot({path:join(h.evidence,'published-after-rollback.png')});
    const {rows:data}=await h.pool.query('SELECT environment,revision,jsonb_array_length(rows) AS row_count FROM app_data WHERE project_id=$1 ORDER BY environment',[projectId]);
    if(detailedBudget){
      assert.deepEqual(data.map(row=>[row.environment,row.row_count]),[['preview',3],['published',1]]);
      assert.ok(data.every(row=>row.revision>=4));
    }else assert.deepEqual(data,[{environment:'preview',revision:1,row_count:1},{environment:'published',revision:1,row_count:1}]);
    const {rows:calls}=await h.pool.query('SELECT task_id,state,response_hash FROM model_calls WHERE task_id=ANY($1::uuid[]) ORDER BY created_at',[ [v1.id,v2.id] ]);
    assert.equal(calls.length,2);
    assert.ok(calls.every(row=>row.state==='completed' && /^[a-f0-9]{64}$/.test(row.response_hash)));
    const modelRequests=await buildModelRequests(h,[v1.id,v2.id]);
    const {rows:releases}=await h.pool.query('SELECT operation,generation,version_id FROM releases WHERE project_id=$1 ORDER BY generation',[projectId]);
    assert.deepEqual(releases.map(row=>row.operation),['publish','publish','rollback']);
    if(mode==='fixture') assert.equal(generated,2);
    assert.deepEqual(pageErrors,[]);
    h.events.push({check:'build-preview-publish-update-rollback',status:'passed',projectId,
      buildTasks:[v1.id,v2.id],releaseTasks:[first.id,update.id,rollback.id],
      versions:[v1.output_version,v2.output_version],calls,modelRequests,releases,data});
    if(fixtureBudgetContract){
      wrongTotals=true;
      const {rows:[before]}=await h.pool.query('SELECT current_version,published_version,generation FROM projects WHERE id=$1',[projectId]);
      await page.getByLabel('描述修改').fill('验收候选只在总计舍入的错误实现');
      await page.getByRole('button',{name:'提交需求',exact:true}).click();
      const failed=await taskAfter(h,projectId,'build',seen,'failed');
      assert.equal(failed.output_version,null);
      assert.match(JSON.stringify(failed.diagnostic),/逐行舍入后的合计应为 ¥3.47/);
      const {rows:[after]}=await h.pool.query('SELECT current_version,published_version,generation FROM projects WHERE id=$1',[projectId]);
      assert.deepEqual(after,before);
      await live.reload();
      await expectBudgetAmount(liveFrame,'70.00');
      h.events.push({check:'wrong-budget-total-rejected-by-sandbox',status:'passed',taskId:failed.id,errorCode:failed.error_code,retainedRelease:after.published_version});
    }
    const scenario={h,worker,page,live,liveFrame,link,projectId,version:v1.output_version,
      generation:releases.at(-1).generation,title:v1Title,saveBudget};
    if (beforeWorkerStop) await beforeWorkerStop(scenario);
    if (afterRelease) await afterRelease(scenario);
    await application.close();
    await page.getByRole('button',{name:'退出',exact:true}).click();
    await page.getByRole('button',{name:'登录',exact:true}).waitFor();
    await studio.addCookies([{name:studioCookie.name,value:studioCookie.value,url:origin,secure:true,httpOnly:true,sameSite:'Strict'}]);
    assert.equal((await call(page,'/api/bootstrap')).status,401,'工作台旧会话已撤销');
    h.events.push({check:'workbench-reentry-and-signout',status:'passed'});

  } finally {
    await stop(worker);
    await studio.close();
  }
}

export async function recovery(h) {
  let modelCalls=0;
  const base=await h.modelServer(async(req,_res)=>{
    for await (const _chunk of req) { /* Leave the fixture call in flight. */ }
    modelCalls++;
  });
  const workerEnv={OPENAI_API_KEY:'fixture-local-only',OPENAI_MODEL:'recovery-fixture',OPENAI_BASE_URL:base};
  let worker=await h.worker(workerEnv);
  const page=await h.browser.newPage();
  try {
    await page.goto(h.origin);
    await login(page,h.credential);
    const task=await page.evaluate(async(key)=>{
      const response=await fetch('/api/projects',{method:'POST',headers:{'content-type':'application/json','idempotency-key':key},
        body:JSON.stringify({prompt:'本机验收：Worker 在模型请求进行中退出'})});
      return response.ok?response.json():null;
    },randomUUID());
    assert.ok(task);
    await waitFor(()=>modelCalls===1,'Worker 发送模型请求');
    await stop(worker,'SIGKILL');
    // Advance only this disposable task's lease and outbox clock.
    await h.pool.query("UPDATE tasks SET lease_until=now()-interval '1 second' WHERE id=$1",[task.taskId]);
    await h.pool.query("UPDATE outbox SET dispatched_at=now()-interval '46 seconds' WHERE task_id=$1",[task.taskId]);
    worker=await h.worker(workerEnv);
    const row=await waitFor(async()=>{
      const {rows:[current]}=await h.pool.query('SELECT phase,error,output_version FROM tasks WHERE id=$1',[task.taskId]);
      return current?.phase==='failed' ? current : false;
    },'Worker 恢复');
    assert.match(row.error,/结果未确认/);
    assert.equal(row.output_version,null);
    assert.equal(modelCalls,1);
    const {rows:requests}=await h.pool.query('SELECT id,state,error_code,finished_at FROM task_model_requests WHERE task_id=$1',[task.taskId]);
    assert.equal(requests.length,1);
    assert.equal(requests[0].state,'unknown');
    assert.equal(requests[0].error_code,'MODEL_RESULT_UNKNOWN');
    assert.ok(requests[0].finished_at);
    h.events.push({check:'worker-killed-and-restarted',status:'passed',taskId:task.taskId,modelCalls,
      clock:'fixture lease and outbox timestamps advanced',endState:row.phase,createdVersion:false,
      modelRequest:{id:requests[0].id,state:requests[0].state}});
  } finally {
    await stop(worker);
    await page.close();
  }
}


export async function realTemperature(h) {
  if(h.mode!=='real') throw new Error('温度换算器真实验收需要 real 模式');
  const modelEnv=realModelEnvironment();
  const worker=await h.worker(modelEnv);
  const page=await h.browser.newPage();
  try {
    await page.goto(h.origin);
    await login(page,h.credential);
    await page.getByRole('button',{name:'试试温度换算器'}).click();
    const projectId=await submitNew(page);
    const task=await taskAfter(h,projectId,'build',new Set());
    const frame=page.frameLocator('iframe');
    const celsius=frame.locator('[data-atoms-celsius]');
    const convert=frame.locator('[data-atoms-convert]');
    const result=frame.locator('[data-atoms-fahrenheit]');
    await celsius.fill('0');
    await convert.click();
    await result.filter({hasText:/\b32(?:\.0+)?\b/}).waitFor();
    await celsius.fill('-40');
    await convert.click();
    await result.filter({hasText:/-40(?:\.0+)?\b/}).waitFor();
    const {rows:[receipt]}=await h.pool.query(`SELECT c.state,c.response_hash,v.id,v.artifact->>'kind' AS kind,v.artifact->'workspace'->'files' AS files
      FROM model_calls c JOIN versions v ON v.source_task=c.task_id WHERE c.task_id=$1`,[task.id]);
    assert.ok(receipt?.state==='completed' && /^[a-f0-9]{64}$/.test(receipt.response_hash));
    assert.equal(receipt.id,task.output_version);
    assert.equal(receipt.kind,'static');
    await page.getByRole('button',{name:'源码',exact:true}).click();
    const panel=page.getByRole('region',{name:'项目源码'});
    if(receipt.files){
      const source=Object.keys(receipt.files).find(path=>/.(?:html|[jt]sx?|mjs)$/.test(path)&&receipt.files[path].includes('data-atoms-celsius'));
      assert.ok(source,'生成的换算器源码中缺少温度输入');
      await panel.getByTitle(source,{exact:true}).click();
    }else if(!await panel.locator('pre').filter({hasText:'data-atoms-celsius'}).count()){
      await panel.getByRole('button',{name:'app.js',exact:true}).click();
    }
    await panel.locator('pre').filter({hasText:'data-atoms-celsius'}).waitFor();
    const modelRequests=await buildModelRequests(h,[task.id]);
    h.events.push({check:'real-temperature-generated-and-executed',status:'passed',taskId:task.id,versionId:receipt.id,
      responseHash:receipt.response_hash,modelRequests,checks:['0°C → 32°F','−40°C → −40°F']});
  } finally {
    await stop(worker);
    await page.close();
  }
}

export async function taskControls(h) {
  const page=await h.browser.newPage();
  let worker;
  let providerStarted=0;
  let providerDisconnected=false;
  let fixtureUrl;
  async function request(path,method='GET',body={},key) {
    return page.evaluate(async({path,method,body,key})=>{
      const response=await fetch(path,{method,...(method!=='GET'?{
        headers:{'content-type':'application/json',...(key?{'Idempotency-Key':key}:{})},body:JSON.stringify(body),
      }:{})});
      return {status:response.status,body:await response.json()};
    },{path,method,body,key});
  }
  const create=async(prompt)=>{
    const result=await request('/api/projects','POST',{prompt},randomUUID());
    assert.equal(result.status,202);
    return result.body;
  };
  const route=(task)=>'/api/projects/'+task.projectId+'/tasks/'+task.taskId;
  const cancel=async(task)=>{
    const result=await request(route(task)+'/cancel','POST');
    assert.equal(result.status,200);
    return result.body.phase;
  };
  try {
    await page.goto(h.origin);
    await login(page,h.credential);
    const queued=await create('验收排队任务停止');
    assert.equal(await cancel(queued),'cancelled');
    const original=await request(route(queued));
    assert.equal(original.body.phase,'cancelled');
    assert.deepEqual(original.body.events.map(event=>event.phase),['accepted','cancelled']);

    const retryKey=randomUUID();
    const retryBody={baseVersion:null,generation:0};
    const retry=await request(route(queued)+'/retry','POST',retryBody,retryKey);
    const repeated=await request(route(queued)+'/retry','POST',retryBody,retryKey);
    assert.equal(retry.status,202);
    assert.deepEqual(retry.body,repeated.body);
    assert.equal((await request(route(retry.body))).body.retry_of,queued.taskId);
    assert.equal(await cancel(retry.body),'cancelled');

    fixtureUrl=await h.modelServer(async(req,res)=>{
      for await(const _part of req) { /* Wait until the fixture request is fully read. */ }
      providerStarted++;
      res.once('close',()=>{providerDisconnected=true;});
    });
    worker=await h.worker({OPENAI_API_KEY:'fixture-only',OPENAI_MODEL:'fixture-task-controls',OPENAI_BASE_URL:fixtureUrl});
    const active=await create('验收在途模型请求停止');
    await waitFor(()=>providerStarted===1,'模型 fixture 等待');
    assert.equal(await cancel(active),'cancelling');
    await waitFor(()=>providerDisconnected,'断开在途模型请求');
    const terminal=await waitFor(async()=>{
      const status=await request(route(active));
      return status.body.phase==='cancelled'?status.body:false;
    },'任务已停止');
    assert.equal(terminal.output_version,null);
    assert.equal(providerStarted,1);
    assert.ok(terminal.events.some(event=>event.phase==='cancelling'));
    await stop(worker);
    const resumed=await request('/api/projects/'+active.projectId+'/builds','POST',
      {prompt:'验收取消后重新提交',baseVersion:null},randomUUID());
    assert.equal(resumed.status,202);
    assert.equal(await cancel(resumed.body),'cancelled');
    h.events.push({check:'queued-and-running-task-cancellation-and-retry',status:'passed',
      tasks:[queued.taskId,retry.body.taskId,active.taskId,resumed.body.taskId],providerCalls:providerStarted});
  } finally {
    if(worker)await stop(worker);
    await page.close();
  }
}
