import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace} from './workspace-fixtures.mjs';

const originalName='采购台 Remix 验收';
const previewRecord='源项目开发记录';
const publishedRecord='源项目发布记录';
const laterRecord='复制请求后的原项目记录';
const branchRecord='独立上线的副本记录';
const firstHeading='采购记录 · 首版';
const secondHeading='采购记录 · 原项目新版本';
const branchHeading='采购记录 · 副本的独立改版';
const currentSourcePrompt='改为原项目新版本标题';
const branchPrompt='只改副本的标题';

async function submitted(page,path,click){
  const [response]=await Promise.all([page.waitForResponse(reply=>reply.request().method()==='POST'&&
    new URL(reply.url()).pathname.endsWith(path)),click()]);
  if(response.status()!==202)throw Error('SUBMISSION_HTTP_'+response.status());
  return {result:await response.json(),key:response.request().headers()['idempotency-key'],body:response.request().postDataJSON()};
}

async function terminalTask(h,id,expected='succeeded'){
  const row=await waitFor(async()=>{
    const {rows:[item]}=await h.pool.query(`SELECT phase,output_version,error_code,kind FROM tasks WHERE id=$1
      AND phase IN ('succeeded','failed','cancelled')`,[id]);
    return item||false;
  },'Remix 任务完成',58000);
  if(row.phase!==expected)throw Error(row.error_code||'REMIX_TASK_STATE');
  return row;
}

function frame(page){return page.frameLocator('iframe[title="应用预览"]');}
function visibleRecord(app,title){return app.getByText('后端已核验 '+title,{exact:true});}
async function saveRecord(app,title){
  await app.getByLabel('采购项').fill(title);
  await app.getByRole('button',{name:'保存采购项'}).click();
  await visibleRecord(app,title).waitFor();
}

async function publish(h,page){
  const {result}=await submitted(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  return terminalTask(h,result.taskId);
}

async function remix(page,button,name,{copy=false,canCopy=false}={}){
  await button.click();
  const dialog=page.getByRole('dialog',{name:'创建 Remix 项目'});
  await dialog.getByLabel('新项目名称').fill(name);
  const copyControl=dialog.getByRole('checkbox',{name:/复制到新项目的开发预览/});
  assert.equal(await copyControl.count(),canCopy?1:0,'REMIX_COPY_CONTROL_STATE');
  if(copy)await copyControl.check();
  return submitted(page,'/remixes',()=>dialog.getByRole('button',{name:'创建 Remix',exact:true}).click());
}

async function rawRemix(page,sourceId,key,body){
  return page.evaluate(async ({path,key,body})=>{
    const response=await fetch(path,{method:'POST',headers:{'content-type':'application/json','Idempotency-Key':key},body:JSON.stringify(body)});
    return {status:response.status,data:await response.json()};
  },{path:'/api/projects/'+sourceId+'/remixes',key,body});
}

async function goToProject(page,origin,id){
  await page.goto(origin+'/?project='+id);
  await page.getByRole('button',{name:'历史',exact:true}).waitFor();
}

const checked=[];
let h,database,worker,step='初始化 Remix 专用环境';
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const model=await h.modelServer(async(req,res)=>{
    try{
      const parts=[];
      for await(const part of req)parts.push(part);
      const {messages}=JSON.parse(Buffer.concat(parts).toString('utf8'));
      const {requirement,base}=JSON.parse(messages[1].content);
      let artifact=fullWorkspace;
      if(requirement===currentSourcePrompt||requirement===branchPrompt){
        assert.equal(base.workspace.profile,'node-web-v1');
        const heading=requirement===currentSourcePrompt?secondHeading:branchHeading;
        artifact={changes:{files:{'src/content.ts':'export function heading(){return '+JSON.stringify(heading)+';}'}}};
      }else assert.equal(requirement,originalName);
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({id:'remix-fixture-'+randomUUID(),choices:[{message:{content:JSON.stringify(artifact)}}]}));
    }catch(error){
      console.error('Remix 模型夹具 '+error.name+' '+(error.stack?.match(/project-remix\.mjs:\d+/)?.[0]??''));
      res.writeHead(422).end();
    }
  });
  const modelEnv={OPENAI_BASE_URL:model,OPENAI_MODEL:'project-remix-fixture'};
  worker=await h.worker(modelEnv);
  const studio=await h.browser.newPage({viewport:{width:1440,height:960}});
  studio.setDefaultTimeout(20000);
  studio.on('dialog',dialog=>void dialog.accept());
  await studio.goto(h.origin);
  await login(studio,h.credential);

  step='构建并准备区分开发与发布的源项目';
  await studio.getByLabel('描述你的应用').fill(originalName);
  const {result:source}=await submitted(studio,'/api/projects',()=>studio.getByRole('button',{name:'开始构建'}).click());
  const first=(await terminalTask(h,source.taskId)).output_version;
  await frame(studio).getByRole('heading',{name:firstHeading}).waitFor();
  await saveRecord(frame(studio),previewRecord);
  assert.equal((await publish(h,studio)).output_version,first);
  const originalLink=await studio.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  const live=await h.browser.newPage();
  await live.goto(originalLink);
  await login(live,h.credential);
  await saveRecord(frame(live),publishedRecord);
  await studio.getByLabel('描述修改').fill(currentSourcePrompt);
  const {result:changed}=await submitted(studio,'/builds',()=>studio.getByRole('button',{name:'提交需求'}).click());
  const second=(await terminalTask(h,changed.taskId)).output_version;
  await frame(studio).getByRole('heading',{name:secondHeading}).waitFor();
  assert.notEqual(first,second);

  step='从历史版本创建默认空数据的独立项目';
  await studio.getByRole('button',{name:'历史',exact:true}).click();
  const historyEntry=studio.getByRole('button',{name:'Remix V1',exact:true});
  await historyEntry.waitFor();
  const invalid=await rawRemix(studio,source.projectId,randomUUID(),{version:first,name:'错误复制入参',copyData:true});
  assert.equal(invalid.status,409);
  assert.equal(invalid.data.code,'REMIX_DATA_UNAVAILABLE');
  const historical=await remix(studio,historyEntry,'历史版本副本');
  assert.equal((await terminalTask(h,historical.result.taskId)).kind,'remix');
  await frame(studio).getByRole('heading',{name:firstHeading}).waitFor();
  await frame(studio).getByLabel('采购项').fill('读取完成探针');
  await waitFor(()=>frame(studio).getByRole('button',{name:'保存采购项'}).isEnabled(),'历史副本读取空数据');
  assert.equal(await visibleRecord(frame(studio),previewRecord).count(),0);
  assert.equal(await visibleRecord(frame(studio),publishedRecord).count(),0);
  const origin=studio.getByRole('complementary',{name:'Remix 来源'});
  const sourceLink=origin.getByRole('link',{name:originalName+' · V1',exact:true});
  await sourceLink.waitFor();
  assert.match(await sourceLink.getAttribute('href'),new RegExp('version='+first));
  assert.notEqual(historical.result.projectId,source.projectId);
  const same=await rawRemix(studio,source.projectId,historical.key,historical.body);
  assert.deepEqual(same,{status:202,data:historical.result});
  assert.equal((await rawRemix(studio,source.projectId,historical.key,{...historical.body,name:'更改幂等参数'})).status,409);
  checked.push('historical-version-pinned','copy-data-rejected-for-history-selection','blank-by-default','origin-version-link','request-idempotency');

  step='复制当前开发数据并验证创建时快照';
  await goToProject(studio,h.origin,source.projectId);
  await frame(studio).getByRole('heading',{name:secondHeading}).waitFor();
  await stop(worker);worker=null;
  const work=await remix(studio,studio.getByRole('button',{name:'Remix 当前预览版本'}),'可独立发布的副本',{canCopy:true,copy:true});
  const original=await h.browser.newPage();
  original.setDefaultTimeout(20000);
  original.on('dialog',dialog=>void dialog.accept());
  await original.goto(h.origin);
  await login(original,h.credential);
  await goToProject(original,h.origin,source.projectId);
  await frame(original).getByRole('heading',{name:secondHeading}).waitFor();
  await saveRecord(frame(original),laterRecord);
  worker=await h.worker(modelEnv);
  const forkV1=(await terminalTask(h,work.result.taskId)).output_version;
  await frame(studio).getByRole('heading',{name:secondHeading}).waitFor();
  await visibleRecord(frame(studio),previewRecord).waitFor();
  assert.equal(await visibleRecord(frame(studio),laterRecord).count(),0);
  assert.equal(await visibleRecord(frame(studio),publishedRecord).count(),0);
  const {rows:digests}=await h.pool.query('SELECT artifact_hash FROM versions WHERE id=ANY($1::uuid[])',[ [second,forkV1] ]);
  assert.equal(digests.length,2);
  assert.equal(digests[0].artifact_hash,digests[1].artifact_hash);
  checked.push('current-preview-version-cloned','worker-restart-retains-copy-request','copied-data-stays-at-admission-snapshot','source-artifact-digest-preserved');

  step='副本独立改版、发布及保存';
  await studio.getByLabel('描述修改').fill(branchPrompt);
  const {result:branchUpdate}=await submitted(studio,'/builds',()=>studio.getByRole('button',{name:'提交需求'}).click());
  const latest=(await terminalTask(h,branchUpdate.taskId)).output_version;
  await frame(studio).getByRole('heading',{name:branchHeading}).waitFor();
  await visibleRecord(frame(studio),previewRecord).waitFor();
  assert.equal((await publish(h,studio)).output_version,latest);
  const forkLink=await studio.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  assert.notEqual(forkLink,originalLink);
  const forkLive=await h.browser.newPage();
  await forkLive.goto(forkLink);
  await login(forkLive,h.credential);
  await saveRecord(frame(forkLive),branchRecord);
  assert.equal(await visibleRecord(frame(forkLive),previewRecord).count(),0);
  await live.reload();
  await visibleRecord(frame(live),publishedRecord).waitFor();
  assert.equal(await visibleRecord(frame(live),branchRecord).count(),0);
  await frame(original).getByRole('heading',{name:secondHeading}).waitFor();
  await visibleRecord(frame(original),laterRecord).waitFor();
  checked.push('new-project-edits-independently','new-published-address','independent-application-data-environments');

  step='发现页复用线上版本及恢复失败的 Remix';
  await studio.getByRole('button',{name:'返回首页',exact:true}).click();
  await studio.getByRole('button',{name:'资源',exact:true}).click();
  const discovery=studio.getByRole('button',{name:'Remix '+originalName,exact:true});
  h.failNextCandidate();
  const published=await remix(studio,discovery,'从线上版开始的副本',{canCopy:true,copy:true});
  const failed=await terminalTask(h,published.result.taskId,'failed');
  assert.equal(failed.output_version,null);
  await publish(h,original);
  const stale=await rawRemix(studio,source.projectId,randomUUID(),{version:first,selection:'published',name:'过期发布选择'});
  assert.equal(stale.status,409);
  assert.equal(stale.data.code,'REMIX_RELEASE_CHANGED');
  await studio.getByRole('button',{name:'返回首页',exact:true}).click();
  await studio.getByRole('button',{name:'资源',exact:true}).click();
  await discovery.click();
  await studio.getByRole('alert').filter({hasText:'源项目的线上版本已变化'}).waitFor();
  await discovery.click();
  const refreshed=studio.getByRole('dialog',{name:'创建 Remix 项目'});
  await refreshed.getByText(/线上 V2/).waitFor();
  await refreshed.getByRole('button',{name:'取消',exact:true}).click();
  await goToProject(studio,h.origin,published.result.projectId);
  const {result:retry}=await submitted(studio,'/retry',()=>studio.getByRole('button',{name:'重试',exact:true}).click());
  await terminalTask(h,retry.taskId);
  await frame(studio).getByRole('heading',{name:firstHeading}).waitFor();
  await visibleRecord(frame(studio),publishedRecord).waitFor();
  assert.equal(await visibleRecord(frame(studio),previewRecord).count(),0);
  await studio.getByRole('complementary',{name:'Remix 来源'}).getByText('已复制线上数据到开发预览',{exact:true}).waitFor();
  await studio.screenshot({path:join(h.evidence,'remix-project-origin.png')});
  checked.push('discover-selects-published-version','failed-candidate-keeps-new-project-unpublished','stale-discover-release-rejected',
    'discover-refreshes-stale-cards','retry-retains-original-version-and-data','published-data-copy-isolated');

  const path=await h.record({status:'passed',target:'project-remix',checked,notCovered:['public-discover','production-runsc','real-model']});
  console.log('项目 Remix 验收通过 '+path);
}catch(error){
  const reason=/^[A-Z0-9_]{3,65}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'project-remix',step,reason,checked}).catch(()=>{});
  const clue=error.message.match(/^[A-Za-z][A-Za-z :()._-]{2,100}$/)?.[0];
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/project-remix\.mjs:\d+/)?.[0]??'')+(clue?' '+clue:''));process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
}
