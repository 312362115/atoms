import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {staticWorkspace} from './workspace-fixtures.mjs';

const first='用逐段回复说明预算核对方式';
const stopped='让用户在第一段出现后停止回复';
const interrupted='模拟回答接收时的传输中断';
const sourceQuestion='读取源码后说明使用的数据';
const build='创建一个能被 Agent 查阅源码的静态样例';
const team='由两位角色解释实施和核对步骤';
const legacy='检查兼容模型的完整 JSON 回复';
const firstPart='先核对每条记录的名称和金额。';
const complete=firstPart+'\n再检查分组合计。';
const cancelledPart='这是停止前已展示的部分。';
const interruptedPart='这是连接中断前的部分。';
const toolPart='我先获取项目源码。';
const finalToolText='源码中包含业务样例标识。';
const requestRef='fixture-provider-private-reference';
const releases=[];
function hold(){
  const gate=Promise.withResolvers();
  releases.push(gate.resolve);
  return gate;
}
function turn(page,prompt){return page.locator('.chat-turn').filter({has:page.getByText(prompt,{exact:true})});}
const draft=(page,prompt)=>turn(page,prompt).getByRole('region',{name:'回复进度'});
async function submit(page,endpoint,click){
  const [reply]=await Promise.all([page.waitForResponse(result=>result.request().method()==='POST'&&
    new URL(result.url()).pathname.endsWith(endpoint)),click()]);
  if(reply.status()!==202)throw Error('REPLY_HTTP_'+reply.status());
  return reply.json();
}
async function ask(page,prompt,initial=false){
  await page.getByLabel('构建方式').selectOption('ask');
  await page.getByLabel(initial?'描述你的应用':'输入问题').fill(prompt);
  return submit(page,initial?'/api/projects':'/builds',()=>page.getByRole('button',{name:'发送问题',exact:true}).click());
}
async function finished(h,id,phase){
  const row=await waitFor(async()=>(await h.pool.query(`SELECT phase,error_code,answer,answer_preview,output_version
    FROM tasks WHERE id=$1 AND phase IN ('succeeded','failed','cancelled')`,[id])).rows[0],'问答任务终态',50000);
  assert.equal(row.phase,phase,row.error_code);
  return row;
}
async function mention(page,name){
  await page.getByRole('button',{name:'指派 Agent',exact:true}).click();
  await page.getByRole('dialog',{name:'团队角色'}).getByRole('button',{name:'指派 '+name,exact:true}).click();
}

let database,h,worker,step='分段回复在发送完成前可见并能刷新续读';
let cancellationObserved=false,sourceVerified=false,interruptedRequests=0,sourceRequests=0;
const firstGate=hold(),stopGate=hold(),networkGate=hold(),toolGate=hold(),toolAnswerGate=hold(),teamGate=hold();
const checked=[],evidence={};
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const model=await h.modelServer(async(req,res)=>{
    const chunks=[];
    for await(const part of req)chunks.push(part);
    const request=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const context=JSON.parse(request.messages[1].content);
    const {requirement}=context;
    const id='reply-fixture-'+randomUUID();
    res.setHeader('X-Request-Id',requestRef);
    const json=content=>{
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({id,choices:[{message:{content}}],usage:{prompt_tokens:24,completion_tokens:12}}));
    };
    if(requirement===build){assert.equal(request.stream,undefined);return json(JSON.stringify(staticWorkspace));}
    assert.equal(request.stream,true);
    if(requirement===legacy){
      assert.ok(!JSON.stringify(context.recentAnswers).includes(cancelledPart));
      assert.ok(!JSON.stringify(context.recentAnswers).includes(interruptedPart));
      return json('兼容接口返回的完整回复。');
    }
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'});
    res.flushHeaders();
    const event=(delta,finish_reason=null)=>Buffer.from('data: '+JSON.stringify({id,choices:[{index:0,delta,finish_reason}]})+'\r\n\r\n');
    const emit=(delta,reason)=>{if(!res.destroyed)res.write(event(delta,reason));};
    const end=()=>{if(!res.destroyed)res.end('data: [DONE]\r\n\r\n');};
    if(requirement===first){
      const packet=event({content:firstPart,reasoning_content:'fixture-hidden-reasoning'});
      const split=packet.indexOf(Buffer.from('先'))+1;
      res.write(packet.subarray(0,split));
      await delay(35);
      if(!res.destroyed)res.write(packet.subarray(split));
      await firstGate.promise;
      emit({content:complete.slice(firstPart.length)},'stop');
      return end();
    }
    if(requirement===stopped){
      res.once('close',()=>{cancellationObserved=!res.writableEnded;});
      emit({content:cancelledPart});
      await stopGate.promise;
      emit({content:'晚到的句子。'},'stop');
      return end();
    }
    if(requirement===interrupted){
      interruptedRequests++;
      emit({content:interruptedPart});
      await networkGate.promise;
      res.destroy();
      return;
    }
    if(requirement===sourceQuestion){
      sourceRequests++;
      const toolResult=request.messages.find(item=>item.role==='tool');
      if(toolResult){
        const output=JSON.parse(toolResult.content);
        sourceVerified=output.path==='strings.ts'&&output.content?.includes('已加载相对模块');
        if(!sourceVerified)return res.destroy();
        await toolAnswerGate.promise;
        emit({content:finalToolText},'stop');
        return end();
      }
      assert.ok(request.tools.some(item=>item.function.name==='read_workspace_source'));
      emit({content:toolPart});
      await toolGate.promise;
      emit({tool_calls:[{index:0,id:'source-',type:'function',function:{name:'read_workspace_',arguments:'{"path":"'}}]});
      emit({tool_calls:[{index:0,id:'fixture',function:{name:'source',arguments:'strings.ts"}'}}]},'tool_calls');
      return end();
    }
    if(requirement.includes(team)){
      if(context.assignedAgent==='emma'){
        emit({content:'Emma 的实时说明。'});
        await teamGate.promise;
        emit({content:'先核对表单流程。'},'stop');
        return end();
      }
      assert.equal(context.assignedAgent,'david');
      emit({content:'David 核对了数据口径。'},'stop');
      return end();
    }
    res.destroy();
  });
  worker=await h.worker({OPENAI_BASE_URL:model,OPENAI_MODEL:'reply-stream-fixture',ATOMS_MODEL_STREAM:'1'});
  const page=await h.browser.newPage({viewport:{width:1440,height:940}});
  page.setDefaultTimeout(18000);
  await page.goto(h.origin);
  await login(page,h.credential);

  const one=await ask(page,first,true);
  evidence.project=one.projectId;
  evidence.completed=one.taskId;
  await draft(page,first).getByText(firstPart,{exact:true}).waitFor();
  await draft(page,first).getByText('正在回复',{exact:true}).waitFor();
  await turn(page,first).getByRole('button',{name:'查看活动',exact:true}).click();
  await turn(page,first).getByRole('region',{name:'模型调用'}).getByText(/等待模型/).waitFor();
  assert.equal(await page.getByText('fixture-hidden-reasoning',{exact:true}).count(),0);
  await page.reload();
  await draft(page,first).getByText(firstPart,{exact:true}).waitFor();
  await page.screenshot({path:join(h.evidence,'streamed-reply.png')});
  firstGate.resolve();
  const completed=await finished(h,one.taskId,'succeeded');
  assert.equal(completed.answer,complete);
  assert.equal(completed.answer_preview,null);
  await turn(page,first).locator('.agent-answer').filter({hasText:'再检查分组合计。'}).waitFor();
  await draft(page,first).waitFor({state:'detached'});
  checked.push('browser-shows-real-provider-text-before-the-response-finishes','durable-draft-survives-a-page-refresh',
    'completion-replaces-the-draft-with-the-committed-answer','hidden-reasoning-is-excluded-from-visible-text');

  step='停止生成会关闭上游请求并保留已读部分';
  const two=await ask(page,stopped);
  evidence.cancelled=two.taskId;
  await draft(page,stopped).getByText(cancelledPart,{exact:true}).waitFor();
  await turn(page,stopped).getByRole('button',{name:'停止',exact:true}).click();
  const cancelled=await finished(h,two.taskId,'cancelled');
  await waitFor(()=>cancellationObserved,'模型连接收到停止',15000);
  stopGate.resolve();
  assert.equal(cancelled.answer,null);
  assert.equal(cancelled.answer_preview.text,cancelledPart);
  await draft(page,stopped).getByText('已停止，以下为部分回复',{exact:true}).waitFor();
  await page.reload();
  await draft(page,stopped).getByText(cancelledPart,{exact:true}).waitFor();
  assert.equal(await turn(page,stopped).getByText(/晚到的句子/).count(),0);
  await turn(page,stopped).getByRole('button',{name:'查看活动',exact:true}).click();
  await turn(page,stopped).getByRole('region',{name:'模型调用'}).getByText(/已停止/).waitFor();
  checked.push('cancel-aborts-the-upstream-response-and-does-not-commit-an-answer','stopped-draft-remains-readable-after-refresh');

  step='断流保留已有字句并要求显式重试';
  const three=await ask(page,interrupted);
  await draft(page,interrupted).getByText(interruptedPart,{exact:true}).waitFor();
  networkGate.resolve();
  const failed=await finished(h,three.taskId,'failed');
  assert.equal(failed.error_code,'MODEL_RESULT_UNKNOWN');
  assert.equal(failed.answer,null);
  assert.equal(interruptedRequests,1);
  await draft(page,interrupted).getByText('回复未完成',{exact:true}).waitFor();
  await turn(page,interrupted).getByRole('button',{name:'查看活动',exact:true}).click();
  await turn(page,interrupted).getByRole('region',{name:'模型调用'}).getByText(/结果未确认/).waitFor();
  const plain=await ask(page,legacy);
  assert.equal((await finished(h,plain.taskId,'succeeded')).answer,'兼容接口返回的完整回复。');
  checked.push('broken-upstream-stream-is-not-retried-or-marked-complete','json-providers-work-and-interrupted-text-is-not-conversation-history');

  step='工具调用组合完成前不执行，执行后更新为正式回复';
  await page.getByLabel('构建方式').selectOption('build');
  await page.locator('#change').fill(build);
  const created=await submit(page,'/builds',()=>page.getByRole('button',{name:'提交需求',exact:true}).click());
  assert.ok((await finished(h,created.taskId,'succeeded')).output_version);
  await page.frameLocator('iframe[title="应用预览"]').getByRole('heading',{name:'静态工作区'}).waitFor();
  const tools=await ask(page,sourceQuestion);
  await draft(page,sourceQuestion).getByText(toolPart,{exact:true}).waitFor();
  toolGate.resolve();
  await waitFor(()=>sourceVerified,'模型收到真实源码工具输出',14000);
  await draft(page,sourceQuestion).waitFor({state:'detached'});
  toolAnswerGate.resolve();
  assert.equal((await finished(h,tools.taskId,'succeeded')).answer,finalToolText);
  assert.equal(sourceRequests,2);
  await turn(page,sourceQuestion).getByRole('button',{name:'查看活动',exact:true}).click();
  await turn(page,sourceQuestion).getByRole('list',{name:'工具活动'}).getByText(/strings\.ts · 读取完成/).waitFor();
  const modelHistory=turn(page,sourceQuestion).getByRole('list',{name:'模型调用记录'}).getByRole('listitem');
  await modelHistory.first().getByText(/工具调用 · 已响应/).waitFor();
  await modelHistory.nth(1).getByText(/回答 · 已响应/).waitFor();
  assert.equal(await modelHistory.count(),2);
  const path='/api/projects/'+one.projectId+'/tasks/'+tools.taskId;
  const audit=await page.evaluate(path=>fetch(path).then(response=>response.json()).then(result=>result.modelRequests),path);
  assert.deepEqual(audit.items.map(item=>[item.stage,item.state,item.result_kind,item.http_status]),[
    ['answer','completed','tool_calls',200],['answer','completed','answer',200],
  ]);
  assert.ok(audit.items.every(item=>/^[a-f0-9]{64}$/.test(item.provider_reference_hash)&&/^[a-f0-9]{64}$/.test(item.response_hash)));
  assert.notEqual(audit.items[0].response_hash,audit.items[1].response_hash);
  assert.ok([requestRef,finalToolText,'strings.ts'].every(text=>!JSON.stringify(audit).includes(text)));
  const unauthorized=await h.requestLocalHttps(h.origin,path);
  assert.equal(unauthorized.status,401);
  const {rows:closed}=await h.pool.query(`SELECT state,result_kind,input_tokens,output_tokens
    FROM task_model_requests WHERE task_id=ANY($1::uuid[]) ORDER BY started_at`,[[two.taskId,three.taskId,plain.taskId]]);
  assert.deepEqual(closed.map(item=>[item.state,item.result_kind,item.input_tokens,item.output_tokens]),[
    ['cancelled',null,null,null],['unknown',null,null,null],['completed','answer',24,12],
  ]);
  await page.setViewportSize({width:390,height:840});
  await turn(page,sourceQuestion).getByRole('region',{name:'模型调用'}).screenshot({path:join(h.evidence,'model-request-history.png')});
  checked.push('model-call-history-tracks-running-cancelled-unknown-and-completed-rounds',
    'a-tool-response-and-the-final-answer-are-audited-separately-without-exposing-provider-content',
    'model-call-history-requires-workspace-login-and-stores-provider-usage-when-present');
  checked.push('split-stream-tool-arguments-reach-the-real-project-source-tool','tool-preamble-is-discarded-and-final-answer-uses-tool-output');

  step='团队问答显示当前角色流式回复和其他角色的成稿';
  await page.getByRole('button',{name:'团队模式',exact:true}).click();
  await page.getByLabel('输入问题').fill(team);
  await mention(page,'Emma');
  await mention(page,'David');
  const addressed=await page.getByLabel('输入问题').inputValue();
  const roles=await submit(page,'/builds',()=>page.getByRole('button',{name:'发送问题',exact:true}).click());
  await draft(page,addressed.trim()).getByText('Emma · 正在回复',{exact:true}).waitFor();
  await draft(page,addressed.trim()).getByText('Emma 的实时说明。',{exact:true}).waitFor();
  teamGate.resolve();
  const response=await finished(h,roles.taskId,'succeeded');
  assert.equal(response.answer_preview,null);
  const replies=turn(page,addressed.trim()).getByRole('region',{name:'团队回复'});
  await replies.getByText('Emma 的实时说明。先核对表单流程。',{exact:true}).waitFor();
  await replies.getByText('David 核对了数据口径。',{exact:true}).waitFor();
  checked.push('specialist-stream-shows-the-current-role-and-final-independent-replies');

  const result=await h.record({target:'agent-reply-stream',status:'passed',checked,evidence,notCovered:['real-model','production-runsc']});
  console.log('Agent 实时回复验收通过 '+result);
}catch(error){
  const reason=/^[A-Z0-9_]{3,75}$/.test(error.message)?error.message:error.name;
  await h?.record({target:'agent-reply-stream',status:'failed',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/agent-reply-stream\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  for(const release of releases)release();
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
}
