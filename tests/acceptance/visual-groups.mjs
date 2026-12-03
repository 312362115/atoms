import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {unzipSync} from 'fflate';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace} from './workspace-fixtures.mjs';

const initialHeading='采购记录 · 首版';
const revisedHeading='采购说明工作台';
const record='图标发布前写入的采购记录';
const labels=['审查条目甲','审查条目乙','审查条目丙','审查条目丁'];
const selectionInstruction='保留已替换的图标，把主标题改为「采购说明工作台」。';
const selectedIcon='badge-check';
const selectModifier=process.platform==='darwin'?'Meta':'Control';
const source=structuredClone(fullWorkspace);
source.workspace.files['index.html']+=`<svg id="static-symbol" role="img" aria-label="静态标记" width="44" height="44" viewBox="0 0 44 44">
  <path id="static-shape" d="M6 4 H40 V40 H6 Z" fill="#397052" stroke="none"/></svg>`;
source.workspace.files['src/index.tsx']=source.workspace.files['src/index.tsx'].replace('<p>{info.label}</p>',`<p>{info.label}</p>
  <svg id="react-symbol" role="img" aria-label="动态采购标记" width="46" height="46" viewBox="0 0 46 46">
    {state.rows.length?<rect id="app-rect" x="5" y="5" width="36" height="36" fill="#991142"/>:
      <circle id="app-circle" cx="23" cy="23" r="17" fill="#3647a1"/>}
  </svg>${labels.map((label,index)=>'<p id="copy-'+(index+1)+'">'+label+'</p>').join('')}`);
const app=page=>page.frameLocator('iframe[title="应用预览"]');
const tools=page=>page.getByRole('region',{name:'可视化编辑'});
const library=page=>page.getByRole('dialog',{name:'替换 SVG 图标'});
const icon=(page,id)=>app(page).locator('svg#'+id);

async function accepted(page,path,action){
  const [response]=await Promise.all([page.waitForResponse(reply=>reply.request().method()==='POST'&&
    new URL(reply.url()).pathname.endsWith(path)),action()]);
  if(response.status()!==202)throw Error('GROUP_HTTP_'+response.status());
  return response.json();
}
async function finished(h,taskId){
  const row=await waitFor(async()=>{
    const {rows:[task]}=await h.pool.query(`SELECT phase,error_code,output_version FROM tasks WHERE id=$1
      AND phase IN ('succeeded','failed','cancelled')`,[taskId]);
    return task||false;
  },'可视化组任务',65000);
  if(row.phase!=='succeeded')throw Error(row.error_code||'GROUP_TASK_STATE');
  return row.output_version;
}
async function svgMatches(page,id,width,expected){
  const node=icon(page,id);
  await waitFor(()=>node.evaluate((svg,name)=>svg.getAttribute('data-atoms-visual-icon')===name&&
    svg.querySelector(':scope > [data-atoms-icon-render]')?.children.length===2,expected),'SVG 实际替换完成');
  assert.equal(await node.getAttribute('width'),String(width));
  assert.equal(await node.getAttribute('viewBox'),'0 0 24 24');
  assert.equal(await node.locator(':scope > [data-atoms-icon-render]').evaluate(group=>getComputedStyle(group).stroke),'rgb(167, 51, 126)');
  assert.equal(await node.locator(':scope > [data-atoms-icon-render]').evaluate(group=>group.getBBox().width>0),true);
  assert.ok(await node.evaluate(svg=>[...svg.children].filter(child=>!child.hasAttribute('data-atoms-icon-render'))
    .every(child=>getComputedStyle(child).display==='none')));
}
async function writeRecord(page,text){
  await app(page).getByLabel('采购项').fill(text);
  await app(page).getByRole('button',{name:'保存采购项'}).click();
  await app(page).getByText('后端已核验 '+text,{exact:true}).waitFor();
}

let database,h,worker,step='构建包含静态和 React SVG 的专用多选项目';
const checked=[];
const evidence={};
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  let receivedPrompt='';
  const provider=await h.modelServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const request=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    receivedPrompt=JSON.parse(request.messages.at(-1).content).requirement;
    const artifact=structuredClone(source);
    if(receivedPrompt.includes(revisedHeading)){
      artifact.workspace.files['src/content.ts']=artifact.workspace.files['src/content.ts'].replace(initialHeading,revisedHeading);
    }
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({id:'visual-groups-fixture-'+randomUUID(),choices:[{message:{content:JSON.stringify(artifact)}}]}));
  });
  const providerEnv={OPENAI_BASE_URL:provider,OPENAI_MODEL:'visual-group-fixture'};
  worker=await h.worker(providerEnv);
  const page=await h.browser.newPage({viewport:{width:1440,height:960}});
  page.setDefaultTimeout(20000);
  page.on('dialog',dialog=>void dialog.accept());
  const anonymous=await h.requestLocalHttps(h.origin,'/api/design/icons');
  assert.equal(anonymous.status,401);
  await page.goto(h.origin);
  await login(page,h.credential);
  await page.getByLabel('描述你的应用').fill('制作带内嵌图标的采购工作台');
  const created=await accepted(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click());
  evidence.project=created.projectId;
  evidence.firstVersion=await finished(h,created.taskId);
  const first=await accepted(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  assert.equal(await finished(h,first.taskId),evidence.firstVersion);
  const address=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  const live=await h.browser.newPage({viewport:{width:390,height:830}});
  await live.goto(address);
  await login(live,h.credential);
  await writeRecord(live,record);
  await icon(live,'react-symbol').locator('#app-rect').waitFor();
  assert.equal(await icon(live,'static-symbol').getAttribute('viewBox'),'0 0 44 44');
  checked.push('icon-library-requires-studio-session','static-and-react-svg-are-first-class-preview-elements');

  step='替换两个 SVG 并验证撤销、最近使用和原有标签';
  await stop(worker);
  worker=await h.worker({});
  await page.getByRole('button',{name:'选择页面元素'}).click();
  await icon(page,'static-symbol').locator('#static-shape').click();
  await tools(page).getByLabel('SVG 颜色').fill('#ae2358');
  await waitFor(()=>icon(page,'static-symbol').locator('#static-shape').evaluate(path=>getComputedStyle(path).fill==='rgb(174, 35, 88)'),
    '原图标路径可单独改色');
  await tools(page).getByRole('button',{name:'撤销当前草稿'}).click();
  await waitFor(()=>icon(page,'static-symbol').locator('#static-shape').evaluate(path=>getComputedStyle(path).fill==='rgb(57, 112, 82)'),
    '撤销后恢复原图标颜色');
  await icon(page,'react-symbol').locator('#app-circle').click({modifiers:[selectModifier]});
  await tools(page).getByText('2 个元素',{exact:true}).waitFor();
  await tools(page).getByRole('button',{name:'替换 SVG 图标',exact:true}).click();
  await library(page).getByRole('button',{name:'查看更多'}).click();
  const grid=library(page).getByRole('region',{name:'图标搜索结果'});
  await waitFor(async()=>await grid.getByRole('listitem').count()>32,'图标列表加载下一页');
  await library(page).getByLabel('搜索图标').fill('认证');
  await grid.getByRole('button',{name:selectedIcon,exact:true}).click();
  await tools(page).getByLabel('SVG 颜色').fill('#a7337e');
  await svgMatches(page,'static-symbol',44,selectedIcon);
  await svgMatches(page,'react-symbol',46,selectedIcon);
  assert.equal(await icon(page,'react-symbol').getAttribute('aria-label'),'动态采购标记');
  assert.equal(await icon(page,'react-symbol').locator('#app-circle').count(),1);
  await tools(page).getByRole('button',{name:'替换 SVG 图标',exact:true}).click();
  const recent=library(page).getByRole('region',{name:'最近使用的图标'});
  await recent.getByRole('button',{name:selectedIcon,exact:true}).waitFor();
  await library(page).getByRole('button',{name:'关闭图标库'}).click();
  await tools(page).getByRole('button',{name:'暂存此项'}).click();
  await waitFor(()=>icon(page,'static-symbol').evaluate(node=>node.getAttribute('data-atoms-design-selection')==='pinned'),'SVG 暂存轮廓');
  checked.push('svg-color-only-and-discard','modifier-multi-select','catalog-pagination-search-and-recents',
    'svg-replaces-group-and-preserves-attributes','pinned-group-remains-outlined');

  step='开启点击多选，将六个元素分两组封存为同一个版本';
  await page.getByRole('button',{name:'多选元素',exact:true}).click();
  for(const label of labels)await app(page).getByText(label,{exact:true}).click();
  await tools(page).getByText('4 个元素',{exact:true}).waitFor();
  await tools(page).getByLabel('文字颜色').fill('#315dab');
  await tools(page).getByLabel('字号').fill('27');
  await tools(page).getByRole('button',{name:'暂存此项'}).click();
  const pins=tools(page).getByRole('list',{name:'暂存的可视化改动'});
  assert.equal(await pins.getByRole('listitem').count(),2);
  await pins.getByRole('button',{name:'第 2 项 · 4 个元素'}).click();
  assert.equal(await tools(page).getByRole('list',{name:'当前选区'}).getByRole('listitem').count(),4);
  await page.getByRole('button',{name:'刷新预览'}).click();
  await svgMatches(page,'static-symbol',44,selectedIcon);
  for(const label of labels){
    const text=app(page).getByText(label,{exact:true});
    assert.equal(await text.evaluate(node=>getComputedStyle(node).color),'rgb(49, 93, 171)');
    assert.equal(await text.evaluate(node=>getComputedStyle(node).fontSize),'27px');
  }
  const edited=await accepted(page,'/edits',()=>tools(page).getByRole('button',{name:'保存可视化改动'}).click());
  evidence.groupTask=edited.taskId;
  evidence.groupVersion=await finished(h,edited.taskId);
  const {rows:[version]}=await h.pool.query(`SELECT v.artifact->'visualEdits' AS edits,
      NOT EXISTS(SELECT 1 FROM model_calls WHERE task_id=$2) AS no_model FROM versions v WHERE v.id=$1`,
    [evidence.groupVersion,edited.taskId]);
  assert.equal(version.edits.length,6);
  assert.equal(version.edits.filter(edit=>edit.changes.icon?.name===selectedIcon).length,2);
  assert.ok(version.no_model);
  await page.reload();
  await svgMatches(page,'react-symbol',46,selectedIcon);
  await writeRecord(page,'开发版 React 更新测试');
  await icon(page,'react-symbol').locator('#app-rect').waitFor({state:'attached'});
  await svgMatches(page,'react-symbol',46,selectedIcon);
  assert.equal(await icon(live,'react-symbol').getAttribute('data-atoms-visual-icon'),null);
  checked.push('touch-compatible-multi-select-toggle','six-targets-batch-commit-no-model','pin-reopening-and-refresh-retain-selection',
    'svg-survives-react-rerender','live-svg-unchanged-until-publish');

  step='独立线上发布及 ZIP 复导';
  const publish=await accepted(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  assert.equal(await finished(h,publish.taskId),evidence.groupVersion);
  await live.reload();
  await svgMatches(live,'static-symbol',44,selectedIcon);
  await app(live).getByText('后端已核验 '+record,{exact:true}).waitFor();
  await page.getByRole('button',{name:'发布',exact:true}).click();
  const panel=page.getByRole('region',{name:'发布',exact:true});
  const releaseDownload=panel.getByRole('link',{name:'下载线上版本'});
  await waitFor(async()=>(await releaseDownload.getAttribute('href'))?.includes(evidence.groupVersion),'发布面板更新到 SVG 分组版本');
  const [download]=await Promise.all([page.waitForEvent('download'),releaseDownload.click()]);
  const zip=await readFile(await download.path());
  await download.delete();
  const manifest=JSON.parse(Buffer.from(unzipSync(zip)['atoms-project.json']));
  assert.equal(manifest.version.id,evidence.groupVersion);
  assert.equal(manifest.visualEdits.length,6);
  const copy=await h.browser.newPage();
  await copy.goto(h.origin);
  await login(copy,h.credential);
  await copy.getByRole('button',{name:'导入项目',exact:true}).click();
  const importDialog=copy.getByRole('dialog',{name:'导入项目',exact:true});
  await importDialog.locator('input[type=file]').setInputFiles({name:'svg-groups.zip',mimeType:'application/zip',buffer:zip});
  await importDialog.getByLabel('新项目名称').fill('图标与选区复导');
  const imported=await accepted(copy,'/confirm',()=>importDialog.getByRole('button',{name:'导入并构建'}).click());
  evidence.importedVersion=await finished(h,imported.taskId);
  await svgMatches(copy,'static-symbol',44,selectedIcon);
  assert.equal(await app(copy).getByText(labels[0],{exact:true}).evaluate(node=>getComputedStyle(node).color),'rgb(49, 93, 171)');
  const wrongIcon=await page.evaluate(async ({path,version,key})=>{
    const response=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},
      body:JSON.stringify({baseVersion:version,visualEdits:[{path:'/',selector:'#static-symbol',tag:'svg',originalText:null,
        changes:{icon:{name:'badge-check',nodes:[['path',{d:'M0 0 L0 0'}]]}}}]})});
    return {status:response.status,code:(await response.json()).code};
  },{path:'/api/projects/'+created.projectId+'/edits',version:evidence.groupVersion,key:randomUUID()});
  assert.deepEqual(wrongIcon,{status:422,code:'VISUAL_EDITS_INVALID'});
  checked.push('svg-and-text-live-on-fixed-address','project-zip-roundtrips-frozen-geometry','non-catalog-geometry-rejected');

  step='混合选区在对话提交准确的页面和元素';
  await stop(worker);
  worker=await h.worker(providerEnv);
  await page.getByRole('button',{name:'预览',exact:true}).click();
  await page.getByRole('button',{name:'选择页面元素'}).click();
  await icon(page,'react-symbol').click();
  await app(page).getByRole('heading',{name:initialHeading}).click({modifiers:[selectModifier]});
  await tools(page).getByText('2 个元素',{exact:true}).waitFor();
  assert.equal(await tools(page).getByLabel('SVG 颜色').count(),0);
  assert.equal(await tools(page).getByLabel('文字颜色').count(),0);
  await tools(page).getByLabel('选区修改说明').fill(selectionInstruction);
  await tools(page).getByRole('button',{name:'暂存此项'}).click();
  await page.screenshot({path:join(h.evidence,'visual-mixed-group.png')});
  await tools(page).getByRole('button',{name:'加入修改需求'}).click();
  const request=await page.locator('#change').inputValue();
  assert.match(request,/页面 \/ 的 #react-symbol/);
  assert.match(request,/h1:nth-of-type/);
  assert.ok(request.includes(selectionInstruction));
  const build=await accepted(page,'/builds',()=>page.getByRole('button',{name:'提交需求',exact:true}).click());
  evidence.mixedTask=build.taskId;
  await finished(h,build.taskId);
  assert.equal(receivedPrompt,request);
  await app(page).getByRole('heading',{name:revisedHeading}).waitFor();
  await svgMatches(page,'react-symbol',46,selectedIcon);
  checked.push('mixed-selection-offers-instruction-only','mixed-selection-targets-reach-agent-request','source-iteration-preserves-saved-svg');

  step='稳定地址回滚到原 SVG 和原数据';
  await page.getByRole('button',{name:'发布',exact:true}).click();
  const rollback=await accepted(page,'/releases',()=>panel.getByRole('button',{name:'回滚至 V1',exact:true}).click());
  evidence.rollbackTask=rollback.taskId;
  assert.equal(await finished(h,rollback.taskId),evidence.firstVersion);
  await live.reload();
  await app(live).getByText('后端已核验 '+record,{exact:true}).waitFor();
  assert.equal(await icon(live,'static-symbol').getAttribute('viewBox'),'0 0 44 44');
  assert.equal(await icon(live,'static-symbol').getAttribute('data-atoms-visual-icon'),null);
  checked.push('rollback-restores-authored-svg-and-keeps-live-data');
  const report=await h.record({status:'passed',target:'visual-groups',checked,evidence,notCovered:['real-model','production-runsc']});
  console.log('SVG 图标与多选验收通过 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,75}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'visual-groups',checked,step,reason}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/visual-groups\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
}
