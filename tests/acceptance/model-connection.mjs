import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {login,stop} from './flow.mjs';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';

const path='/api/agent/model-checks';
const testKey='local-synthetic-model-check-key';
const upstreamBody='local-synthetic-private-error-text';
const requests=[];
const checked=[];
const evidence={};
let reply='chat';
let database,h,worker,temporary;
let step='准备回环模型服务与专用数据库';
const provider=createServer(async(req,res)=>{
  const chunks=[];
  for await(const chunk of req)chunks.push(chunk);
  const input=JSON.parse(Buffer.concat(chunks).toString());
  requests.push({path:req.url,authorized:req.headers.authorization==='Bearer '+testKey,input});
  if(reply==='hang')return;
  if(reply==='reject'){
    res.writeHead(401,{'Content-Type':'application/json'}).end(JSON.stringify({error:{message:upstreamBody}}));
    return;
  }
  if(reply==='tools'){
    res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{
      id:'fixture-tool-call',type:'function',function:{name:'atoms_connection_check',arguments:JSON.stringify({value:'ready'})},
    }]}}]}));
    return;
  }
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  res.write('data: '+JSON.stringify({choices:[{delta:{content:'READY'},finish_reason:null}]})+'\n\n');
  res.end('data: '+JSON.stringify({choices:[{delta:{},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
});

async function queue(page,dialog){
  const [response]=await Promise.all([
    page.waitForResponse(item=>new URL(item.url()).pathname===path&&item.request().method()==='POST'),
    dialog.getByRole('button',{name:'检测连接',exact:true}).click(),
  ]);
  assert.equal(response.status(),202);
  return {check:await response.json(),request:response.request()};
}

async function historyRequest(page,body,key){
  return page.evaluate(async({path,body,key})=>{
    const response=await fetch(path,body?{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},
      body:JSON.stringify(body)}:undefined);
    return {status:response.status,body:await response.text()};
  },{path,body,key});
}

try{
  provider.listen(0,'127.0.0.1');
  await once(provider,'listening');
  temporary=await mkdtemp('/tmp/atoms-model-connection-');
  const profiles=join(temporary,'profiles.json');
  await writeFile(profiles,JSON.stringify({default:'legacy-protocol',profiles:[
    {id:'legacy-protocol',label:'兼容文本模型',model:'fixture-legacy',baseUrl:`http://127.0.0.1:${provider.address().port}/v1`,stream:false},
    {id:'diagnostic',label:'专用检测模型',model:'fixture-check',baseUrl:`http://127.0.0.1:${provider.address().port}/v1`,
      keyEnv:'ATOMS_MODEL_KEY_CHECK',tokenLimitField:'max_completion_tokens'},
  ]}));
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl,modelFixture:profiles});
  assert.equal((await h.requestLocalHttps(h.origin,path)).status,401);
  const page=await h.browser.newPage({viewport:{width:1360,height:850}});
  page.setDefaultTimeout(18000);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.name));
  await page.goto(h.origin);
  await login(page,h.credential);
  assert.equal(new URL(page.url()).origin,h.origin);
  assert.match(await page.title(),/Atoms/);
  const open=page.getByRole('button',{name:'模型连接',exact:true});
  await open.click();
  const dialog=page.getByRole('dialog',{name:'模型连接',exact:true});
  const status=text=>dialog.getByRole('status').filter({hasText:text});
  const latest=dialog.getByRole('list',{name:'检测记录'}).getByRole('listitem').first();
  await status('暂无检测记录').waitFor();

  step='从工作台提交所选模型的文本检测并确保重复请求只入队一次';
  await dialog.getByLabel('检测模型').selectOption('diagnostic');
  const {check,request}=await queue(page,dialog);
  evidence.chatCheck=check.id;
  await status('等待 Worker').waitFor();
  assert.equal(check.requested_model.model,'fixture-check');
  assert.equal(requests.length,0);
  const key=await request.headerValue('idempotency-key');
  const duplicate=await historyRequest(page,request.postDataJSON(),key);
  assert.equal(duplicate.status,202);
  assert.equal(JSON.parse(duplicate.body).id,check.id);
  await dialog.getByRole('button',{name:'关闭',exact:true}).click();
  await dialog.waitFor({state:'hidden'});
  await waitFor(()=>open.evaluate(node=>node===document.activeElement),'恢复模型连接入口焦点');
  await open.click();
  await status('等待 Worker').waitFor();
  worker=await h.worker({ATOMS_MODEL_KEY_CHECK:testKey});
  await status('检测通过').waitFor();
  await latest.getByText(/HTTP 200 · 流式/).waitFor();
  assert.equal(requests.length,1);
  assert.equal(requests[0].path,'/v1/chat/completions');
  assert.equal(requests[0].authorized,true);
  assert.deepEqual(requests[0].input,{model:'fixture-check',messages:[{role:'user',content:'Reply with the single word READY.'}],
    max_completion_tokens:256,stream:true});
  checked.push('anonymous-diagnostic-history-is-denied','same-submission-uses-one-job','dialog-reopens-with-active-job-and-restores-focus',
    'browser-observes-worker-stream-and-selected-request-protocol');

  step='在手机尺寸验证工具检测及浏览器授权失败反馈';
  await page.setViewportSize({width:390,height:840});
  reply='tools';
  await dialog.getByLabel('检测模型').selectOption('diagnostic');
  await dialog.getByLabel('检测方式').selectOption('tools');
  const tools=await queue(page,dialog);
  evidence.toolsCheck=tools.check.id;
  await latest.getByText('工具调用 · 检测通过',{exact:true}).waitFor();
  await latest.getByText(/HTTP 200 · JSON/).waitFor();
  assert.equal(requests.length,2);
  assert.equal(requests[1].input.tools[0].function.name,'atoms_connection_check');
  assert.equal(requests[1].input.stream,undefined);
  assert.equal(await dialog.evaluate(node=>node.scrollWidth<=node.clientWidth),true);
  await dialog.screenshot({path:join(h.evidence,'model-connection-mobile.png')});
  reply='reject';
  await dialog.getByLabel('检测方式').selectOption('chat');
  await queue(page,dialog);
  await status('检测失败').waitFor();
  await latest.getByText(/模型服务拒绝授权/).waitFor();
  const {status:historyStatus,body:raw}=await historyRequest(page);
  assert.equal(historyStatus,200);
  assert.ok([testKey,upstreamBody,'127.0.0.1'].every(value=>!raw.includes(value)));
  assert.equal(JSON.parse(raw).checks[0].error_code,'MODEL_CHECK_AUTH');
  checked.push('tool-call-format-is-checked-on-mobile','upstream-authorization-failure-shows-a-fixed-message-and-no-private-body');

  step='中断等待回包的 Worker，验证新 Worker 不会重发';
  reply='hang';
  const interrupted=await queue(page,dialog);
  await waitFor(()=>requests.length===4,'等待出站检测');
  await stop(worker,'SIGKILL');
  worker=null;
  await h.pool.query("UPDATE model_connection_checks SET lease_until=now()-interval '1 second' WHERE id=$1",[interrupted.check.id]);
  worker=await h.worker({ATOMS_MODEL_KEY_CHECK:testKey});
  await status('结果未确认').waitFor();
  await latest.getByText(/模型服务端的处理结果未确认/).waitFor();
  assert.equal(requests.length,4);
  const {rows:[record]}=await h.pool.query('SELECT phase,request_started_at,lease FROM model_connection_checks WHERE id=$1',[interrupted.check.id]);
  assert.equal(record.phase,'unknown');
  assert.ok(record.request_started_at);
  assert.equal(record.lease,null);
  const {rows:[count]}=await h.pool.query('SELECT count(*)::int AS dispatched FROM model_connection_checks WHERE request_started_at IS NOT NULL');
  assert.equal(count.dispatched,4);
  assert.deepEqual(errors,[]);
  checked.push('dispatched-interruption-is-durable-without-automatic-resubmission','browser-has-no-uncaught-page-errors');
  const report=await h.record({status:'passed',target:'model-connection',checked,evidence,notCovered:['real-provider-models','production-runsc']});
  console.log('模型连接验收通过 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,75}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'model-connection',checked,step,reason}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/model-connection\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
  provider.closeAllConnections();
  if(provider.listening)await new Promise(resolve=>provider.close(resolve));
  if(temporary)await rm(temporary,{recursive:true,force:true});
}
