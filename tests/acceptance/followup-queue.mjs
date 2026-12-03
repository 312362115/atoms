import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';

const names={initial:'搭建队列验收项目',draft:'后续 A 初稿',edited:'后续 A 正稿',priority:'后续 B 优先',removed:'准备移出',
  scheduled:'定时更新验收',expiryPlan:'等待审批的第二个计划',expired:'会过期的后续任务'};
const headings={
  [names.initial]:'队列首页 V1',
  [names.priority]:'队列优先 V2',
  [names.edited]:'队列编辑 V3',
  [names.scheduled]:'队列定时 V4',
};
const reads=[];
let h,database,worker;
let step='初始化项目队列';
const checked=[];

function checkPath(response,method,suffix){
  return response.request().method()===method&&new URL(response.url()).pathname.endsWith(suffix);
}

async function requestThrough(page,method,path,click,expected=202){
  const [response]=await Promise.all([page.waitForResponse(reply=>checkPath(reply,method,path)),click()]);
  if(response.status()!==expected)throw new Error('REQUEST_HTTP_'+response.status());
  return response;
}
async function phase(id,expected){
  const row=await waitFor(async()=>{
    const {rows:[item]}=await h.pool.query('SELECT phase,base_version,output_version,error_code FROM tasks WHERE id=$1',[id]);
    return item&&(item.phase===expected||['succeeded','failed','cancelled'].includes(item.phase))?item:false;
  },'项目任务 '+expected,55000);
  if(row.phase!==expected)throw new Error(row.error_code||'TASK_PHASE_MISMATCH');
  return row;
}
async function taskExists(id){
  const result=await h.pool.query('SELECT 1 FROM tasks WHERE id=$1',[id]);
  return result.rowCount!==0;
}
function shortly(){
  const now=new Date();
  return new Date(+now+9000-now.getTimezoneOffset()*60_000).toISOString().slice(0,19);
}

try {
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const provider=await h.modelServer(async(req,res)=>{
    try {
      const chunks=[];
      for await(const chunk of req)chunks.push(chunk);
      const {messages}=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const context=JSON.parse(messages[1].content);
      const planning=messages[0].content.includes('你负责规划');
      reads.push({prompt:context.requirement,planning,base:context.base?.html??null});
      const content=planning?{title:'项目队列验收计划',summary:'依次修改标题。',steps:['完成当前版本','检查后续执行顺序'],questions:[]}:
        {kind:'static',html:'<main><h1>'+headings[context.requirement]+'</h1></main>',css:'',js:'',backend:''};
      assert.ok(planning||Object.hasOwn(headings,context.requirement));
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({id:'queue-fixture-'+randomUUID(),choices:[{message:{content:JSON.stringify(content)}}]}));
    }catch{res.writeHead(422).end();}
  });
  const startWorker=()=>h.worker({OPENAI_BASE_URL:provider,OPENAI_MODEL:'queue-fixture'});
  worker=await startWorker();
  const page=await h.browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(18000);
  await page.goto(h.origin);
  await login(page,h.credential);
  const queue=page.getByRole('region',{name:'后续任务',exact:true});
  const ordered=queue.getByRole('list',{name:'等待顺序',exact:true});
  const item=(name)=>ordered.getByRole('listitem').filter({hasText:name});
  const prompt=page.getByLabel('描述修改',{exact:true});

  async function enqueue(text){
    await page.getByRole('combobox',{name:'构建方式'}).selectOption('build');
    await prompt.fill(text);
    const response=await requestThrough(page,'POST','/builds',()=>page.getByRole('button',{name:'加入队列',exact:true}).click());
    const queued=await response.json();
    assert.equal(queued.queued,true);
    return {queued,response};
  }
  async function orderedAs(labels){
    await waitFor(async()=>{
      const rows=await ordered.getByRole('listitem').allTextContents().catch(()=>[]);
      return rows.length===labels.length&&rows.every((value,index)=>value.includes(labels[index]));
    },'后续任务顺序',10000);
  }

  step='第一次计划暂停在人工审批';
  await page.getByLabel('描述你的应用').fill(names.initial);
  await page.getByRole('combobox',{name:'构建方式'}).selectOption('plan');
  const created=await (await requestThrough(page,'POST','/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click())).json();
  await phase(created.taskId,'awaiting_approval');
  await page.getByRole('heading',{name:'项目队列验收计划'}).waitFor();
  const projectId=created.projectId;
  const projectPath='/api/projects/'+projectId;

  step='提交、重放和调整后续需求';
  const a=await enqueue(names.draft);
  const b=await enqueue(names.priority);
  const c=await enqueue(names.removed);
  await orderedAs([names.draft,names.priority,names.removed]);
  assert.ok(!await taskExists(a.queued.taskId));
  assert.equal(reads.length,1);
  const cookie=(await page.context().cookies(h.origin)).map(item=>item.name+'='+item.value).join('; ');
  const originalBody=a.response.request().postDataJSON();
  const originalKey=await a.response.request().headerValue('idempotency-key');
  const replay=await h.requestLocalHttps(h.origin,projectPath+'/builds',{
    headers:{Cookie:cookie,'Idempotency-Key':originalKey},body:originalBody,
  });
  assert.equal(replay.status,202);
  assert.equal(JSON.parse(replay.body).taskId,a.queued.taskId);
  const unauthorized=await h.requestLocalHttps(h.origin,projectPath+'/builds',{
    headers:{'Idempotency-Key':randomUUID()},body:originalBody,
  });
  assert.equal(unauthorized.status,401);
  const conflict=await h.requestLocalHttps(h.origin,projectPath+'/builds',{
    headers:{Cookie:cookie,'Idempotency-Key':originalKey},body:{...originalBody,prompt:'更改幂等请求'},
  });
  assert.equal(conflict.status,409);
  await requestThrough(page,'PUT','/followups/order',()=>item(names.priority).getByRole('button',{name:'上移'}).click(),204);
  await orderedAs([names.priority,names.draft,names.removed]);
  await item(names.draft).getByRole('button',{name:'编辑需求'}).click();
  await queue.getByLabel('修改后续需求').fill(names.edited);
  await requestThrough(page,'PATCH','/followups/'+a.queued.taskId,
    ()=>queue.getByRole('button',{name:'保存',exact:true}).click(),200);
  await item(names.edited).waitFor();
  await requestThrough(page,'DELETE','/followups/'+c.queued.taskId,
    ()=>item(names.removed).getByRole('button',{name:'移出队列'}).click(),200);
  await orderedAs([names.priority,names.edited]);
  checked.push('busy-project-admission','idempotent-queue-replay','session-required','reorder-edit-and-remove');

  step='刷新项目并重启 Worker';
  await page.reload();
  await orderedAs([names.priority,names.edited]);
  await stop(worker);
  worker=null;
  assert.equal((await phase(created.taskId,'awaiting_approval')).phase,'awaiting_approval');
  worker=await startWorker();
  await orderedAs([names.priority,names.edited]);
  await page.getByText('最近移出或过期的需求',{exact:true}).click();
  await queue.getByText(names.removed,{exact:true}).waitFor();
  assert.equal(reads.length,1);
  await page.screenshot({path:join(h.evidence,'followup-queue.png')});
  checked.push('queue-survives-browser-refresh-and-worker-restart','approval-still-blocks-followups');

  step='定时任务等候项目队列';
  await page.getByRole('button',{name:'返回首页'}).click();
  await page.getByRole('button',{name:'定时任务',exact:true}).click();
  await page.getByRole('button',{name:'创建',exact:true}).click();
  await page.getByLabel('任务名称').fill('队列后的定时任务');
  await page.getByLabel('执行要求').fill(names.scheduled);
  await page.getByLabel('执行时间').fill(shortly());
  const schedule=await (await requestThrough(page,'POST','/api/agent/schedules',
    ()=>page.getByRole('button',{name:'保存定时任务'}).click(),201)).json();
  await page.locator('aside .project').filter({hasText:names.initial}).click();
  await page.getByRole('button',{name:'确认并构建'}).click();
  const first=await phase(created.taskId,'succeeded');
  const prioritized=await phase(b.queued.taskId,'succeeded');
  const second=await phase(a.queued.taskId,'succeeded');
  assert.equal(prioritized.base_version,first.output_version);
  assert.equal(second.base_version,prioritized.output_version);
  assert.ok(!await taskExists(c.queued.taskId));
  const scheduledId=await waitFor(async()=>{
    const {rows:[entry]}=await h.pool.query('SELECT task_id FROM agent_schedule_runs WHERE schedule_id=$1',[schedule.id]);
    return entry?.task_id;
  },'定时构建',55000);
  const latest=await phase(scheduledId,'succeeded');
  assert.equal(latest.base_version,second.output_version);
  assert.deepEqual(reads.filter(entry=>!entry.planning).map(entry=>entry.prompt),
    [names.initial,names.priority,names.edited,names.scheduled]);
  assert.match(reads.find(entry=>entry.prompt===names.edited).base,/队列优先 V2/);
  await page.frameLocator('iframe[title="应用预览"]').getByRole('heading',{name:headings[names.scheduled]}).waitFor();
  checked.push('version-bound-at-admission','ordered-sequential-builds','cancelled-not-executed','scheduled-job-respects-queue');

  step='从定时任务历史跳转到对应的项目对话';
  await page.getByRole('button',{name:'返回首页'}).click();
  await page.getByRole('button',{name:'定时任务',exact:true}).click();
  const scheduleCard=page.getByRole('article').filter({has:page.getByRole('heading',{name:'队列后的定时任务',exact:true})});
  await scheduleCard.getByRole('button',{name:'运行记录',exact:true}).click();
  await scheduleCard.getByRole('link',{name:'查看对话',exact:true}).click();
  await page.locator('#message-'+scheduledId+'[data-highlighted="true"]').filter({hasText:names.scheduled}).waitFor();
  await page.getByRole('button',{name:'返回最新对话',exact:true}).click();
  checked.push('scheduled-run-history-opens-and-highlights-the-exact-project-message');

  step='过期请求不交给模型';
  await page.getByRole('combobox',{name:'构建方式'}).selectOption('plan');
  await prompt.fill(names.expiryPlan);
  const pendingPlan=await (await requestThrough(page,'POST','/builds',
    ()=>page.getByRole('button',{name:'提交需求',exact:true}).click())).json();
  await phase(pendingPlan.taskId,'awaiting_approval');
  const expiring=await enqueue(names.expired);
  await h.pool.query("UPDATE agent_followups SET created_at=now()-interval '6 minutes' WHERE id=$1",[expiring.queued.taskId]);
  await waitFor(async()=>{
    const {rows:[row]}=await h.pool.query('SELECT status FROM agent_followups WHERE id=$1',[expiring.queued.taskId]);
    return row?.status==='expired';
  },'队列过期',7000);
  assert.ok(!await taskExists(expiring.queued.taskId));
  assert.ok(!reads.some(entry=>entry.prompt===names.expired));
  checked.push('expired-followup-never-reaches-model');

  const report=await h.record({status:'passed',target:'followup-queue',checked,versionOrder:[first.output_version,prioritized.output_version,
    second.output_version,latest.output_version],notCovered:['real-model','production-release']});
  console.log('Agent 后续任务验收通过 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,60}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'followup-queue',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason);
  process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
}
