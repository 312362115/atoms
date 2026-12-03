import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace} from './workspace-fixtures.mjs';

const firstPrompt='创建一套需要团队协调的采购台';
const followupPrompt='分别检查采购流程与数据口径';
const autoPrompt='直接更新采购台首页标题';
const directPrompt='检查工程师的直接构建和重试';
const scheduledPrompt='分析采购台的结构与接口';
const persisted='团队改版前写入的采购记录';
const frame=page=>page.frameLocator('iframe[title="应用预览"]');
const teamButton=page=>page.getByRole('button',{name:'团队模式',exact:true});
const sooner=()=>{
  const at=new Date(Date.now()+8500);
  return new Date(+at-at.getTimezoneOffset()*60000).toISOString().slice(0,19).replace(/:00$/,'');
};

async function submit(page,path,action,status=202){
  const [response]=await Promise.all([page.waitForResponse(reply=>reply.request().method()==='POST'&&
    new URL(reply.url()).pathname.endsWith(path)),action()]);
  if(response.status()!==status)throw Error('TEAM_HTTP_'+response.status());
  return response.json();
}
async function task(h,id,expected='succeeded'){
  const row=await waitFor(async()=>{
    const {rows:[item]}=await h.pool.query(`SELECT id,phase,output_version,error_code,agent_team,plan,answer,active_agent FROM tasks WHERE id=$1
      AND (phase=$2 OR phase IN ('succeeded','failed','cancelled'))`,[id,expected]);
    return item||false;
  },'团队任务状态',65000);
  if(row.phase!==expected)throw Error(row.error_code||'TEAM_TASK_STATE');
  return row;
}
async function mention(page,agent){
  await page.getByRole('button',{name:'指派 Agent',exact:true}).click();
  await page.getByRole('dialog',{name:'团队角色'}).getByRole('button',{name:'指派 '+agent,exact:true}).click();
}

let database,h,worker,step='在首页启用团队模式并提交计划';
const checked=[],calls=[];
const evidence={};
let failAlex=true;
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const provider=await h.modelServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const {messages}=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const system=messages[0].content;
    const context=JSON.parse(messages[1].content);
    const {requirement}=context;
    const role=system.includes('你负责规划')?'mike':(['Alex','Emma','Bob','David','Mike'].find(name=>
      system.includes('本次由 '+name)||system.includes('你负责 '+name))??'Alex').toLowerCase();
    const planning=system.includes('你负责规划');
    const advising=system.includes('为后续执行给出');
    calls.push({role,planning,advising,context});
    res.setHeader('Content-Type','application/json');
    if(requirement.includes(directPrompt)&&failAlex){failAlex=false;res.writeHead(503).end('{}');return;}
    let content;
    if(planning){
      const initial=requirement===firstPrompt;
      content={title:initial?'采购台交付简报':'采购台改版简报',summary:initial?'先核对数据模型再构建。':'确认标题与既有流程，再交给工程师。',
        steps:['检查原有数据契约','构建和检查采购台'],questions:initial?['是否保留原有采购记录格式？']:[],consult:initial?['bob']:['emma']};
    }else if(['emma','bob','david','mike'].includes(role)){
      content={emma:'Emma 确认先完成采购录入与查阅。',bob:'Bob 确认按项目隔离记录，并保留原有读写数据模型。',
        david:'David 核对了采购项名称、现有数据口径和样本边界。',mike:'Mike 汇总阶段和验收要求。'}[role];
    }else {
      content=structuredClone(fullWorkspace);
      if(requirement===autoPrompt||requirement.includes(directPrompt)){
        content.workspace.files['src/content.ts']=content.workspace.files['src/content.ts'].replace('采购记录 · 首版','采购记录 · 团队改版');
      }
    }
    res.end(JSON.stringify({id:'team-fixture-'+randomUUID(),choices:[{message:{content:typeof content==='string'?content:JSON.stringify(content)}}]}));
  });
  worker=await h.worker({OPENAI_BASE_URL:provider,OPENAI_MODEL:'team-fixture'});
  const page=await h.browser.newPage({viewport:{width:1440,height:930}});
  page.setDefaultTimeout(20000);
  page.on('dialog',dialog=>void dialog.accept());
  await page.goto(h.origin);
  await login(page,h.credential);
  await page.getByLabel('描述你的应用').fill('@');
  await page.getByRole('button',{name:'开启团队模式以指派'}).click();
  assert.equal(await teamButton(page).getAttribute('aria-pressed'),'true');
  await page.getByLabel('描述你的应用').fill(firstPrompt);
  await page.getByLabel('构建方式').selectOption('plan');
  const created=await submit(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建',exact:true}).click());
  evidence.project=created.projectId;evidence.initialTask=created.taskId;
  const planned=await task(h,created.taskId,'awaiting_approval');
  assert.equal(planned.active_agent,'mike');
  assert.deepEqual(planned.agent_team,{mode:'team',mentions:[]});
  assert.deepEqual(planned.plan.consult,['bob']);
  assert.deepEqual(calls.map(call=>call.role),['mike']);
  await page.getByRole('region',{name:'构建计划'}).getByText('是否保留原有采购记录格式？',{exact:true}).waitFor();
  checked.push('mention-suggestion-enables-team-mode','mike-plans-and-pauses-for-an-actual-question');

  step='排队一条多角色问答，再完成 Mike、Bob 与 Alex 的交接';
  await page.getByLabel('构建方式').selectOption('ask');
  await page.locator('#change').fill(followupPrompt);
  await mention(page,'Emma');
  await mention(page,'David');
  const queued=await submit(page,'/builds',()=>page.getByRole('button',{name:'加入队列',exact:true}).click());
  assert.equal(queued.queued,true);
  evidence.queuedTask=queued.taskId;
  const {rows:[pending]}=await h.pool.query('SELECT agent_team,workflow FROM agent_followups WHERE id=$1',[queued.taskId]);
  assert.deepEqual(pending.agent_team,{mode:'team',mentions:['emma','david']});
  assert.equal(pending.workflow,'ask');
  assert.deepEqual(calls.map(call=>call.role),['mike']);
  await page.getByLabel('补充或修改计划').fill('保留记录格式，优先验证写入与读回。');
  await page.getByRole('button',{name:'确认并构建',exact:true}).click();
  const built=await task(h,created.taskId);
  evidence.firstVersion=built.output_version;
  const asked=await task(h,queued.taskId);
  assert.equal(asked.output_version,null);
  assert.deepEqual(asked.agent_team,pending.agent_team);
  assert.deepEqual(calls.map(call=>call.role),['mike','bob','alex','emma','david']);
  assert.equal(calls[1].advising,true);
  assert.match(calls[2].context.teamNotes[0].answer,/数据模型/);
  assert.equal(calls[2].context.teamNotes[0].agent,'bob');
  assert.match(calls[2].context.feedback,/读回/);
  const turns=page.locator('.chat-turn');
  const buildTurn=turns.filter({hasText:firstPrompt});
  await buildTurn.getByText('Bob · 架构师',{exact:true}).waitFor();
  await buildTurn.getByRole('button',{name:'查看活动'}).click();
  const events=buildTurn.getByRole('list',{name:'任务活动'});
  await events.getByText(/Mike · 已交接 · 交给 Alex 构建/).waitFor();
  await events.getByText(/Bob · 提供专业意见/).waitFor();
  const askTurn=turns.filter({hasText:followupPrompt});
  const replies=askTurn.getByRole('region',{name:'团队回复'});
  await replies.getByText('Emma · 产品经理',{exact:true}).waitFor();
  await replies.getByText('David · 数据分析师',{exact:true}).waitFor();
  await frame(page).getByRole('heading',{name:'采购记录 · 首版'}).waitFor();
  await page.screenshot({path:join(h.evidence,'team-handoff.png')});
  checked.push('queue-preserves-multiple-agent-addresses','mike-hands-approved-brief-to-bob-and-alex',
    'engineer-receives-the-real-architecture-review','activity-shows-persisted-role-events','independent-specialists-answer-without-changing-version');

  step='发布首版后，在团队直接构建里自动选择所需角色';
  const release=await submit(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  await task(h,release.taskId);
  const address=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  const live=await h.browser.newPage();
  await live.goto(address);
  await login(live,h.credential);
  await frame(live).getByLabel('采购项').fill(persisted);
  await frame(live).getByRole('button',{name:'保存采购项'}).click();
  await frame(live).getByText('后端已核验 '+persisted,{exact:true}).waitFor();
  await page.getByLabel('构建方式').selectOption('build');
  await page.locator('#change').fill(autoPrompt);
  const automatic=await submit(page,'/builds',()=>page.getByRole('button',{name:'提交需求',exact:true}).click());
  evidence.automaticTask=automatic.taskId;
  const auto=await task(h,automatic.taskId);
  assert.deepEqual(calls.filter(call=>call.context.requirement===autoPrompt).map(call=>call.role),['mike','emma','alex']);
  assert.deepEqual(auto.plan.consult,['emma']);
  const {rows:[approval]}=await h.pool.query("SELECT count(*)::integer AS count FROM task_events WHERE task_id=$1 AND phase='awaiting_approval'",[automatic.taskId]);
  assert.equal(approval.count,0);
  await frame(page).getByRole('heading',{name:'采购记录 · 团队改版'}).waitFor();
  await frame(live).getByRole('heading',{name:'采购记录 · 首版'}).waitFor();
  checked.push('team-auto-build-consults-only-the-chosen-specialist','team-build-does-not-change-the-live-version');

  step='单独指派 Alex，保持失败重试的角色选择';
  await page.locator('#change').fill(directPrompt+' @Al');
  await page.getByRole('group',{name:'指派建议'}).getByRole('button',{name:/Alex/}).click();
  const direct=await submit(page,'/builds',()=>page.getByRole('button',{name:'提交需求',exact:true}).click());
  const failed=await task(h,direct.taskId,'failed');
  assert.deepEqual(failed.agent_team,{mode:'team',mentions:['alex']});
  await teamButton(page).click();
  assert.equal(await teamButton(page).getAttribute('aria-pressed'),'false');
  const retry=await submit(page,'/retry',()=>turns.filter({hasText:directPrompt}).last().getByRole('button',{name:'重试',exact:true}).click());
  const repaired=await task(h,retry.taskId);
  evidence.directRetry=retry.taskId;
  assert.deepEqual(repaired.agent_team,{mode:'team',mentions:['alex']});
  assert.deepEqual(calls.filter(call=>call.context.requirement.includes(directPrompt)).map(call=>call.role),['alex','alex']);
  checked.push('direct-engineer-mention-skips-team-consultation','retry-preserves-explicit-agent-after-mode-changes');

  step='按定时任务快照实际指派 Bob';
  await page.getByRole('button',{name:'返回首页'}).click();
  await page.getByRole('button',{name:'定时任务',exact:true}).click();
  await page.getByRole('button',{name:'创建',exact:true}).click();
  const form=page.locator('.schedule-form');
  await form.getByLabel('任务名称').fill('定时架构检查');
  await form.getByLabel('执行要求').fill(scheduledPrompt);
  await form.getByLabel('执行方式').selectOption('ask');
  await form.getByRole('button',{name:'团队模式',exact:true}).click();
  await mention(page,'Bob');
  await form.getByLabel('执行时间').fill(sooner());
  const schedule=await submit(page,'/api/agent/schedules',()=>form.getByRole('button',{name:'保存定时任务'}).click(),201);
  const run=await waitFor(async()=>{
    const {rows:[item]}=await h.pool.query('SELECT task_id FROM agent_schedule_runs WHERE schedule_id=$1',[schedule.id]);
    return item||false;
  },'定时的 Agent 任务入队',25000);
  const scheduled=await task(h,run.task_id);
  evidence.scheduledTask=run.task_id;
  assert.deepEqual(scheduled.agent_team,{mode:'team',mentions:['bob']});
  assert.equal(scheduled.output_version,null);
  assert.deepEqual(calls.filter(call=>call.context.requirement.includes(scheduledPrompt)).map(call=>call.role),['bob']);
  checked.push('scheduled-specialist-request-uses-persisted-team-and-role');
  const report=await h.record({status:'passed',target:'agent-team',checked,evidence,notCovered:['real-model','production-runsc']});
  console.log('Agent 团队验收通过 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,75}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'agent-team',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/agent-team\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
}
