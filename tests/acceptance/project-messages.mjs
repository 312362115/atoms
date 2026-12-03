import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';

const distinctive='%_Case 独有请求';
const oldest='搭建历史验收页面。'+'保存用户要求和历史定位。'.repeat(40)+distinctive;
const followup='这条历史队列需求在执行前已移出';
const planPrompt='使用计划模式更新历史验收页面';
const oldFeedback='改版要求保留历史条款';
const migratedFeedback='升级前已保存的计划反馈';
const newFeedback='已核对，批准计划';
const firstHeading='历史验收初版';
const secondHeading='历史验收当前版';

function reply({messages}){
  const context=JSON.parse(messages[1].content);
  if(messages[0].content.includes('你负责规划')){
    assert.equal(context.requirement,planPrompt);
    return JSON.stringify({title:context.feedback?'修订后的验收计划':'历史验收计划',summary:'保留版本来源。',
      steps:['保留旧消息','切换当前展示'],questions:[]});
  }
  const title=context.requirement===oldest?firstHeading:secondHeading;
  return JSON.stringify({kind:'static',html:'<main><h1>'+title+'</h1></main>',css:'main{padding:20px}',js:';'});
}

async function submitted(page,path,click){
  const [response]=await Promise.all([page.waitForResponse(result=>result.request().method()==='POST'&&
    new URL(result.url()).pathname.endsWith(path)),click()]);
  if(response.status()!==202)throw Error('SUBMISSION_HTTP_'+response.status());
  return response.json();
}
async function task(h,id,expected){
  const row=await waitFor(async()=>{
    const {rows:[item]}=await h.pool.query('SELECT phase,error_code,output_version,created_at::text FROM tasks WHERE id=$1',[id]);
    return item&&(item.phase===expected||['failed','cancelled','succeeded'].includes(item.phase))?item:false;
  },'消息项目任务状态',55000);
  if(row.phase!==expected)throw Error(row.error_code||'MESSAGE_TASK_STATE');
  return row;
}
const timeline=page=>page.getByRole('region',{name:'消息时间线'});
const preview=page=>page.frameLocator('iframe[title="应用预览"]');
async function focused(page,text){
  const target=page.locator('.message-user[data-highlighted="true"]').filter({hasText:text});
  await target.waitFor();
  await waitFor(()=>target.evaluate(node=>node.ownerDocument.activeElement===node),'消息获得键盘焦点');
  return target;
}

let database,h,worker,step='初始化消息时间线验收环境';
const checked=[];
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const provider=await h.modelServer(async(req,res)=>{
    try{
      const chunks=[];
      for await(const part of req)chunks.push(part);
      const content=reply(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({id:'project-messages-fixture-'+randomUUID(),choices:[{message:{content}}]}));
    }catch(error){console.error('消息模型夹具 '+error.name);res.writeHead(422).end();}
  });
  worker=await h.worker({OPENAI_BASE_URL:provider,OPENAI_MODEL:'messages-fixture'});
  const page=await h.browser.newPage({viewport:{width:1440,height:940}});
  page.setDefaultTimeout(18000);
  page.on('dialog',dialog=>void dialog.accept());
  await page.goto(h.origin);
  await login(page,h.credential);

  step='准备旧需求、线上初版和超过近期范围的任务';
  await page.getByLabel('描述你的应用').fill(oldest);
  const created=await submitted(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建',exact:true}).click());
  const v1=await task(h,created.taskId,'succeeded');
  await preview(page).getByRole('heading',{name:firstHeading}).waitFor();
  const publish=await submitted(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  await task(h,publish.taskId,'succeeded');
  const liveLink=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  const {rows:seeded}=await h.pool.query(`INSERT INTO tasks(id,project_id,kind,phase,prompt,created_at,changed_at)
    SELECT gen_random_uuid(),$1,'build','succeeded','中间历史需求 XXCase '||ord,
      $2::timestamptz+interval '1 millisecond',$2::timestamptz+interval '1 millisecond'
    FROM generate_series(1,62) ord RETURNING id,prompt`,[created.projectId,v1.created_at]);
  await h.pool.query(`INSERT INTO agent_followups(id,account_id,project_id,request_key,fingerprint,prompt,workflow,position,status,created_at)
    VALUES ($1,1,$2,$3,'fixture-admitted',$4,'build',1,'admitted',$5::timestamptz+interval '0.5 millisecond'),
           ($6,1,$2,$7,'fixture-cancelled',$8,'ask',2,'cancelled',$5::timestamptz+interval '0.8 millisecond')`,
  [seeded[0].id,created.projectId,randomUUID(),seeded[0].prompt,v1.created_at,randomUUID(),randomUUID(),followup]);
  await h.pool.query("UPDATE tasks SET plan_feedback=$2,resumed_at=now() WHERE id=$1",[seeded[1].id,migratedFeedback]);
  const when='2025-01-10T10:12:13.015Z';
  await h.pool.query("INSERT INTO task_events(task_id,phase,created_at) VALUES($1,'plan_revision',$2)",[seeded[1].id,when]);
  const schema=await readFile(new URL('../../server/schema.sql',import.meta.url),'utf8');
  await h.pool.query(schema);
  await h.pool.query(schema);
  const migrated=await h.pool.query('SELECT body,created_at FROM project_plan_feedback WHERE task_id=$1',[seeded[1].id]);
  assert.deepEqual(migrated.rows,[{body:migratedFeedback,created_at:new Date(when)}]);
  checked.push('saved-feedback-backfilled-once-at-original-event-time');

  step='通过浏览器提交计划修改和确认反馈';
  await page.getByLabel('构建方式').selectOption('plan');
  await page.getByLabel('描述修改').fill(planPrompt);
  const planned=await submitted(page,'/builds',()=>page.getByRole('button',{name:'提交需求',exact:true}).click());
  await task(h,planned.taskId,'awaiting_approval');
  await page.getByLabel('补充或修改计划').fill(oldFeedback);
  await submitted(page,'/plan',()=>page.getByRole('button',{name:'修改计划',exact:true}).click());
  await page.getByRole('heading',{name:'修订后的验收计划',exact:true}).waitFor();
  await page.getByLabel('补充或修改计划').fill(newFeedback);
  await submitted(page,'/plan',()=>page.getByRole('button',{name:'确认并构建',exact:true}).click());
  const v2=await task(h,planned.taskId,'succeeded');
  assert.notEqual(v2.output_version,v1.output_version);
  await preview(page).getByRole('heading',{name:secondHeading}).waitFor();

  step='消息列表完整分页并过滤字面字符';
  await page.getByRole('button',{name:'对话历史',exact:true}).click();
  const panel=timeline(page);
  await panel.getByText('68 条消息',{exact:true}).waitFor();
  assert.equal(await panel.locator('.timeline-list li').count(),24);
  const more=panel.getByRole('button',{name:'加载更早消息',exact:true});
  await more.click();
  await waitFor(async()=>await panel.locator('.timeline-list li').count()===48,'第二页消息');
  await more.click();
  await waitFor(async()=>await panel.locator('.timeline-list li').count()===68,'第三页消息');
  assert.equal(await panel.getByText(seeded[0].prompt,{exact:true}).count(),1);
  assert.equal(await more.count(),0);
  await panel.getByLabel('搜索消息').fill('不存在的内容');
  await panel.getByText('没有匹配的消息',{exact:true}).waitFor();
  await panel.getByLabel('搜索消息').fill('%_case');
  await panel.getByText('1 条匹配消息',{exact:true}).waitFor();
  await panel.locator('mark').getByText('%_Case',{exact:true}).waitFor();
  assert.equal(await panel.locator('.timeline-list li').count(),1);
  checked.push('complete-history-beyond-recent-50','exact-timestamp-page-ties','admitted-followup-not-duplicated','search-empty-state',
    'literal-search-and-matching-snippet');

  step='跳回旧任务、加载相邻对话并返回最新';
  await panel.getByRole('button',{name:'跳转到消息',exact:true}).click();
  const oldMessage=await focused(page,distinctive);
  assert.match(await oldMessage.innerText(),/^搭建历史验收页面/);
  await preview(page).getByRole('heading',{name:secondHeading}).waitFor();
  await page.getByRole('button',{name:'查看较新对话',exact:true}).click();
  await page.locator('.message-user').filter({hasText:/中间历史需求/}).first().waitFor();
  await page.getByRole('button',{name:'返回最新对话',exact:true}).click();
  await page.locator('.message-user').filter({hasText:planPrompt}).waitFor();
  const {rows:[pointers]}=await h.pool.query('SELECT current_version,published_version FROM projects WHERE id=$1',[created.projectId]);
  assert.deepEqual(pointers,{current_version:v2.output_version,published_version:v1.output_version});
  checked.push('focused-old-task-in-context','neighboring-conversation-windows','jump-leaves-current-and-published-versions');

  step='回看已移出的后续需求和早期计划反馈';
  await page.getByRole('button',{name:'对话历史',exact:true}).click();
  await panel.getByLabel('搜索消息').fill('执行前已移出');
  await panel.getByRole('button',{name:'跳转到消息'}).click();
  await focused(page,followup);
  await page.getByRole('article',{name:'历史队列需求'}).getByText('已移出',{exact:false}).first().waitFor();
  await page.getByRole('button',{name:'对话历史',exact:true}).click();
  await panel.getByLabel('搜索消息').fill(oldFeedback);
  await panel.getByText('1 条匹配消息',{exact:true}).waitFor();
  await panel.getByRole('button',{name:'跳转到消息'}).click();
  await focused(page,oldFeedback);
  await page.locator('.plan-feedback-message').getByText(newFeedback,{exact:true}).waitFor();
  checked.push('removed-queue-message-retained','earlier-plan-feedback-retained-and-focused');

  step='手机端从版本切到消息并定位';
  await page.setViewportSize({width:390,height:780});
  await page.getByRole('button',{name:'历史',exact:true}).click();
  await page.getByRole('navigation',{name:'历史类型'}).getByRole('button',{name:'消息',exact:true}).click();
  await panel.getByLabel('搜索消息').fill('%_case');
  await panel.getByText('1 条匹配消息',{exact:true}).waitFor();
  assert.ok(await panel.evaluate(node=>node.scrollWidth<=node.clientWidth+1));
  await page.screenshot({path:join(h.evidence,'message-search-mobile.png')});
  await panel.getByRole('button',{name:'跳转到消息'}).click();
  await focused(page,distinctive);
  assert.equal(await page.getByRole('button',{name:'对话',exact:true}).getAttribute('aria-pressed'),'true');
  checked.push('mobile-history-tab-and-jump','mobile-search-does-not-overflow');

  step='已发布应用和其他项目不能读取项目消息';
  const timelinePath='/api/projects/'+created.projectId+'/messages';
  assert.equal((await h.requestLocalHttps(h.origin,timelinePath)).status,401);
  const published=await h.browser.newPage();
  await published.goto(liveLink);
  await login(published,h.credential);
  const publishedStatus=await published.evaluate(async path=>(await fetch(path)).status,timelinePath);
  assert.equal(publishedStatus,404);
  await preview(published).getByRole('heading',{name:firstHeading}).waitFor();
  await published.close();
  const unrelated=randomUUID();
  await h.pool.query('INSERT INTO projects(id,account_id,name) VALUES($1,1,$2)',[unrelated,'消息隔离测试空项目']);
  const wrong=await page.evaluate(async path=>(await fetch(path)).status,
    '/api/projects/'+unrelated+'/conversation?message='+created.taskId);
  assert.equal(wrong,404);
  checked.push('studio-session-required','published-session-denied','other-project-cannot-resolve-message');

  const result=await h.record({status:'passed',target:'project-messages',checked,notCovered:['real-model','production-network']});
  console.log('消息历史验收通过 '+result);
}catch(error){
  const reason=/^[A-Z0-9_]{3,65}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'project-messages',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/project-messages\.mjs:\d+/)?.[0]??''));process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
}
