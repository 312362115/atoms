import assert from 'node:assert/strict';
import {stat} from 'node:fs/promises';
import {join} from 'node:path';
import {createHarness,waitFor} from './harness.mjs';
import {demoBudget} from './demo-fixtures.mjs';
import {login} from './flow.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';

const mode=process.argv[2]??'after';
const samples=3;
const checks=[];
const scope='Fresh Chromium browser contexts on private HTTPS, identical fixed fixture application and deployment data. Sizes are the uncompressed JavaScript files requested by the browser, not network latency.';
const archive=process.env.ATOMS_ACCEPTANCE_RELEASE??null;
const frame=page=>page.frameLocator('iframe[title="应用预览"]');
let database,h,step='准备独立浏览器和数据库';

async function action(page,path,click){
  const [reply]=await Promise.all([page.waitForResponse(response=>response.request().method()==='POST'&&
    new URL(response.url()).pathname.endsWith(path)),click()]);
  assert.equal(reply.status(),202);
  return reply.json();
}
async function task(id){
  const row=await waitFor(async()=>{
    const {rows:[item]}=await h.pool.query("SELECT id,phase,error_code FROM tasks "+
      "WHERE id=$1 AND phase IN ('failed','cancelled','succeeded')",[id]);
    return item||false;
  },'应用构建或发布完成',40000);
  assert.equal(row.phase,'succeeded',row.error_code);
}
async function measure(address,cookies,visible){
  const scripts=new Set();
  const context=await h.browser.newContext({viewport:{width:1280,height:850}});
  try {
    if(cookies.length)await context.addCookies(cookies);
    const page=await context.newPage();
    page.setDefaultTimeout(15500);
    const origin=new URL(address).origin;
    page.on('response',response=>{
      const url=new URL(response.url());
      if(url.origin===origin&&response.status()===200&&/^\/assets\/[A-Za-z0-9_.-]+\.js$/.test(url.pathname)){
        scripts.add(url.pathname.slice('/assets/'.length));
      }
    });
    await page.goto(address);
    await visible(page);
    await page.waitForLoadState('networkidle');
    const files=await Promise.all([...scripts].sort().map(async name=>({name,bytes:(await stat(join('dist','assets',name))).size})));
    assert.ok(files.length>0);
    return {files,bytes:files.reduce((sum,file)=>sum+file.bytes,0)};
  }finally{await context.close();}
}
function metrics(runs){
  const values=runs.map(run=>run.bytes).sort((left,right)=>left-right);
  return {medianBytes:values[1],sampleBytes:values,files:runs[0].files};
}

try{
  assert.ok(['before','after'].includes(mode));
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const workbench=await h.browser.newPage();
  workbench.setDefaultTimeout(16000);
  workbench.on('dialog',dialog=>void dialog.accept());
  await workbench.goto(h.origin);
  await login(workbench,h.credential);
  const session=await workbench.context().cookies(h.origin);
  const model=await h.modelServer(async(req,res)=>{
    for await(const _chunk of req){}
    res.writeHead(200,{'Content-Type':'application/json'})
      .end(JSON.stringify({choices:[{message:{content:JSON.stringify(demoBudget(1))}}]}));
  });
  await h.worker({OPENAI_MODEL:'entry-loading-fixture',OPENAI_BASE_URL:model});
  await workbench.getByRole('button',{name:'试试活动预算台'}).click();
  const project=await action(workbench,'/api/projects',()=>workbench.getByRole('button',{name:'开始构建',exact:true}).click());
  await task(project.taskId);
  await frame(workbench).getByRole('heading',{name:'预算测试产物 V1',exact:true}).waitFor();
  const latest=await action(workbench,'/releases',()=>workbench.getByRole('button',{name:'发布此版本',exact:true}).click());
  await task(latest.taskId);
  const link=workbench.getByRole('link',{name:'打开线上应用',exact:true});
  await link.waitFor();
  const address=await link.getAttribute('href');

  step='从独立 Chromium 会话保存并重读已发布应用数据';
  const live=await h.browser.newPage({viewport:{width:390,height:840}});
  live.setDefaultTimeout(15000);
  await live.goto(address);
  await login(live,h.credential);
  await frame(live).locator('[data-atoms-add]').click();
  await frame(live).locator('[data-atoms-field="name"]').fill('加载拆分验收预算');
  await frame(live).locator('[data-atoms-field="unitPrice"]').fill('19');
  await frame(live).getByRole('button',{name:'保存预算',exact:true}).click();
  await frame(live).getByText('已保存',{exact:true}).waitFor();
  const liveCookies=await live.context().cookies(address);
  checks.push('published-sandbox-saves-data-after-real-browser-login');

  step='分别测量登录页、工作台和发布应用的冷缓存 JavaScript';
  const visitor=[],studio=[],published=[];
  for(let i=0;i<samples;i++){
    visitor.push(await measure(h.origin,[],page=>page.getByRole('button',{name:'登录',exact:true}).waitFor()));
    studio.push(await measure(h.origin,session,page=>page.getByRole('heading',{name:'你想做什么应用？',exact:true}).waitFor()));
    published.push(await measure(address,liveCookies,async page=>{
      const name=frame(page).locator('[data-atoms-field="name"]');
      await name.waitFor();
      assert.equal(await name.inputValue(),'加载拆分验收预算');
    }));
  }
  const result={login:metrics(visitor),workbench:metrics(studio),published:metrics(published)};
  if(mode==='after'){
    assert.ok(studio.every(run=>run.files.some(file=>file.name.startsWith('studio-'))));
    assert.ok(published.every(run=>run.files.some(file=>file.name.startsWith('published-app-'))&&
      run.files.every(file=>!file.name.startsWith('studio-'))));
    assert.ok(visitor.every(run=>run.files.every(file=>!file.name.startsWith('studio-')&&!file.name.startsWith('published-app-'))));
    checks.push('login-avoids-workbench-and-published-chunks','published-entry-avoids-the-workbench-chunk');
    step='验证工作台入口文件下载失败后可以重新加载';
    const context=await h.browser.newContext();
    try{
      await context.addCookies(session);
      const page=await context.newPage();
      page.setDefaultTimeout(15000);
      await page.route('**/assets/studio-*.js',route=>route.abort('failed'),{times:1});
      await page.goto(h.origin);
      await page.getByRole('alert').getByText('页面加载失败。',{exact:true}).waitFor();
      await page.getByRole('button',{name:'重新加载页面',exact:true}).click();
      await page.getByRole('heading',{name:'你想做什么应用？',exact:true}).waitFor();
      checks.push('failed-workbench-chunk-can-be-recovered-by-reload');
    }finally{await context.close();}
  }
  const report=await h.record({status:'passed',target:'entry-loading',variant:mode,archive,scope,measurements:result,checked:checks,
    notCovered:['production-bandwidth','real-llm-generation','production-runsc']});
  console.log('入口加载测量完成 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,75}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'entry-loading',variant:mode,step,reason}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/entry-loading\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  await h?.destroy();
  await database?.cleanup();
}
