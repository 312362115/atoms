import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join} from 'node:path';
import sharp from 'sharp';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace} from './workspace-fixtures.mjs';

const original='创建可以使用模型选择的采购工作台';
const queued='后续分析采购字段';
const failing='尝试一个将被快速模型拒绝的构建';
const scheduled='在计划时间分析采购项目的运行状态';
const changedSchedule='检查模型路由变更是否阻止自动发送';
const privateHeader='fixture-worker-authorization-value';
const requests=[];
const stages=['succeeded','failed','cancelled'];
const frame=page=>page.frameLocator('iframe[title="应用预览"]');
const modelPicker=page=>page.getByLabel('任务模型',{exact:true});
const soon=()=>{const future=new Date(Date.now()+9000);return new Date(+future-future.getTimezoneOffset()*60000).toISOString().slice(0,19);};

async function provider(kind){
  const instance=createServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const input=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const user=input.messages[1].content;
    const context=JSON.parse(typeof user==='string'?user:user.find(part=>part.type==='text').text);
    const planning=input.messages[0].content.includes('你负责规划');
    requests.push({kind,model:input.model,requirement:context.requirement,planning,hasImage:Array.isArray(user)&&user.some(part=>part.type==='image_url'),
      expectedAuthorization:kind==='deep'?req.headers.authorization==='Bearer '+privateHeader:!req.headers.authorization});
    res.setHeader('Content-Type','application/json');
    if(kind==='fast'&&context.requirement===failing){res.writeHead(503).end(JSON.stringify({error:{message:'fixture rejects this build'}}));return;}
    const data=planning?{title:'核对模型的构建计划',summary:'保留提交时选择的模型。',steps:['构建采购工作台'],questions:[]}:
      input.messages[0].content.includes('你是工作台的项目助手')?'采购字段包括名称、数量和采购记录。':fullWorkspace;
    res.end(JSON.stringify({id:'profiles-'+kind+'-'+randomUUID(),choices:[{message:{content:typeof data==='string'?data:JSON.stringify(data)}}]}));
  });
  instance.listen(0,'127.0.0.1');
  await once(instance,'listening');
  return instance;
}
const origin=server=>'http://127.0.0.1:'+server.address().port+'/v1';

async function response(page,path,action,status=202){
  const [reply]=await Promise.all([page.waitForResponse(result=>result.request().method()==='POST'&&
    new URL(result.url()).pathname.endsWith(path)),action()]);
  if(reply.status()!==status)throw Error('MODEL_HTTP_'+reply.status());
  return reply.json();
}
async function task(h,id,phase){
  const row=await waitFor(async()=>{
    const {rows:[item]}=await h.pool.query(`SELECT id,phase,output_version,error_code,model_profile FROM tasks WHERE id=$1
      AND phase=ANY($2::text[])`,[id,phase==='awaiting_approval'?['awaiting_approval',...stages]:stages]);
    return item||false;
  },'所选模型的任务状态',65000);
  if(row.phase!==phase)throw Error(row.error_code||'MODEL_PHASE_MISMATCH');
  return row;
}

let database,h,worker,fast,deep,temporary,step='加载两个有明确配置的模型并检查浏览器目录';
const checked=[];
const evidence={};
try{
  [fast,deep]=await Promise.all([provider('fast'),provider('deep')]);
  temporary=await mkdtemp('/tmp/atoms-models-');
  const file=join(temporary,'profiles.json');
  const changedFile=join(temporary,'changed.json');
  const settings={default:'fast',profiles:[
    {id:'fast',label:'快速文本模型',tier:'fast',model:'fixture-fast-coder',baseUrl:origin(fast),vision:false},
    {id:'deep',label:'深度分析模型',tier:'intelligence',model:'fixture-deep-coder',baseUrl:origin(deep),keyEnv:'ATOMS_MODEL_KEY_DEEP',vision:true},
  ]};
  await writeFile(file,JSON.stringify(settings));
  const changed=structuredClone(settings);
  changed.profiles[1].model='fixture-deep-replaced';
  await writeFile(changedFile,JSON.stringify(changed));
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl,modelFixture:file});
  worker=await h.worker({ATOMS_MODEL_KEY_DEEP:privateHeader});
  const page=await h.browser.newPage({viewport:{width:1440,height:930}});
  page.setDefaultTimeout(20000);
  await page.goto(h.origin);
  await login(page,h.credential);
  const directory=await page.evaluate(async()=>fetch('/api/agent/models').then(response=>response.json()));
  assert.equal(directory.defaultId,'fast');
  assert.deepEqual(directory.models.map(item=>item.id),['fast','deep']);
  assert.ok(!JSON.stringify(directory).includes('http://')&&!JSON.stringify(directory).includes(privateHeader));
  assert.ok(directory.models.every(item=>!Object.hasOwn(item,'baseUrl')&&!Object.hasOwn(item,'keyEnv')));
  const anonymous=await h.requestLocalHttps(h.origin,'/api/agent/models');
  assert.equal(anonymous.status,401);

  step='在真实浏览器拒绝给文本模型发送图片，然后用视觉模型提交计划';
  const sample=await sharp({create:{width:48,height:32,channels:3,background:'#d7e1ef'}}).png().toBuffer();
  await page.getByLabel('上传附件').setInputFiles({name:'模型验收截图.png',mimeType:'image/png',buffer:sample});
  await page.getByText('模型验收截图.png',{exact:true}).waitFor();
  await modelPicker(page).selectOption('fast');
  await page.getByLabel('描述你的应用').fill(original);
  const rejected=await response(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click(),422);
  assert.equal(rejected.code,'MODEL_IMAGE_UNSUPPORTED');
  assert.equal(requests.length,0);
  await modelPicker(page).selectOption('deep');
  await page.getByLabel('构建方式').selectOption('plan');
  const created=await response(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click());
  evidence.project=created.projectId; evidence.plannedTask=created.taskId;
  const planned=await task(h,created.taskId,'awaiting_approval');
  assert.equal(planned.model_profile.id,'deep');
  const planCall=requests.find(item=>item.requirement===original&&item.planning);
  assert.deepEqual(planCall,{kind:'deep',model:'fixture-deep-coder',requirement:original,planning:true,hasImage:true,expectedAuthorization:true});
  checked.push('studio-model-directory-does-not-expose-destinations-or-secrets','text-model-declines-reference-image-before-dispatch',
    'explicit-vision-model-and-image-reach-the-selected-provider');

  step='排队时更换模型，确认批准的原计划和排队需求各自路由';
  await modelPicker(page).selectOption('fast');
  await page.getByLabel('构建方式').selectOption('ask');
  await page.locator('#change').fill(queued);
  const request=await response(page,'/builds',()=>page.getByRole('button',{name:'加入队列',exact:true}).click());
  evidence.queuedTask=request.taskId;
  assert.equal(request.queued,true);
  const waiting=page.getByRole('region',{name:'后续任务'});
  await waiting.getByText(/快速文本模型/).waitFor();
  await modelPicker(page).selectOption('deep');
  await page.getByRole('button',{name:'确认并构建',exact:true}).click();
  const initial=await task(h,created.taskId,'succeeded');
  evidence.initialVersion=initial.output_version;
  assert.equal(initial.model_profile.id,'deep');
  const followup=await task(h,request.taskId,'succeeded');
  assert.equal(followup.model_profile.id,'fast');
  assert.equal(followup.output_version,null);
  assert.deepEqual(requests.filter(item=>item.requirement===original).map(item=>item.kind),['deep','deep']);
  assert.deepEqual(requests.filter(item=>item.requirement===queued).map(item=>item.kind),['fast']);
  await frame(page).getByRole('heading',{name:'采购记录 · 首版'}).waitFor();
  checked.push('plan-and-approved-build-retain-the-original-model','queued-followup-retains-its-own-model',
    'model-choice-is-recorded-on-each-task');

  step='验证重试保持原路由，编辑重试可明确切换到另一模型';
  await page.getByLabel('构建方式').selectOption('build');
  await modelPicker(page).selectOption('fast');
  await page.locator('#change').fill(failing);
  const failed=await response(page,'/builds',()=>page.getByRole('button',{name:'提交需求',exact:true}).click());
  await task(h,failed.taskId,'failed');
  await modelPicker(page).selectOption('deep');
  const row=page.locator('.chat-turn').filter({hasText:failing}).last();
  const firstRetry=await response(page,'/retry',()=>row.getByRole('button',{name:'重试',exact:true}).click());
  assert.equal((await task(h,firstRetry.taskId,'failed')).model_profile.id,'fast');
  const retryRow=page.locator('.chat-turn').filter({hasText:failing}).last();
  await retryRow.getByRole('button',{name:'编辑并重试'}).click();
  await page.reload();
  await page.getByLabel('编辑重试需求').waitFor();
  await modelPicker(page).locator('option[value="fast"]').waitFor({state:'attached'});
  assert.equal(await modelPicker(page).inputValue(),'fast');
  await modelPicker(page).selectOption('deep');
  const edited=await response(page,'/retry',()=>page.getByRole('button',{name:'提交需求',exact:true}).click());
  const recovered=await task(h,edited.taskId,'succeeded');
  evidence.changedRetry=edited.taskId;
  assert.equal(recovered.model_profile.id,'deep');
  assert.deepEqual(requests.filter(item=>item.requirement===failing).map(item=>item.kind),['fast','fast','deep']);
  checked.push('retry-keeps-original-selection','reloaded-retry-draft-retains-task-and-model-selection',
    'edit-and-retry-can-change-model-explicitly','provider-recovery-preserves-model-audit');

  step='验证定时执行保留模型，并拒绝路由被更换的旧配置';
  await page.getByRole('button',{name:'返回首页'}).click();
  await page.getByRole('button',{name:'定时任务',exact:true}).click();
  await page.getByRole('button',{name:'创建',exact:true}).click();
  const form=page.locator('.schedule-form');
  const projectChoice=form.getByRole('combobox',{name:'目标项目',exact:true});
  async function selectScheduledProject(){
    await projectChoice.locator('option[value="'+created.projectId+'"]').waitFor({state:'attached'});
    await projectChoice.selectOption(created.projectId);
  }
  await selectScheduledProject();
  await form.getByLabel('任务名称').fill('交付巡检');
  await form.getByLabel('执行要求').fill(scheduled);
  await form.getByLabel('执行方式').selectOption('ask');
  await form.getByLabel('定时任务模型').selectOption('deep');
  await form.getByLabel('执行时间').fill(soon());
  const schedule=await response(page,'/api/agent/schedules',()=>form.getByRole('button',{name:'保存定时任务'}).click(),201);
  const run=await waitFor(async()=>{
    const {rows:[item]}=await h.pool.query('SELECT task_id FROM agent_schedule_runs WHERE schedule_id=$1',[schedule.id]);
    return item||false;
  },'定时任务到期',25000);
  assert.equal((await task(h,run.task_id,'succeeded')).model_profile.id,'deep');
  assert.deepEqual(requests.filter(item=>item.requirement===scheduled).map(item=>item.kind),['deep']);
  const scheduledCard=page.getByRole('article').filter({hasText:'交付巡检'});
  await scheduledCard.getByRole('button',{name:'运行记录'}).click();
  await scheduledCard.getByText(/成功 · 深度分析模型/).waitFor();

  await stop(worker);
  worker=await h.worker({ATOMS_MODEL_PROFILES_FILE:changedFile,ATOMS_MODEL_KEY_DEEP:privateHeader});
  await page.getByRole('button',{name:'创建',exact:true}).click();
  await selectScheduledProject();
  await form.getByLabel('任务名称').fill('路由变更巡检');
  await form.getByLabel('执行要求').fill(changedSchedule);
  await form.getByLabel('执行方式').selectOption('ask');
  await form.getByLabel('定时任务模型').selectOption('deep');
  await form.getByLabel('执行时间').fill(soon());
  const stale=await response(page,'/api/agent/schedules',()=>form.getByRole('button',{name:'保存定时任务'}).click(),201);
  const staleRun=await waitFor(async()=>{
    const {rows:[item]}=await h.pool.query('SELECT task_id FROM agent_schedule_runs WHERE schedule_id=$1',[stale.id]);
    return item||false;
  },'等待旧模型配置的定时任务到期',25000);
  const stalled=await task(h,staleRun.task_id,'failed');
  assert.equal(stalled.error_code,'MODEL_PROFILE_CHANGED');
  assert.equal(requests.filter(item=>item.requirement===changedSchedule).length,0);
  evidence.scheduleTask=run.task_id;
  evidence.staleScheduleTask=staleRun.task_id;
  checked.push('scheduled-task-keeps-model-and-displays-it-in-history','changed-provider-does-not-fall-back-to-another-model');
  const report=await h.record({status:'passed',target:'model-profiles',checked,evidence,notCovered:['real-provider-models','production-runsc']});
  console.log('任务模型路由验收通过 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,75}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'model-profiles',checked,step,reason}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/model-profiles\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
  for(const server of [fast,deep])if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  if(temporary)await rm(temporary,{recursive:true,force:true});
}
