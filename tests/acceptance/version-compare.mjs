import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import sharp from 'sharp';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace,staticWorkspace} from './workspace-fixtures.mjs';

const first='创建一个用于版本审阅的采购台账';
const second='改版采购标题，并新增统计、表结构和后台任务';
const outagePrompt='为采购台账添加采购流程标题';
const otherPrompt='独立静态项目用于核对版本归属';
const dataName='已发布的采购记录';
const panel=page=>page.getByRole('region',{name:'版本比较'});
const files=page=>panel(page).getByRole('navigation',{name:'变更文件'});
const detail=page=>panel(page).getByRole('region',{name:'文件变更详情'});
const frame=page=>page.frameLocator('iframe[title="应用预览"]');

async function submit(page,endpoint,button){
  const [response]=await Promise.all([page.waitForResponse(reply=>reply.request().method()==='POST'&&
    new URL(reply.url()).pathname.endsWith(endpoint)),button.click()]);
  if(response.status()!==202)throw Error('COMPARE_HTTP_'+response.status());
  return response.json();
}
async function completed(h,id){
  const task=await waitFor(async()=>(await h.pool.query(`SELECT phase,error_code,output_version FROM tasks WHERE id=$1
    AND phase IN ('succeeded','failed','cancelled')`,[id])).rows[0],'比较用版本终态',85000);
  if(task.phase!=='succeeded')throw Error(task.error_code??'COMPARE_TASK_FAILED');
  return task.output_version;
}
async function create(page,prompt){
  await page.getByLabel('描述你的应用').fill(prompt);
  return submit(page,'/api/projects',page.getByRole('button',{name:'开始构建',exact:true}));
}
async function signIn(h,address=h.origin){
  const page=await h.browser.newPage({viewport:{width:1440,height:940}});
  page.setDefaultTimeout(20000);
  page.on('dialog',dialog=>void dialog.accept());
  await page.goto(address);
  await login(page,h.credential);
  return page;
}

let h,database,worker,step='创建并发布原版采购应用',modelAvailable=true,outageCalls=0;
const checked=[],continuity=[],evidence={};
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const original=structuredClone(fullWorkspace);
  const docs=original.workspace.files;
  docs['src/old-helper.ts']='export const stable = "同一份工具源码";';
  docs['src/obsolete.ts']='export const obsolete = true;';
  docs['src/assets/image.png']=(await sharp({create:{width:16,height:16,channels:3,background:'#304d7a'}}).png().toBuffer()).toString('base64');
  const updatedImage=(await sharp({create:{width:17,height:15,channels:3,background:'#654b20'}}).png().toBuffer()).toString('base64');
  const change={changes:{
    files:{
      'src/content.ts':docs['src/content.ts'].replace('采购记录 · 首版','采购记录 · 更新版'),
      'src/old-helper.ts':null,'src/relocated.ts':docs['src/old-helper.ts'],
      'src/obsolete.ts':null,'src/filters.ts':'export const filters = ["采购"];',
      'src/assets/image.png':updatedImage,
      'server/index.ts':docs['server/index.ts']+'\nexport function summary({rows}:any){return {data:{count:rows.length}};}',
    },
    routes:[{method:'GET',path:'/purchase-summary',handler:'summary',mode:'read',input:{},output:{count:'integer'},probe:{input:{},rows:[]}}],
    tables:{purchases:[{name:'title',type:'string',required:true},{name:'quantity',type:'integer',default:1}]},
    jobs:[{id:'purchase-review',name:'定时核对采购量',cron:'0 23 1 * *',timeZone:'UTC',method:'GET',path:'/purchase-summary',input:{}}],
  }};
  const provider=await h.modelServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const payload=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const {requirement}=JSON.parse(payload.messages[1].content);
    res.setHeader('Content-Type','application/json');
    if(requirement===outagePrompt){
      outageCalls++;
      if(!modelAvailable){res.writeHead(503).end(JSON.stringify({error:{message:'maintenance'}}));return;}
    }
    const recovery={changes:{files:{'src/content.ts':docs['src/content.ts'].replace('采购记录 · 首版','采购记录 · 恢复版')}}};
    const content=JSON.stringify(requirement===first?original:requirement===second?change:
      requirement===outagePrompt?recovery:staticWorkspace);
    res.end(JSON.stringify({id:'compare-fixture-'+randomUUID(),choices:[{message:{content}}]}));
  });
  worker=await h.worker({OPENAI_BASE_URL:provider,OPENAI_MODEL:'compare-fixture'});
  const page=await signIn(h);
  const initial=await create(page,first);
  evidence.project=initial.projectId;
  const v1=await completed(h,initial.taskId);
  evidence.base=v1;
  await frame(page).getByRole('heading',{name:'采购记录 · 首版'}).waitFor();
  const release=await submit(page,'/releases',page.getByRole('button',{name:'发布此版本',exact:true}));
  await completed(h,release.taskId);
  const address=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  const live=await signIn(h,address);
  await frame(live).getByLabel('采购项').fill(dataName);
  await frame(live).getByRole('button',{name:'保存采购项'}).click();
  await frame(live).getByText('后端已核验 '+dataName,{exact:true}).waitFor();

  step='从历史比较真实源码、移动及二进制变更';
  await page.locator('#change').fill(second);
  const updated=await submit(page,'/builds',page.getByRole('button',{name:'提交需求',exact:true}));
  const v2=await completed(h,updated.taskId);
  evidence.target=v2;
  await frame(page).getByRole('heading',{name:'采购记录 · 更新版'}).waitFor();
  await page.getByRole('button',{name:'历史',exact:true}).click();
  await page.getByRole('button',{name:'比较 V2',exact:true}).click();
  assert.equal(await panel(page).getByLabel('基准版本').inputValue(),v1);
  assert.equal(await panel(page).getByLabel('目标版本').inputValue(),v2);
  await files(page).getByRole('button',{name:/src\/content\.ts 修改/}).click();
  const lines=panel(page).getByRole('region',{name:'逐行差异'});
  await lines.locator('[data-operation="-"] code').filter({hasText:'采购记录 · 首版'}).waitFor();
  await lines.locator('[data-operation="+"] code').filter({hasText:'采购记录 · 更新版'}).waitFor();
  await files(page).getByRole('button',{name:/src\/filters\.ts 新增/}).waitFor();
  await files(page).getByRole('button',{name:/src\/obsolete\.ts 删除/}).waitFor();
  await files(page).getByRole('button',{name:/src\/relocated\.ts.*重命名/}).click();
  await detail(page).getByText(/文件内容相同/).waitFor();
  await files(page).getByRole('button',{name:/src\/assets\/image\.png/}).click();
  await detail(page).getByText(/媒体文件/).waitFor();
  checked.push('history-compares-the-right-immutable-versions','line-numbers-and-content-show-real-replacements',
    'added-removed-renamed-and-binary-changes-are-distinguishable');

  step='查看历史源码、反向比较和应用配置';
  await files(page).getByRole('button',{name:/src\/content\.ts 修改/}).click();
  await detail(page).getByRole('button',{name:'查看原文件',exact:true}).click();
  await page.locator('.source-file pre').filter({hasText:'采购记录 · 首版'}).waitFor();
  assert.equal(await page.getByRole('button',{name:'编辑源码',exact:true}).isDisabled(),true);
  await page.getByRole('button',{name:'历史',exact:true}).click();
  await page.getByRole('button',{name:'比较版本',exact:true}).click();
  await panel(page).getByRole('button',{name:'交换版本',exact:true}).click();
  await panel(page).getByLabel('搜索变更文件').fill('content.ts');
  await panel(page).locator('[data-operation="-"] code').filter({hasText:'采购记录 · 更新版'}).waitFor();
  await panel(page).getByLabel('搜索变更文件').fill('');
  await panel(page).getByRole('combobox',{name:'变更类型',exact:true}).selectOption('config');
  await files(page).getByRole('button',{name:/业务路由 修改/}).click();
  await detail(page).getByText(/purchase-summary/).first().waitFor();
  await files(page).getByRole('button',{name:/数据表结构 修改/}).click();
  await detail(page).getByText(/"quantity"/).first().waitFor();
  await files(page).getByRole('button',{name:/后台任务 修改/}).click();
  await detail(page).getByText(/purchase-review/).first().waitFor();
  checked.push('diff-opens-the-exact-read-only-historical-source-file','search-and-swapping-change-the-comparison-direction',
    'routes-table-schema-and-jobs-have-readable-configuration-diffs');

  step='审阅上线差异并更新原地址';
  await page.getByRole('button',{name:'历史',exact:true}).click();
  const v2Card=page.locator('.versions article').filter({has:page.getByText('V2',{exact:true})});
  await v2Card.getByRole('button',{name:'预览',exact:true}).click();
  await page.getByRole('button',{name:'发布',exact:true}).click();
  await page.getByRole('button',{name:'查看上线差异',exact:true}).click();
  assert.equal(await panel(page).getByLabel('基准版本').inputValue(),v1);
  assert.equal(await panel(page).getByLabel('目标版本').inputValue(),v2);
  await files(page).getByRole('button',{name:/src\/content\.ts/}).click();
  await panel(page).locator('[data-operation="+"] code').filter({hasText:'采购记录 · 更新版'}).waitFor();
  const {rows:[project]}=await h.pool.query('SELECT current_version,published_version FROM projects WHERE id=$1',[initial.projectId]);
  assert.deepEqual(project,{current_version:v2,published_version:v1});
  await page.setViewportSize({width:390,height:850});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true);
  await page.screenshot({path:join(h.evidence,'comparison-mobile.png')});
  await page.setViewportSize({width:1440,height:940});
  await page.getByRole('button',{name:'返回发布',exact:true}).click();
  const deployed=await submit(page,'/releases',page.getByRole('button',{name:'更新至 V2',exact:true}));
  await completed(h,deployed.taskId);
  assert.equal(await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href'),address);
  await live.reload();
  await frame(live).getByRole('heading',{name:'采购记录 · 更新版'}).waitFor();
  await frame(live).getByText('后端已核验 '+dataName,{exact:true}).waitFor();
  checked.push('pre-publish-review-is-read-only','reviewed-version-updates-the-same-live-application-and-keeps-data',
    'mobile-compare-does-not-overflow-the-workbench');

  step='拒绝将另一项目的实际版本加入比较';
  const secondProject=await signIn(h);
  const other=await create(secondProject,otherPrompt);
  const otherVersion=await completed(h,other.taskId);
  const denied=await page.evaluate(async ({project,base,target})=>{
    const reply=await fetch('/api/projects/'+project+'/compare?'+new URLSearchParams({base,target}));
    return reply.status;
  },{project:initial.projectId,base:v1,target:otherVersion});
  assert.equal(denied,404);
  checked.push('cross-project-version-pair-is-rejected');

  step='上游故障期间处理已过期的预览并保留线上工作';
  await page.getByRole('button',{name:'预览',exact:true}).click();
  await frame(page).getByLabel('采购项').fill('预览已保存的专用采购记录');
  await frame(page).getByRole('button',{name:'保存采购项'}).click();
  await frame(page).getByText('后端已核验 预览已保存的专用采购记录',{exact:true}).waitFor();
  const iframe=page.locator('iframe[title="应用预览"]');
  const oldPreviewUrl=new URL(await iframe.getAttribute('src'));
  const oldLease=oldPreviewUrl.pathname.split('/').at(-1);
  modelAvailable=false;
  const expired=await h.pool.query(`UPDATE preview_sessions SET expires_at=now()-interval '1 second'
    WHERE id=$1 AND project_id=$2 AND version_id=$3`,[oldLease,initial.projectId,v2]);
  assert.equal(expired.rowCount,1);
  await frame(page).getByLabel('采购项').fill('过期预览不应写入此行');
  await frame(page).getByRole('button',{name:'保存采购项'}).click();
  const previewPanel=page.locator('.preview-panel');
  await previewPanel.getByRole('alert').getByText(/预览已过期/).waitFor();
  await page.locator('#change').fill(outagePrompt);
  const outage=await submit(page,'/builds',page.getByRole('button',{name:'提交需求',exact:true}));
  const {error_code,failed_phase,output_version}=await waitFor(async()=>(await h.pool.query(`SELECT error_code,failed_phase,output_version
    FROM tasks WHERE id=$1 AND phase='failed'`,[outage.taskId])).rows[0],'模型故障终态');
  assert.equal(output_version,null);
  assert.equal(outageCalls,1);
  const failedAlert=page.getByRole('alert').filter({hasText:'模型请求失败'});
  await failedAlert.waitFor();
  const reloadedPreview=page.waitForResponse(response=>response.request().method()==='POST'&&
    new URL(response.url()).pathname.endsWith('/previews')&&response.status()===201);
  await previewPanel.getByRole('button',{name:'重新加载',exact:true}).click();
  const renewed=await (await reloadedPreview).json();
  assert.notEqual(renewed.previewId,oldLease);
  assert.equal(renewed.id,v2);
  await frame(page).getByText('后端已核验 预览已保存的专用采购记录',{exact:true}).waitFor();
  assert.equal(await frame(page).getByText(/过期预览不应写入此行/).count(),0);
  const liveSaved='供应商故障期间保存的线上记录';
  await frame(live).getByLabel('采购项').fill(liveSaved);
  await frame(live).getByRole('button',{name:'保存采购项'}).click();
  await frame(live).getByText('后端已核验 '+liveSaved,{exact:true}).waitFor();
  await live.reload();
  await frame(live).getByRole('heading',{name:'采购记录 · 更新版'}).waitFor();
  await frame(live).getByText('后端已核验 '+liveSaved,{exact:true}).waitFor();
  await frame(live).getByText('后端已核验 '+dataName,{exact:true}).waitFor();
  continuity.push('expired-preview-rejects-writes-and-renews-with-existing-data-during-outage',
    'upstream-503-preserves-the-current-version-and-records-a-single-failed-attempt',
    'published-application-can-write-and-reload-while-the-model-is-unavailable');

  step='上游恢复后显式重试，线上版本保持不变';
  modelAvailable=true;
  const retry=await submit(page,'/retry',failedAlert.locator('..').getByRole('button',{name:'重试',exact:true}));
  const v3=await completed(h,retry.taskId);
  await frame(page).getByRole('heading',{name:'采购记录 · 恢复版'}).waitFor();
  assert.equal(outageCalls,2);
  const {rows:[afterRetry]}=await h.pool.query('SELECT current_version,published_version FROM projects WHERE id=$1',[initial.projectId]);
  assert.deepEqual(afterRetry,{current_version:v3,published_version:v2});
  continuity.push('explicit-retry-builds-a-new-preview-without-changing-the-live-version');
  evidence.continuity={failedTask:outage.taskId,retryTask:retry.taskId,recoveredVersion:v3,failedPhase:failed_phase,failedCode:error_code};

  const result=await h.record({target:'version-comparison-and-continuity',status:'passed',checked,continuity,evidence,notCovered:['real-model','production-runsc']});
  console.log('版本比较验收通过 '+result);
}catch(error){
  const reason=/^[A-Z0-9_]{3,75}$/.test(error.message)?error.message:error.name;
  await h?.record({target:'version-comparison-and-continuity',status:'failed',step,reason,checked,continuity}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/version-compare\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
}
