import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {unzipSync} from 'fflate';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace} from './workspace-fixtures.mjs';

const sourceName='采购演示原片';
const uploadName='蓝色采购演示.mp4';
const record='选片前保存的线上采购记录';
const headline='采购记录 · 首版';
const fixtureImage=process.env.ATOMS_SANDBOX_IMAGE||'atoms-sandbox:video';
const app=page=>page.frameLocator('iframe[title="应用预览"]');
const video=page=>app(page).locator('video#guide-video');
const editor=page=>page.getByRole('region',{name:'可视化编辑'});
const picker=page=>page.getByRole('dialog',{name:'替换视频'});
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');

function sample(color,size,extension,seconds=2){
  const webm=extension==='webm';
  const args=['--network','none','--rm','--pull','never','--entrypoint','/bin/sh',fixtureImage,'-ec',
    'ffmpeg -v error -f lavfi -i "$1" -f lavfi -i sine=frequency=420:sample_rate=48000 -t "$2" '+
    (webm?'-c:v libvpx -deadline realtime -c:a libopus /tmp/fixture.webm && cat /tmp/fixture.webm':
      '-c:v libx264 -pix_fmt yuv420p -c:a aac /tmp/fixture.mp4 && cat /tmp/fixture.mp4'),
    'sample',`color=${color}:size=${size}:rate=24`,String(seconds)];
  return execFileSync('docker',['run',...args],{timeout:22000,maxBuffer:512*1024});
}
async function submitted(page,path,act){
  const [response]=await Promise.all([page.waitForResponse(reply=>reply.request().method()==='POST'&&
    new URL(reply.url()).pathname.endsWith(path)),act()]);
  if(response.status()!==202)throw Error('VIDEO_HTTP_'+response.status());
  return response.json();
}
async function finished(h,taskId){
  const row=await waitFor(async()=>{
    const {rows:[task]}=await h.pool.query(`SELECT phase,output_version,error_code FROM tasks
      WHERE id=$1 AND phase IN ('succeeded','failed','cancelled')`,[taskId]);
    return task||false;
  },'视频版本任务',65000);
  if(row.phase!=='succeeded')throw Error(row.error_code||'VIDEO_TASK_STATE');
  return row.output_version;
}
async function media(page,width){
  return waitFor(async()=>{
    const info=await video(page).evaluate(node=>({src:node.currentSrc,width:node.videoWidth,height:node.videoHeight,duration:node.duration,
      ready:node.readyState,error:node.error?.code}));
    return info.width===width&&info.ready>=2&&Number.isFinite(info.duration)&&!info.error&&info;
  },'Chromium 解码视频并读到尺寸和时长');
}
async function naturalPlayback(page){
  const clip=video(page);
  await clip.press('Space');
  await waitFor(()=>clip.evaluate(node=>node.currentTime>0.1&&!node.error),'已发布应用的视频真实播放',9000);
}

let database,h,worker,step='生成合成 MP4 和 WebM，构建带原始视频的应用';
const checked=[];
const evidence={};
try{
  const opening=sample('red','144x80','webm');
  const replacement=sample('blue','216x120','mp4');
  const source=structuredClone(fullWorkspace);
  source.workspace.files['src/assets/guide.webm']=opening.toString('base64');
  source.workspace.files['src/index.tsx']=source.workspace.files['src/index.tsx'].replace('function App(){',
    'import guide from "./assets/guide.webm"; function App(){').replace('<p>{info.label}</p>',
    '<p>{info.label}</p><video id="guide-video" aria-label="'+sourceName+'" width={260} height={146} src={guide} controls muted playsInline preload="auto"/>');
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const model=await h.modelServer(async(req,res)=>{
    for await(const _ of req){}
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({id:'visual-video-'+randomUUID(),choices:[{message:{content:JSON.stringify(source)}}]}));
  });
  worker=await h.worker({OPENAI_BASE_URL:model,OPENAI_MODEL:'visual-video-fixture'});
  const page=await h.browser.newPage({viewport:{width:1440,height:930}});
  page.setDefaultTimeout(20000);
  page.on('dialog',dialog=>void dialog.accept());
  await page.goto(h.origin);
  await login(page,h.credential);
  await page.getByLabel('描述你的应用').fill('创建带视频素材的采购工作台');
  const created=await submitted(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click());
  evidence.projectId=created.projectId;
  evidence.firstVersion=await finished(h,created.taskId);
  await app(page).getByRole('heading',{name:headline}).waitFor();
  const original=await media(page,144);
  assert.equal(hash(Buffer.from(original.src.split(',')[1],'base64')),hash(opening));
  const firstPublish=await submitted(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  await finished(h,firstPublish.taskId);
  const address=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  assert.match(address,/^https:/);
  const live=await h.browser.newPage({viewport:{width:390,height:830}});
  await live.goto(address);
  await login(live,h.credential);
  await media(live,144);
  await app(live).getByLabel('采购项').fill(record);
  await app(live).getByRole('button',{name:'保存采购项'}).click();
  await app(live).getByText('后端已核验 '+record,{exact:true}).waitFor();
  checked.push('workspace-video-import-and-browser-decoding','first-publish-keeps-embedded-video');

  step='从可视化选区上传真实 MP4，试听并撤销';
  await stop(worker);
  worker=await h.worker({});
  await page.getByRole('button',{name:'选择页面元素'}).click();
  await video(page).click({position:{x:90,y:32}});
  await editor(page).getByRole('button',{name:'替换视频',exact:true}).click();
  const [rejected]=await Promise.all([
    page.waitForResponse(reply=>reply.request().method()==='POST'&&new URL(reply.url()).pathname==='/api/agent/resources/files'),
    picker(page).getByLabel('上传替换视频').setInputFiles({name:'无效视频.mp4',mimeType:'video/mp4',buffer:Buffer.from('corrupt video fixture')}),
  ]);
  assert.equal(rejected.status(),422);
  assert.equal((await rejected.json()).code,'ATTACHMENT_VIDEO_INVALID');
  await picker(page).getByRole('alert').waitFor();
  const [overDuration]=await Promise.all([
    page.waitForResponse(reply=>reply.request().method()==='POST'&&new URL(reply.url()).pathname==='/api/agent/resources/files'),
    picker(page).getByLabel('上传替换视频').setInputFiles({name:'较长视频.webm',mimeType:'video/webm',buffer:sample('green','144x80','webm',31)}),
  ]);
  assert.equal(overDuration.status(),422);
  assert.equal((await overDuration.json()).code,'ATTACHMENT_VIDEO_LIMIT');
  const [upload]=await Promise.all([
    page.waitForResponse(reply=>reply.request().method()==='POST'&&new URL(reply.url()).pathname==='/api/agent/resources/files'),
    picker(page).getByLabel('上传替换视频').setInputFiles({name:uploadName,mimeType:'video/mp4',buffer:replacement}),
  ]);
  if(upload.status()!==201)throw Error('VIDEO_UPLOAD_'+upload.status()+'_'+(await upload.json()).code);
  const uploaded=await upload.json();
  assert.equal(uploaded.media_type,'video/webm');
  const edited=await media(page,216);
  assert.match(edited.src,/^data:video\/webm;base64,/);
  assert.equal(edited.height,120);
  assert.ok(edited.duration>=1.9&&edited.duration<=2.2);
  const replacementHash=hash(Buffer.from(edited.src.split(',')[1],'base64'));
  assert.notEqual(replacementHash,hash(replacement));
  const inspect=execFileSync('docker',['run','--rm','-i','--network','none','--pull','never','--entrypoint','ffprobe',fixtureImage,
    '-v','error','-protocol_whitelist','pipe','-show_entries','stream=codec_name,codec_type','-of','json','pipe:0'],
  {input:Buffer.from(edited.src.split(',')[1],'base64'),timeout:12000});
  const {streams}=JSON.parse(inspect);
  assert.ok(streams.some(stream=>stream.codec_type==='audio'&&stream.codec_name==='opus'));
  const previewControl=editor(page).getByRole('button',{name:'静音播放 / 暂停'});
  await previewControl.click();
  await waitFor(()=>video(page).evaluate(node=>node.currentTime>0.12&&!node.paused&&node.muted),'视频草稿实际播放');
  await previewControl.click();
  await waitFor(()=>video(page).evaluate(node=>node.paused),'暂停视频草稿');
  await editor(page).getByRole('button',{name:'撤销当前草稿'}).click();
  assert.equal((await media(page,144)).src,original.src);
  checked.push('invalid-mp4-rejected','over-duration-video-rejected','isolated-mp4-to-webm-with-browser-decode',
    'audio-track-retained','draft-play-pause','discard-restores-original-video');

  step='从资料库选回视频，暂存后刷新并保存版本';
  await editor(page).getByRole('button',{name:'替换视频',exact:true}).click();
  await picker(page).getByLabel('搜索视频').fill('蓝色采购');
  await picker(page).getByRole('button',{name:uploadName,exact:true}).click();
  await editor(page).getByLabel('视频适配',{exact:true}).selectOption('contain');
  await editor(page).getByRole('button',{name:'暂存此项'}).click();
  await page.getByRole('button',{name:'刷新预览'}).click();
  assert.equal((await media(page,216)).src,edited.src);
  assert.equal(await video(page).evaluate(node=>getComputedStyle(node).objectFit),'contain');
  const applied=await submitted(page,'/edits',()=>editor(page).getByRole('button',{name:'保存可视化改动'}).click());
  evidence.editTask=applied.taskId;
  evidence.editedVersion=await finished(h,applied.taskId);
  const {rows:[stored]}=await h.pool.query(`SELECT original.artifact->>'js'=edited.artifact->>'js' AS same_code,
    original.artifact_hash<>edited.artifact_hash AS changed_hash, edited.artifact->'visualAssets' AS assets,
    NOT EXISTS(SELECT 1 FROM model_calls WHERE task_id=$3) AS no_model
    FROM versions original JOIN versions edited ON edited.project_id=original.project_id WHERE original.id=$1 AND edited.id=$2`,
  [evidence.firstVersion,evidence.editedVersion,applied.taskId]);
  assert.deepEqual(Object.keys(stored.assets),[replacementHash]);
  assert.equal(hash(Buffer.from(stored.assets[replacementHash],'base64')),replacementHash);
  assert.ok(stored.same_code&&stored.changed_hash&&stored.no_model);
  await page.reload();
  assert.equal((await media(page,216)).src,edited.src);
  assert.equal((await media(live,144)).src,original.src);
  checked.push('reuse-video-from-private-library','pin-survives-preview-refresh','no-model-video-version-seals-bytes',
    'original-live-version-unaffected-by-preview-edit');

  step='固定 HTTPS 发布并在手机浏览器播放新片';
  const promoted=await submitted(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  evidence.publishTask=promoted.taskId;
  assert.equal(await finished(h,promoted.taskId),evidence.editedVersion);
  await live.reload();
  assert.equal((await media(live,216)).src,edited.src);
  assert.equal(live.url(),new URL(address).href);
  await naturalPlayback(live);
  await app(live).getByText('后端已核验 '+record,{exact:true}).waitFor();
  const range=await page.evaluate(async path=>{
    const reply=await fetch(path,{headers:{Range:'bytes=0-15'}});
    return {status:reply.status,length:(await reply.arrayBuffer()).byteLength};
  },'/api/agent/resources/'+uploaded.id+'/video');
  assert.deepEqual(range,{status:206,length:16});
  const isolation=await live.evaluate(async path=>(await fetch(path)).status,'/api/agent/resources/'+uploaded.id+'/video');
  assert.equal(isolation,404);
  checked.push('fixed-published-url-plays-real-video','published-data-persists','byte-range-and-resource-scope');

  step='导出线上项目并从 ZIP 重新导入视频版本';
  await page.getByRole('button',{name:'发布',exact:true}).click();
  const panel=page.getByRole('region',{name:'发布',exact:true});
  const releaseDownload=panel.getByRole('link',{name:'下载线上版本'});
  await waitFor(async()=>(await releaseDownload.getAttribute('href'))?.includes(evidence.editedVersion),'发布面板更新到视频版本');
  const [download]=await Promise.all([page.waitForEvent('download'),releaseDownload.click()]);
  const zip=await readFile(await download.path());
  await download.delete();
  const files=unzipSync(zip);
  const archivePath='visual/assets/'+replacementHash+'.webm';
  const manifest=JSON.parse(Buffer.from(files['atoms-project.json']));
  assert.equal(manifest.version.id,evidence.editedVersion);
  assert.equal(hash(files[archivePath]),replacementHash);
  assert.equal(manifest.sha256[archivePath],replacementHash);
  assert.equal(hash(files['source/src/assets/guide.webm']),hash(opening));
  const copy=await h.browser.newPage();
  await copy.goto(h.origin);
  await login(copy,h.credential);
  await copy.getByRole('button',{name:'导入项目',exact:true}).click();
  const importDialog=copy.getByRole('dialog',{name:'导入项目',exact:true});
  await importDialog.locator('input[type=file]').setInputFiles({name:'purchases-video.zip',mimeType:'application/zip',buffer:zip});
  await importDialog.getByLabel('新项目名称').fill('视频版本复导');
  const imported=await submitted(copy,'/confirm',()=>importDialog.getByRole('button',{name:'导入并构建'}).click());
  evidence.importedVersion=await finished(h,imported.taskId);
  assert.equal((await media(copy,216)).src,edited.src);
  await naturalPlayback(copy);
  assert.equal(await app(copy).getByText('后端已核验 '+record,{exact:true}).count(),0);
  checked.push('video-source-and-normalized-version-in-zip','reimport-plays-identical-video-with-fresh-data');

  step='回滚到原视频并保留线上 PostgreSQL 数据';
  const rollback=await submitted(page,'/releases',()=>panel.getByRole('button',{name:'回滚至 V1',exact:true}).click());
  evidence.rollbackTask=rollback.taskId;
  assert.equal(await finished(h,rollback.taskId),evidence.firstVersion);
  await live.reload();
  assert.equal((await media(live,144)).src,original.src);
  await app(live).getByText('后端已核验 '+record,{exact:true}).waitFor();
  checked.push('rollback-restores-original-video-and-keeps-data');
  evidence.videoSha256=replacementHash;
  evidence.videoSeconds=edited.duration;
  await live.screenshot({path:join(h.evidence,'visual-video-release.png')});
  const report=await h.record({status:'passed',target:'visual-video',checked,evidence,notCovered:['model-generated-media','production-runsc']});
  console.log('可视化视频验收通过 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,80}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'visual-video',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/visual-video\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
}
