import assert from 'node:assert/strict';
import {join} from 'node:path';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace} from './workspace-fixtures.mjs';

const title='活动报价服务';
const secondTitle='已更新的活动报价服务';
const updatePrompt='更新活动报价页面的标题';
const privateInput='diagnostic-synthetic-private-payload';
const savedName='诊断验收保留的报价采购项';
const app=page=>page.frameLocator('iframe[title="应用预览"]');
const monitor=page=>page.getByRole('region',{name:'线上运行诊断',exact:true});

function workspace(heading){
  const tool=structuredClone(fullWorkspace);
  const files=tool.workspace.files;
  files['src/content.ts']='export function heading(){return '+JSON.stringify(heading)+';}';
  files['src/index.tsx']=files['src/index.tsx'].replace('const [ready,setReady]=useState(false);',`const [ready,setReady]=useState(false);
    const [memo,setMemo]=useState('');
    const [quote,setQuote]=useState('');
    async function price(mode:string){
      try {const result=await (window as any).Atoms.call('GET','/quote',{mode,memo});setQuote('报价 '+result.data.amount);}
      catch(error){setQuote(String(error));}
    }`).replace('<p>{info.label}</p>',`<p>{info.label}</p><label>报价备注<input value={memo} onChange={event=>setMemo(event.target.value)}/></label>
    <button onClick={()=>void price('ok')}>计算报价</button>
    <button onClick={()=>void price('bad')}>异常报价</button>
    <button onClick={()=>void price('throw')}>执行故障</button><output aria-label="报价结果">{quote}</output>`);
  files['server/index.ts']+=`\nexport function price({input}:{input:{mode:string;memo:string}}){
    if(input.mode==='bad')return {data:{amount:input.memo}};
    if(input.mode==='throw')throw Error('internal secret '+input.memo);
    return {data:{amount:125}};
  }`;
  tool.workspace.routes=[{method:'GET',path:'/quote',handler:'price',mode:'read',input:{mode:'string',memo:'string'},
    output:{amount:'integer'},probe:{input:{mode:'ok',memo:''},rows:[]}}];
  return tool;
}

async function submitted(page,path,click){
  const [response]=await Promise.all([page.waitForResponse(reply=>reply.request().method()==='POST'&&
    new URL(reply.url()).pathname.endsWith(path)),click()]);
  const body=await response.json();
  if(response.status()!==202)throw Error(body.code??'OBSERVATION_HTTP_'+response.status());
  return body;
}

async function completed(h,id){
  const result=await waitFor(async()=>(await h.pool.query(`SELECT phase,output_version,error_code FROM tasks
    WHERE id=$1 AND phase IN ('succeeded','failed','cancelled')`,[id])).rows[0],'诊断应用构建与发布终态',70000);
  if(result.phase!=='succeeded')throw Error(result.error_code??'UNEXPECTED_OBSERVATION_BUILD');
  return result.output_version;
}

async function runtimeCall(page,button,status){
  const [response]=await Promise.all([page.waitForResponse(reply=>reply.request().method()==='POST'&&
    /\/api\/(?:runtime\/[^/]+|previews\/[^/]+\/requests)$/.test(new URL(reply.url()).pathname)&&
    reply.request().postDataJSON()?.route?.path==='/quote'),app(page).getByRole('button',{name:button,exact:true}).click()]);
  assert.equal(response.status(),status);
  return {id:response.headers()['x-request-id'],body:await response.json()};
}

let database,h,worker,step='准备独立的运行诊断验收环境';
const checked=[],evidence={};
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const model=await h.modelServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const {messages}=JSON.parse(Buffer.concat(chunks));
    const content=workspace(messages.some(item=>typeof item.content==='string'&&item.content.includes(updatePrompt))?secondTitle:title);
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(content)}}]}));
  });
  worker=await h.worker({OPENAI_BASE_URL:model,OPENAI_MODEL:'runtime-observation-fixture'});
  const page=await h.browser.newPage({viewport:{width:1440,height:960}});
  page.setDefaultTimeout(24000);
  page.on('dialog',dialog=>{if(dialog.type()==='confirm')void dialog.accept();else void dialog.dismiss();});
  await page.goto(h.origin);
  await login(page,h.credential);

  step='建立应用并核对预览故障与线上上下文隔离';
  await page.getByLabel('描述你的应用').fill('生成一个报价页面，保留采购数据');
  const project=await submitted(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建',exact:true}).click());
  const first=await completed(h,project.taskId);
  await app(page).getByRole('heading',{name:title,exact:true}).waitFor();
  await app(page).getByLabel('报价备注').fill('仅预览');
  const previewFailure=await runtimeCall(page,'异常报价',422);
  assert.equal(previewFailure.body.code,'APP_ROUTE_RESULT_INVALID');
  const released=await submitted(page,'/releases',()=>page.getByRole('button',{name:'发布此版本',exact:true}).click());
  assert.equal(await completed(h,released.taskId),first);
  const address=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  const live=await h.browser.newPage({viewport:{width:390,height:850}});
  await live.goto(address);
  await login(live,h.credential);
  await app(live).getByRole('heading',{name:title,exact:true}).waitFor();
  await app(live).getByLabel('采购项').fill(savedName);
  await app(live).getByRole('button',{name:'保存采购项',exact:true}).click();
  await app(live).getByText('后端已核验 '+savedName,{exact:true}).waitFor();
  await app(live).getByLabel('报价备注').fill(privateInput);
  await runtimeCall(live,'计算报价',200);
  await app(live).getByText('报价 125',{exact:true}).waitFor();
  const malformed=await runtimeCall(live,'异常报价',422);
  const thrown=await runtimeCall(live,'执行故障',422);
  assert.equal(malformed.body.code,'APP_ROUTE_RESULT_INVALID');
  assert.equal(thrown.body.code,'APP_EXECUTION_FAILED');
  evidence.ids={malformed:malformed.id,thrown:thrown.id};
  evidence.project=project.projectId;

  step='在发布页核对状态、版本、请求 ID 和脱敏边界';
  await page.getByRole('button',{name:'发布',exact:true}).click();
  await page.getByRole('button',{name:'线上运行诊断',exact:true}).click();
  const firstError=monitor(page).getByRole('article',{name:'请求 '+malformed.id,exact:true});
  await firstError.getByText('业务接口返回格式错误',{exact:true}).waitFor();
  await firstError.getByText(/GET \/quote · HTTP 422/).waitFor();
  await firstError.getByText(/V1 · 发布代次 1/).waitFor();
  await monitor(page).getByRole('article',{name:'请求 '+thrown.id,exact:true}).getByText('隔离后端执行失败',{exact:true}).waitFor();
  assert.equal(await monitor(page).getByRole('article',{name:'请求 '+previewFailure.id,exact:true}).count(),0);
  const count=await monitor(page).locator('dl div').filter({hasText:'应用故障'}).locator('dd').textContent();
  assert.equal(count,'2');
  const endpoint='/api/projects/'+project.projectId+'/runtime-observation';
  const body=await page.evaluate(async endpoint=>{
    const response=await fetch(endpoint);
    return response.text();
  },endpoint);
  assert.ok(!body.includes(privateInput)&&!body.includes(savedName)&&!body.includes('internal secret'));
  const rows=await h.pool.query('SELECT to_jsonb(f) AS sample FROM runtime_observation_failures f WHERE project_id=$1',[project.projectId]);
  assert.equal(rows.rowCount,2);
  assert.ok(!JSON.stringify(rows.rows).includes(privateInput));
  const blocked=await live.evaluate(async endpoint=>fetch(endpoint).then(response=>response.status),endpoint);
  assert.equal(blocked,404);
  checked.push('published-errors-grouped-by-version-code-and-request-with-real-browser-calls','preview-errors-excluded',
    'app-session-cannot-read-studio-observations','payloads-and-application-records-absent-from-durable-observations');

  step='在手机查看故障并生成可编辑的修复需求';
  await page.setViewportSize({width:390,height:850});
  await page.getByRole('button',{name:'应用与源码',exact:true}).click();
  assert.equal(await monitor(page).evaluate(node=>node.scrollWidth<=node.clientWidth+2),true);
  await firstError.scrollIntoViewIfNeeded();
  await page.screenshot({path:join(h.evidence,'runtime-observation-mobile.png')});
  await firstError.getByRole('button',{name:'起草修复需求',exact:true}).click();
  const draft=page.locator('#change');
  assert.match(await draft.inputValue(),new RegExp(malformed.id));
  assert.ok(!(await draft.inputValue()).includes(privateInput));
  assert.equal((await h.pool.query("SELECT count(*)::int AS count FROM tasks WHERE project_id=$1 AND kind='build'",[project.projectId])).rows[0].count,1);
  checked.push('mobile-view-and-editable-repair-draft-do-not-send-a-build');

  step='发布新版后区分历史故障并在 API 重启后保留诊断';
  await page.setViewportSize({width:1440,height:960});
  await draft.fill(updatePrompt);
  const revision=await submitted(page,'/builds',()=>page.getByRole('button',{name:'提交需求',exact:true}).click());
  const second=await completed(h,revision.taskId);
  await page.getByRole('button',{name:'预览',exact:true}).click();
  await app(page).getByRole('heading',{name:secondTitle,exact:true}).waitFor();
  const promoted=await submitted(page,'/releases',()=>page.getByRole('button',{name:'发布此版本',exact:true}).click());
  assert.equal(await completed(h,promoted.taskId),second);
  await live.reload();
  await app(live).getByText('后端已核验 '+savedName,{exact:true}).waitFor();
  await h.restartApi();
  await page.getByRole('button',{name:'发布',exact:true}).click();
  await page.getByRole('button',{name:'线上运行诊断',exact:true}).click();
  await monitor(page).getByText('最近 7 天暂无该范围的故障样本。',{exact:true}).waitFor();
  await monitor(page).getByLabel('发布范围').selectOption('all');
  await monitor(page).getByRole('article',{name:'请求 '+malformed.id,exact:true}).waitFor();
  checked.push('generation-filter-keeps-old-faults-out-of-a-new-release','diagnostics-and-application-data-survive-api-restart');
  evidence.versions={first,second};
  const path=await h.record({status:'passed',target:'published-runtime-observation',checked,evidence,
    notCovered:['real-model','production-traffic','production-runsc']});
  console.log('线上运行诊断验收通过 '+path);
}catch(error){
  const reason=/^[A-Z0-9_]{3,85}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'published-runtime-observation',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/runtime-observation\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
}
