import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {demoBudget} from './demo-fixtures.mjs';
import {login} from './flow.mjs';

const checked=[];
const deliver=Promise.withResolvers();
const frame=page=>page.frameLocator('iframe[title="应用预览"]');
const loginNotice=page=>page.getByRole('status').filter({hasText:'会话已过期，请重新登录。'});
const publishedName='会话过期前保存的线上预算';
const draft='需重新登录时保留这条需求';
let database,h,step='准备独立工作台';

async function submit(page,path,action){
  const [reply]=await Promise.all([page.waitForResponse(result=>result.request().method()==='POST'&&
    new URL(result.url()).pathname.endsWith(path)),action()]);
  assert.equal(reply.status(),202);
  return reply.json();
}
async function finish(id){
  const task=await waitFor(async()=>(await h.pool.query("SELECT phase,error_code FROM tasks WHERE id=$1 "+
    "AND phase IN ('succeeded','failed','cancelled')",[id])).rows[0]||false,'测试项目任务结束',35000);
  assert.equal(task.phase,'succeeded',task.error_code);
}
async function expire(page,address){
  const cookie=(await page.context().cookies(address)).find(item=>item.name==='__Host-atoms-session');
  assert.ok(cookie?.secure);
  const hash=createHash('sha256').update(cookie.value).digest('hex');
  const result=await h.pool.query("UPDATE sessions SET expires_at=now()-interval '1 second' WHERE digest=$1",[hash]);
  assert.equal(result.rowCount,1);
}

try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const model=await h.modelServer(async(req,res)=>{
    for await(const _chunk of req){}
    res.writeHead(200,{'Content-Type':'application/json'})
      .end(JSON.stringify({choices:[{message:{content:JSON.stringify(demoBudget(1))}}]}));
  });
  await h.worker({OPENAI_MODEL:'session-recovery-fixture',OPENAI_BASE_URL:model});
  const studio=await h.browser.newPage({viewport:{width:1280,height:850}});
  studio.setDefaultTimeout(16000);
  studio.on('dialog',dialog=>void dialog.accept());
  await studio.goto(h.origin);
  await login(studio,h.credential);
  await studio.getByRole('button',{name:'试试活动预算台',exact:true}).click();
  const created=await submit(studio,'/api/projects',()=>studio.getByRole('button',{name:'开始构建',exact:true}).click());
  await finish(created.taskId);
  await frame(studio).getByRole('heading',{name:'预算测试产物 V1',exact:true}).waitFor();
  const released=await submit(studio,'/releases',()=>studio.getByRole('button',{name:'发布此版本',exact:true}).click());
  await finish(released.taskId);
  const link=studio.getByRole('link',{name:'打开线上应用',exact:true});
  await link.waitFor();
  const address=await link.getAttribute('href');
  const live=await h.browser.newPage({viewport:{width:390,height:840}});
  live.setDefaultTimeout(15000);
  await live.goto(address);
  await login(live,h.credential);
  const budget=frame(live);
  await budget.locator('[data-atoms-add]').click();
  await budget.locator('[data-atoms-field="name"]').fill(publishedName);
  await budget.locator('[data-atoms-field="quantity"]').fill('1');
  await budget.locator('[data-atoms-field="unitPrice"]').fill('88');
  await budget.getByRole('button',{name:'保存预算',exact:true}).click();
  await budget.getByText('已保存',{exact:true}).waitFor();

  step='工作台会话到期后重新登录并恢复草稿';
  await studio.bringToFront();
  await studio.getByLabel('描述修改').fill(draft);
  const current=studio.url();
  const previewPath='/api/projects/'+created.projectId+'/previews';
  let held=false;
  await studio.route(url=>url.pathname===previewPath,async route=>{
    held=true;
    await deliver.promise;
    await route.fulfill({status:401,json:{code:'SESSION_EXPIRED',message:'验收会话已过期'}});
  },{times:1});
  await studio.getByRole('button',{name:'刷新预览',exact:true}).click();
  await waitFor(()=>held,'已截获旧会话预览请求',10000);
  await expire(studio,h.origin);
  await loginNotice(studio).waitFor();
  assert.equal(await studio.locator('iframe[title="应用预览"]').count(),0);
  await login(studio,h.credential,true);
  await login(studio,h.credential);
  assert.equal(studio.url(),current);
  assert.equal(await studio.getByLabel('描述修改').inputValue(),draft);
  checked.push('workbench-expiration-returns-to-authentication-and-removes-private-view',
    'relogin-restores-workbench-address-and-unsent-draft','wrong-password-does-not-open-the-workspace');

  step='上一会话迟到的 401 无法关闭新会话';
  const oldResponse=studio.waitForResponse(reply=>new URL(reply.url()).pathname===previewPath&&reply.status()===401);
  deliver.resolve();
  await oldResponse;
  await studio.getByRole('button',{name:'发布',exact:true}).click();
  await studio.getByRole('region',{name:'发布',exact:true}).waitFor();
  assert.equal(await studio.getByRole('button',{name:'登录',exact:true}).count(),0);
  checked.push('late-expiration-response-does-not-eject-a-new-session');

  step='发布应用会话独立恢复且已保存预算仍可读回';
  await live.bringToFront();
  await budget.locator('[data-atoms-total]').filter({hasText:'¥88.00'}).waitFor();
  await expire(live,address);
  await loginNotice(live).waitFor();
  assert.equal(await live.locator('iframe[title="应用预览"]').count(),0);
  await live.screenshot({path:join(h.evidence,'published-session-expired-mobile.png')});
  await login(live,h.credential);
  assert.equal(live.url(),new URL(address).href);
  await budget.locator('[data-atoms-total]').filter({hasText:'¥88.00'}).waitFor();
  assert.equal(await budget.locator('[data-atoms-field="name"]').inputValue(),publishedName);
  await studio.bringToFront();
  await studio.getByRole('button',{name:'退出',exact:true}).click();
  await studio.getByRole('button',{name:'登录',exact:true}).waitFor();
  await login(studio,h.credential);
  assert.equal(await studio.getByLabel('描述修改').inputValue(),'');
  checked.push('published-session-recovers-independently-at-the-original-https-address',
    'saved-published-data-survives-reauthentication','explicit-workbench-logout-clears-drafts');
  const result=await h.record({status:'passed',target:'session-recovery',checked,evidence:{project:created.projectId},
    notCovered:['production-host','external-model','production-runsc']});
  console.log('会话恢复验收通过 '+result);
}catch(error){
  const reason=/^[A-Z0-9_]{3,75}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'session-recovery',checked,step,reason}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/session-recovery\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  deliver.resolve();
  await h?.destroy();
  await database?.cleanup();
}
