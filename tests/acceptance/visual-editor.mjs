import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {unzipSync} from 'fflate';
import sharp from 'sharp';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace} from './workspace-fixtures.mjs';

const firstHeading='采购记录 · 首版';
const editedHeading='视觉标题 </script>';
const paragraph='来自独立 JSON 模块';
const initialRecord='首版线上验收记录';
const liveLater='发布后仍可保存';
const visualWorkspace=structuredClone(fullWorkspace);
visualWorkspace.workspace.files['src/index.tsx']=visualWorkspace.workspace.files['src/index.tsx'].replace('<p>{info.label}</p>',
  '<p>{info.label}</p><p id="fixed-appearance" ref={node=>{node?.style.setProperty("color","#884433","important");}}>固定优先级样式</p>')
  .replace('<img alt="采购标记" src={crest}/>','<picture><source srcSet={crest}/><img id="purchase-mark" alt="采购标记" src={crest}/></picture>');
const frame=page=>page.frameLocator('iframe[title="应用预览"]');
const editor=page=>page.getByRole('region',{name:'可视化编辑'});
const mark=page=>frame(page).locator('#purchase-mark');
const mediaDialog=page=>page.getByRole('dialog',{name:'替换图片'});
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');

async function accepted(page,path,act){
  const [response]=await Promise.all([page.waitForResponse(reply=>reply.request().method()==='POST'&&
    new URL(reply.url()).pathname.endsWith(path)),act()]);
  if(response.status()!==202)throw Error('VISUAL_HTTP_'+response.status());
  return response.json();
}
async function task(h,id,expected='succeeded'){
  const row=await waitFor(async()=>{
    const {rows:[item]}=await h.pool.query(`SELECT phase,output_version,error_code,visual_patch FROM tasks
      WHERE id=$1 AND phase IN ('succeeded','failed','cancelled')`,[id]);
    return item||false;
  },'可视化版本任务',65000);
  if(row.phase!==expected)throw Error(row.error_code||'VISUAL_TASK_STATE');
  return row;
}
async function saveRecord(app,text){
  await app.getByLabel('采购项').fill(text);
  await app.getByRole('button',{name:'保存采购项'}).click();
  await app.getByText('后端已核验 '+text,{exact:true}).waitFor();
}
async function styleOf(locator,property){return locator.evaluate((node,property)=>getComputedStyle(node).getPropertyValue(property),property);}
async function imageSource(page,width){
  return waitFor(async()=>{
    const value=await mark(page).evaluate(node=>({loaded:node.complete,width:node.naturalWidth,src:node.currentSrc}));
    return value.loaded&&value.width===width&&value.src||false;
  },'浏览器载入对应宽度的图片');
}

let database,h,worker,step='准备可视化编辑的 React 验收项目';
const checked=[];
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const model=await h.modelServer(async(req,res)=>{
    for await(const _ of req){}
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({id:'visual-fixture-'+randomUUID(),choices:[{message:{content:JSON.stringify(visualWorkspace)}}]}));
  });
  worker=await h.worker({OPENAI_BASE_URL:model,OPENAI_MODEL:'visual-editor-fixture'});
  const page=await h.browser.newPage({viewport:{width:1440,height:930}});
  page.setDefaultTimeout(20000);
  page.on('dialog',dialog=>void dialog.accept());
  await page.goto(h.origin);
  await login(page,h.credential);
  await page.getByLabel('描述你的应用').fill('创建可视化编辑的采购工作台');
  const project=await accepted(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click());
  const initial=(await task(h,project.taskId)).output_version;
  await frame(page).getByRole('heading',{name:firstHeading}).waitFor();
  const publish=await accepted(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  await task(h,publish.taskId);
  const address=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  const live=await h.browser.newPage();
  await live.goto(address);
  await login(live,h.credential);
  await saveRecord(frame(live),initialRecord);
  const originalImage=await imageSource(live,32);

  step='暂存两项改动并在无模型配置下直接创建版本';
  await stop(worker);
  worker=await h.worker({});
  await page.getByRole('button',{name:'选择页面元素'}).click();
  await frame(page).getByRole('heading',{name:firstHeading}).click();
  await editor(page).getByLabel('预览文字').fill(editedHeading);
  await editor(page).getByLabel('文字颜色').fill('#2364a0');
  await editor(page).getByLabel('字号').fill('34');
  await editor(page).getByLabel('对齐').selectOption('center');
  await frame(page).getByRole('heading',{name:editedHeading,exact:true}).waitFor();
  await editor(page).getByRole('button',{name:'暂存此项'}).click();
  await frame(page).getByText(paragraph,{exact:true}).click();
  await editor(page).getByLabel('背景颜色').fill('#f7d77f');
  await editor(page).getByLabel('圆角').fill('12');
  await editor(page).getByRole('button',{name:'暂存此项'}).click();
  step='在预览中上传并从资料库复用替换图片';
  await mark(page).click();
  await editor(page).getByRole('button',{name:'替换图片'}).click();
  const red=await sharp({create:{width:95,height:61,channels:3,background:'#cd392e'}}).png().toBuffer();
  await mediaDialog(page).getByLabel('上传替换图片').setInputFiles({name:'纯红验收图片.png',mimeType:'image/png',buffer:red});
  assert.match(await imageSource(page,95),/^data:image\/webp;base64,/);
  await editor(page).getByRole('button',{name:'撤销当前草稿'}).click();
  assert.equal(await imageSource(page,32),originalImage);
  assert.notEqual(await frame(page).locator('picture > source').getAttribute('srcset'),null);
  const blue=await sharp({create:{width:106,height:76,channels:3,background:'#2854ac'}}).png().toBuffer();
  await editor(page).getByRole('button',{name:'替换图片'}).click();
  await mediaDialog(page).getByLabel('上传替换图片').setInputFiles({name:'纯蓝验收图片.png',mimeType:'image/png',buffer:blue});
  const blueImage=await imageSource(page,106);
  await editor(page).getByRole('button',{name:'替换图片'}).click();
  await mediaDialog(page).getByLabel('搜索图片').fill('纯红验收');
  await mediaDialog(page).getByRole('button',{name:'纯红验收图片.png'}).click();
  await editor(page).getByLabel('替代文本').fill('已替换的采购标记');
  await editor(page).getByLabel('图片适配').selectOption('cover');
  const editedImage=await imageSource(page,95);
  assert.notEqual(blueImage,editedImage);
  const imageHash=sha(Buffer.from(editedImage.split(',')[1],'base64'));
  assert.equal(await mark(page).getAttribute('alt'),'已替换的采购标记');
  assert.equal(await styleOf(mark(page),'object-fit'),'cover');
  assert.equal(await frame(page).locator('picture > source').getAttribute('srcset'),null);
  await editor(page).getByRole('button',{name:'暂存此项'}).click();
  checked.push('image-upload-previews-normalized-webp','discard-restores-responsive-image','reuse-image-from-library','image-alt-and-fit-preview');

  step='暂存图片后刷新预览并直接保存版本';
  const pins=editor(page).getByRole('list',{name:'暂存的可视化改动'});
  assert.equal(await pins.getByRole('listitem').count(),3);
  await page.getByRole('button',{name:'刷新预览'}).click();
  assert.equal(await imageSource(page,95),editedImage);
  checked.push('pinned-image-persists-after-preview-reload');
  const headline=frame(page).getByRole('heading',{name:editedHeading,exact:true});
  await headline.waitFor();
  assert.equal(await styleOf(headline,'color'),'rgb(35, 100, 160)');
  assert.equal(await styleOf(headline,'font-size'),'34px');
  assert.equal(await styleOf(headline,'text-align'),'center');
  assert.equal(await styleOf(frame(page).getByText(paragraph,{exact:true}),'background-color'),'rgb(247, 215, 127)');
  assert.equal(await styleOf(frame(page).getByText(paragraph,{exact:true}),'border-top-left-radius'),'12px');
  const applied=await accepted(page,'/edits',()=>editor(page).getByRole('button',{name:'保存可视化改动'}).click());
  const updated=await task(h,applied.taskId);
  const {rows:[log]}=await h.pool.query('SELECT count(*)::integer AS calls FROM model_calls WHERE task_id=$1',[applied.taskId]);
  assert.equal(log.calls,0);
  assert.equal(updated.visual_patch.length,3);
  const {rows:versions}=await h.pool.query('SELECT number,artifact_hash,artifact FROM versions WHERE project_id=$1 ORDER BY number',[project.projectId]);
  assert.equal(versions.length,2);
  assert.equal(versions[0].artifact.js,versions[1].artifact.js);
  assert.notEqual(versions[0].artifact_hash,versions[1].artifact_hash);
  assert.equal(versions[1].artifact.visualEdits.length,3);
  assert.deepEqual(Object.keys(versions[1].artifact.visualAssets),[imageHash]);
  assert.equal(sha(Buffer.from(versions[1].artifact.visualAssets[imageHash],'base64')),imageHash);
  await page.reload();
  await headline.waitFor();
  await saveRecord(frame(page),'开发数据重渲染');
  await headline.waitFor();
  assert.equal(await styleOf(headline,'font-size'),'34px');
  assert.equal(await imageSource(page,95),editedImage);
  assert.equal(await imageSource(live,32),originalImage);
  await frame(live).getByRole('heading',{name:firstHeading,exact:true}).waitFor();
  checked.push('three-pinned-element-edits','drafts-survive-preview-reload','text-and-style-preview','save-without-model',
    'visual-metadata-bound-to-version-hash','text-survives-react-rerender','old-publication-remains-active','image-version-owns-normalized-bytes');

  step='发布手工样式并保留应用数据';
  const second=await accepted(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  assert.equal((await task(h,second.taskId)).output_version,updated.output_version);
  await live.reload();
  await frame(live).getByRole('heading',{name:editedHeading,exact:true}).waitFor();
  assert.equal(await imageSource(live,95),editedImage);
  await frame(live).getByText('后端已核验 '+initialRecord,{exact:true}).waitFor();
  await saveRecord(frame(live),liveLater);
  await frame(live).getByRole('heading',{name:editedHeading,exact:true}).waitFor();
  checked.push('published-editor-output-persists','published-records-and-interaction-preserved','fixed-address-publishes-replacement-image');

  step='导出并从 ZIP 复导可视化版';
  await page.getByRole('button',{name:'发布',exact:true}).click();
  const panel=page.getByRole('region',{name:'发布',exact:true});
  const [file]=await Promise.all([page.waitForEvent('download'),panel.getByRole('link',{name:'下载线上版本'}).click()]);
  const zip=await readFile(await file.path());
  await file.delete();
  const archive=unzipSync(zip);
  const manifest=JSON.parse(Buffer.from(archive['atoms-project.json']));
  assert.equal(manifest.visualEdits.length,3);
  assert.deepEqual(manifest.visualAssets,[imageHash]);
  const archiveAsset='visual/assets/'+imageHash+'.webp';
  assert.equal(sha(archive[archiveAsset]),imageHash);
  assert.equal(manifest.sha256[archiveAsset],imageHash);
  const copy=await h.browser.newPage();
  await copy.goto(h.origin);
  await login(copy,h.credential);
  await copy.getByRole('button',{name:'导入项目',exact:true}).click();
  const dialog=copy.getByRole('dialog',{name:'导入项目',exact:true});
  await dialog.locator('input[type=file]').setInputFiles({name:'visual-project.zip',mimeType:'application/zip',buffer:zip});
  await dialog.getByLabel('新项目名称').fill('可视化副本');
  const reimport=await accepted(copy,'/confirm',()=>dialog.getByRole('button',{name:'导入并构建'}).click());
  await task(h,reimport.taskId);
  await frame(copy).getByRole('heading',{name:editedHeading,exact:true}).waitFor();
  assert.equal(await imageSource(copy,95),editedImage);
  assert.equal(await styleOf(frame(copy).getByText(paragraph,{exact:true}),'border-top-left-radius'),'12px');
  assert.equal(await frame(copy).getByText('后端已核验 '+initialRecord,{exact:true}).count(),0);
  await copy.close();
  checked.push('exported-visual-configuration','visual-edits-survive-source-reimport','zip-reimport-renders-identical-replacement-image');

  step='清除一项已保存改动，并拒绝找不到的目标';
  await page.getByRole('button',{name:'预览',exact:true}).click();
  await page.getByRole('button',{name:'选择页面元素'}).click();
  await headline.click();
  await editor(page).getByRole('button',{name:'清除已保存改动'}).click();
  await frame(page).getByRole('heading',{name:firstHeading,exact:true}).waitFor();
  const reverted=await accepted(page,'/edits',()=>editor(page).getByRole('button',{name:'保存可视化改动'}).click());
  const third=(await task(h,reverted.taskId)).output_version;
  await page.reload();
  await frame(page).getByRole('heading',{name:firstHeading,exact:true}).waitFor();
  assert.equal(await styleOf(frame(page).getByText(paragraph,{exact:true}),'background-color'),'rgb(247, 215, 127)');
  assert.equal(await imageSource(page,95),editedImage);
  const {rows:[uploaded]}=await h.pool.query('SELECT id FROM agent_resources WHERE name=$1',['纯红验收图片.png']);
  const wrongImage=await page.evaluate(async ({path,key,version,resource})=>{
    const hash='c'.repeat(64);
    const response=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},
      body:JSON.stringify({baseVersion:version,
        visualEdits:[{path:'/',selector:'#purchase-mark',tag:'img',originalText:null,changes:{image:hash}}],
        visualImages:{[hash]:resource}})});
    return {status:response.status,code:(await response.json()).code};
  },{path:'/api/projects/'+project.projectId+'/edits',key:randomUUID(),version:third,resource:uploaded.id});
  assert.deepEqual(wrongImage,{status:422,code:'VISUAL_IMAGE_UNAVAILABLE'});
  checked.push('mismatched-resource-digest-rejected-at-admission');
  const invalid=await page.evaluate(async ({path,key,version})=>{
    const response=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},
      body:JSON.stringify({baseVersion:version,visualEdits:[{path:'/',selector:'#not-a-real-element',tag:'h1',originalText:'不存在的元素',
        changes:{text:'不应产生的新版本'}}]})});
    return response.json();
  },{path:'/api/projects/'+project.projectId+'/edits',key:randomUUID(),version:third});
  const failed=await task(h,invalid.taskId,'failed');
  assert.equal(failed.error_code,'VISUAL_TARGET_CHECK_FAILED');assert.equal(failed.output_version,null);
  await page.getByRole('button',{name:'选择页面元素'}).click();
  await frame(page).getByText('固定优先级样式',{exact:true}).click();
  await editor(page).getByLabel('文字颜色').fill('#112233');
  const overridden=await accepted(page,'/edits',()=>editor(page).getByRole('button',{name:'保存可视化改动'}).click());
  const unapplied=await task(h,overridden.taskId,'failed');
  assert.equal(unapplied.error_code,'VISUAL_TARGET_CHECK_FAILED');assert.equal(unapplied.output_version,null);
  checked.push('clear-one-saved-edit-independently','missing-target-does-not-create-version','unapplied-style-does-not-create-version');

  step='回滚线上可视化版并保留记录';
  await page.getByRole('button',{name:'发布',exact:true}).click();
  const rollback=await accepted(page,'/releases',()=>panel.getByRole('button',{name:'回滚至 V1',exact:true}).click());
  assert.equal((await task(h,rollback.taskId)).output_version,initial);
  await live.reload();
  await frame(live).getByRole('heading',{name:firstHeading}).waitFor();
  assert.equal(await imageSource(live,32),originalImage);
  await frame(live).getByText('后端已核验 '+liveLater,{exact:true}).waitFor();
  await page.screenshot({path:join(h.evidence,'visual-editor.png')});
  checked.push('rollback-reverts-design-and-keeps-data','rollback-restores-original-responsive-image');

  const report=await h.record({status:'passed',target:'visual-editor',checked,
    notCovered:['real-model','production-runsc','video-replacement','global-theme-library']});
  console.log('可视化改动验收通过 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,65}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'visual-editor',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/visual-editor\.mjs:\d+/)?.[0]??''));process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
}
