import assert from 'node:assert/strict';
import {join} from 'node:path';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace} from './workspace-fixtures.mjs';

const name='event-budget',renamed='events-team';
const update='将采购首页标题改成团队版';
const updatedTitle='采购记录 · 团队版';
const saved='从易读平台地址保存的采购记录';
const app=page=>page.frameLocator('iframe[title="应用预览"]');
const release=page=>page.getByRole('region',{name:'发布',exact:true});
const modal=page=>page.getByRole('dialog',{name:'平台地址',exact:true});

async function request(page,method,path,click,status){
  const [response]=await Promise.all([page.waitForResponse(reply=>reply.request().method()===method&&
    new URL(reply.url()).pathname.endsWith(path)),click()]);
  const value=await response.json();
  if(response.status()!==status)throw Error(value.code??'HOSTED_ADDRESS_HTTP_'+response.status());
  return value;
}

async function complete(h,id){
  const row=await waitFor(async()=>(await h.pool.query(`SELECT phase,output_version,error_code FROM tasks WHERE id=$1
    AND phase IN ('succeeded','failed','cancelled')`,[id])).rows[0],'平台地址验收构建与发布任务',65000);
  if(row.phase!=='succeeded')throw Error(row.error_code??'HOSTED_ADDRESS_BUILD_FAILED');
  return row.output_version;
}

async function signIn(h,url=h.origin){
  const page=await h.browser.newPage({viewport:{width:1440,height:940}});
  page.setDefaultTimeout(24000);
  page.on('dialog',dialog=>{if(dialog.type()==='confirm')void dialog.accept();else void dialog.dismiss();});
  await page.goto(url);
  await login(page,h.credential);
  return page;
}

async function create(h,page,prompt){
  await page.getByLabel('描述你的应用').fill(prompt);
  const built=await request(page,'POST','/api/projects',()=>page.getByRole('button',{name:'开始构建',exact:true}).click(),202);
  await complete(h,built.taskId);
  await app(page).getByRole('heading',{name:'采购记录 · 首版',exact:true}).waitFor();
  return built;
}

async function openEditor(page){
  await page.getByRole('button',{name:'发布',exact:true}).click();
  await release(page).getByRole('button',{name:'设置平台地址',exact:true}).click();
  await modal(page).getByLabel('平台地址名称',{exact:true}).waitFor();
}

async function choose(page,label,status=200){
  await modal(page).getByLabel('平台地址名称',{exact:true}).fill(label);
  return request(page,'PATCH','/hosted-address',()=>modal(page).getByRole('button',{name:'保存平台地址',exact:true}).click(),status);
}

async function closeEditor(page){await modal(page).getByRole('button',{name:'关闭',exact:true}).click();}

async function cookieHeader(page,address){
  const value=(await page.context().cookies(address)).find(cookie=>cookie.name==='__Host-atoms-session');
  assert.ok(value);
  return value.name+'='+value.value;
}

let database,h,worker,step='初始化平台地址验收环境';
const checked=[],evidence={};
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const next={changes:{files:{'src/content.ts':'export const heading=()=>'+JSON.stringify(updatedTitle)+';'}}};
  const model=await h.modelServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const {messages}=JSON.parse(Buffer.concat(chunks));
    const fixture=messages.some(item=>typeof item.content==='string'&&item.content.includes(update))?next:fullWorkspace;
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(fixture)}}]}));
  });
  worker=await h.worker({OPENAI_BASE_URL:model,OPENAI_MODEL:'hosted-address-fixture'});
  const page=await signIn(h);
  const second=await signIn(h);

  step='首次发布前选择平台名并检查跨项目占用';
  const project=await create(h,page,'制作活动预算与采购记录');
  evidence.project=project.projectId;
  await openEditor(page);
  const editor=modal(page);
  const suggestion=await editor.getByLabel('平台地址名称').inputValue();
  assert.match(suggestion,/^[a-z0-9-]{6,30}$/);
  await editor.getByLabel('平台地址名称').fill('non.valid');
  assert.equal(await editor.getByRole('button',{name:'保存平台地址',exact:true}).isDisabled(),true);
  const reserved=await choose(page,name);
  assert.equal(new URL(reserved.platformUrl).hostname.split('.')[0],name);
  assert.equal((await h.requestLocalHttps(reserved.platformUrl,'/api/bootstrap')).status,404);
  await editor.getByText('平台地址已保存',{exact:true}).waitFor();
  await closeEditor(page);
  await create(h,second,'另一个项目用于检验地址归属');
  await openEditor(second);
  const rejected=await choose(second,name,409);
  assert.equal(rejected.code,'HOSTED_ADDRESS_TAKEN');
  await closeEditor(second);
  checked.push('valid-suggestion-and-label-constraints','reserved-address-is-not-served-before-first-publish',
    'another-project-cannot-claim-the-same-address');

  step='从可读地址访问真实发布并检查平台地址的会话边界';
  await page.getByRole('button',{name:'预览',exact:true}).click();
  const published=await request(page,'POST','/releases',()=>page.getByRole('button',{name:'发布此版本',exact:true}).click(),202);
  await complete(h,published.taskId);
  await waitFor(async()=>(await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href'))===reserved.platformUrl,'工作台已使用选定地址');
  const live=await signIn(h,reserved.platformUrl);
  await app(live).getByLabel('采购项').fill(saved);
  await app(live).getByRole('button',{name:'保存采购项',exact:true}).click();
  await app(live).getByText('后端已核验 '+saved,{exact:true}).waitFor();
  const cookie=await cookieHeader(live,reserved.platformUrl);
  const blocked=await h.requestLocalHttps(reserved.legacy,'/api/bootstrap',{headers:{Cookie:cookie}});
  assert.equal(blocked.status,401);
  const legacy=await signIn(h,reserved.legacy);
  await app(legacy).getByText('后端已核验 '+saved,{exact:true}).waitFor();
  const legacyCookie=await cookieHeader(legacy,reserved.legacy);
  assert.equal((await h.requestLocalHttps(reserved.platformUrl,'/api/bootstrap',{headers:{Cookie:legacyCookie}})).status,401);
  checked.push('friendly-and-built-in-addresses-serve-the-same-live-app-data','both-addresses-keep-separate-host-scoped-sessions');

  step='更换首选平台地址时原链接继续访问应用';
  await openEditor(page);
  const replacement=await choose(page,renamed);
  await editor.getByText('平台地址已保存',{exact:true}).waitFor();
  await editor.getByText('已有平台链接',{exact:true}).click();
  await editor.getByRole('link',{name:reserved.platformUrl,exact:true}).waitFor();
  await page.setViewportSize({width:390,height:850});
  assert.equal(await editor.evaluate(node=>node.scrollWidth<=node.clientWidth+2),true);
  await page.screenshot({path:join(h.evidence,'hosted-platform-address-mobile.png')});
  await page.setViewportSize({width:1440,height:940});
  await closeEditor(page);
  await live.reload();
  await app(live).getByText('后端已核验 '+saved,{exact:true}).waitFor();
  const alternative=await signIn(h,replacement.platformUrl);
  await app(alternative).getByText('后端已核验 '+saved,{exact:true}).waitFor();
  checked.push('previously-issued-addresses-and-their-sessions-survive-switching-the-preferred-name','address-manager-fits-mobile');

  step='更新和暂停、恢复、回滚都沿用两个已签发的平台地址';
  await page.locator('#change').fill(update);
  const revised=await request(page,'POST','/builds',()=>page.getByRole('button',{name:'提交需求',exact:true}).click(),202);
  await complete(h,revised.taskId);
  await page.getByRole('button',{name:'预览',exact:true}).click();
  await app(page).getByRole('heading',{name:updatedTitle,exact:true}).waitFor();
  const change=await request(page,'POST','/releases',()=>page.getByRole('button',{name:'发布此版本',exact:true}).click(),202);
  await complete(h,change.taskId);
  for(const browser of [live,alternative]){
    await browser.reload();await app(browser).getByRole('heading',{name:updatedTitle,exact:true}).waitFor();
    await app(browser).getByText('后端已核验 '+saved,{exact:true}).waitFor();
  }
  await page.getByRole('button',{name:'发布',exact:true}).click();
  await request(page,'PATCH','/availability',()=>release(page).getByRole('button',{name:'暂停应用',exact:true}).click(),200);
  for(const browser of [live,alternative]){
    await browser.reload();await browser.getByRole('heading',{name:'应用已暂停',exact:true}).waitFor();
  }
  await request(page,'PATCH','/availability',()=>release(page).getByRole('button',{name:'恢复运行',exact:true}).click(),200);
  const returned=await request(page,'POST','/releases',()=>release(page).getByRole('button',{name:'回滚至 V1',exact:true}).click(),202);
  await complete(h,returned.taskId);
  await h.restartApi();
  for(const browser of [live,alternative]){
    await browser.reload();await app(browser).getByRole('heading',{name:'采购记录 · 首版',exact:true}).waitFor();
    await app(browser).getByText('后端已核验 '+saved,{exact:true}).waitFor();
  }
  await waitFor(async()=>(await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href'))===replacement.platformUrl,'平台地址跨发布操作和重启保持');
  checked.push('update-pause-resume-rollback-and-api-restart-preserve-issued-addresses-and-data');

  step='使用系统地址作为首选，同时保留原平台名';
  await openEditor(page);
  const fallback=await request(page,'PATCH','/hosted-address',()=>editor.getByRole('button',{name:'使用系统地址',exact:true}).click(),200);
  assert.equal(fallback.platformUrl,reserved.legacy);
  assert.equal(fallback.issued.length,2);
  await closeEditor(page);
  await waitFor(async()=>(await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href'))===fallback.platformUrl,'首选地址回到系统地址');
  assert.equal((await h.requestLocalHttps(reserved.platformUrl,'/api/bootstrap',{headers:{Cookie:cookie}})).status,200);
  checked.push('reverting-to-built-in-preference-keeps-issued-bookmarks-usable');
  evidence.hosted=[reserved.platformUrl,replacement.platformUrl];
  const report=await h.record({status:'passed',target:'editable-hosted-address',checked,evidence,
    notCovered:['external-production-wildcard-dns-and-tls','production-runsc']});
  console.log('可编辑平台地址验收通过 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,90}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'editable-hosted-address',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/hosted-address\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
}
