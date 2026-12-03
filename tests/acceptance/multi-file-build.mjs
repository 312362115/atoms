import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';

import {fullWorkspace,staticWorkspace} from './workspace-fixtures.mjs';

const incrementalRequest='读取大文件，只用增量方式更新采购页面标题';
const sourcePath='src/long-copy.ts';
const originalLabel='export const label = "采购记录 · 大文件";';
const updatedLabel='export const label = "采购记录 · Agent 增量版";';
const brokenImport='import {label} from "./missing-copy";';
const longSource='// '+ '采购背景。'.repeat(2500)+'\n'+originalLabel;
const complexWorkspace=structuredClone(fullWorkspace);
complexWorkspace.workspace.files[sourcePath]=longSource;

function sourceCall(path,offset=0){
  return {content:null,tool_calls:[{id:'source_'+randomUUID(),type:'function',function:{
    name:'read_workspace_source',arguments:JSON.stringify({path,offset}),
  }}]};
}

function modelReply({messages,tools}){
  const context=JSON.parse(messages[1].content);
  const {requirement,diagnostic}=context;
  let response=requirement.includes('静态工作区')?staticWorkspace:complexWorkspace;
  if(requirement===incrementalRequest){
    const snapshot=diagnostic?context.candidate:context.base;
    assert.equal(snapshot.workspace.files[sourcePath],undefined);
    const expectedSource=diagnostic?longSource.replace(originalLabel,updatedLabel):longSource;
    assert.ok(snapshot.sourceIndex.some(file=>file.path===sourcePath&&file.characters===expectedSource.length&&!file.inline));
    assert.equal(tools?.some(tool=>tool.function.name==='read_workspace_source'),true);
    const reads=messages.filter(message=>message.role==='tool').map(message=>JSON.parse(message.content));
    if(messages[0].content.includes('你负责规划')){
      response={title:'增量改版计划',summary:'保留其他模块和已有数据。',steps:['更新标题并检查预览'],questions:[]};
    }else if(diagnostic){
      assert.match(diagnostic,/missing-copy/);
      if(!reads.length)return sourceCall('src/content.ts');
      assert.ok(reads[0].content.includes(brokenImport));
      response={changes:{files:{'src/content.ts':{replace:[{before:brokenImport,after:'import {label} from "./long-copy";'}]}}}};
    }else{
      if(!reads.length)return sourceCall(sourcePath);
      if(reads.length===1){
        assert.ok(reads[0].nextOffset>0&&reads[0].content===longSource.slice(0,reads[0].nextOffset));
        return sourceCall(sourcePath,reads[0].nextOffset);
      }
      if(reads.length===2){
        assert.equal(reads[0].content+reads[1].content,longSource);
        assert.equal(reads[1].nextOffset,null);
        return sourceCall('../not-a-project-file.ts');
      }
      assert.ok(reads[2].error&&!Object.hasOwn(reads[2],'content'));
      response={changes:{files:{[sourcePath]:{replace:[{before:originalLabel,after:updatedLabel}]},
        'src/content.ts':brokenImport+' export function heading(){return label;}', 'src/caption.ts':null}}};
    }
  }
  if(requirement==='验收不明确的增量替换')response={changes:{files:{[sourcePath]:{replace:[{before:'采购背景。',after:'重复内容'}]}}}};
  return {content:JSON.stringify(response)};
}

async function task(h,id,expected='succeeded'){
  const row=await waitFor(async()=>{
    const {rows:[item]}=await h.pool.query('SELECT phase,output_version,error,error_code FROM tasks WHERE id=$1',[id]);
    return item&&(item.phase===expected||['succeeded','failed','cancelled'].includes(item.phase))?item:false;
  },'工作区任务完成',65000);
  if(row.phase!==expected){
    const {rows:events}=await h.pool.query('SELECT phase FROM task_events WHERE task_id=$1 ORDER BY seq',[id]);
    console.error('隔离测试任务 '+(row.error_code||row.phase)+' '+events.map(event=>event.phase).join(' → ')+' '+(row.error||''));
    throw new Error(row.error_code||'UNEXPECTED_TASK_PHASE');
  }
  return row;
}

async function submit(page,path,action){
  const response=page.waitForResponse(reply=>reply.request().method()==='POST'&&new URL(reply.url()).pathname.endsWith(path));
  await action();
  const accepted=await response;
  if(accepted.status()!==202)throw new Error('SUBMISSION_HTTP_'+accepted.status());
  return accepted.json();
}

let h,database,worker;
let step='启动工作区验收环境';
const checked=[];
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const provider=await h.modelServer(async(req,res)=>{
    try {
      const chunks=[];
      for await(const chunk of req)chunks.push(chunk);
      const request=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({id:'workspace-fixture-'+randomUUID(),choices:[{message:modelReply(request)}]}));
    }catch(error){
      const location=error.stack?.match(/multi-file-build\.mjs:\d+/)?.[0]||'';
      console.error('模型 fixture '+error.name+' '+location);
      res.writeHead(422).end();
    }
  });
  worker=await h.worker({OPENAI_BASE_URL:provider,OPENAI_MODEL:'multi-file-workspace-fixture'});
  const page=await h.browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(18000);
  page.on('dialog',dialog=>void dialog.accept());
  await page.goto(h.origin);
  await login(page,h.credential);
  const preview=page.frameLocator('iframe[title="应用预览"]');
  step='React、CSS、JSON 和 TypeScript 工作区构建';
  await page.getByLabel('描述你的应用').fill('构建支持保存的多文件采购记录');
  const created=await submit(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click());
  const first=await task(h,created.taskId);
  await preview.getByRole('heading',{name:'采购记录 · 首版',exact:true}).waitFor();
  await preview.getByText('来自独立 JSON 模块',{exact:true}).waitFor();
  assert.equal(await preview.getByRole('heading',{name:'采购记录 · 首版'}).evaluate(node=>getComputedStyle(node).color),'rgb(46, 139, 87)');
  assert.ok(await preview.getByRole('img',{name:'采购标记'}).evaluate(node=>node.complete&&node.naturalWidth>0));
  const {rows:[stored]}=await h.pool.query('SELECT artifact,artifact_hash FROM versions WHERE id=$1',[first.output_version]);
  assert.equal(stored.artifact.toolchain.compiler,'esbuild@0.28.2');
  assert.match(stored.artifact.toolchain.image,/^sha256:[a-f0-9]{64}$/);
  assert.ok(stored.artifact.workspace.files['server/policy.ts']);
  checked.push('isolated-react-build','typescript-backend-build','css-json-svg-imports','sealed-source-and-toolchain');

  step='首发和生成后端写入';
  const publication=await submit(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  assert.equal((await task(h,publication.taskId)).output_version,first.output_version);
  const url=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  const live=await h.browser.newPage({viewport:{width:390,height:780}});
  await live.goto(url);
  await login(live,h.credential);
  const app=live.frameLocator('iframe[title="应用预览"]');
  await app.getByLabel('采购项').fill('展位租金');
  await app.getByRole('button',{name:'保存采购项'}).click();
  await app.getByText('后端已核验 展位租金',{exact:true}).waitFor();
  await live.reload();
  await app.getByText('后端已核验 展位租金',{exact:true}).waitFor();
  checked.push('published-backend-transformation','persist-after-reload');

  step='在工作台新增并引用一个模块';
  await page.getByRole('button',{name:'源码',exact:true}).click();
  await page.getByRole('button',{name:'content.ts',exact:true}).click();
  await page.getByRole('button',{name:'编辑源码'}).click();
  await page.getByLabel('新文件路径').fill('src/caption.ts');
  await page.getByRole('button',{name:'新建文件'}).click();
  await page.getByLabel('编辑 src/caption.ts').fill('export const caption = "采购记录 · 改版";');
  await page.getByRole('button',{name:'content.ts',exact:true}).click();
  await page.getByLabel('编辑 src/content.ts').fill('import {caption} from "./caption"; export function heading(){return caption;}');
  await page.screenshot({path:join(h.evidence,'multi-file-editor.png')});
  const edit=await submit(page,'/edits',()=>page.getByRole('button',{name:'保存为新版本'}).click());
  const second=await task(h,edit.taskId);
  assert.notEqual(second.output_version,first.output_version);
  await page.getByRole('button',{name:'预览',exact:true}).click();
  await preview.getByRole('heading',{name:'采购记录 · 改版'}).waitFor();
  await app.getByRole('heading',{name:'采购记录 · 首版'}).waitFor();
  const update=await submit(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  assert.equal((await task(h,update.taskId)).output_version,second.output_version);
  await live.reload();
  await app.getByRole('heading',{name:'采购记录 · 改版'}).waitFor();
  await app.getByText('后端已核验 展位租金',{exact:true}).waitFor();
  checked.push('add-and-edit-source-modules','independent-current-and-published-versions','update-and-data-retention');

  step='拒绝未安装的依赖并保留已发布版本';
  await page.getByRole('button',{name:'源码',exact:true}).click();
  await page.getByRole('button',{name:'content.ts',exact:true}).click();
  await page.getByRole('button',{name:'编辑源码'}).click();
  await page.getByLabel('编辑 src/content.ts').fill('import {label} from "package-outside-toolchain"; export function heading(){return label;}');
  const rejected=await submit(page,'/edits',()=>page.getByRole('button',{name:'保存为新版本'}).click());
  const failure=await task(h,rejected.taskId,'failed');
  assert.equal(failure.error_code,'WORKSPACE_BUILD_FAILED');
  assert.match(failure.error,/src\/content\.ts:1:.*package-outside-toolchain/);
  await live.reload();
  await app.getByRole('heading',{name:'采购记录 · 改版'}).waitFor();
  checked.push('build-diagnostic-for-unapproved-import','failed-build-keeps-live-version');

  step='Agent 分段读取、增量修改及候选修复';
  await page.getByLabel('构建方式').selectOption('plan');
  await page.getByLabel('描述修改').fill(incrementalRequest);
  const incremental=await submit(page,'/builds',()=>page.getByRole('button',{name:'提交需求',exact:true}).click());
  await task(h,incremental.taskId,'awaiting_approval');
  const activity=page.locator('.chat-turn').filter({hasText:incrementalRequest});
  await activity.getByRole('button',{name:'确认并构建',exact:true}).click();
  const third=await task(h,incremental.taskId);
  const {rows:[edited]}=await h.pool.query('SELECT artifact FROM versions WHERE id=$1',[third.output_version]);
  const files=edited.artifact.workspace.files;
  assert.equal(files[sourcePath],longSource.replace(originalLabel,updatedLabel),'LONG_SOURCE_PATCH_MISMATCH');
  assert.equal(files['src/caption.ts'],undefined,'REMOVED_FILE_STILL_PRESENT');
  assert.equal(files['server/index.ts'],fullWorkspace.workspace.files['server/index.ts'],'UNTOUCHED_BACKEND_CHANGED');
  assert.equal(files['src/data/policy.json'],fullWorkspace.workspace.files['src/data/policy.json'],'UNTOUCHED_MODULE_CHANGED');
  await activity.getByRole('button',{name:'查看活动',exact:true}).click();
  const tools=activity.getByRole('list',{name:'工具活动'});
  await tools.getByText(/项目源码.*long-copy\.ts.*读取完成/).nth(1).waitFor();
  await tools.getByText(/项目源码.*content\.ts.*读取完成/).waitFor();
  await tools.getByText(/项目源码.*读取失败/).waitFor();
  await activity.getByText(/修复候选/).waitFor();
  await page.getByRole('button',{name:'预览',exact:true}).click();
  await preview.getByRole('heading',{name:'采购记录 · Agent 增量版'}).waitFor();
  await live.reload();
  await app.getByRole('heading',{name:'采购记录 · 改版'}).waitFor();
  checked.push('approved-incremental-build','paged-version-source-read','outside-source-path-denied',
    'repair-uses-candidate-snapshot','visible-source-tool-activity','untouched-source-retained','removed-source-file');

  step='拒绝多处匹配的改动并发布已验证版本';
  await page.getByLabel('构建方式').selectOption('build');
  await page.getByLabel('描述修改').fill('验收不明确的增量替换');
  const ambiguous=await submit(page,'/builds',()=>page.getByRole('button',{name:'提交需求',exact:true}).click());
  assert.equal((await task(h,ambiguous.taskId,'failed')).error_code,'MODEL_SOURCE_CHANGES_INVALID');
  await preview.getByRole('heading',{name:'采购记录 · Agent 增量版'}).waitFor();
  const incrementalRelease=await submit(page,'/releases',()=>page.getByRole('button',{name:'发布此版本'}).click());
  assert.equal((await task(h,incrementalRelease.taskId)).output_version,third.output_version);
  await live.reload();
  await app.getByRole('heading',{name:'采购记录 · Agent 增量版'}).waitFor();
  await app.getByText('后端已核验 展位租金',{exact:true}).waitFor();
  checked.push('ambiguous-source-change-denied','incremental-publish-retains-records');

  step='回滚已封存产物';
  await page.getByRole('button',{name:'发布',exact:true}).click();
  const panel=page.getByRole('region',{name:'发布',exact:true});
  const rollback=await submit(page,'/releases',()=>panel.getByRole('button',{name:'回滚至 V1',exact:true}).click());
  assert.equal((await task(h,rollback.taskId)).output_version,first.output_version);
  assert.equal(await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href'),url);
  await live.reload();
  await app.getByRole('heading',{name:'采购记录 · 首版'}).waitFor();
  await app.getByText('后端已核验 展位租金',{exact:true}).waitFor();
  await live.screenshot({path:join(h.evidence,'multi-file-rollback.png')});
  checked.push('stable-url-rollback','rollback-preserves-records');

  step='构建不含后端的纯前端工作区';
  await page.getByRole('button',{name:'返回首页',exact:true}).click();
  await page.getByLabel('描述你的应用').fill('构建静态工作区并验证本地模块');
  const staticProject=await submit(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click());
  await task(h,staticProject.taskId);
  await preview.getByText('已加载相对模块',{exact:true}).waitFor();
  checked.push('static-workspace');

  const path=await h.record({status:'passed',target:'multi-file-build',checked,compiler:stored.artifact.toolchain.compiler,
    image:stored.artifact.toolchain.image,notCovered:['real-model','linux-runsc-new-toolchain','production-release']});
  console.log('多文件构建验收通过 '+path);
}catch(error){
  const reason=/^[A-Z0-9_]{3,64}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'multi-file-build',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason);
  process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
}
