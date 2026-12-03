import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {demoBudget,demoTemperature} from './demo-fixtures.mjs';
import {login,stop,taskControls} from './flow.mjs';

const target=process.argv[2]||'all';
const cases=new Map();
const issues=[];
const terminal=new Set(['succeeded','failed','cancelled']);
const acceptanceCases=Array.from({length:21},(_,i)=>'AC-'+String(i+1).padStart(2,'0'));
const realModelCases=new Set(['AC-02','AC-18']);
const outcome=(key,status,evidence)=>cases.set(key,{case:key,status,evidence});
const pass=(key,evidence)=>outcome(key,'passed-fixture',evidence);
const assertText=(locator,value)=>locator.filter({hasText:value}).first().waitFor();
const taskUrl=(project,id)=>'/api/projects/'+project+'/tasks/'+id;
const uuid=()=>randomUUID();

function scrub(message,h,isolated) {
  let clean=String(message||'验收未完成');
  for(const secret of [h?.credential.username,h?.credential.password,isolated?.databaseUrl]) {
    if(secret)clean=clean.replaceAll(secret,'[redacted]');
  }
  return clean;
}

function providerFixture(h) {
  const gates=new Map();
  function hold(tag) {
    let entered,release;
    const arrived=new Promise(resolve=>{entered=resolve;});
    const pending=new Promise(resolve=>{release=resolve;});
    gates.set(tag,{entered,pending});
    return {arrived,release};
  }
  const url=h.modelServer(async(req,res)=>{
    try {
      const chunks=[];
      for await(const chunk of req)chunks.push(chunk);
      const input=JSON.parse(Buffer.concat(chunks));
      const user=JSON.parse(input.messages.at(-1).content);
      const prompt=user.requirement;
      for(const [tag,gate] of gates)if(prompt.includes(tag)){
        gates.delete(tag);
        gate.entered();
        await gate.pending;
      }
      if (res.destroyed)return;
      if(prompt.includes('模型超时夹具'))return;
      let result=user.example==='temperature'?demoTemperature():demoBudget(prompt.includes('集中预算V1')?1:2);
      if (prompt.includes('候选空壳')) result={...result,html:'<main></main>',js:''};
      if (prompt.includes('候选模板')) result={...result,html:'<main><h1>默认模板</h1></main>',js:''};
      if (prompt.includes('候选启动报错')) result={...result,js:"throw new Error('fixture startup failure')"};
      if (prompt.includes('不兼容预算')) result={...result,backend:"export function handle({operation,input}){return {rows:operation==='read'?[]:input.rows}}"};
      res.setHeader('content-type','application/json');
      res.end(JSON.stringify({id:'concentrated-fixture-'+uuid(),choices:[{message:{content:JSON.stringify(result)}}]}));
    } catch {if(!res.headersSent)res.writeHead(400);res.end();}
  });
  return {hold,url};
}

async function request(page,path,{method='GET',body={},key}={}) {
  return page.evaluate(async({path,method,body,key})=>{
    const response=await fetch(path,{method,...(method==='GET'?{}:{headers:{'content-type':'application/json',
      ...(key?{'Idempotency-Key':key}:{})},body:JSON.stringify(body)})});
    return {status:response.status,body:await response.json().catch(()=>null)};
  },{path,method,body,key});
}

async function action(page,suffix,click) {
  const result=page.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname.endsWith(suffix));
  await click();
  const response=await result;
  assert.equal(response.status(),202,'界面操作应成功受理 '+suffix);
  return {body:await response.json(),duplicate:{
    path:new URL(response.url()).pathname,
    key:response.request().headers()['idempotency-key'],
    body:response.request().postDataJSON(),
  }};
}

async function task(h,id,expected='succeeded',timeout=40000) {
  const row=await waitFor(async()=>{
    const {rows:[found]}=await h.pool.query('SELECT id,phase,output_version,failed_phase,retry_of,error_code,error FROM tasks WHERE id=$1',[id]);
    return found&&terminal.has(found.phase)?found:false;
  },'任务结束',timeout);
  assert.equal(row.phase,expected,'任务终态：'+JSON.stringify(row));
  return row;
}

async function state(h,id,environment='preview') {
  const {rows:[row]}=await h.pool.query(`SELECT p.current_version,p.published_version,p.generation,
    COALESCE(d.rows,'[]'::jsonb) AS rows,COALESCE(d.revision,0) AS revision,
    (SELECT count(*)::integer FROM versions v WHERE v.project_id=p.id) AS versions
    FROM projects p LEFT JOIN app_data d ON d.project_id=p.id AND d.environment=$2 WHERE p.id=$1`,[id,environment]);
  return row;
}

async function injectDbFailure(h,project) {
  assert.match(h.databaseName,/^atoms_verify_[a-f0-9]+$/);
  await h.pool.query(`CREATE TABLE atoms_acceptance_fault(relation text, project_id uuid, PRIMARY KEY(relation,project_id));
    CREATE FUNCTION atoms_acceptance_reject() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF EXISTS(SELECT 1 FROM atoms_acceptance_fault f WHERE f.relation=TG_TABLE_NAME AND f.project_id=NEW.project_id)
        THEN RAISE EXCEPTION 'fixture write rejected';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER atoms_acceptance_versions BEFORE INSERT ON versions FOR EACH ROW EXECUTE FUNCTION atoms_acceptance_reject();
    CREATE TRIGGER atoms_acceptance_data BEFORE INSERT OR UPDATE ON app_data FOR EACH ROW EXECUTE FUNCTION atoms_acceptance_reject();`);
  return async(relation,run)=>{
    await h.pool.query('INSERT INTO atoms_acceptance_fault VALUES($1,$2)',[relation,project]);
    try {return await run();}
    finally {await h.pool.query('DELETE FROM atoms_acceptance_fault WHERE relation=$1 AND project_id=$2',[relation,project]);}
  };
}

const rows=(frame)=>frame.locator('[data-atoms-row]');
const field=(row,key)=>row.locator('[data-atoms-field="'+key+'"]');
const total=(frame)=>frame.locator('[data-atoms-total]');
const saveStatus=(frame)=>frame.locator('[data-atoms-save-status]');
async function setRow(row,[name,category,quantity,price]) {
  for(const [key,value] of [['name',name],['category',category],['quantity',quantity],['unitPrice',price]]) {
    await field(row,key).fill(value);
  }
}
async function addRow(frame,values) {
  await frame.getByRole('button',{name:'新增预算'}).click();
  await setRow(rows(frame).last(),values);
}
const places=['场地','场地组','2','30'];
const materials=['物料','物料组','3','20'];

async function workspace(h,provider) {
  const studio=await h.browser.newContext({viewport:{width:1280,height:800}});
  const page=await studio.newPage();
  let acceptDialog=true;
  page.on('dialog',dialog=>void(acceptDialog?dialog.accept():dialog.dismiss()));
  page.setDefaultTimeout(10000);
  const toolbar=(name)=>page.locator('.workspace-header').getByRole('button',{name,exact:true});
  const frame=page.frameLocator('iframe[title="应用预览"]');
  const releasePanel=page.getByRole('region',{name:'发布',exact:true});
  const history=(number)=>page.locator('.versions article').filter({has:page.getByText('V'+number,{exact:true})});
  let project,first,second,live,liveContext;
  const section=async(name,run)=>{
    try {return await run();}
    catch(error) {
      issues.push({case:name,error:error.message});
      try {await page.screenshot({path:join(h.evidence,'failure-'+name+'.png')});}catch{}
      return undefined;
    }
  };
  try {
    await page.goto(h.origin);
    await login(page,h.credential,true);
    await login(page,h.credential);
    const empty=await request(page,'/api/bootstrap');
    assert.equal(empty.body.projects.length,0);
    assert.equal(await page.getByRole('button',{name:'开始构建'}).isDisabled(),true);
    await page.getByRole('button',{name:'试试活动预算台'}).click();
    const input=page.getByLabel('描述你的应用');
    const sample=await input.inputValue();
    assert.match(sample,/活动预算/);
    await input.fill(sample+' 集中预算V1');
    const gate=provider.hold('集中预算V1');
    try {
      const creation=await action(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click());
      project=creation.body.projectId;
      await page.waitForURL(url=>url.searchParams.get('project')===project);
      await page.getByText('集中预算V1',{exact:false}).waitFor();
      pass('AC-01',{project,taskId:creation.body.taskId,blankDisabled:true,exampleEdited:true});
      await page.getByRole('button',{name:'查看活动',exact:true}).click();
      await page.locator('.events').getByText('已受理',{exact:false}).waitFor();
      await waitFor(()=>Promise.race([gate.arrived.then(()=>true),new Promise(resolve=>setTimeout(()=>resolve(false),120))]),'等待本机模型夹具');
      const duplicate=await request(page,creation.duplicate.path,{method:'POST',body:creation.duplicate.body,key:creation.duplicate.key});
      assert.deepEqual(duplicate.body,creation.body);
      await page.reload();
      await page.getByText('生成中',{exact:false}).first().waitFor();
      const {rows:[same]}=await h.pool.query('SELECT count(*)::integer AS n FROM tasks WHERE project_id=$1',[project]);
      assert.equal(same.n,1);
      pass('AC-09',{taskId:creation.body.taskId,acceptedTasks:same.n,idempotencyReplay:true,reloadDuringGeneration:true});
      gate.release();
      first=await task(h,creation.body.taskId);
    } finally {gate.release();}
    await frame.getByRole('heading',{name:'预算测试产物 V1'}).waitFor();
    await page.getByRole('button',{name:'查看活动',exact:true}).click();
    await page.locator('.events').getByText('成功',{exact:false}).waitFor();
    h.events.push({check:'workbench-task-events',status:'passed',taskId:first.id});

    await addRow(frame,places);
    await addRow(frame,materials);
    await assertText(total(frame),'¥120.00');
    await assertText(saveStatus(frame),'已保存');
    if(target==='all')await section('AC-03',async()=>{
      await page.setViewportSize({width:390,height:780});
      await page.getByRole('button',{name:'应用与源码'}).click();
      await rows(frame).nth(1).getByRole('button',{name:'删除预算'}).click();
      await assertText(total(frame),'¥60.00');
      await addRow(frame,materials);
      const price=field(rows(frame).nth(1),'unitPrice');
      await price.fill('');
      await assertText(total(frame),'¥60.00');
      await price.fill('-10');
      await rows(frame).nth(1).getByText('请输入非负数，最多六位小数').waitFor();
      await assertText(total(frame),'¥60.00');
      await price.fill('20');
      await assertText(total(frame),'¥120.00');
      await assertText(saveStatus(frame),'已保存');
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
      await page.screenshot({path:join(h.evidence,'budget-mobile.png')});
      pass('AC-03',{desktopTotal:120,mobileDeletionTotal:60,emptyAsZero:true,negativeRejected:true});
    });
    await page.setViewportSize({width:1280,height:800});
    await page.reload();
    await assertText(total(frame),'¥120.00');
    const originalData=await state(h,project);
    await page.screenshot({path:join(h.evidence,'budget-desktop.png')});
    h.events.push({check:'preview-postgres-and-reload',status:'passed',revision:originalData.revision,rows:originalData.rows.length});

    await toolbar('发布').click();
    await releasePanel.getByText('暂无发布记录').waitFor();
    await releasePanel.getByText('未发布',{exact:true}).waitFor();
    const buildHold=h.holdNextCandidate();
    let initialRelease;
    try {
      initialRelease=await action(page,'/releases',()=>releasePanel.getByRole('button',{name:'发布 V1',exact:true}).click());
      await Promise.race([buildHold.entered,new Promise((_,reject)=>setTimeout(()=>reject(new Error('发布检查未到达')),10000).unref())]);
      await releasePanel.getByRole('status').getByText(/发布 V1 ·/).waitFor();
      buildHold.release();
      await task(h,initialRelease.body.taskId);
    } finally {buildHold.release();}
    await releasePanel.getByText('已发布 · V1').waitFor();
    await releasePanel.getByText('首发 V1',{exact:true}).waitFor();
    const link=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
    assert.ok(link.startsWith('https://'));
    liveContext=await h.browser.newContext({viewport:{width:390,height:780}});
    live=await liveContext.newPage();
    live.setDefaultTimeout(10000);
    await live.goto(link);
    assert.equal((await request(live,'/api/live')).status,401);
    await login(live,h.credential);
    const liveFrame=live.frameLocator('iframe');
    await addRow(liveFrame,['线上预算','线上','1','9.99']);
    await assertText(saveStatus(liveFrame),'已保存');
    await live.reload();
    await assertText(total(liveFrame),'¥9.99');
    assert.equal((await request(live,'/api/projects/'+project)).status,404);
    assert.equal((await request(live,'/api/projects/'+project+'/releases',{method:'POST',body:{operation:'unpublish'}})).status,404);
    outcome('AC-18','blocked',{fixtureRelease:initialRelease.body.taskId,verified:'私有 HTTPS 上的前后端测试产物与 PG 读回',requires:'真实模型'});
    const firstOnline=await state(h,project,'published');
    const separateApp=await h.browser.newContext({viewport:{width:390,height:780}});
    try {
      const visitor=await separateApp.newPage();
      await visitor.goto(link);
      await login(visitor,h.credential);
      await assertText(total(visitor.frameLocator('iframe')),'¥9.99');
      const cookie=(await separateApp.cookies(link)).find(item=>item.name==='__Host-atoms-session');
      assert.ok(cookie?.secure&&cookie.httpOnly);
      await visitor.getByRole('button',{name:'退出',exact:true}).click();
      await visitor.getByRole('button',{name:'登录',exact:true}).waitFor();
      await separateApp.addCookies([{name:cookie.name,value:cookie.value,url:link,secure:true,httpOnly:true,sameSite:'Strict'}]);
      assert.equal((await request(visitor,'/api/live')).status,401);
      await separateApp.clearCookies();
      await visitor.goto(h.origin+'/?project='+project);
      assert.equal((await request(visitor,'/api/projects/'+project)).status,401);
      await login(visitor,h.credential);
      await visitor.getByRole('button',{name:'应用与源码'}).click();
      await assertText(total(visitor.frameLocator('iframe')),'¥120.00');
      pass('AC-10',{invalidPasswordRejected:true,privateProjectRequiresLogin:true,oldSessionRevoked:true,appSessionCannotManageRelease:true});
      pass('AC-20',{independentAppBrowserReadsStoredBudget:true,previewAndPublishedDataSeparate:true,unauthenticatedDenied:true});
    } finally {await separateApp.close();}


    let next;
    const v2Gate=provider.hold('集中预算V2');
    try {
      await toolbar('预览').click();
      await page.getByLabel('描述修改').fill('集中预算V2，增加分类小计，主题深蓝，保持现有数据和手机版');
      next=await action(page,'/builds',()=>page.getByRole('button',{name:'提交需求'}).click());
      await waitFor(()=>Promise.race([v2Gate.arrived.then(()=>true),new Promise(resolve=>setTimeout(()=>resolve(false),120))]),'等待 V2 夹具');
      await frame.getByRole('heading',{name:'预算测试产物 V1'}).waitFor();
      v2Gate.release();
      second=await task(h,next.body.taskId);
    } finally {v2Gate.release();}
    await frame.getByRole('heading',{name:'预算测试产物 V2'}).waitFor();
    await frame.getByText('分类小计',{exact:true}).waitFor();
    await frame.getByText('场地组 ¥60.00',{exact:true}).waitFor();
    await frame.getByText('物料组 ¥60.00',{exact:true}).waitFor();
    await assertText(total(frame),'¥120.00');
    assert.equal(await frame.locator('h1').evaluate(node=>getComputedStyle(node).color),'rgb(18, 57, 112)');
    await page.setViewportSize({width:390,height:780});
    await page.getByRole('button',{name:'应用与源码'}).click();
    await rows(frame).first().waitFor();
    const columns=await rows(frame).first().evaluate(node=>getComputedStyle(node).gridTemplateColumns.split(' ').length);
    assert.equal(columns,1);
    await page.setViewportSize({width:1280,height:800});
    await toolbar('源码').click();
    await page.locator('pre').filter({hasText:'分类小计'}).waitFor();
    pass('AC-05',{versions:[first.output_version,second.output_version],fixture:true,mobileColumns:columns,persistedRowCount:2});

    const snapshotBeforeHistory=await state(h,project);
    await toolbar('历史').click();
    await history(1).getByText(first.id,{exact:true}).waitFor();
    await history(1).getByRole('button',{name:'预览',exact:true}).click();
    await frame.getByRole('heading',{name:'预算测试产物 V1'}).waitFor();
    await addRow(frame,['历史试填','','1','7']);
    await assertText(total(frame),'¥7.00');
    await toolbar('源码').click();
    await page.locator('pre').filter({hasText:'预算测试产物 V1'}).waitFor();
    await toolbar('预览').click();
    await page.getByRole('button',{name:'返回当前版本'}).click();
    await assertText(total(frame),'¥120.00');
    assert.deepEqual(await state(h,project),snapshotBeforeHistory);
    pass('AC-06',{sourceTask:first.id,previewVersion:first.output_version,currentVersion:second.output_version,historyWritesIsolated:true});

    await section('AC-19',async()=>{
      await live.reload();
      await liveFrame.getByRole('heading',{name:'预算测试产物 V1'}).waitFor();
      await toolbar('发布').click();
      h.failNextCandidate();
      const fail=await action(page,'/releases',()=>releasePanel.getByRole('button',{name:'更新至 V2'}).click());
      const failed=await task(h,fail.body.taskId,'failed');
      await releasePanel.getByRole('alert').getByText(/发布 V2 · 失败/).waitFor();
      await releasePanel.getByText('已发布 · V1').waitFor();
      assert.deepEqual(await state(h,project,'published'),{...firstOnline,current_version:second.output_version,versions:2});
      await page.screenshot({path:join(h.evidence,'release-failure.png')});
      const update=await action(page,'/retry',()=>releasePanel.getByRole('button',{name:'重试此操作'}).click());
      const updated=await task(h,update.body.taskId);
      assert.equal(updated.retry_of,failed.id);
      await releasePanel.getByText('更新 V2',{exact:true}).waitFor();
      await live.reload();
      await liveFrame.getByRole('heading',{name:'预算测试产物 V2'}).waitFor();
      await assertText(total(liveFrame),'¥9.99');
      const restored=await action(page,'/releases',()=>releasePanel.getByRole('button',{name:'回滚至 V1'}).click());
      await task(h,restored.body.taskId);
      await releasePanel.getByText('回滚 V1',{exact:true}).waitFor();
      await live.reload();
      await liveFrame.getByRole('heading',{name:'预算测试产物 V1'}).waitFor();
      await assertText(total(liveFrame),'¥9.99');
      assert.equal(new URL(live.url()).origin,new URL(link).origin);
      assert.equal(await releasePanel.locator('time').count(),3);
      await page.screenshot({path:join(h.evidence,'release-history.png')});
      pass('AC-19',{failed:failed.id,update:updated.id,rollback:restored.body.taskId,stableAddress:true,preservedData:true});
      h.events.push({check:'release-panel-states',status:'passed',states:['未发布','处理中','失败','已发布'],
        records:['首发 V1','更新 V2','回滚 V1'],times:3});
    });

    console.log('本机验收进度：工作台版本和私有 HTTPS 发布已检查，开始恢复、重试及数据库故障。');
    const fault=await injectDbFailure(h,project);
    const currentRow=await state(h,project);
    let restoredV1;
    // The cancellation path is exercised before the failing and successful restore.
    acceptDialog=false;
    await toolbar('历史').click();
    await history(1).getByRole('button',{name:'恢复',exact:true}).click();
    acceptDialog=true;
    assert.deepEqual(await state(h,project),currentRow);
    await section('AC-13',async()=>{
      const blocked=await fault('versions',async()=>{
        const actionResult=await action(page,'/restores',()=>history(1).getByRole('button',{name:'恢复',exact:true}).click());
        return task(h,actionResult.body.taskId,'failed');
      });
      assert.equal(blocked.failed_phase,'saving');
      assert.deepEqual(await state(h,project),currentRow);
      const gate=h.holdNextCandidate();
      try {
        const retry=await action(page,'/retry',()=>page.locator('.tasks article').filter({hasText:'工作台恢复 V1 · 失败'})
          .getByRole('button',{name:'重试',exact:true}).click());
        await Promise.race([gate.entered,new Promise((_,reject)=>setTimeout(()=>reject(new Error('恢复检查未到达')),10000).unref())]);
        const concurrent=await request(page,'/api/projects/'+project+'/builds',{method:'POST',key:uuid(),body:{prompt:'冲突构建',baseVersion:second.output_version}});
        assert.equal(concurrent.status,409);
        const duplicate=await request(page,retry.duplicate.path,{method:'POST',key:retry.duplicate.key,body:retry.duplicate.body});
        assert.deepEqual(duplicate.body,retry.body);
        gate.release();
        restoredV1=await task(h,retry.body.taskId);
        const settled=await state(h,project);
        assert.equal(settled.versions,3);
        assert.deepEqual(settled.rows,currentRow.rows);
        pass('AC-13',{failedRestore:blocked.id,retry:restoredV1.id,preservedData:true});
      } finally {gate.release();}
    });
    if (restoredV1) await section('AC-07',async()=>{
      await frame.getByRole('heading',{name:'预算测试产物 V1'}).waitFor();
      await assertText(total(frame),'¥120.00');
      await toolbar('历史').click();
      await history(3).getByText('恢复自 V1',{exact:true}).waitFor();
      const reapplied=await action(page,'/restores',()=>history(2).getByRole('button',{name:'再次应用'}).click());
      const fourth=await task(h,reapplied.body.taskId);
      await frame.getByRole('heading',{name:'预算测试产物 V2'}).waitFor();
      await frame.getByText('分类小计',{exact:true}).waitFor();
      await assertText(total(frame),'¥120.00');
      const {rows:lineage}=await h.pool.query('SELECT number,id,restored_from FROM versions WHERE project_id=$1 ORDER BY number',[project]);
      assert.deepEqual(lineage.slice(2).map(item=>item.restored_from),[first.output_version,second.output_version]);
      assert.equal(lineage[3].id,fourth.output_version);
      pass('AC-07',{lineage,cancelPreserved:true});
    });

    await section('AC-14',async()=>{
      await toolbar('预览').click();
      const before=await state(h,project);
      await fault('app_data',async()=>{
        await field(rows(frame).first(),'unitPrice').fill('35');
        await assertText(saveStatus(frame),/未保存.*请求暂不可用/);
        assert.equal(await field(rows(frame).first(),'unitPrice').inputValue(),'35');
        assert.deepEqual(await state(h,project),before);
        const another=await studio.newPage();
        try {
          await another.goto(h.origin+'/?project='+project);
          const persisted=another.frameLocator('iframe[title="应用预览"]');
          await assertText(total(persisted),'¥120.00');
          assert.equal(await field(rows(persisted).first(),'unitPrice').inputValue(),'30');
        } finally {await another.close();}
      });
      await frame.getByRole('button',{name:'保存预算'}).click();
      await assertText(saveStatus(frame),'已保存');
      assert.equal((await state(h,project)).rows[0].unitPrice,'35');
      await page.reload();
      await assertText(total(frame),'¥130.00');
      pass('AC-14',{oldValue:30,draftValue:35,retryValue:35});
    });

    async function buildViaApi(prompt,example) {
      const before=await state(h,project);
      const result=await request(page,'/api/projects/'+project+'/builds',{method:'POST',key:uuid(),
        body:{prompt,baseVersion:before.current_version,example}});
      assert.equal(result.status,202);
      return result.body.taskId;
    }

    await section('AC-11',async()=>{
      const ids=[];
      for(const prompt of ['候选空壳','候选模板','候选启动报错']){
        const before=await state(h,project);
        const id=await buildViaApi(prompt,'budget');
        const failed=await task(h,id,'failed');
        assert.equal(failed.output_version,null);
        assert.deepEqual(await state(h,project),before);
        ids.push(id);
      }
      pass('AC-11',{rejectedTasks:ids,verifiedV1:true});
    });

    await section('AC-16',async()=>{
      const before=await state(h,project);
      await task(h,await buildViaApi('不兼容预算','budget'),'failed');
      assert.deepEqual(await state(h,project),before);
      pass('AC-16',{budgetDataPreserved:true,incompatibleCandidateRejected:true});
    });

    await section('AC-12',async()=>{
      const before=await state(h,project);
      const failed=await fault('versions',async()=>task(h,await buildViaApi('版本保存失败后重试','budget'),'failed'));
      assert.equal(failed.failed_phase,'saving');
      assert.deepEqual(await state(h,project),before);
      const confirmed=await request(page,taskUrl(project,failed.id)+'/retry',{method:'POST',key:uuid(),
        body:{baseVersion:before.current_version,generation:before.generation}});
      assert.equal(confirmed.status,202);
      const retried=await task(h,confirmed.body.taskId);
      const after=await state(h,project);
      assert.equal(after.versions,before.versions+1);
      assert.deepEqual(after.rows,before.rows);
      pass('AC-12',{failed:failed.id,retry:retried.id,added:1});
    });

    await section('AC-17',async()=>{
      await page.reload();
      await toolbar('预览').click();
      await frame.getByRole('heading',{name:'预算测试产物 V2'}).waitFor();
      await setRow(rows(frame).first(),['场地','场地组','1','1.005']);
      await setRow(rows(frame).nth(1),['物料','物料组','1','2.345']);
      await addRow(frame,['运杂','','1','0.105']);
      for(const [index,amount] of ['¥1.01','¥2.35','¥0.11'].entries())
        await assertText(rows(frame).nth(index).locator('[data-atoms-subtotal]'),amount);
      await assertText(total(frame),'¥3.47');
      await frame.getByText('未分类 ¥0.11',{exact:true}).waitFor();
      await field(rows(frame).first(),'unitPrice').fill('-1');
      await assertText(total(frame),'¥3.47');
      await rows(frame).first().getByText('请输入非负数，最多六位小数').waitFor();
      await assertText(saveStatus(frame),'已保存');
      pass('AC-17',{lineCents:[101,235,11],totalCents:347,categorized:true,invalidKeepsLastValid:true});
    });

    await section('AC-15-21',async()=>{
      const before=await state(h,project);
      const gate=provider.hold('构建互斥与取消');
      try {
        const id=await buildViaApi('构建互斥与取消');
        await waitFor(()=>Promise.race([gate.arrived.then(()=>true),new Promise(resolve=>setTimeout(()=>resolve(false),120))]),'等待可取消模型夹具');
        const blocked=await request(page,'/api/projects/'+project+'/restores',{method:'POST',key:uuid(),
          body:{targetVersion:first.output_version,baseVersion:before.current_version}});
        assert.equal(blocked.status,409);
        const article=page.locator('.tasks article').filter({hasText:'构建互斥与取消'});
        await article.getByRole('button',{name:'停止',exact:true}).click();
        await task(h,id,'cancelled');
        await page.reload();
        await article.getByText(/已停止/).waitFor();
        assert.deepEqual(await state(h,project),before);
        assert.equal((await request(live,'/api/live')).status,200);
        pass('AC-15',{competingRestore:blocked.status});
        h.events.push({check:'browser-inflight-cancel-keeps-live',status:'passed',taskId:id});
      } finally {gate.release();}
    });

    await section('release-offline',async()=>{
      await toolbar('发布').click();
      const off=await action(page,'/releases',()=>releasePanel.getByRole('button',{name:'下线应用'}).click());
      await task(h,off.body.taskId);
      await releasePanel.getByText('已下线',{exact:true}).waitFor();
      await releasePanel.getByText('下线 V1',{exact:true}).waitFor();
      assert.equal(await releasePanel.locator('time').count(),4);
      assert.equal((await request(live,'/api/live')).status,404);
      h.events.push({check:'release-panel-unpublish',status:'passed',taskId:off.body.taskId,keptPriorVersionLabel:true});
    });

    const secondBudgetPage=await studio.newPage();
    try {
      await secondBudgetPage.goto(h.origin);
      await secondBudgetPage.getByRole('button',{name:'试试活动预算台'}).click();
      const separate=await action(secondBudgetPage,'/api/projects',()=>secondBudgetPage.getByRole('button',{name:'开始构建'}).click());
      await task(h,separate.body.taskId);
      await assertText(total(secondBudgetPage.frameLocator('iframe[title="应用预览"]')),'¥0.00');
      const reopened=await studio.newPage();
      try {
        await reopened.goto(h.origin+'/?project='+project);
        await assertText(total(reopened.frameLocator('iframe[title="应用预览"]')),'¥3.47');
      } finally {await reopened.close();}
      pass('AC-04',{project,otherProject:separate.body.projectId,otherTotal:0,reopenedOriginal:true});
    } catch(error){issues.push({case:'AC-04',error:error.message});}
    finally {await secondBudgetPage.close();}
    return {project,first,second,fixtureEndpoint:await provider.url};
  } finally {
    await liveContext?.close();
    await studio.close();
  }
}

async function temperature(h) {
  const page=await h.browser.newPage();
  page.setDefaultTimeout(10000);
  try {
    await page.goto(h.origin);
    await login(page,h.credential);
    await page.getByRole('button',{name:'试试温度换算器'}).click();
    const created=await action(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click());
    const done=await task(h,created.body.taskId);
    const frame=page.frameLocator('iframe[title="应用预览"]');
    for(const [value,expected] of [['0','32 °F'],['-40','-40 °F']]){
      await frame.locator('[data-atoms-celsius]').fill(value);
      await frame.getByRole('button',{name:'换算'}).click();
      await assertText(frame.locator('[data-atoms-fahrenheit]'),expected);
    }
    await page.locator('.toolbar').getByRole('button',{name:'源码'}).click();
    await page.locator('pre').filter({hasText:'data-atoms-celsius'}).waitFor();
    outcome('AC-02','blocked',{fixtureTemperature:done.output_version,conversion:['0 → 32','-40 → -40'],requires:'真实模型'});
    h.events.push({check:'static-temperature-preview-and-source',status:'passed',taskId:done.id,versionId:done.output_version});
  } finally {await page.close();}
}

async function failureAndRetry(h,provider,worker) {
  const page=await h.browser.newPage();
  const frame=page.frameLocator('iframe[title="应用预览"]');
  const pane=(name)=>page.locator('.toolbar').getByRole('button',{name,exact:true});
  let replacement;
  page.setDefaultTimeout(10000);
  try {
    await page.goto(h.origin);
    await login(page,h.credential);
    await page.getByRole('button',{name:'试试活动预算台'}).click();
    const input=page.getByLabel('描述你的应用');
    await input.fill((await input.inputValue())+' 集中预算V1');
    const created=await action(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click());
    const id=created.body.projectId;
    const initial=await task(h,created.body.taskId);
    await frame.getByRole('heading',{name:'预算测试产物 V1'}).waitFor();
    await addRow(frame,['超时前预算','','1','30']);
    await assertText(saveStatus(frame),'已保存');
    const before=await state(h,id);
    async function submit(prompt) {
      await page.getByLabel('描述修改').fill(prompt);
      return action(page,'/builds',()=>page.getByRole('button',{name:'提交需求'}).click());
    }
    async function editRetry(prompt,next) {
      const article=page.locator('.tasks article').filter({hasText:prompt});
      await article.getByRole('button',{name:'编辑并重试'}).click();
      await page.getByLabel('编辑重试需求').fill(next);
      return action(page,'/retry',()=>page.getByRole('button',{name:'提交需求'}).click());
    }
    const timeoutPrompt='模型超时夹具';
    const gate=provider.hold(timeoutPrompt);
    let submitted;
    let failed;
    let elapsedMs;
    try {
      submitted=await submit(timeoutPrompt);
      await Promise.race([gate.arrived,new Promise((_,reject)=>setTimeout(()=>reject(new Error('模型超时场景未发起请求')),12000).unref())]);
      const clock=performance.now();
      gate.release();
      await assertText(total(frame),'¥30.00');
      failed=await task(h,submitted.body.taskId,'failed',135000);
      elapsedMs=Math.round(performance.now()-clock);
    } finally {gate.release();}
    assert.equal(failed.error_code,'MODEL_RESULT_UNKNOWN');
    assert.match(failed.error,/超时/);
    assert.deepEqual(await state(h,id),before);
    await pane('源码').click();
    await page.locator('pre').filter({hasText:'预算测试产物 V1'}).waitFor();
    await pane('预览').click();
    await assertText(total(frame),'¥30.00');
    const recovery=await editRetry(timeoutPrompt,'模型超时后显式重试');
    const healed=await task(h,recovery.body.taskId);
    assert.equal(healed.retry_of,failed.id);
    await frame.getByRole('heading',{name:'预算测试产物 V2'}).waitFor();
    await assertText(total(frame),'¥30.00');
    const beforeCheck=await state(h,id);
    h.failNextCandidate();
    const checkAttempt=await submit('产物检查失败后重试');
    const failedCheck=await task(h,checkAttempt.body.taskId,'failed');
    assert.equal(failedCheck.failed_phase,'checking');
    assert.deepEqual(await state(h,id),beforeCheck);
    const retryCheck=await editRetry('产物检查失败后重试','检查失败后的正常重试');
    const verified=await task(h,retryCheck.body.taskId);
    assert.equal(verified.retry_of,failedCheck.id);
    const beforeUnavailable=await state(h,id);
    await stop(worker);
    replacement=await h.worker({OPENAI_API_KEY:'',OPENAI_MODEL:''});
    const unavailableAttempt=await submit('暂未配置模型时保留预算');
    const unavailable=await task(h,unavailableAttempt.body.taskId,'failed');
    assert.equal(unavailable.error_code,'MODEL_NOT_CONFIGURED');
    await page.getByRole('alert').filter({hasText:'模型尚未配置'}).waitFor();
    await assertText(total(frame),'¥30.00');
    assert.deepEqual(await state(h,id),beforeUnavailable);
    pass('AC-08',{initial:initial.id,actualFixtureTimeoutMs:elapsedMs,timeoutTask:failed.id,timeoutRetry:healed.id,
      failedCheck:failedCheck.id,checkRetry:verified.id,unconfigured:unavailable.id,versionsAndSavedDataPreserved:true});
  } finally {
    if(replacement)await stop(replacement);
    await page.close();
  }
}

async function remainingChecks(h,worker) {
  const context=await h.browser.newContext({viewport:{width:1280,height:800}});
  const page=await context.newPage();
  page.setDefaultTimeout(10000);
  let replacement;
  try {
    await page.goto(h.origin);
    await login(page,h.credential);
    async function createBudget(targetPage) {
      await targetPage.getByRole('button',{name:'试试活动预算台'}).click();
      const input=targetPage.getByLabel('描述你的应用');
      await input.fill((await input.inputValue())+' 集中预算V1');
      const accepted=await action(targetPage,'/api/projects',()=>targetPage.getByRole('button',{name:'开始构建'}).click());
      const built=await task(h,accepted.body.taskId);
      return {project:accepted.body.projectId,built};
    }
    const original=await createBudget(page);
    const frame=page.frameLocator('iframe[title="应用预览"]');
    await addRow(frame,places);
    await addRow(frame,materials);
    await assertText(saveStatus(frame),'已保存');
    const persisted=await state(h,original.project);
    assert.equal(persisted.rows.length,2);
    await page.reload();
    await assertText(total(frame),'¥120.00');
    await page.goto(h.origin);
    const independent=await createBudget(page);
    await assertText(total(frame),'¥0.00');
    assert.deepEqual((await state(h,independent.project)).rows,[]);
    await page.goto(h.origin+'/?project='+original.project);
    await assertText(total(frame),'¥120.00');
    assert.deepEqual(await state(h,original.project),persisted);
    pass('AC-04',{originalProject:original.project,otherProject:independent.project,stableVersion:original.built.output_version,
      rowCount:2,amountAfterPreviewReload:120,amountAfterProjectReopen:120,otherAmount:0});
    await stop(worker);
    replacement=await h.worker({OPENAI_API_KEY:'',OPENAI_MODEL:''});
    await page.getByLabel('描述修改').fill('未配置模型时保留最近版本');
    const accepted=await action(page,'/builds',()=>page.getByRole('button',{name:'提交需求'}).click());
    const unavailable=await task(h,accepted.body.taskId,'failed');
    assert.equal(unavailable.error_code,'MODEL_NOT_CONFIGURED');
    await page.getByRole('alert').filter({hasText:'模型尚未配置'}).waitFor();
    await assertText(total(frame),'¥120.00');
    assert.deepEqual(await state(h,original.project),persisted);
    h.events.push({check:'unconfigured-model-error-and-old-budget',status:'passed',taskId:unavailable.id,
      explicitCode:unavailable.error_code,previewStillUsable:true,oldRowsPreserved:true});
  } finally {
    if(replacement)await stop(replacement);
    await context.close();
  }
}

let database,h,worker;
try {
  if (!['all','workspace','remaining','timeout'].includes(target) || process.argv.length>3) {
    throw new Error('未知验收分组。可选 all、workspace、remaining、timeout');
  }
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const provider=providerFixture(h);
  worker=await h.worker({OPENAI_API_KEY:'concentrated-fixture-only',OPENAI_MODEL:'concentrated-fixture',OPENAI_BASE_URL:await provider.url});
  if(target==='all'||target==='workspace') {
    try {await workspace(h,provider);} catch(error){issues.push({case:'workspace',error:error.message});}
  }
  if(target==='remaining') {
    try {await remainingChecks(h,worker);} catch(error){issues.push({case:cases.has('AC-04')?'AC-08':'AC-04',error:error.message});}
  }
  if(target==='timeout') {
    try {await failureAndRetry(h,provider,worker);} catch(error){issues.push({case:'AC-08',error:error.message});}
  }
  if(target==='all') {
    try {await temperature(h);} catch(error){issues.push({case:'temperature',error:error.message});}
    await stop(worker);
    try {
      await taskControls(h);
      assert.ok(h.events.some(event=>event.check==='browser-inflight-cancel-keeps-live'),'缺少浏览器在途取消证据');
      pass('AC-21',{queuedAndRunning:true,browserAndApi:true});
    } catch(error){issues.push({case:'AC-21',error:error.message});}

    // Keep the two-minute provider timeout in its own database so the
    // concentrated workspace cases and fault checks retain production quotas.
    console.log('本机验收进度：开始独立数据库中的模型超时与重试检查。');
    let timeoutHarness,timeoutWorker;
    try{
      timeoutHarness=await createHarness('fixture',{databaseUrl:database.databaseUrl});
      const timeoutProvider=providerFixture(timeoutHarness);
      timeoutWorker=await timeoutHarness.worker({OPENAI_API_KEY:'concentrated-fixture-only',
        OPENAI_MODEL:'concentrated-fixture',OPENAI_BASE_URL:await timeoutProvider.url});
      await failureAndRetry(timeoutHarness,timeoutProvider,timeoutWorker);
      h.events.push(...timeoutHarness.events);
    }catch(error){issues.push({case:'AC-08',error:scrub(error.message,timeoutHarness,database)});}
    finally{
      if(timeoutWorker)await stop(timeoutWorker);
      await timeoutHarness?.destroy();
    }
  }
} catch(error){issues.push({case:'environment',error:error.message});}
finally {
  if(h) {
    if (!issues.length && !cases.size && !h.events.some(event=>event.status==='passed')) {
      issues.push({case:'environment',error:'没有可用于判定的本机验收证据'});
    }
    if(target==='all'){
      for(const n of acceptanceCases){
        const expected=realModelCases.has(n)?'blocked':'passed-fixture';
        if(cases.get(n)?.status!==expected&&!issues.some(issue=>issue.case===n)){
          issues.push({case:n,error:'集中验收缺少该用例的预期结果'});
        }
      }
    }
    for(const n of acceptanceCases) {
      if(!cases.has(n))outcome(n,issues.some(issue=>issue.case===n)?'failed':'uncovered',{});
    }
    const report=await h.record({status:issues.length?'failed':'passed-local',target,cases:[...cases.values()].sort((a,b)=>a.case.localeCompare(b.case)),
      checks:h.events,issues:issues.map(issue=>({...issue,error:scrub(issue.error,h,database)})),
      blockedEnvironments:['real-model','Linux/runsc','production-capacity','trusted-HTTPS','off-host-WAL-PITR']});
    console.log('本机集中验收报告 '+report);
  }
  if(issues.length) {
    for(const issue of issues)console.error(issue.case+' '+scrub(issue.error,h,database));
    process.exitCode=1;
  }
  try {if(worker)await stop(worker);await h?.destroy();}
  catch {console.error('本机验收资源清理失败');process.exitCode=1;}
  try {await database?.cleanup();}
  catch {console.error('本机一次性 PostgreSQL 清理失败');process.exitCode=1;}
}
