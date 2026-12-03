import assert from 'node:assert/strict';
import {join} from 'node:path';
import {transaction} from '../../server/db.mjs';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login} from './flow.mjs';
import {staticWorkspace} from './workspace-fixtures.mjs';

const oldName='早期 %_ 发布样例';
const checked=[];
let database,h,step='准备独立工作台';
async function submit(page,path,action){
  const [reply]=await Promise.all([page.waitForResponse(response=>response.request().method()==='POST'&&
    new URL(response.url()).pathname.endsWith(path)),action()]);
  assert.equal(reply.status(),202);
  return reply.json();
}
async function output(task){
  const row=await waitFor(async()=>{
    const {rows:[row]}=await h.pool.query("SELECT phase,output_version,error_code FROM tasks WHERE id=$1 "+
      "AND phase IN ('succeeded','failed','cancelled')",[task]);
    return row||false;
  },'构建或发布任务完成',30000);
  assert.equal(row.phase,'succeeded',row.error_code);
  return row.output_version;
}

async function seedNewerProjects(artifactVersion){
  await transaction(h.pool,async db=>{
    const {rows}=await db.query("INSERT INTO projects(id,account_id,name,updated_at,archived_at,deleted_at,published_paused_at) "+
      "SELECT gen_random_uuid(),1,CASE WHEN n=1 THEN '早期 XY 发布样例' WHEN n<=25 THEN '较新发布应用 '||n "+
      "WHEN n=26 THEN '归档的已发布应用' WHEN n=27 THEN '删除的已发布应用' ELSE '未发布项目 '||n END, "+
      "now()+n*interval '1 second',CASE WHEN n=26 THEN now() END,CASE WHEN n=27 THEN now() END, "+
      "CASE WHEN n=25 THEN now() END FROM generate_series(1,63) n RETURNING id,name");
    const publishedIds=rows.filter(row=>!row.name.startsWith('未发布项目')).map(row=>row.id);
    assert.equal(publishedIds.length,27);
    await db.query("WITH sources AS (INSERT INTO tasks(id,project_id,kind,phase) SELECT gen_random_uuid(),id,'build','succeeded' "+
      "FROM unnest($1::uuid[]) id RETURNING id,project_id) "+
      "INSERT INTO versions(id,project_id,number,artifact,artifact_hash,source_task) "+
      "SELECT gen_random_uuid(),s.project_id,1,v.artifact,v.artifact_hash,s.id FROM sources s CROSS JOIN versions v WHERE v.id=$2",
    [publishedIds,artifactVersion]);
    await db.query("UPDATE projects p SET current_version=v.id,published_version=v.id,generation=1 FROM versions v "+
      "WHERE v.project_id=p.id AND p.id=ANY($1::uuid[])",[publishedIds]);
  });
}

try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  assert.equal((await h.requestLocalHttps(h.origin,'/api/project-index?view=published')).status,401);
  const endpoint=await h.modelServer(async(req,res)=>{
    for await(const _chunk of req){}
    res.writeHead(200,{'Content-Type':'application/json'})
      .end(JSON.stringify({choices:[{message:{content:JSON.stringify(staticWorkspace)}}]}));
  });
  await h.worker({OPENAI_MODEL:'fixture-published-discovery',OPENAI_BASE_URL:endpoint});
  const page=await h.browser.newPage({viewport:{width:1380,height:900}});
  page.setDefaultTimeout(17000);
  page.on('dialog',dialog=>void dialog.accept());
  await page.goto(h.origin);
  await login(page,h.credential);
  await page.getByLabel('描述你的应用').fill(oldName);
  const older=await submit(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建',exact:true}).click());
  const version=await output(older.taskId);
  const release=await submit(page,'/releases',()=>page.getByRole('button',{name:'发布此版本',exact:true}).click());
  assert.equal(await output(release.taskId),version);
  const releaseLink=page.getByRole('link',{name:'打开线上应用',exact:true});
  await releaseLink.waitFor();
  const address=await releaseLink.getAttribute('href');

  step='验证发现页跳过最近项目限制并正确分页';
  await seedNewerProjects(version);
  await page.goto(h.origin);
  const indexed=await page.evaluate(async old=>{
    const first=await fetch('/api/project-index?view=published').then(reply=>reply.json());
    const recent=await fetch('/api/bootstrap').then(reply=>reply.json());
    const last=await fetch('/api/project-index?view=published&cursor='+encodeURIComponent(first.nextCursor)).then(reply=>reply.json());
    const wrong=await fetch('/api/project-index?view=all&cursor='+encodeURIComponent(first.nextCursor));
    return {recent:recent.projects.some(row=>row.id===old),first:first.projects.length,last:last.projects.length,
      oldInLast:last.projects.some(row=>row.id===old),wrongCursor:wrong.status,next:last.nextCursor};
  },older.projectId);
  assert.deepEqual(indexed,{recent:false,first:24,last:2,oldInLast:true,wrongCursor:422,next:null});
  const gallery=page.getByRole('region',{name:'本工作区已发布应用',exact:true});
  await gallery.getByRole('listitem').nth(5).waitFor();
  assert.equal(await gallery.getByRole('listitem').count(),6);
  await page.getByRole('button',{name:'查看全部'}).click();
  const search=gallery.getByRole('searchbox',{name:'搜索已发布应用',exact:true});
  await search.waitFor();
  await gallery.getByRole('listitem').nth(23).waitFor();
  await gallery.getByRole('button',{name:'加载更多应用',exact:true}).click();
  await gallery.getByText(oldName,{exact:true}).waitFor();
  assert.equal(await gallery.getByRole('listitem').count(),26);
  assert.equal(await gallery.getByText('归档的已发布应用',{exact:true}).count(),0);
  assert.equal(await gallery.getByText('删除的已发布应用',{exact:true}).count(),0);
  checked.push('published-index-requires-a-studio-session','homepage-shows-six-published-previews',
    'discover-pages-across-recent-project-limit-and-hides-inactive-entries','publication-cursors-are-bound-to-the-filter');

  step='从手机发现页搜索旧应用并访问实际发布版本和 Remix';
  await page.setViewportSize({width:390,height:850});
  await search.fill('%_');
  await gallery.getByText(oldName,{exact:true}).waitFor();
  await waitFor(async()=>await gallery.getByRole('listitem').count()===1,'搜索匹配唯一已发布应用');
  assert.equal(await gallery.getByText('早期 XY 发布样例',{exact:true}).count(),0);
  assert.equal(await gallery.evaluate(node=>node.scrollWidth<=node.clientWidth+2),true);
  await waitFor(()=>gallery.locator('.project-thumbnail img').evaluate(image=>image.complete&&image.naturalWidth>0),'加载实际发布缩略图');
  const ratio=await gallery.locator('.project-thumbnail').evaluate(node=>node.clientWidth/node.clientHeight);
  assert.ok(Math.abs(ratio-16/9)<0.05);
  await gallery.screenshot({path:join(h.evidence,'published-discovery-mobile.png')});
  assert.equal(await gallery.getByRole('link',{name:'打开线上应用',exact:true}).getAttribute('href'),address);
  const live=await h.browser.newPage({viewport:{width:390,height:850}});
  live.setDefaultTimeout(15000);
  await live.goto(address);
  await login(live,h.credential);
  await live.frameLocator('iframe[title="应用预览"]').getByText('已加载相对模块',{exact:true}).waitFor();
  await gallery.getByRole('button',{name:'Remix '+oldName,exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'创建 Remix 项目',exact:true});
  await dialog.getByText('从 '+oldName+' 的 线上 V1 开始。',{exact:true}).waitFor();
  const remix=await submit(page,'/remixes',()=>dialog.getByRole('button',{name:'创建 Remix',exact:true}).click());
  assert.notEqual(remix.projectId,older.projectId);
  await output(remix.taskId);
  await page.waitForURL(url=>url.searchParams.get('project')===remix.projectId);
  await page.getByRole('button',{name:'应用与源码',exact:true}).click();
  await page.frameLocator('iframe[title="应用预览"]').getByText('已加载相对模块',{exact:true}).waitFor();
  checked.push('mobile-published-search-is-literal-and-finds-an-older-app','discover-link-opens-original-https-release',
    'remix-from-discover-creates-a-separate-project-from-the-published-version');
  const report=await h.record({status:'passed',target:'published-discovery',checked,evidence:{totalPublished:26,oldProject:older.projectId,
    originalVersion:version,remixProject:remix.projectId},notCovered:['external-model','external-production-domain','production-runsc']});
  console.log('已发布应用发现验收通过 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,75}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'published-discovery',step,checked,reason}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/published-discovery\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  await h?.destroy();
  await database?.cleanup();
}
