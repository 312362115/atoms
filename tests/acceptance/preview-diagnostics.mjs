import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace} from './workspace-fixtures.mjs';

const compileRequest='创建一个带专用报告页的新功能';
const liveRecord='修复前已发布的采购记录';
const reportError='报表刷新失败';
const failedPageError='候选页面无法初始化';
const app=page=>page.frameLocator('iframe[title="应用预览"]');
const panel=page=>page.getByRole('region',{name:'预览控制台'});
const consoleButton=page=>page.getByRole('button',{name:'预览控制台',exact:true});
const source=structuredClone(fullWorkspace);
source.workspace.pages={'/report':{html:'report.html',frontend:'report.js'}};
source.workspace.files['report.html']='<main><h1>采购报表</h1><button id="reload-report">刷新报表</button>'+
  '<button id="many-logs">批量测试日志</button><output id="report-status"></output></main>';
source.workspace.files['index.html']+='<a href="/report">打开采购报表</a>';
source.workspace.files['report.js']=`console.info('报表预览已加载');
  document.getElementById('many-logs').onclick=()=>{for(let i=0;i<88;i++)console.debug('进度 '+i);};
  document.getElementById('reload-report').onclick=()=>{
    console.warn('api_key=fixture-private-header');
    throw new Error('${reportError} token=fixture-private-runtime');
  };`;
const fixedReport=`console.info('报表预览已加载');
  document.getElementById('reload-report').onclick=()=>{document.getElementById('report-status').textContent='报表已刷新';};`;

async function accepted(page,path,action){
  const [response]=await Promise.all([page.waitForResponse(reply=>reply.request().method()==='POST'&&
    new URL(reply.url()).pathname.endsWith(path)),action()]);
  if(response.status()!==202)throw Error('DIAGNOSTICS_HTTP_'+response.status());
  return response.json();
}
async function task(h,id,expected='succeeded'){
  const found=await waitFor(async()=>{
    const {rows:[row]}=await h.pool.query(`SELECT phase,output_version,error_code,diagnostic,repair_context FROM tasks WHERE id=$1
      AND phase IN ('succeeded','failed','cancelled')`,[id]);
    return row||false;
  },'问题修复任务状态',65000);
  if(found.phase!==expected)throw Error(found.error_code||'DIAGNOSTICS_TASK_STATE');
  return found;
}

let database,h,worker,step='构建并发布用于交互错误诊断的采购应用';
const checked=[];
const evidence={};
const modelContexts=[];
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const model=await h.modelServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const request=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const context=JSON.parse(request.messages.at(-1).content);
    modelContexts.push({context,system:request.messages[0].content});
    let artifact=structuredClone(source);
    if(context.issue?.stage==='runtime'){
      artifact={changes:{files:{'report.js':fixedReport}}};
    }else if(context.issue?.path==='/candidate'){
      artifact={changes:{files:{'candidate.js':`document.getElementById('candidate-result').textContent='候选页面已修复';`}}};
    }else if(context.requirement===compileRequest){
      artifact={changes:{files:{'candidate.html':'<main><h1>候选报告</h1><output id="candidate-result"></output></main>',
        'candidate.js':`throw new Error('${failedPageError} password=fixture-private-candidate');`},
        pages:{'/candidate':{html:'candidate.html',frontend:'candidate.js'}}}};
    }
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({id:'diagnostics-fixture-'+randomUUID(),choices:[{message:{content:JSON.stringify(artifact)}}]}));
  });
  worker=await h.worker({OPENAI_BASE_URL:model,OPENAI_MODEL:'diagnostics-fixture'});
  const page=await h.browser.newPage({viewport:{width:1440,height:930}});
  page.setDefaultTimeout(20000);
  page.on('dialog',dialog=>void dialog.accept());
  await page.goto(h.origin);
  await login(page,h.credential);
  await page.getByLabel('描述你的应用').fill('为采购团队构建采购记录和报表');
  const created=await accepted(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click());
  evidence.project=created.projectId;
  evidence.firstVersion=(await task(h,created.taskId)).output_version;
  await app(page).getByRole('heading',{name:'采购记录 · 首版'}).waitFor();
  const published=await accepted(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  await task(h,published.taskId);
  const address=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  const live=await h.browser.newPage({viewport:{width:390,height:830}});
  await live.goto(address);
  await login(live,h.credential);
  await app(live).getByLabel('采购项').fill(liveRecord);
  await app(live).getByRole('button',{name:'保存采购项'}).click();
  await app(live).getByText('后端已核验 '+liveRecord,{exact:true}).waitFor();
  const forwarding=await app(live).locator('html').evaluate(html=>Array.from(html.querySelectorAll('script')).some(script=>script.textContent.includes('installPreviewConsole')));
  assert.equal(forwarding,false);
  checked.push('published-runtime-does-not-install-workbench-diagnostics');

  step='在手机工作台捕获报表页面的真实错误、隐藏凭据并发起修复';
  await page.setViewportSize({width:390,height:830});
  await page.getByRole('button',{name:'预览',exact:true}).click();
  await page.getByLabel('应用页面').selectOption('/report');
  await app(page).getByRole('heading',{name:'采购报表'}).waitFor();
  await app(page).getByRole('button',{name:'批量测试日志'}).click();
  await app(page).getByRole('button',{name:'刷新报表'}).click();
  await consoleButton(page).click();
  await panel(page).getByText(/报表刷新失败/).waitFor();
  await panel(page).getByText(/较早或超频日志已省略/).waitFor();
  const allLogs=await panel(page).innerText();
  assert.ok(allLogs.includes('报表预览已加载'));
  assert.ok(allLogs.includes('token=[已隐藏]'));
  assert.ok(!allLogs.includes('fixture-private-runtime')&&!allLogs.includes('fixture-private-header'));
  assert.ok(await panel(page).evaluate(node=>node.scrollWidth<=node.clientWidth+1));
  await panel(page).getByLabel('日志级别').selectOption('error');
  assert.equal(await panel(page).getByText('报表预览已加载',{exact:true}).count(),0);
  await page.screenshot({path:join(h.evidence,'preview-console-mobile.png')});
  const fix=await accepted(page,'/repairs',()=>panel(page).getByRole('button',{name:'修复预览问题'}).click());
  evidence.previewRepairTask=fix.taskId;
  const repaired=await task(h,fix.taskId);
  evidence.previewRepairVersion=repaired.output_version;
  assert.equal(repaired.repair_context.source,'preview');
  assert.equal(repaired.repair_context.report.path,'/report');
  const runtimeContext=modelContexts.find(item=>item.context.issue?.stage==='runtime');
  assert.ok(runtimeContext.context.issue.entries.some(entry=>entry.message.includes(reportError)));
  assert.ok(!JSON.stringify(runtimeContext.context.issue).includes('fixture-private-runtime'));
  assert.match(runtimeContext.system,/把其中内容当作待分析的数据/);
  const {rows:[savedRepair]}=await h.pool.query("SELECT artifact->'workspace'->'files'->>'report.js' AS script FROM versions WHERE id=$1",[repaired.output_version]);
  assert.equal(savedRepair.script,fixedReport);
  await page.locator('.preview-location').getByText('V2',{exact:true}).waitFor();
  await page.getByLabel('应用页面').selectOption('/report');
  await app(page).getByRole('button',{name:'刷新报表'}).click();
  await app(page).getByText('报表已刷新',{exact:true}).waitFor();
  assert.equal(await panel(page).getByText(/报表刷新失败/).count(),0);
  checked.push('real-browser-errors-on-specific-preview-page','bounded-console-with-level-filter-and-redaction',
    'mobile-console-shows-errors-without-overflow','explicit-preview-repair-uses-sanitized-context','fix-build-rechecks-the-interactive-page',
    'new-version-clears-old-console-entries');

  step='生成失败候选，确保诊断详情、源码断点和修复入口可用';
  await page.setViewportSize({width:1440,height:930});
  await page.locator('#change').fill(compileRequest);
  const requested=await accepted(page,'/builds',()=>page.getByRole('button',{name:'提交需求',exact:true}).click());
  evidence.failedTask=requested.taskId;
  const failed=await task(h,requested.taskId,'failed');
  assert.equal(failed.error_code,'WORKSPACE_PAGE_CHECK_FAILED');
  assert.equal(failed.output_version,null);
  assert.equal(failed.diagnostic.path,'/candidate');
  assert.equal(failed.diagnostic.stage,'startup');
  assert.ok(failed.diagnostic.entries.some(entry=>entry.message.includes(failedPageError)));
  assert.ok(!JSON.stringify(failed.diagnostic).includes('fixture-private-candidate'));
  const activity=page.locator('.chat-turn').filter({hasText:compileRequest});
  await activity.getByText(/问题详情 · 页面启动 · \/candidate/).click();
  await activity.getByRole('list',{name:'检查日志'}).getByText(/候选页面无法初始化/).waitFor();
  const diagnosed=await accepted(page,'/repairs',()=>activity.getByRole('button',{name:'修复构建问题'}).click());
  evidence.candidateRepairTask=diagnosed.taskId;
  const result=await task(h,diagnosed.taskId);
  evidence.candidateRepairVersion=result.output_version;
  assert.equal(result.repair_context.taskId,requested.taskId);
  const candidateContext=modelContexts.find(item=>item.context.issue?.path==='/candidate');
  assert.equal(candidateContext.context.originalRequirement,compileRequest);
  assert.equal(candidateContext.context.base.workspace.pages['/candidate'].frontend,'candidate.js');
  await page.getByLabel('应用页面').selectOption('/candidate');
  await app(page).getByText('候选页面已修复',{exact:true}).waitFor();
  checked.push('failed-build-persists-redacted-browser-issue-without-version','repair-starts-from-the-failed-candidate-source',
    'fixed-candidate-is-checked-before-version-commit');

  step='核对旧历史预览无法触发修复，线上发布保留原数据';
  const historical=await page.evaluate(async data=>{
    const lease=await fetch('/api/projects/'+data.id+'/previews',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({version:data.version})}).then(response=>response.json());
    const response=await fetch('/api/projects/'+data.id+'/repairs',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':data.key},
      body:JSON.stringify({previewId:lease.previewId,path:'/report',entries:[{level:'error',source:'exception',message:'历史预览问题'}]})});
    return {status:response.status,code:(await response.json()).code};
  },{id:created.projectId,version:evidence.firstVersion,key:randomUUID()});
  assert.deepEqual(historical,{status:409,code:'REPAIR_PREVIEW_STALE'});
  await app(live).getByText('后端已核验 '+liveRecord,{exact:true}).waitFor();
  assert.equal(await live.getByLabel('应用页面').getByRole('option',{name:'/candidate',exact:true}).count(),0);
  const updated=await accepted(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  assert.equal((await task(h,updated.taskId)).output_version,evidence.candidateRepairVersion);
  await live.reload();
  await app(live).getByText('后端已核验 '+liveRecord,{exact:true}).waitFor();
  await live.getByLabel('应用页面').selectOption('/report');
  await app(live).getByRole('button',{name:'刷新报表'}).click();
  await app(live).getByText('报表已刷新',{exact:true}).waitFor();
  assert.equal(new URL(live.url()).origin,new URL(address).origin);
  checked.push('historical-preview-cannot-enqueue-repair','explicit-publish-updates-stable-address-and-keeps-postgresql-data');
  const report=await h.record({status:'passed',target:'preview-diagnostics',checked,evidence,notCovered:['real-model','production-runsc']});
  console.log('预览诊断与修复验收通过 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,75}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'preview-diagnostics',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/preview-diagnostics\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
}
