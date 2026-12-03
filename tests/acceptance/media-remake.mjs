import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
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

const fixtureImage=process.env.ATOMS_SANDBOX_IMAGE||'atoms-sandbox:video';
const imageInstruction='将红色标记变为蓝色，保留边框。';
const cancelInstruction='等待取消的视频重制';
const retryInstruction='测试服务失败后重新生成视频';
const uploads=new Map(),jobs=new Map();
const cancelled=[],downloaded=[];
let loseFirstResponse=true;
let videoRetry=0;
const app=page=>page.frameLocator('iframe[title="应用预览"]');
const visual=page=>page.getByRole('region',{name:'可视化编辑'});
const remake=(page,kind)=>page.getByRole('dialog',{name:kind==='image'?'重制图片':'重制视频',exact:true});
const media=(page,kind)=>app(page).locator(kind==='image'?'#image-reference':'#video-reference');

const image=(width,background)=>sharp({create:{width,height:44,channels:3,background}}).png().toBuffer();
function video(width,color){
  return execFileSync('docker',['run','--rm','--network','none','--pull','never','--entrypoint','/bin/sh',fixtureImage,'-ec',
    'ffmpeg -v error -f lavfi -i "$1" -t 1.25 -c:v libvpx -deadline realtime /tmp/remake.webm && cat /tmp/remake.webm',
    'sample',`color=${color}:size=${width}x84:rate=24`],{timeout:20000,maxBuffer:512*1024});
}
function workflow(video){
  return {source:'1',instruction:{node:'2',input:'text'},output:'4',graph:{
    '1':video?{class_type:'LoadVideo',inputs:{file:'example.webm'}}:{class_type:'LoadImage',inputs:{image:'example.png'}},
    '2':{class_type:'FixtureInstruction',inputs:{text:'原始说明'}},
    '3':{class_type:'FixtureRemake',inputs:{media:['1',0],instruction:['2',0]}},
    '4':{class_type:video?'SaveVideo':'SaveImage',inputs:{[video?'video':'images']:['3',0],filename_prefix:'example'}},
  }};
}
function json(response,body,status=200){response.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(body));}
async function fixture(originalVideo,replacementImage,replacementVideo){
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://127.0.0.1');
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const data=Buffer.concat(chunks);
    try{
      if(url.pathname==='/upload/image'&&req.method==='POST'){
        const form=await new Request('http://127.0.0.1/upload/image',{method:'POST',headers:req.headers,body:data}).formData();
        const file=form.get('image'), subfolder=form.get('subfolder');
        assert.match(subfolder,/^atoms-remake\/[a-f0-9-]{36}$/);
        assert.equal(form.get('type'),'input');assert.equal(form.get('overwrite'),'true');
        uploads.set(subfolder+'/'+file.name,Buffer.from(await file.arrayBuffer()));
        return json(res,{name:file.name,subfolder,type:'input'});
      }
      if(url.pathname==='/prompt'&&req.method==='POST'){
        const body=JSON.parse(data);
        assert.equal(body.prompt_id,body.client_id);
        assert.ok(!jobs.has(body.prompt_id),'provider submission repeated');
        const {prompt}=body;
        const isVideo=prompt['1'].class_type==='LoadVideo';
        const submittedSource=uploads.get(prompt['1'].inputs[isVideo?'file':'image']);
        assert.ok(submittedSource?.length);
        if(isVideo)assert.ok(originalVideo.length&&submittedSource[0]===0x1a);
        else assert.equal((await sharp(submittedSource).metadata()).width,48);
        assert.equal(prompt['4'].inputs.filename_prefix,'atoms-remake/'+body.prompt_id+'/result');
        const instruction=prompt['2'].inputs.text;
        const status=isVideo&&instruction===retryInstruction?(videoRetry++===0?'failed':'completed'):'in_progress';
        jobs.set(body.prompt_id,{id:body.prompt_id,isVideo,status,instruction});
        if(instruction===imageInstruction&&loseFirstResponse){loseFirstResponse=false;res.destroy();return;}
        return json(res,{prompt_id:body.prompt_id,number:1,node_errors:{}});
      }
      const remote=url.pathname.match(/^\/api\/jobs\/([a-f0-9-]{36})(\/cancel)?$/);
      if(remote){
        const item=jobs.get(remote[1]);
        if(!item)return json(res,{error:'Job not found'},404);
        if(remote[2]&&req.method==='POST'){
          cancelled.push(item.id);item.status='cancelled';return json(res,{cancelled:true});
        }
        const outputs=item.status==='completed'?{'4':{images:[{filename:'foreign_00001_.png',type:'output',subfolder:'other'},
          {filename:'result_00001_.'+(item.isVideo?'webm':'png'),subfolder:'atoms-remake/'+item.id,type:'output'}]}}:undefined;
        return json(res,{id:item.id,status:item.status,outputs});
      }
      if(url.pathname==='/view'&&req.method==='GET'){
        const subfolder=url.searchParams.get('subfolder');
        const item=jobs.get(subfolder?.split('/')[1]);
        assert.equal(item?.status,'completed');
        assert.equal(url.searchParams.get('filename'),'result_00001_.'+(item.isVideo?'webm':'png'));
        assert.equal(url.searchParams.get('type'),'output');
        downloaded.push(item.id);
        return res.writeHead(200,{'Content-Type':item.isVideo?'video/webm':'image/png'}).end(item.isVideo?replacementVideo:replacementImage);
      }
      json(res,{error:'fixture route'},404);
    }catch{json(res,{error:'fixture verification failed'},422);}
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return server;
}
async function accepted(page,path,act){
  const [reply]=await Promise.all([page.waitForResponse(response=>response.request().method()==='POST'&&
    new URL(response.url()).pathname.endsWith(path)),act()]);
  if(reply.status()!==202)throw Error('REMAKE_HTTP_'+reply.status());
  return reply;
}
async function versionFor(h,taskId){
  const job=await waitFor(async()=>{
    const {rows:[row]}=await h.pool.query(`SELECT phase,output_version,error_code FROM tasks WHERE id=$1 AND phase IN ('succeeded','failed','cancelled')`,[taskId]);
    return row||false;
  },'发布与版本任务',65000);
  if(job.phase!=='succeeded')throw Error(job.error_code||'REMAKE_VERSION_FAILED');
  return job.output_version;
}
async function imageWidth(page,expected){
  await waitFor(()=>media(page,'image').evaluate((image,width)=>image.naturalWidth===width,expected),'浏览器渲染指定图片');
}
async function versionVideoWidth(page,expected){
  await waitFor(()=>media(page,'video').evaluate((video,width)=>video.videoWidth===width&&video.readyState>=2,expected),
    '浏览器渲染指定视频');
}
async function enterRemake(page,kind){
  const toggle=page.getByRole('button',{name:'选择页面元素',exact:true});
  if(await toggle.getAttribute('aria-pressed')!=='true')await toggle.click();
  await media(page,kind).click(kind==='video'?{position:{x:50,y:24}}:{});
  await visual(page).getByRole('button',{name:kind==='image'?'重制图片':'重制视频',exact:true}).click();
}

let database,h,worker,mock,temp,step='建立合成媒体与专用生成服务';
const checked=[];
const evidence={};
try{
  temp=await mkdtemp('/tmp/atoms-remake-');
  const workflows=join(temp,'workflows.json');
  await writeFile(workflows,JSON.stringify({image:workflow(false),video:workflow(true)}));
  const [openingImage,replacementImage]=await Promise.all([image(48,'#ac263e'),image(92,'#2c4888')]);
  const originalVideo=video(144,'green');
  const replacementVideo=video(230,'blue');
  mock=await fixture(originalVideo,replacementImage,replacementVideo);
  const mediaFixture={origin:`http://127.0.0.1:${mock.address().port}`,workflows};
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl,mediaFixture});
  const source=structuredClone(fullWorkspace);
  source.workspace.files['src/assets/reference.png']=openingImage.toString('base64');
  source.workspace.files['src/assets/reference.webm']=originalVideo.toString('base64');
  source.workspace.files['src/index.tsx']=source.workspace.files['src/index.tsx'].replace('function App(){',
    'import baseImage from "./assets/reference.png"; import baseVideo from "./assets/reference.webm"; function App(){').replace('<p>{info.label}</p>',
    '<p>{info.label}</p><img id="image-reference" alt="重制原图" src={baseImage}/><video id="video-reference" width={240} height={140} controls muted preload="auto" src={baseVideo}/>');
  const provider=await h.modelServer(async(req,res)=>{
    for await(const _ of req){}
    json(res,{id:'remake-source-fixture-'+randomUUID(),choices:[{message:{content:JSON.stringify(source)}}]});
  });
  worker=await h.worker({OPENAI_BASE_URL:provider,OPENAI_MODEL:'remake-source-fixture'});
  const page=await h.browser.newPage({viewport:{width:1440,height:940}});
  page.setDefaultTimeout(18000);
  page.on('dialog',dialog=>void dialog.accept());
  await page.goto(h.origin);
  await login(page,h.credential);
  await page.getByLabel('描述你的应用').fill('制作带图和视频素材的采购台');
  const created=await (await accepted(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click())).json();
  evidence.project=created.projectId;
  evidence.sourceVersion=await versionFor(h,created.taskId);
  await imageWidth(page,48);
  const published=await (await accepted(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click())).json();
  await versionFor(h,published.taskId);
  const release=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  const live=await h.browser.newPage();
  await live.goto(release);
  await login(live,h.credential);
  await imageWidth(live,48);

  step='上传选区语境并验证中断与幂等恢复';
  await enterRemake(page,'image');
  await remake(page,'image').getByLabel('重制说明').fill(imageInstruction);
  const reply=await accepted(page,'/media-remakes',()=>remake(page,'image').getByRole('button',{name:'开始重制'}).click());
  const first=await reply.json();
  evidence.imageTask=first.id;
  const input=reply.request().postDataJSON();
  const key=reply.request().headers()['idempotency-key'];
  const duplicate=await page.evaluate(async ({path,key,input})=>{
    const response=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify(input)});
    return {status:response.status,id:(await response.json()).id};
  },{path:new URL(reply.url()).pathname,key,input});
  assert.deepEqual(duplicate,{status:202,id:first.id});
  await waitFor(()=>jobs.has(first.id),'生成服务已受理丢失回复的任务',25000);
  await stop(worker);
  const {rows:[pending]}=await h.pool.query('SELECT phase,resource_id FROM media_remakes WHERE id=$1',[first.id]);
  assert.equal(pending.phase,'submitted');
  assert.equal(pending.resource_id,null);
  await page.reload();
  await imageWidth(page,48);
  await enterRemake(page,'image');
  await remake(page,'image').getByRole('region',{name:'重制任务'}).waitFor();
  jobs.get(first.id).status='completed';
  worker=await h.worker({});
  await remake(page,'image').getByRole('button',{name:'用于选区预览'}).waitFor({timeout:25000});
  assert.deepEqual([...jobs.keys()],[first.id]);
  assert.deepEqual(downloaded,[first.id]);
  checked.push('selected-image-and-instruction-reach-configured-workflow','idempotent-browser-admission','lost-submit-response-survives-worker-restart',
    'reload-resumes-the-same-job-without-double-submit');

  step='把图像结果作为草稿应用并封存';
  await imageWidth(page,48);
  const outside=await live.evaluate(async ({path})=>(await fetch(path)).status,
    {path:'/api/projects/'+created.projectId+'/media-remakes?'+new URLSearchParams({baseVersion:evidence.sourceVersion,path:'/',selector:'#image-reference',kind:'image'})});
  assert.equal(outside,404);
  await remake(page,'image').getByRole('button',{name:'用于选区预览'}).click();
  await imageWidth(page,92);
  const edited=await (await accepted(page,'/edits',()=>visual(page).getByRole('button',{name:'保存可视化改动'}).click())).json();
  evidence.imageVersion=await versionFor(h,edited.taskId);
  await page.reload();
  await imageWidth(page,92);
  await imageWidth(live,48);
  checked.push('published-session-cannot-read-remake-jobs','generated-image-needs-explicit-preview-and-save','image-result-sealed-on-its-own-version');

  step='验证视频远程取消、生成失败和显式重试';
  await enterRemake(page,'video');
  await remake(page,'video').getByLabel('重制说明').fill(cancelInstruction);
  const stopping=await (await accepted(page,'/media-remakes',()=>remake(page,'video').getByRole('button',{name:'开始重制'}).click())).json();
  evidence.cancelledTask=stopping.id;
  await waitFor(()=>jobs.has(stopping.id),'生成服务接收视频任务',28000);
  await remake(page,'video').getByRole('button',{name:'取消重制'}).click();
  await remake(page,'video').getByRole('status').filter({hasText:'已取消'}).waitFor({timeout:20000});
  assert.deepEqual(cancelled,[stopping.id]);
  assert.ok(!downloaded.includes(stopping.id));
  await remake(page,'video').getByLabel('重制说明').fill(retryInstruction);
  const failed=await (await accepted(page,'/media-remakes',()=>remake(page,'video').getByRole('button',{name:'开始重制'}).click())).json();
  await remake(page,'video').getByRole('button',{name:'重试重制'}).waitFor({timeout:28000});
  const retried=await (await accepted(page,'/retry',()=>remake(page,'video').getByRole('button',{name:'重试重制'}).click())).json();
  assert.equal(retried.retry_of,failed.id);
  assert.notEqual(retried.id,failed.id);
  evidence.videoTask=retried.id;
  await remake(page,'video').getByRole('button',{name:'用于选区预览'}).waitFor({timeout:33000});
  await versionVideoWidth(page,144);
  await remake(page,'video').getByRole('button',{name:'用于选区预览'}).click();
  await versionVideoWidth(page,230);
  const editedVideo=await (await accepted(page,'/edits',()=>visual(page).getByRole('button',{name:'保存可视化改动'}).click())).json();
  evidence.videoVersion=await versionFor(h,editedVideo.taskId);
  await page.reload();
  await versionVideoWidth(page,230);
  await imageWidth(page,92);
  await versionVideoWidth(live,144);
  assert.deepEqual(downloaded,[first.id,retried.id]);
  const {rows:[files]}=await h.pool.query(`SELECT count(*)::int AS stored FROM agent_resources WHERE id=ANY($1::uuid[])`,
    [[first.id,stopping.id,failed.id,retried.id]]);
  assert.equal(files.stored,2);
  checked.push('queued-and-running-cancellation-targets-only-the-user-job','cancelled-and-failed-job-write-no-resource',
    'failed-video-can-retry-with-same-source','generated-video-plays-and-seals-through-existing-version-flow');
  await accepted(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click()).then(response=>response.json())
    .then(task=>versionFor(h,task.taskId));
  await live.reload();
  await versionVideoWidth(live,230);
  await imageWidth(live,92);
  assert.equal(live.url(),new URL(release).href);
  checked.push('published-app-keeps-address-and-uses-both-generated-assets');
  const report=await h.record({status:'passed',target:'media-remake',checked,evidence,notCovered:['real-comfyui-models','production-runsc']});
  console.log('媒体重制定向验收通过 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,76}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'media-remake',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/media-remake\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
  if(mock){mock.closeAllConnections();await new Promise(resolve=>mock.close(resolve));}
  if(temp)await rm(temp,{recursive:true,force:true});
}
