import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import sharp from 'sharp';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';

const briefName='项目参考资料.md';
const shotName='预算台截图.png';
const discarded='本轮不使用.txt';
const briefText='验收参考内容：报价区域要显示参考编号 SYNTHETIC-713';
const outputText='已采用参考资料 SYNTHETIC-713';
const pick='input[type=file][aria-label="上传附件"]';
const design=await sharp({create:{width:48,height:30,channels:3,background:'#174c9f'}}).png().toBuffer();
const files={brief:{name:briefName,mimeType:'text/markdown',buffer:Buffer.from(briefText)},
  image:{name:shotName,mimeType:'image/png',buffer:design},extra:{name:discarded,mimeType:'text/plain',buffer:Buffer.from('弃用说明')}};

function reply(res,content){
  res.setHeader('Content-Type','application/json');
  res.end(JSON.stringify({id:'attachment-fixture-'+randomUUID(),choices:[{message:{content}}]}));
}
async function inspectModel(req,res){
  const chunks=[];
  for await(const part of req)chunks.push(part);
  const {messages}=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const input=messages[1].content;
  const context=JSON.parse(typeof input==='string'?input:input[0].text);
  const {requirement,referenceResources}=context;
  if(requirement==='配置不支持图像的模型'&&Array.isArray(input)){
    assert.equal(input.filter(part=>part.type==='image_url').length,1);
    res.writeHead(400).end();return;
  }
  if(requirement==='配置不支持图像的模型'){
    assert.deepEqual(referenceResources,[]);
    reply(res,'移除截图后保留本次问题。');return;
  }
  assert.ok(Array.isArray(input));
  const image=input.find(part=>part.type==='image_url');
  assert.match(image.image_url.url,/^data:image\/webp;base64,[\w+/=]+$/);
  const bytes=Buffer.from(image.image_url.url.split(',')[1],'base64');
  const {info,data}=await sharp(bytes).raw().toBuffer({resolveWithObject:true});
  assert.deepEqual([info.width,info.height],[48,30]);
  assert.ok(data[2]>135&&data[0]<45);
  assert.ok(input.some(part=>part.type==='text'&&part.text.includes('参考截图')));
  assert.ok(referenceResources.some(resource=>resource.media_type==='image/webp'&&resource.content===''));
  assert.ok(!referenceResources.some(resource=>resource.name===discarded));
  if(requirement==='创建使用参考资料的报价应用'){
    assert.ok(referenceResources.some(resource=>resource.name===briefName&&resource.content===briefText));
    reply(res,JSON.stringify({kind:'static',html:'<main><h1>参考报价台</h1><p>'+outputText+'</p></main>',css:'body{color:#123}',js:';'}));
  }else if(requirement==='请识别粘贴的截图'){
    assert.equal(referenceResources.length,1);reply(res,'截图包含蓝色的报价区域。');
  }else if(requirement==='在定时任务读取参考截图'){
    assert.equal(referenceResources[0].name,shotName);reply(res,'定时任务读取到了同一张截图。');
  }else throw Error('Unknown attachment fixture requirement');
}

async function accepted(page,path,act,status=202){
  const [result]=await Promise.all([page.waitForResponse(response=>response.request().method()==='POST'&&
    new URL(response.url()).pathname.endsWith(path)),act()]);
  if(result.status()!==status)throw new Error('SUBMISSION_HTTP_'+result.status());
  return result.json();
}
async function task(h,id,expected='succeeded'){
  const item=await waitFor(async()=>{
    const {rows:[entry]}=await h.pool.query(`SELECT phase,error_code,answer,resource_context FROM tasks WHERE id=$1
      AND phase IN ('succeeded','failed','cancelled')`,[id]);
    return entry||false;
  },'附件任务完成',55000);
  if(item.phase!==expected)throw Error(item.error_code||'UNEXPECTED_TASK_STATUS');
  return item;
}

let database,h,worker;
const checked=[];
let step='初始化附件验收环境';
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const model=await h.modelServer(async(req,res)=>{
    try{await inspectModel(req,res);}
    catch(error){
      console.error('附件模型夹具 '+error.name+' '+(error.stack?.match(/agent-attachments\.mjs:\d+/)?.[0]??''));
      if(!res.headersSent)res.writeHead(422).end();else res.end();
    }
  });
  const modelEnv={OPENAI_BASE_URL:model,OPENAI_MODEL:'attachments-fixture'};
  worker=await h.worker(modelEnv);
  const page=await h.browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(18000);
  page.on('dialog',dialog=>void dialog.accept());
  await page.goto(h.origin);
  await login(page,h.credential);

  step='首页上传、多文件去重、移除与类型错误';
  const references=page.getByRole('list',{name:'本次引用资料'});
  await page.locator(pick).setInputFiles({name:'无效.png',mimeType:'image/png',buffer:Buffer.from('<p>短文本</p>')});
  await page.getByRole('alert').filter({hasText:'图片内容与扩展名不匹配'}).waitFor();
  await page.locator(pick).setInputFiles(files.brief);
  await references.getByText(briefName,{exact:true}).waitFor();
  await page.locator(pick).setInputFiles(files.brief);
  await waitFor(async()=>{
    return !(await page.getByText('正在上传附件…',{exact:true}).count());
  },'重复文件上传确认');
  assert.equal(await references.getByText(briefName,{exact:true}).count(),1);
  const count=await h.pool.query('SELECT COUNT(*)::integer AS count FROM agent_resources WHERE name=$1',[briefName]);
  assert.equal(count.rows[0].count,1);
  await page.locator(pick).setInputFiles([files.image,files.extra]);
  await references.getByText(discarded,{exact:true}).waitFor();
  await references.getByRole('button',{name:'移除 '+discarded}).click();
  assert.equal(await references.getByText(discarded,{exact:true}).count(),0);
  checked.push('composer-uploads-files','content-disguise-rejected','repeat-upload-idempotent','remove-draft-reference');

  step='提交附件构建并核对项目记录';
  await page.getByLabel('描述你的应用').fill('创建使用参考资料的报价应用');
  const project=await accepted(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click());
  const built=await task(h,project.taskId);
  assert.deepEqual(built.resource_context.map(resource=>resource.name),[briefName,shotName]);
  const imageId=built.resource_context[1].id;
  assert.ok(!JSON.stringify(built.resource_context).includes('base64'));
  const preview=page.frameLocator('iframe[title="应用预览"]');
  await preview.getByText(outputText,{exact:true}).waitFor();
  await page.getByText('引用资料 '+briefName+'、'+shotName,{exact:true}).waitFor();
  assert.equal(await page.getByRole('list',{name:'本次引用资料'}).count(),0);
  await page.reload();
  await page.getByText('引用资料 '+briefName+'、'+shotName,{exact:true}).waitFor();
  checked.push('model-receives-source-text-and-image-bytes','persisted-reference-names','images-excluded-from-task-json','draft-cleared-after-acceptance');

  step='从实际浏览器剪贴板粘贴截图并问答';
  await page.context().grantPermissions(['clipboard-read','clipboard-write'],{origin:h.origin});
  await page.getByLabel('构建方式').selectOption('ask');
  const question=page.getByLabel('输入问题');
  await question.fill('请识别粘贴的截图');
  await page.evaluate(async bytes=>{
    const image=new Blob([Uint8Array.from(bytes)],{type:'image/png'});
    await navigator.clipboard.write([new ClipboardItem({'image/png':image})]);
  },[...design]);
  await question.press(process.platform==='darwin'?'Meta+v':'Control+v');
  await references.getByRole('button',{name:/移除 .*\.png/}).waitFor();
  const asked=await accepted(page,'/builds',()=>page.getByRole('button',{name:'发送问题'}).click());
  assert.equal((await task(h,asked.taskId)).answer,'截图包含蓝色的报价区域。');
  checked.push('clipboard-image-attached-to-project-chat');

  step='模型拒绝图像时保留原问题并可移除附件重试';
  await page.locator(pick).setInputFiles(files.image);
  await references.getByText(shotName,{exact:true}).waitFor();
  await question.fill('配置不支持图像的模型');
  const unsupported=await accepted(page,'/builds',()=>page.getByRole('button',{name:'发送问题'}).click());
  assert.equal((await task(h,unsupported.taskId,'failed')).error_code,'MODEL_IMAGE_INPUT_REJECTED');
  const activity=page.locator('.chat-turn').filter({hasText:'配置不支持图像的模型'});
  await activity.getByRole('button',{name:'编辑并重试'}).click();
  await references.getByRole('button',{name:'移除 '+shotName}).click();
  const retry=await accepted(page,'/retry',()=>page.getByRole('button',{name:'发送问题'}).click());
  assert.equal((await task(h,retry.taskId)).answer,'移除截图后保留本次问题。');
  checked.push('unsupported-image-model-is-actionable','explicit-retry-without-image');

  step='发布会话不能读取工作台附件';
  const publication=await accepted(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  await task(h,publication.taskId);
  const link=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  const imagePath='/api/agent/resources/'+imageId+'/image';
  assert.equal((await h.requestLocalHttps(h.origin,imagePath)).status,401);
  const published=await h.browser.newPage();
  await published.goto(link);
  await login(published,h.credential);
  await published.frameLocator('iframe[title="应用预览"]').getByRole('heading',{name:'参考报价台'}).waitFor();
  const status=await published.evaluate(async path=>(await fetch(path)).status,imagePath);
  assert.equal(status,404);
  await published.close();
  checked.push('image-requires-studio-session','published-audience-cannot-read-attachment');

  step='资料库搜索与截图预览';
  await page.getByRole('button',{name:'返回首页',exact:true}).click();
  await page.getByRole('button',{name:'资源',exact:true}).click();
  await page.getByRole('button',{name:'资料',exact:true}).click();
  await page.getByLabel('搜索资料').fill(shotName);
  await page.getByRole('button',{name:shotName,exact:true}).click();
  const resourceImage=page.getByRole('img',{name:shotName,exact:true});
  await resourceImage.waitFor();
  await waitFor(()=>resourceImage.evaluate(image=>image.complete&&image.naturalWidth===48),'资料库截图已加载');
  await page.screenshot({path:join(h.evidence,'screenshot-resource.png')});
  checked.push('searchable-workspace-library','authorized-image-preview');

  step='定时任务使用已选截图快照';
  await page.getByRole('button',{name:'定时任务',exact:true}).click();
  await page.getByRole('button',{name:'创建',exact:true}).click();
  await page.getByLabel('任务名称').fill('截图引用验收');
  await page.getByLabel('执行要求').fill('在定时任务读取参考截图');
  await page.getByLabel('执行方式').selectOption('ask');
  await page.getByRole('button',{name:'引用与连接器'}).click();
  const dialog=page.getByRole('dialog',{name:'任务上下文'});
  const screenshotItem=dialog.locator('li').filter({has:page.getByRole('button',{name:shotName,exact:true})});
  await screenshotItem.getByRole('checkbox',{name:'引用',exact:true}).check();
  await dialog.getByRole('button',{name:'完成'}).click();
  await references.getByText(shotName,{exact:true}).waitFor();
  const now=new Date();
  const scheduledTime=+now+10000;
  await page.getByLabel('执行时间').fill(new Date(scheduledTime-now.getTimezoneOffset()*60000).toISOString().slice(0,19));
  const schedule=await accepted(page,'/api/agent/schedules',()=>page.getByRole('button',{name:'保存定时任务'}).click(),201);
  step='Worker 离线错过执行时间后补投截图任务';
  await stop(worker);
  worker=null;
  await waitFor(()=>Date.now()>=scheduledTime,'定时任务到期',16000);
  const missed=await h.pool.query('SELECT 1 FROM agent_schedule_runs WHERE schedule_id=$1',[schedule.id]);
  assert.equal(missed.rowCount,0);
  worker=await h.worker(modelEnv);
  const run=await waitFor(async()=>{
    const {rows:[row]}=await h.pool.query('SELECT task_id FROM agent_schedule_runs WHERE schedule_id=$1',[schedule.id]);
    return row||false;
  },'Worker 重启后补投定时任务',18000);
  const scheduled=await task(h,run.task_id);
  assert.equal(scheduled.resource_context[0].id,imageId);
  assert.equal(scheduled.answer,'定时任务读取到了同一张截图。');
  const completed=await h.pool.query(`SELECT s.enabled,s.next_at,count(r.task_id)::integer AS runs FROM agent_schedules s
    LEFT JOIN agent_schedule_runs r ON r.schedule_id=s.id WHERE s.id=$1 GROUP BY s.id`,[schedule.id]);
  assert.deepEqual(completed.rows,[{enabled:false,next_at:null,runs:1}]);
  checked.push('scheduled-task-reuses-captured-image','overdue-schedule-dispatched-on-worker-recovery','single-run-after-restart');

  const path=await h.record({target:'agent-attachments',status:'passed',checked,
    notCovered:['real-vision-model','production-release']});
  console.log('附件验收通过 '+path);
}catch(error){
  const reason=/^[A-Z0-9_]{3,65}$/.test(error.message)?error.message:error.name;
  await h?.record({target:'agent-attachments',status:'failed',step,reason,checked}).catch(()=>{});
  const locator=error.message.match(/waiting for (?:locator|getByRole|getByText)\([^\n]{1,150}/)?.[0];
  const location=error.stack?.match(/agent-attachments\.mjs:\d+/)?.[0];
  console.error(step+' 未通过 '+reason+(locator?' '+locator:location?' '+location:''));process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
}
