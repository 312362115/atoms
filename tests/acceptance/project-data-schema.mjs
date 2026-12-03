import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {unzipSync} from 'fflate';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace} from './workspace-fixtures.mjs';

const fixture=structuredClone(fullWorkspace);
const files=fixture.workspace.files;
fixture.workspace.tables={shipments:[{name:'tracking',type:'string',required:true}]};
files['index.html']=`<main><h1>库存与表结构验收</h1>
  <label>库存记录 JSON<textarea id="entry"></textarea></label>
  <button id="save">新增库存</button><output role="status" id="status"></output><pre id="inventory"></pre></main>`;
files['src/index.tsx']=`
  const atom=(window as any).Atoms;
  const input=document.querySelector('#entry') as HTMLTextAreaElement;
  const status=document.querySelector('#status')!;
  const list=document.querySelector('#inventory')!;
  const button=document.querySelector('#save') as HTMLButtonElement;
  let snapshot={rows:[] as any[],revision:0};
  function render(){list.textContent=JSON.stringify(snapshot.rows);button.disabled=false;}
  button.disabled=true;
  atom.request('read').then((result:any)=>{snapshot=result;render();});
  button.onclick=async()=>{
    button.disabled=true;status.textContent='';
    try {
      const row={id:crypto.randomUUID(),collection:'inventory',data:JSON.parse(input.value)};
      snapshot=await atom.request('save',{revision:snapshot.revision,rows:[...snapshot.rows,row]});
      status.textContent='应用后端已保存';
    }catch(error){
      status.textContent=String((error as Error).message||'保存失败');
    }finally{render();}
  };
`;
files['server/index.ts']="export function handle({operation,rows,input}:any){return {rows:operation==='read'?rows:input.rows};}";
const devRecord={sku:'DEV-1',title:'开发展板',note:'旧字段值独立保留'};
const liveRecord={sku:'DUP-1',title:'线上展板',note:'线上旧字段历史'};
const liveDuplicate={sku:'DUP-1',title:'线上重复项',note:'用于检验唯一性'};
const panel=page=>page.getByRole('region',{name:'应用数据'});
const frame=page=>page.frameLocator('iframe[title="应用预览"]');
const schemaDialog=page=>page.getByRole('dialog',{name:/数据表|表结构/});

async function submit(page,path,action){
  const [response]=await Promise.all([page.waitForResponse(result=>result.request().method()==='POST'&&
    new URL(result.url()).pathname.endsWith(path)),action()]);
  const body=await response.json();
  if(response.status()!==202)throw Error('SCHEMA_HTTP_'+response.status()+'_'+(/^[A-Z0-9_]{1,48}$/.test(body.code??'')?body.code:'UNKNOWN'));
  return body;
}
async function finished(h,id,phase='succeeded'){
  const task=await waitFor(async()=>(await h.pool.query(`SELECT id,phase,error_code,output_version FROM tasks
    WHERE id=$1 AND phase IN ('succeeded','failed','cancelled')`,[id])).rows[0],'结构版本任务',90000);
  if(task.phase!==phase)throw Error(task.error_code??'SCHEMA_TASK_STATE');
  return task;
}
async function workbench(h,url=h.origin){
  const page=await h.browser.newPage({viewport:{width:1440,height:950},acceptDownloads:true});
  page.setDefaultTimeout(22000);
  page.on('dialog',prompt=>void prompt.accept());
  await page.goto(url);
  await login(page,h.credential);
  return page;
}
async function addStock(page,data,status=/已保存/){
  await frame(page).getByLabel('库存记录 JSON').fill(JSON.stringify(data));
  await frame(page).getByRole('button',{name:'新增库存',exact:true}).click();
  await frame(page).getByRole('status').filter({hasText:status}).waitFor();
}
async function table(page,name){
  await panel(page).getByRole('combobox',{name:'数据表',exact:true}).selectOption(name);
}
async function schemaSubmit(page){
  return submit(page,'/edits',()=>schemaDialog(page).getByRole('button',{name:'提交结构变更',exact:true}).click());
}
async function publish(page,task){
  await page.getByRole('button',{name:'预览',exact:true}).click();
  await page.locator('.preview-location strong').filter({hasText:new RegExp('^V'+task+'$')}).waitFor();
  return submit(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
}
async function data(h,project,environment){
  return (await h.pool.query('SELECT revision,rows FROM app_data WHERE project_id=$1 AND environment=$2',[project,environment])).rows[0];
}

let database,h,worker,step='首次应用生成与开发及线上数据准备';
const checked=[],evidence={};
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const provider=await h.modelServer(async(req,res)=>{
    for await(const _ of req){}
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({id:'schema-fixture-'+randomUUID(),choices:[{message:{content:JSON.stringify(fixture)}}]}));
  });
  worker=await h.worker({OPENAI_BASE_URL:provider,OPENAI_MODEL:'schema-fixture'});
  const page=await workbench(h);
  await page.getByLabel('描述你的应用').fill('创建通用库存应用，检查数据表和存量数据');
  const initial=await submit(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建',exact:true}).click());
  evidence.project=initial.projectId;
  evidence.initial=(await finished(h,initial.taskId)).output_version;
  await addStock(page,devRecord);
  const firstPublished=await publish(page,1);
  await finished(h,firstPublished.taskId);
  const address=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  const live=await workbench(h,address);
  await addStock(live,liveRecord);
  await addStock(live,liveDuplicate);

  step='在数据面板新建没有记录的数据表';
  await page.getByRole('button',{name:'数据',exact:true}).click();
  await table(page,'shipments');
  await panel(page).getByText('当前环境没有记录。',{exact:true}).waitFor();
  await panel(page).getByRole('button',{name:'新建数据表',exact:true}).click();
  await schemaDialog(page).getByLabel('数据表名称',{exact:true}).fill('rooms');
  await schemaDialog(page).getByRole('button',{name:'添加字段',exact:true}).click();
  await schemaDialog(page).getByLabel('字段名',{exact:true}).fill('name');
  await schemaDialog(page).getByRole('checkbox',{name:'必填',exact:true}).check();
  const roomTask=await schemaSubmit(page);
  evidence.rooms=(await finished(h,roomTask.taskId)).output_version;
  await panel(page).getByText('表结构已保存为 V2',{exact:true}).waitFor();
  await table(page,'rooms');
  await panel(page).getByText('当前环境没有记录。',{exact:true}).waitFor();
  await panel(page).getByText('文本 · 必填',{exact:true}).waitFor();
  checked.push('model-generated-table-is-discoverable-before-its-first-row','schema-editor-creates-a-real-empty-table-in-a-new-version');

  step='增加默认字段及唯一约束，并验证冲突发布保留原线上版本';
  await table(page,'inventory');
  await panel(page).getByRole('button',{name:'编辑表结构',exact:true}).click();
  await schemaDialog(page).getByRole('group',{name:'sku',exact:true}).getByRole('checkbox',{name:'唯一',exact:true}).check();
  await schemaDialog(page).getByRole('button',{name:'添加字段',exact:true}).click();
  const field=schemaDialog(page).locator('.data-schema-field').last();
  await field.getByLabel('字段名',{exact:true}).fill('amount');
  await field.getByLabel('字段类型',{exact:true}).selectOption('integer');
  await field.getByRole('checkbox',{name:'必填',exact:true}).check();
  await field.getByLabel('默认值（JSON）',{exact:true}).fill('3');
  const constraints=await schemaSubmit(page);
  evidence.constraints=(await finished(h,constraints.taskId)).output_version;
  await panel(page).getByText('表结构已保存为 V3',{exact:true}).waitFor();
  await panel(page).getByText('默认值 3',{exact:true}).waitFor();
  const blocked=await publish(page,3);
  const failed=await finished(h,blocked.taskId,'failed');
  assert.equal(failed.error_code,'DATA_TABLE_FIELD_UNIQUE');
  const {rows:[p]}=await h.pool.query('SELECT published_version FROM projects WHERE id=$1',[initial.projectId]);
  assert.equal(p.published_version,evidence.initial);
  await live.reload();
  await frame(live).locator('#inventory').filter({hasText:liveDuplicate.title}).waitFor();
  assert.equal((await data(h,initial.projectId,'published')).rows.length,2);
  checked.push('version-check-applies-required-defaults-to-legacy-records','published-constraint-conflict-keeps-existing-version-and-data');

  step='处理线上冲突后发布，浏览器写入真正受到表结构约束';
  await page.getByRole('button',{name:'数据',exact:true}).click();
  await panel(page).getByRole('button',{name:'线上',exact:true}).click();
  const duplicate=panel(page).getByRole('row').filter({hasText:liveDuplicate.title});
  await duplicate.getByRole('button',{name:'编辑',exact:true}).click();
  const editor=page.getByRole('dialog',{name:'编辑记录',exact:true});
  await editor.getByLabel('记录字段（JSON）').fill(JSON.stringify({...liveDuplicate,sku:'LIVE-2'}));
  const edited=page.waitForResponse(result=>result.request().method()==='POST'&&new URL(result.url()).pathname.endsWith('/data'));
  await editor.getByRole('button',{name:'保存记录',exact:true}).click();
  assert.equal((await edited).status(),200);
  await panel(page).getByText('记录已保存',{exact:true}).waitFor();
  const permitted=await publish(page,3);
  await finished(h,permitted.taskId);
  await live.reload();
  await frame(live).locator('#inventory').filter({hasText:/"amount":3/}).waitFor();
  const latest=await data(h,initial.projectId,'published');
  await addStock(live,{title:'类型不匹配',sku:'LIVE-3',amount:'4'},/类型不匹配/);
  await addStock(live,{title:'重复编码',sku:'LIVE-2'},/必须唯一/);
  assert.deepEqual(await data(h,initial.projectId,'published'),latest);
  checked.push('live-application-reads-defaults-and-rejects-invalid-or-duplicate-data','preview-and-live-persist-separate-data-after-schema-publish');

  step='字段改名并移除旧字段，发布与回滚都保留原始值';
  await page.getByRole('button',{name:'数据',exact:true}).click();
  await table(page,'inventory');
  await panel(page).getByRole('button',{name:'编辑表结构',exact:true}).click();
  await schemaDialog(page).getByRole('group',{name:'title',exact:true}).getByLabel('字段名',{exact:true}).fill('label');
  await schemaDialog(page).getByRole('button',{name:'移除字段 note',exact:true}).click();
  const renamed=await schemaSubmit(page);
  evidence.renamed=(await finished(h,renamed.taskId)).output_version;
  await panel(page).getByText('表结构已保存为 V4',{exact:true}).waitFor();
  await panel(page).getByText('存储键 title',{exact:true}).waitFor();
  await page.screenshot({path:join(h.evidence,'table-schema.png')});
  await finished(h,(await publish(page,4)).taskId);
  await live.reload();
  await frame(live).locator('#inventory').filter({hasText:/"label":"线上展板"/}).waitFor();
  assert.ok(!(await frame(live).locator('#inventory').textContent()).includes('线上旧字段历史'));
  const stored=(await data(h,initial.projectId,'published')).rows.find(item=>item.data.sku===liveRecord.sku);
  assert.equal(stored.data.title,liveRecord.title);
  assert.equal(stored.data.note,liveRecord.note);
  await page.getByRole('button',{name:'历史',exact:true}).click();
  const prior=page.locator('.versions article').filter({has:page.getByText('V3',{exact:true})});
  const reverted=await submit(page,'/releases',()=>prior.getByRole('button',{name:'回滚线上',exact:true}).click());
  await finished(h,reverted.taskId);
  assert.equal(await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href'),address);
  await live.reload();
  await frame(live).locator('#inventory').filter({hasText:/"title":"线上展板"/}).waitFor();
  await frame(live).locator('#inventory').filter({hasText:liveRecord.note}).waitFor();
  checked.push('rename-and-hide-are-applied-to-the-real-runtime-data-view','rollback-restores-original-field-names-without-erasing-new-or-old-values');

  step='用真实浏览器下载项目并复导结构';
  await page.getByRole('button',{name:'源码',exact:true}).click();
  const [download]=await Promise.all([page.waitForEvent('download'),page.getByRole('link',{name:'下载项目',exact:true}).click()]);
  const bytes=await readFile(await download.path());
  const bundle=unzipSync(bytes);
  const manifest=JSON.parse(Buffer.from(bundle['atoms-project.json']));
  assert.deepEqual(manifest.tables.inventory.find(field=>field.name==='label'),
    {name:'label',key:'title',type:'string',required:false,unique:false});
  await page.getByRole('button',{name:'返回首页',exact:true}).click();
  await page.getByRole('button',{name:'导入项目',exact:true}).click();
  const importDialog=page.getByRole('dialog',{name:'导入项目'});
  await importDialog.locator('input[type="file"]').setInputFiles({name:'inventory-schema.zip',mimeType:'application/zip',buffer:bytes});
  await importDialog.getByLabel('新项目名称').fill('复导数据结构验收');
  const imported=await submit(page,'/confirm',()=>importDialog.getByRole('button',{name:'导入并构建',exact:true}).click());
  const importedVersion=(await finished(h,imported.taskId)).output_version;
  evidence.imported=importedVersion;
  const {rows:[copy]}=await h.pool.query("SELECT artifact->'workspace'->'tables' AS tables FROM versions WHERE id=$1",[importedVersion]);
  assert.deepEqual(copy.tables,manifest.tables);
  assert.equal(await data(h,imported.projectId,'preview'),undefined);
  checked.push('export-and-reimport-preserve-table-keys-constraints-and-defaults-without-copying-records');

  const result=await h.record({status:'passed',target:'project-data-schema',checked,evidence,notCovered:['real-model','production-runsc']});
  console.log('表结构与版本验收通过 '+result);
}catch(error){
  const reason=/^[A-Z0-9_]{3,75}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'project-data-schema',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/project-data-schema\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
}
