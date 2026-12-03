import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {unzipSync} from 'fflate';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace} from './workspace-fixtures.mjs';

const headline='采购记录 · 首版';
const detail='采购明细';
const initialTheme='苔庭纸本';
const customTheme='紫藤验收主题';
const copyTheme='跨项目复用主题';
const record='主题更新前保存的采购记录';
const source=structuredClone(fullWorkspace);
source.workspace.files['index.html']+='<nav><a href="/report">查看明细</a></nav>';
source.workspace.files['report.html']='<main data-theme-card><h1>'+detail+'</h1><a href="/">返回首页</a></main>';
source.workspace.files['report.js']='document.body.dataset.report="ready";';
source.workspace.files['src/style.css']+='\nbody { background:var(--atoms-background,#ffffff); }';
source.workspace.pages={'/report':{html:'report.html',frontend:'report.js'}};
const app=page=>page.frameLocator('iframe[title="应用预览"]');
const library=page=>page.getByRole('dialog',{name:'主题库'});
const editor=page=>page.getByRole('dialog',{name:'主题编辑器'});

async function submit(page,path,method,act,status){
  const [response]=await Promise.all([page.waitForResponse(reply=>reply.request().method()===method&&
    new URL(reply.url()).pathname.endsWith(path)),act()]);
  if(response.status()!==status)throw Error('THEME_HTTP_'+response.status());
  return response.json();
}
const accepted=(page,path,act)=>submit(page,path,'POST',act,202);
async function finished(h,taskId){
  const row=await waitFor(async()=>{
    const {rows:[item]}=await h.pool.query(`SELECT phase,error_code,output_version FROM tasks WHERE id=$1
      AND phase IN ('succeeded','failed','cancelled')`,[taskId]);
    return item||false;
  },'主题应用和版本任务',65000);
  if(row.phase!=='succeeded')throw Error(row.error_code||'THEME_TASK_STATE');
  return row.output_version;
}
async function primary(page,value){
  await waitFor(async()=>{
    const actual=await app(page).locator('html').evaluate(node=>getComputedStyle(node).getPropertyValue('--atoms-primary').trim());
    return actual===value;
  },'实际页面使用指定的主色');
}
async function openProjectThemes(page){
  await page.getByRole('button',{name:'项目主题',exact:true}).click();
  await library(page).getByText('精选主题',{exact:true}).waitFor();
}
async function getDownload(page,trigger){
  const [file]=await Promise.all([page.waitForEvent('download'),trigger.click()]);
  const bytes=await readFile(await file.path());
  await file.delete();
  return bytes;
}

let database,h,worker,step='通过首页主题库选择主题并首次构建';
const checked=[];
const evidence={};
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  let themeContext=null;
  let themeInstructions=false;
  const model=await h.modelServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const {messages}=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    themeContext=JSON.parse(messages.at(-1).content).theme;
    themeInstructions=messages[0].content.includes('--atoms-font-serif');
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({id:'theme-fixture-'+randomUUID(),choices:[{message:{content:JSON.stringify(source)}}]}));
  });
  worker=await h.worker({OPENAI_BASE_URL:model,OPENAI_MODEL:'theme-fixture'});
  const page=await h.browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(16000);
  page.on('dialog',dialog=>void dialog.accept());
  const unauthenticated=await h.requestLocalHttps(h.origin,'/api/design/themes');
  assert.equal(unauthenticated.status,401);
  await page.goto(h.origin);
  await login(page,h.credential);
  await page.getByRole('button',{name:'为构建选择主题'}).click();
  await library(page).getByLabel('主题分类').selectOption('editorial');
  await library(page).getByLabel('搜索主题').fill('苔庭');
  await library(page).getByRole('button',{name:initialTheme,exact:true}).click();
  assert.equal(await library(page).getByRole('button',{name:'蓝调工作台',exact:true}).count(),0);
  await library(page).getByRole('button',{name:'用于构建'}).click();
  await page.getByLabel('描述你的应用').fill('创建应用主题的采购工作台');
  const created=await accepted(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click());
  evidence.projectId=created.projectId;
  evidence.buildTask=created.taskId;
  const first=await finished(h,created.taskId);
  evidence.firstVersion=first;
  assert.equal(themeContext.name,initialTheme);
  assert.equal(themeContext.revision,1);
  assert.equal(themeInstructions,true);
  await app(page).getByRole('heading',{name:headline}).waitFor();
  await primary(page,'#295145');
  await page.getByLabel('应用页面').selectOption('/report');
  await app(page).getByRole('heading',{name:detail}).waitFor();
  await primary(page,'#295145');
  await page.getByLabel('应用页面').selectOption('/');
  checked.push('theme-library-requires-workbench-session','featured-filter-and-home-selection','theme-snapshot-in-model-request',
    'first-version-uses-theme-on-both-pages');

  step='发布初版并在独立浏览器会话写入应用数据';
  const firstPublish=await accepted(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  assert.equal(await finished(h,firstPublish.taskId),first);
  const address=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  assert.match(address,/^https:/);
  const live=await h.browser.newPage();
  await live.goto(address);
  await login(live,h.credential);
  await primary(live,'#295145');
  await live.emulateMedia({colorScheme:'dark'});
  await primary(live,'#b7d9a7');
  await live.emulateMedia({colorScheme:'light'});
  await primary(live,'#295145');
  checked.push('published-theme-follows-browser-color-scheme');
  await app(live).getByLabel('采购项').fill(record);
  await app(live).getByRole('button',{name:'保存采购项'}).click();
  await app(live).getByText('后端已核验 '+record,{exact:true}).waitFor();
  await stop(worker);
  worker=await h.worker({});

  step='编辑颜色与样式并在无模型配置的 Worker 应用';
  await openProjectThemes(page);
  await library(page).getByRole('button',{name:'新建主题'}).click();
  await editor(page).getByLabel('主题名称').fill(customTheme);
  await editor(page).getByLabel('应用外观').selectOption('light');
  await editor(page).getByLabel('主色',{exact:true}).fill('#842b66');
  await editor(page).getByRole('button',{name:'撤销主题改动'}).click();
  assert.equal(await editor(page).getByLabel('主色',{exact:true}).inputValue(),'#295145');
  await editor(page).getByRole('button',{name:'重做主题改动'}).click();
  assert.equal(await editor(page).getByLabel('主色',{exact:true}).inputValue(),'#842b66');
  await editor(page).getByRole('button',{name:'深色预览'}).click();
  await editor(page).getByLabel('主色',{exact:true}).fill('#f7b5db');
  const swatch=editor(page).locator('.theme-sample');
  assert.equal(await swatch.evaluate(node=>getComputedStyle(node).getPropertyValue('--atoms-primary').trim()),'#f7b5db');
  await editor(page).getByRole('button',{name:'字体',exact:true}).click();
  await editor(page).getByLabel('衬线',{exact:true}).selectOption('classic');
  await editor(page).getByRole('button',{name:'效果',exact:true}).click();
  await editor(page).getByLabel('圆角',{exact:true}).press('End');
  await editor(page).getByRole('button',{name:'风格',exact:true}).click();
  await editor(page).getByLabel('风格说明').fill('突出采购状态和清晰的金额层级。');
  await page.screenshot({path:join(h.evidence,'theme-manager.png')});
  const custom=await submit(page,'/api/design/themes','POST',()=>editor(page).getByRole('button',{name:'保存主题'}).click(),201);
  assert.equal(custom.name,customTheme);
  assert.equal(custom.spec.effects.radius,32);
  assert.equal(custom.spec.fonts.serif,'classic');
  const edit=await accepted(page,'/edits',()=>library(page).getByRole('button',{name:'应用到项目'}).click());
  const second=await finished(h,edit.taskId);
  evidence.customApplyTask=edit.taskId;
  evidence.customVersion=second;
  await primary(page,'#842b66');
  const {rows:[sealed]}=await h.pool.query(`SELECT (a.artifact->>'js')=(b.artifact->>'js') AS same_code,
      a.artifact_hash<>b.artifact_hash AS distinct_hash, b.artifact->'theme' AS theme,
      NOT EXISTS(SELECT 1 FROM model_calls WHERE task_id=$3) AS no_model
    FROM versions a JOIN versions b ON b.project_id=a.project_id WHERE a.id=$1 AND b.id=$2`,[first,second,edit.taskId]);
  assert.deepEqual(sealed.theme,custom);
  assert.equal(sealed.same_code,true);
  assert.equal(sealed.distinct_hash,true);
  assert.equal(sealed.no_model,true);
  await primary(live,'#295145');
  checked.push('custom-theme-settings-and-undo-redo','independent-dark-palette-preview','direct-apply-without-model',
    'versioned-theme-does-not-rewrite-source','development-theme-keeps-live-version');

  step='更新主题库修订版并应用，保留旧版与线上数据';
  await openProjectThemes(page);
  await library(page).getByRole('button',{name:'编辑主题'}).click();
  await editor(page).getByLabel('主色',{exact:true}).fill('#29674c');
  const changed=await submit(page,'/api/design/themes/'+custom.id,'PUT',()=>editor(page).getByRole('button',{name:'保存主题'}).click(),200);
  assert.equal(changed.revision,2);
  await library(page).getByRole('button',{name:'关闭主题库'}).click();
  await primary(page,'#842b66');
  await openProjectThemes(page);
  await library(page).getByRole('button',{name:'选择新版 V2'}).click();
  const applyRevision=await accepted(page,'/edits',()=>library(page).getByRole('button',{name:'应用到项目'}).click());
  const third=await finished(h,applyRevision.taskId);
  evidence.updatedVersion=third;
  await primary(page,'#29674c');
  await page.getByLabel('应用页面').selectOption('/report');
  await app(page).getByRole('heading',{name:detail}).waitFor();
  await primary(page,'#29674c');
  const promote=await accepted(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  assert.equal(await finished(h,promote.taskId),third);
  await live.reload();
  await primary(live,'#29674c');
  await app(live).getByText('后端已核验 '+record,{exact:true}).waitFor();
  await app(live).getByRole('link',{name:'查看明细'}).click();
  await app(live).getByRole('heading',{name:detail}).waitFor();
  await primary(live,'#29674c');
  assert.equal(new URL(live.url()).origin,new URL(address).origin);
  const stale=await page.evaluate(async ({id,spec,name})=>{
    const response=await fetch('/api/design/themes/'+id,{method:'PUT',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({revision:1,name,spec})});
    return response.status;
  },changed);
  assert.equal(stale,409);
  checked.push('theme-library-revision-requires-reapply','stale-theme-write-rejected','release-uses-theme-on-stable-origin',
    'published-data-persists-after-theme-update');

  step='跨项目导入导出并删除主题库原件';
  await openProjectThemes(page);
  const json=await getDownload(page,library(page).getByRole('button',{name:'导出主题'}));
  assert.deepEqual(JSON.parse(json).spec,changed.spec);
  await library(page).getByLabel('导入主题文件').setInputFiles({name:'theme.json',mimeType:'application/json',buffer:json});
  await editor(page).getByLabel('主题名称').fill(copyTheme);
  const copied=await submit(page,'/api/design/themes','POST',()=>editor(page).getByRole('button',{name:'保存主题'}).click(),201);
  assert.notEqual(copied.id,custom.id);
  assert.deepEqual(copied.spec,changed.spec);
  await library(page).getByRole('button',{name:customTheme,exact:true}).click();
  await library(page).getByRole('button',{name:'删除主题'}).click();
  await library(page).getByRole('button',{name:customTheme,exact:true}).waitFor({state:'hidden'});
  await library(page).getByRole('button',{name:'关闭主题库'}).click();
  await primary(page,'#29674c');
  await page.getByRole('button',{name:'发布',exact:true}).click();
  const panel=page.getByRole('region',{name:'发布',exact:true});
  const zip=await getDownload(page,panel.getByRole('link',{name:'下载线上版本'}));
  const manifest=JSON.parse(Buffer.from(unzipSync(zip)['atoms-project.json']));
  assert.deepEqual(manifest.theme,changed);
  const imported=await h.browser.newPage();
  await imported.goto(h.origin);
  await login(imported,h.credential);
  await imported.getByRole('button',{name:'导入项目',exact:true}).click();
  const importDialog=imported.getByRole('dialog',{name:'导入项目',exact:true});
  await importDialog.locator('input[type=file]').setInputFiles({name:'theme-project.zip',mimeType:'application/zip',buffer:zip});
  await importDialog.getByLabel('新项目名称').fill('主题快照复导');
  const importBuild=await accepted(imported,'/confirm',()=>importDialog.getByRole('button',{name:'导入并构建'}).click());
  evidence.importedVersion=await finished(h,importBuild.taskId);
  await primary(imported,'#29674c');
  await imported.getByLabel('应用页面').selectOption('/report');
  await app(imported).getByRole('heading',{name:detail}).waitFor();
  await primary(imported,'#29674c');
  checked.push('theme-json-roundtrip','applied-snapshot-survives-library-deletion','project-archive-retains-theme-on-both-pages');

  step='回滚线上主题后移除工作台主题';
  const rollback=await accepted(page,'/releases',()=>panel.getByRole('button',{name:'回滚至 V1',exact:true}).click());
  assert.equal(await finished(h,rollback.taskId),first);
  evidence.rollbackTask=rollback.taskId;
  await live.goto(address);
  await primary(live,'#295145');
  await app(live).getByText('后端已核验 '+record,{exact:true}).waitFor();
  await page.getByRole('button',{name:'预览',exact:true}).click();
  await openProjectThemes(page);
  const remove=await accepted(page,'/edits',()=>library(page).getByRole('button',{name:'移除当前主题'}).click());
  evidence.unthemedVersion=await finished(h,remove.taskId);
  await primary(page,'');
  await primary(live,'#295145');
  await page.screenshot({path:join(h.evidence,'theme-library.png')});
  checked.push('rollback-restores-theme-and-data','remove-theme-only-changes-the-workbench-version');
  const report=await h.record({status:'passed',target:'theme-library',checked,evidence,notCovered:['real-model','production-runsc']});
  console.log('主题库验收通过 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,65}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'theme-library',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/theme-library\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
}
