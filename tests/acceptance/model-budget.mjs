import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login} from './flow.mjs';

const firstPrompt='验收占用模型额度';
const secondPrompt='验收并发 token 额度';
const pricedPrompt='验收模型费用额度';
const missingPrompt='验收无预留配置的模型';
const lostPrompt='验收未返回用量的中断';
const refusedPrompt='验收未知请求仍占用额度';
const recoveredPrompt='验收请求离开小时窗口';
const first=Promise.withResolvers();
const requests=[];
const checked=[];
let database,h,temporary,step='准备本机模型接口';

function sse(response,content,usage){
  response.setHeader('Content-Type','text/event-stream');
  response.write('data: '+JSON.stringify({choices:[{delta:{content},finish_reason:'stop'}]})+'\n\n');
  response.end('data: '+JSON.stringify({choices:[],usage})+'\n\ndata: [DONE]\n\n');
}
const provider=createServer(async(req,res)=>{
  const chunks=[];
  for await(const chunk of req)chunks.push(chunk);
  const input=JSON.parse(Buffer.concat(chunks).toString());
  const probe=input.messages.length===1;
  const requirement=probe?'model-connection-check':JSON.parse(input.messages[1].content).requirement;
  requests.push({model:input.model,requirement,maxTokens:input.max_tokens,streamUsage:input.stream_options?.include_usage});
  if(requirement===firstPrompt)await first.promise;
  if(requirement===lostPrompt){res.destroy();return;}
  const usage=probe?{prompt_tokens:15,completion_tokens:2}:{prompt_tokens:42,completion_tokens:12};
  if(input.stream)sse(res,probe?'READY':'合成模型已回复。',usage);
  else res.writeHead(200,{'Content-Type':'application/json'})
    .end(JSON.stringify({choices:[{message:{content:'READY'}}],usage}));
});

async function openWorkbench(page){
  await page.goto(h.origin);
  await login(page,h.credential);
  page.setDefaultTimeout(18000);
}
async function ask(page,requirement,model='balanced'){
  await page.goto(h.origin);
  await page.getByLabel('任务模型',{exact:true}).selectOption(model);
  await page.getByLabel('构建方式').selectOption('ask');
  await page.getByLabel('描述你的应用').fill(requirement);
  const [reply]=await Promise.all([
    page.waitForResponse(response=>new URL(response.url()).pathname==='/api/projects'&&response.request().method()==='POST'),
    page.getByRole('button',{name:'发送问题',exact:true}).click(),
  ]);
  assert.equal(reply.status(),202);
  return reply.json();
}
async function finished(id,phase,errorCode=null){
  const task=await waitFor(async()=>{
    const {rows:[row]}=await h.pool.query("SELECT phase,error_code FROM tasks WHERE id=$1 AND phase IN ('succeeded','failed','cancelled')",[id]);
    return row||false;
  },'模型任务终态',24000);
  assert.deepEqual(task,{phase,error_code:errorCode});
}
async function receipt(task){
  const {rows:[row]}=await h.pool.query('SELECT r.* FROM model_reservations r JOIN task_model_requests c ON c.id=r.id WHERE c.task_id=$1',[task]);
  return row;
}

try{
  provider.listen(0,'127.0.0.1');
  await once(provider,'listening');
  temporary=await mkdtemp('/tmp/atoms-model-budget-');
  const profiles=join(temporary,'profiles.json');
  const baseUrl='http://127.0.0.1:'+provider.address().port+'/v1';
  const billing={maxInputTokens:100000,inputPriceMicrosPerMillion:2000000,outputPriceMicrosPerMillion:8000000};
  await writeFile(profiles,JSON.stringify({default:'balanced',profiles:[
    {id:'balanced',label:'验收主模型',model:'fixture-main',baseUrl,billing,streamUsage:true},
    {id:'expensive',label:'高费用模型',model:'fixture-expensive',baseUrl,
      billing:{maxInputTokens:10000,inputPriceMicrosPerMillion:100000000,outputPriceMicrosPerMillion:8000000}},
    {id:'unpriced',label:'未配置用量模型',model:'fixture-unrated',baseUrl},
  ]}));
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl,modelFixture:profiles});
  const env={ATOMS_MODEL_TOKENS_PER_HOUR:'202800',ATOMS_MODEL_COST_MICROS_PER_HOUR:'219500'};
  await Promise.all([h.worker(env),h.worker(env)]);
  const [desktop,other]=await Promise.all([h.browser.newPage(),h.browser.newPage()]);
  await Promise.all([openWorkbench(desktop),openWorkbench(other)]);

  step='并发请求在发出前占用实际的小时额度';
  const held=await ask(desktop,firstPrompt);
  await waitFor(()=>requests.length===1,'第一个模型请求');
  const reserved=await receipt(held.taskId);
  assert.equal(reserved.reserved_tokens,'102400');
  assert.equal(reserved.reserved_cost_micros,'219200');
  assert.equal(reserved.settled_tokens,null);
  const blocked=await ask(other,secondPrompt);
  await finished(blocked.taskId,'failed','MODEL_TOKEN_BUDGET');
  assert.equal(await receipt(blocked.taskId),undefined);
  assert.equal(requests.length,1);
  await other.getByRole('alert').filter({hasText:'模型 token 已达到小时额度'}).waitFor();
  checked.push('reservation-precedes-outbound-request','parallel-workers-share-one-token-budget');

  step='按模型实际用量释放并分别验证费用和配置限制';
  first.resolve();
  await finished(held.taskId,'succeeded');
  const settled=await receipt(held.taskId);
  assert.equal(settled.settled_tokens,'54');
  assert.equal(settled.settled_cost_micros,'180');
  assert.equal(requests[0].streamUsage,true);
  const tooExpensive=await ask(other,pricedPrompt,'expensive');
  await finished(tooExpensive.taskId,'failed','MODEL_COST_BUDGET');
  await other.getByRole('alert').filter({hasText:'模型请求已达到小时费用额度'}).waitFor();
  const noBudget=await ask(other,missingPrompt,'unpriced');
  await finished(noBudget.taskId,'failed','MODEL_BUDGET_CONFIG_REQUIRED');
  assert.equal(requests.length,1);
  checked.push('reported-stream-usage-refunds-unused-reservation','cost-limit-and-missing-billing-reject-before-provider');

  step='模型连接检测使用相同小时额度';
  await other.goto(h.origin);
  await other.getByRole('button',{name:'模型连接',exact:true}).click();
  const dialog=other.getByRole('dialog',{name:'模型连接',exact:true});
  await dialog.getByRole('button',{name:'检测连接',exact:true}).click();
  await dialog.getByRole('status').filter({hasText:'检测通过'}).waitFor();
  const {rows:[probe]}=await h.pool.query("SELECT * FROM model_reservations WHERE kind='connection-check'");
  assert.equal(probe.reserved_tokens,'100256');
  assert.equal(probe.settled_tokens,'17');
  assert.equal(probe.settled_cost_micros,'46');
  await dialog.getByRole('button',{name:'关闭',exact:true}).click();
  checked.push('model-connection-probe-is-reserved-and-settled');

  step='断流时保留预留并按请求时间滚动过期';
  const lost=await ask(desktop,lostPrompt);
  await finished(lost.taskId,'failed','MODEL_RESULT_UNKNOWN');
  const unknown=await receipt(lost.taskId);
  assert.equal(unknown.reserved_tokens,'102400');
  assert.equal(unknown.settled_tokens,null);
  const refused=await ask(other,refusedPrompt);
  await finished(refused.taskId,'failed','MODEL_TOKEN_BUDGET');
  assert.deepEqual(requests.map(item=>item.requirement),[firstPrompt,'model-connection-check',lostPrompt]);
  await h.pool.query("UPDATE model_reservations SET reserved_at=now()-interval '1 hour 1 second' WHERE id=$1",[unknown.id]);
  const recovered=await ask(other,recoveredPrompt);
  await finished(recovered.taskId,'succeeded');
  assert.equal((await receipt(recovered.taskId)).settled_cost_micros,'180');
  assert.deepEqual(requests.map(item=>item.requirement),[firstPrompt,'model-connection-check',lostPrompt,recoveredPrompt]);
  checked.push('ambiguous-request-keeps-its-reservation-and-is-not-replayed','admission-recovers-after-the-old-reservation-ages-out');
  const report=await h.record({status:'passed',target:'model-budget',checked,
    counts:{acceptedByProvider:requests.length,concurrentWorkers:2},results:{reservedTokens:reserved.reserved_tokens,
      settledTokens:settled.settled_tokens,reservedCostMicros:reserved.reserved_cost_micros,settledCostMicros:settled.settled_cost_micros},
    notCovered:['actual-provider-prices','provider-invoice','production-runsc']});
  console.log('模型额度验收通过 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,75}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'model-budget',checked,step,reason}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/model-budget\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  first.resolve();
  await h?.destroy();
  await database?.cleanup();
  provider.closeAllConnections();
  if(provider.listening)await new Promise(resolve=>provider.close(resolve));
  if(temporary)await rm(temporary,{recursive:true,force:true});
}
