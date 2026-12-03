import assert from 'node:assert/strict';
import {join} from 'node:path';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace} from './workspace-fixtures.mjs';

const firstTitle='活动台账 · 首次发布',secondTitle='活动台账 · 线上更新';
const update='更新活动台账首页标题';
const firstRecord='开发演练的活动记录',secondRecord='确认前新增的活动记录';
const liveRecord='上线后单独保存的活动记录',previewOnly='上线后仅在开发环境的记录';
const textName='现场清单.txt',textBytes='首次发布要带入的活动附件';
const largeName='活动附件.bin',largeBytes=Buffer.alloc(1024*1024+1234,42);
const app=page=>page.frameLocator('iframe[title="应用预览"]');
const migration=page=>page.getByRole('dialog',{name:'迁移开发数据',exact:true});
const panel=page=>page.getByRole('region',{name:'发布',exact:true});

function workspace(title){
  const source=structuredClone(fullWorkspace);
  const files=source.workspace.files;
  files['src/content.ts']='export const heading=()=>'+JSON.stringify(title)+';';
  files['src/index.tsx']=files['src/index.tsx'].replace("const [draft,setDraft]=useState('');",`const [draft,setDraft]=useState('');
    const [attachment,setAttachment]=useState<File|null>(null);
    const [status,setStatus]=useState('');
    const storage=(window as any).Atoms.storage;
    async function upload(){
      if(!attachment)return;
      await storage.put('uploads','notes/'+attachment.name,attachment);
      setStatus('附件已保存 '+attachment.name);
    }
    async function read(name:string){
      const file=await storage.get('uploads','notes/'+name);
      setStatus(name.endsWith('.txt')?await file.text():'附件长度 '+file.size);
    }`).replace('<p>{info.label}</p>',`<p>{info.label}</p>
    <label>选择活动附件<input type="file" onChange={event=>setAttachment(event.target.files?.[0]??null)}/></label>
    <button onClick={()=>void upload().catch(error=>setStatus(error.message))}>保存活动附件</button>
    <button onClick={()=>void read('${textName}').catch(error=>setStatus(error.message))}>读现场清单</button>
    <button onClick={()=>void read('${largeName}').catch(error=>setStatus(error.message))}>读分块附件</button>
    <output aria-label="附件结果">{status}</output>`);
  return source;
}

async function answer(page,path,click,status=202){
  const [response]=await Promise.all([page.waitForResponse(reply=>reply.request().method()==='POST'&&
    new URL(reply.url()).pathname.endsWith(path)),click()]);
  const result=await response.json();
  if(response.status()!==status)throw Error(result.code??'SEED_HTTP_'+response.status());
  return result;
}

async function outcome(h,id,expected='succeeded'){
  const row=await waitFor(async()=>(await h.pool.query(`SELECT phase,output_version,error_code FROM tasks
    WHERE id=$1 AND phase IN ('succeeded','failed','cancelled')`,[id])).rows[0],'首次发布数据验收任务终态',70000);
  if(row.phase!==expected)throw Error(row.error_code??'INITIAL_RELEASE_TASK');
  return row;
}

async function signIn(h,address=h.origin){
  const page=await h.browser.newPage({viewport:{width:1440,height:960}});
  page.setDefaultTimeout(24000);
  page.on('dialog',dialog=>{if(dialog.type()==='confirm')void dialog.accept();else void dialog.dismiss();});
  await page.goto(address);await login(page,h.credential);
  return page;
}

async function save(page,title){
  await app(page).getByLabel('采购项').fill(title);
  await app(page).getByRole('button',{name:'保存采购项',exact:true}).click();
  await app(page).getByText('后端已核验 '+title,{exact:true}).waitFor();
}

async function upload(page,name,bytes){
  await app(page).getByLabel('选择活动附件').setInputFiles({name,mimeType:name.endsWith('.txt')?'text/plain':'application/octet-stream',
    buffer:Buffer.from(bytes)});
  await app(page).getByRole('button',{name:'保存活动附件',exact:true}).click();
  await app(page).getByText('附件已保存 '+name,{exact:true}).waitFor();
}

async function markBoth(page,rows,files){
  const dialog=migration(page);
  await dialog.getByText(rows+' 条记录',{exact:true}).waitFor();
  await dialog.getByText(new RegExp('^'+files+' 个文件 · 1 个文件夹')).waitFor();
  await dialog.getByRole('checkbox',{name:'业务记录',exact:true}).check();
  await dialog.getByRole('checkbox',{name:'应用文件',exact:true}).check();
}

async function contents(page){
  await app(page).getByText('后端已核验 '+firstRecord,{exact:true}).waitFor();
  await app(page).getByText('后端已核验 '+secondRecord,{exact:true}).waitFor();
  await app(page).getByRole('button',{name:'读现场清单',exact:true}).click();
  await app(page).getByText(textBytes,{exact:true}).waitFor();
  await app(page).getByRole('button',{name:'读分块附件',exact:true}).click();
  await app(page).getByText('附件长度 '+largeBytes.length,{exact:true}).waitFor();
}

let database,h,worker,gate,step='初始化独立发布数据验收环境';
const checked=[],evidence={};
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const model=await h.modelServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const {messages}=JSON.parse(Buffer.concat(chunks));
    const second=messages.some(message=>typeof message.content==='string'&&message.content.includes(update));
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(workspace(second?secondTitle:firstTitle))}}]}));
  });
  worker=await h.worker({OPENAI_BASE_URL:model,OPENAI_MODEL:'initial-release-data-fixture'});
  const page=await signIn(h);

  step='在真实应用准备开发记录和分块附件';
  await page.getByLabel('描述你的应用').fill('制作带活动记录和文件的台账');
  const created=await answer(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建',exact:true}).click());
  const first=await outcome(h,created.taskId);
  const id=created.projectId;
  evidence.project=id;
  await app(page).getByRole('heading',{name:firstTitle,exact:true}).waitFor();
  await save(page,firstRecord);
  await upload(page,textName,textBytes);
  await upload(page,largeName,largeBytes);
  await page.getByRole('button',{name:'发布',exact:true}).click();
  const open=()=>panel(page).getByRole('button',{name:'迁移开发数据',exact:true}).click();
  await open();
  await migration(page).getByRole('checkbox',{name:'业务记录',exact:true}).waitFor();
  const confirm=()=>migration(page).getByRole('button',{name:'确认迁移并发布',exact:true}).click();
  assert.equal(await migration(page).getByRole('button',{name:'确认迁移并发布',exact:true}).isDisabled(),true);
  await markBoth(page,1,2);
  await page.setViewportSize({width:390,height:850});
  assert.equal(await migration(page).evaluate(node=>node.scrollWidth<=node.clientWidth+2),true);
  await page.screenshot({path:join(h.evidence,'initial-release-data-mobile.png')});
  await page.setViewportSize({width:1440,height:960});
  checked.push('snapshot-review-shows-real-counts-and-requires-opt-in','review-works-on-mobile');

  step='另一会话修改开发记录，旧快照在入队前被拒';
  const other=await signIn(h,h.origin+'/?project='+id);
  await save(other,secondRecord);
  const rejected=await answer(page,'/releases',confirm,409);
  assert.equal(rejected.code,'INITIAL_DATA_CHANGED');
  await migration(page).getByRole('alert').getByText(/开发数据已变化/).waitFor();
  const {rows:[before]}=await h.pool.query("SELECT count(*)::int AS count FROM tasks WHERE project_id=$1 AND kind='publish'",[id]);
  assert.equal(before.count,0);
  await migration(page).getByRole('button',{name:'重新核对',exact:true}).click();
  await markBoth(page,2,2);
  checked.push('changed-records-reject-the-reviewed-snapshot-before-admission');

  step='候选检查期间修改附件，保护线上状态和开发数据';
  gate=h.holdNextCandidate();
  const pending=await answer(page,'/releases',confirm);
  await Promise.race([gate.entered,waitFor(()=>false,'发布候选检查已暂停',10000)]);
  await upload(other,'审核后追加.txt','来自另一会话的更新');
  gate.release();gate=null;
  const failed=await outcome(h,pending.taskId,'failed');
  assert.equal(failed.error_code,'INITIAL_DATA_CHANGED');
  const {rows:[unchanged]}=await h.pool.query(`SELECT p.published_version,
    (SELECT count(*)::int FROM app_data WHERE project_id=p.id AND environment='published') AS rows,
    (SELECT count(*)::int FROM app_file_entries e JOIN app_file_buckets b ON b.id=e.bucket_id WHERE b.project_id=p.id AND e.environment='published') AS files
    FROM projects p WHERE p.id=$1`,[id]);
  assert.deepEqual(unchanged,{published_version:null,rows:0,files:0});
  await app(other).getByText('后端已核验 '+secondRecord,{exact:true}).waitFor();
  checked.push('concurrent-file-changes-prevent-release-and-leave-both-environments-consistent');

  step='重新核对后首次发布，读取迁入的记录和文件';
  await open();
  await markBoth(page,2,3);
  const published=await answer(page,'/releases',confirm);
  assert.equal((await outcome(h,published.taskId)).output_version,first.output_version);
  await panel(page).getByText('迁移 2 条记录 · 3 个文件 · 1 个文件夹',{exact:true}).waitFor();
  const address=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  const live=await signIn(h,address);
  await contents(live);
  const {rows:[integrity]}=await h.pool.query(`SELECT count(*)::int AS entries,count(DISTINCT sha256)::int AS hashes,count(DISTINCT e.id)::int AS ids,
    sum((SELECT count(*) FROM app_file_chunks c WHERE c.entry_id=e.id))::int AS parts
    FROM app_file_entries e JOIN app_file_buckets b ON b.id=e.bucket_id WHERE b.project_id=$1 AND e.path=$2`,[id,'notes/'+largeName]);
  assert.deepEqual(integrity,{entries:2,hashes:1,ids:2,parts:4});
  checked.push('first-release-commits-data-and-identical-independent-file-chunks','release-history-records-migration-counts');

  step='迁移后独立编辑，后续更新保留线上数据';
  await save(live,liveRecord);
  await save(other,previewOnly);
  await page.locator('#change').fill(update);
  const built=await answer(page,'/builds',()=>page.getByRole('button',{name:'提交需求',exact:true}).click());
  const second=await outcome(h,built.taskId);
  await page.getByRole('button',{name:'预览',exact:true}).click();
  await app(page).getByRole('heading',{name:secondTitle,exact:true}).waitFor();
  const next=await answer(page,'/releases',()=>page.getByRole('button',{name:'发布此版本',exact:true}).click());
  assert.equal((await outcome(h,next.taskId)).output_version,second.output_version);
  await live.reload();
  await app(live).getByRole('heading',{name:secondTitle,exact:true}).waitFor();
  await app(live).getByText('后端已核验 '+liveRecord,{exact:true}).waitFor();
  assert.equal(await app(live).getByText('后端已核验 '+previewOnly,{exact:true}).count(),0);
  await contents(live);
  await page.getByRole('button',{name:'发布',exact:true}).click();
  assert.equal(await panel(page).getByRole('button',{name:'迁移开发数据',exact:true}).count(),0);
  checked.push('later-updates-preserve-production-edits-and-existing-environment-boundaries');
  evidence.copied={records:2,files:3,folders:1,multiChunkPartsPerEnvironment:2};
  evidence.versions={first:first.output_version,second:second.output_version};
  const path=await h.record({status:'passed',target:'initial-release-data',checked,evidence,
    notCovered:['real-model','production-runsc','production-storage-load']});
  console.log('首次发布数据迁移验收通过 '+path);
}catch(error){
  const reason=/^[A-Z0-9_]{3,85}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'initial-release-data',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/initial-release-data\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  gate?.release();
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
}
