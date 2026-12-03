import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace} from './workspace-fixtures.mjs';

const models=[
  {id:'forest',label:'林地模型',tier:'balanced',title:'采购候选 · 林地'},
  {id:'ocean',label:'海蓝模型',tier:'intelligence',title:'采购候选 · 海蓝'},
  {id:'broken',label:'故障模型',tier:'fast',title:'采购候选 · 故障'},
];
const firstPrompt='创建采购登记工作台并分别生成几个可供比较的版本';
const secondPrompt='保留采购数据并重新设计采购工作台首页';
const temporaryTitle='只保存到林地候选';
const studioTitle='切换候选前的工作台采购项';
const liveTitle='切换候选前的线上采购项';
const calls=[];
let inflight=0,peak=0;
const provider=createServer(async(req,res)=>{
  const chunks=[];
  for await(const chunk of req)chunks.push(chunk);
  const request=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const choice=models.find(model=>request.model==='fixture-'+model.id);
  if(!choice){res.writeHead(400).end();return;}
  calls.push({id:choice.id,messages:request.messages});
  inflight++;
  peak=Math.max(peak,inflight);
  await new Promise(resolve=>setTimeout(resolve,450));
  inflight--;
  const answer=structuredClone(fullWorkspace);
  const files=answer.workspace.files;
  files['src/content.ts']=files['src/content.ts'].replace('采购记录 · 首版',choice.title);
  if(choice.id==='broken')files['src/index.tsx']+='\nthrow new Error("候选浏览器检查故障");';
  res.setHeader('Content-Type','application/json');
  res.end(JSON.stringify({id:'race-fixture-'+randomUUID(),choices:[{message:{content:JSON.stringify(answer)}}]}));
});

const frame=page=>page.frameLocator('iframe[title="应用预览"]');
const racePanel=page=>page.getByRole('region',{name:'竞赛结果'});
const trial=(page,model)=>frame(racePanel(page).getByRole('region',{name:'候选预览 '+model}));
const headline=(view,title)=>view.getByRole('heading',{name:title,exact:true}).waitFor();
const row=(view,title)=>view.getByText('后端已核验 '+title,{exact:true});

async function addRow(view,title){
  await view.getByLabel('采购项').fill(title);
  await view.getByRole('button',{name:'保存采购项'}).click();
  await row(view,title).waitFor();
}

async function submit(page,path,button){
  const [response]=await Promise.all([
    page.waitForResponse(reply=>reply.request().method()==='POST'&&new URL(reply.url()).pathname.endsWith(path)),
    page.getByRole('button',{name:button,exact:true}).click(),
  ]);
  const result=await response.json();
  assert.equal(response.status(),202,result.code);
  return result;
}

async function finished(h,id){
  const task=await waitFor(async()=>{
    const {rows:[item]}=await h.pool.query(`SELECT id,phase,output_version,error_code FROM tasks WHERE id=$1
      AND phase IN ('succeeded','failed','cancelled')`,[id]);
    return item||false;
  },'竞赛任务的终态',95000);
  assert.equal(task.phase,'succeeded',task.error_code);
  return task;
}

async function reference(h,projectId){
  const {rows:[project]}=await h.pool.query('SELECT current_version,published_version FROM projects WHERE id=$1',[projectId]);
  return project;
}

async function candidateRows(h,taskId){
  const {rows}=await h.pool.query(`SELECT id,phase,error_code,artifact_hash,model_response_hash,model_profile->>'id' AS model
    FROM race_candidates WHERE task_id=$1 ORDER BY position`,[taskId]);
  return rows;
}

async function configure(page,custom=false){
  await page.getByRole('button',{name:'多模型竞赛',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'多模型竞赛'});
  if(custom){
    await dialog.getByRole('button',{name:'自选模型'}).click();
    for(const model of models)await dialog.getByRole('checkbox',{name:new RegExp(model.label)}).check();
    await dialog.getByLabel('创意程度').selectOption('creative');
  }else await dialog.getByRole('button',{name:'标准组'}).click();
  await dialog.getByRole('button',{name:'保存竞赛设置'}).click();
}

let database,h,worker,directory,step='提交首次构建竞赛';
const checked=[],evidence={};
try{
  provider.listen(0,'127.0.0.1');
  await once(provider,'listening');
  directory=await mkdtemp('/tmp/atoms-race-');
  const catalog=join(directory,'models.json');
  await writeFile(catalog,JSON.stringify({default:'forest',profiles:models.map(({id,label,tier})=>({
    id,label,tier,model:'fixture-'+id,baseUrl:'http://127.0.0.1:'+provider.address().port+'/v1',
  }))}),{mode:0o600});
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl,modelFixture:catalog});
  worker=await h.worker();
  const page=await h.browser.newPage({viewport:{width:1440,height:950}});
  page.setDefaultTimeout(20000);
  page.on('dialog',dialog=>void dialog.accept());
  await page.goto(h.origin);
  await login(page,h.credential);
  await page.getByLabel('描述你的应用').fill(firstPrompt);
  await configure(page,true);
  await page.reload();
  const initial=await submit(page,'/api/projects/races','开始竞赛');
  evidence.project=initial.projectId;
  evidence.initialRace=initial.taskId;
  assert.equal((await finished(h,initial.taskId)).output_version,null);
  evidence.peakConcurrentRequests=peak;
  assert.equal(peak,3);
  assert.deepEqual(calls.map(call=>call.id).sort(),models.map(model=>model.id).sort());
  assert.ok(calls.every(call=>JSON.stringify(call.messages)===JSON.stringify(calls[0].messages)));
  assert.equal(JSON.parse(calls[0].messages[1].content).requirement,firstPrompt);
  assert.match(calls[0].messages[0].content,/富有辨识度/);
  assert.deepEqual(await reference(h,initial.projectId),{current_version:null,published_version:null});
  const first=await candidateRows(h,initial.taskId);
  evidence.initialCandidates=first;
  assert.deepEqual(first.map(item=>item.phase),['ready','ready','failed']);
  assert.notEqual(first[0].artifact_hash,first[1].artifact_hash);
  assert.ok(first.every(item=>item.model_response_hash));
  const {rows:receipts}=await h.pool.query(`SELECT candidate_id,stage,state,result_kind FROM task_model_requests
    WHERE task_id=$1 ORDER BY candidate_id`,[initial.taskId]);
  assert.deepEqual(receipts.map(item=>item.candidate_id),first.map(item=>item.id).sort());
  assert.ok(receipts.every(item=>item.stage==='race'&&item.state==='completed'&&item.result_kind==='answer'));
  checked.push('reloaded-race-draft-keeps-its-models-and-mode','same-prompt-and-context-reach-three-models-concurrently','each-model-has-its-own-build-result',
    'one-browser-check-failure-leaves-two-selectable-results','completed-race-does-not-create-a-version',
    'transport-audit-tracks-each-candidate-separately-from-build-validation');

  step='并排操作两个候选预览并核对临时数据';
  await racePanel(page).getByRole('listitem').filter({hasText:'故障模型'}).getByText('失败',{exact:true}).waitFor();
  await racePanel(page).getByRole('button',{name:'对照 海蓝模型'}).click();
  const forest=trial(page,'林地模型');
  const ocean=trial(page,'海蓝模型');
  await Promise.all([headline(forest,models[0].title),headline(ocean,models[1].title)]);
  await addRow(forest,temporaryTitle);
  assert.equal(await row(ocean,temporaryTitle).count(),0);
  const data=await h.pool.query('SELECT rows FROM app_data WHERE project_id=$1',[initial.projectId]);
  assert.ok(data.rows.every(item=>item.rows.length===0));
  const previews=await h.pool.query(`SELECT race_candidate_id FROM preview_sessions
    WHERE project_id=$1 AND temporary AND version_id IS NULL ORDER BY race_candidate_id`,[initial.projectId]);
  assert.deepEqual(previews.rows.map(item=>item.race_candidate_id),first.slice(0,2).map(item=>item.id).sort());
  await page.screenshot({path:join(h.evidence,'compare-candidates.png')});
  checked.push('rendered-candidates-can-be-used-side-by-side','candidate-saves-are-isolated-from-project-and-other-candidates');

  step='选择初版并用独立浏览器会话访问固定发布地址';
  const adoption=await submit(page,'/apply','采用 林地模型');
  const v1=(await finished(h,adoption.taskId)).output_version;
  evidence.firstVersion=v1;
  await headline(frame(page),models[0].title);
  await addRow(frame(page),studioTitle);
  assert.equal(await row(frame(page),temporaryTitle).count(),0);
  assert.deepEqual(await reference(h,initial.projectId),{current_version:v1,published_version:null});
  const release=await submit(page,'/releases','发布此版本');
  await finished(h,release.taskId);
  const address=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  const live=await h.browser.newPage();
  await live.goto(address);
  await login(live,h.credential);
  await headline(frame(live),models[0].title);
  await addRow(frame(live),liveTitle);
  checked.push('only-the-selected-artifact-becomes-version-one','adoption-excludes-candidate-trial-data-and-requires-explicit-publish');

  step='以现有版本发起竞赛并确认线上版本保持不变';
  await page.locator('#change').fill(secondPrompt);
  await configure(page);
  const update=await submit(page,'/races','开始竞赛');
  evidence.secondRace=update.taskId;
  assert.equal((await finished(h,update.taskId)).output_version,null);
  const second=await candidateRows(h,update.taskId);
  assert.deepEqual(second.map(item=>item.phase),['ready','ready']);
  const updateCalls=calls.filter(call=>JSON.parse(call.messages[1].content).requirement===secondPrompt);
  assert.equal(updateCalls.length,2);
  assert.deepEqual(updateCalls[0].messages,updateCalls[1].messages);
  assert.match(updateCalls[0].messages[1].content,/采购候选 · 林地/);
  assert.deepEqual(await reference(h,initial.projectId),{current_version:v1,published_version:v1});
  await racePanel(page).getByText('标准组 · 基于 V1 · 候选已就绪',{exact:true}).waitFor();
  await headline(frame(live),models[0].title);
  checked.push('incremental-race-reuses-the-original-version-and-leaves-it-live');

  step='选定第二版并发布，验证线上和工作台数据分别保留';
  const choice=await submit(page,'/apply','采用 海蓝模型');
  const v2=(await finished(h,choice.taskId)).output_version;
  evidence.secondVersion=v2;
  assert.deepEqual(await reference(h,initial.projectId),{current_version:v2,published_version:v1});
  await headline(frame(page),models[1].title);
  await row(frame(page),studioTitle).waitFor();
  await headline(frame(live),models[0].title);
  await page.getByRole('button',{name:'竞赛',exact:true}).click();
  await racePanel(page).getByText('已采用 海蓝模型 方案。',{exact:true}).waitFor();
  assert.equal(await racePanel(page).getByRole('button',{name:'采用 林地模型',exact:true}).isDisabled(),true);
  await racePanel(page).getByRole('button',{name:'返回工作台预览'}).click();
  const republish=await submit(page,'/releases','发布此版本');
  await finished(h,republish.taskId);
  assert.equal(await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href'),address);
  await live.reload();
  await headline(frame(live),models[1].title);
  await row(frame(live),liveTitle).waitFor();
  assert.equal(await row(frame(live),studioTitle).count(),0);
  assert.deepEqual(await reference(h,initial.projectId),{current_version:v2,published_version:v2});
  checked.push('adopted-candidate-is-recorded-and-other-choices-are-locked','published-updates-use-the-same-url',
    'publishing-preserves-both-persisted-data-environments-separately');

  const report=await h.record({status:'passed',target:'race-mode',checked,evidence,notCovered:['real-model','production-runsc']});
  console.log('多模型竞赛验收通过 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,75}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'race-mode',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/race-mode\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
  if(provider.listening){provider.closeAllConnections();await new Promise(resolve=>provider.close(resolve));}
  if(directory)await rm(directory,{recursive:true,force:true});
}
