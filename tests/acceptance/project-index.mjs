import assert from 'node:assert/strict';
import {join} from 'node:path';
import {createHarness} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login} from './flow.mjs';

const oldest='年度 %_ 采购旧档';
const oldArchive='较早归档的采购工具';
const folderName='旧项目保留目录';
const taskName='旧项目定时验收';
const card=(page,name)=>page.getByRole('button',{name:'项目操作 '+name,exact:true});
const gallery=page=>page.getByRole('region',{name:'项目列表',exact:true});
const search=page=>page.getByRole('searchbox',{name:'搜索项目',exact:true});

async function seed(h){
  const {rows:[folder]}=await h.pool.query(`INSERT INTO project_folders (id,account_id,name) VALUES(gen_random_uuid(),1,$1)
    RETURNING id`,[folderName]);
  const active=await h.pool.query(`INSERT INTO projects (id,account_id,name,updated_at,favorite,folder_id)
    SELECT gen_random_uuid(),1,CASE WHEN n=1 THEN $1 WHEN n=2 THEN '年度 XY 采购旧档' ELSE '项目 '||lpad(n::text,2,'0') END,
      timestamptz '2026-11-01 12:00:00+00'+((n-1)/10)*interval '1 second'+(((n-1)/5)%2)*interval '1 microsecond',
      (n=1 OR n%3=0),CASE WHEN n=1 OR n=42 THEN $2::uuid ELSE NULL END FROM generate_series(1,66) n RETURNING id,name`,
  [oldest,folder.id]);
  const archived=await h.pool.query(`INSERT INTO projects (id,account_id,name,updated_at,archived_at)
    SELECT gen_random_uuid(),1,CASE WHEN n=1 THEN $1 ELSE '归档 '||n END,
      timestamptz '2026-11-02 11:00:00+00',timestamptz '2026-11-01 11:00:00+00'+n*interval '1 second'
      FROM generate_series(1,30) n RETURNING id,name`,[oldArchive]);
  await h.pool.query(`INSERT INTO projects(id,account_id,name,deleted_at) VALUES(gen_random_uuid(),1,'年度 %_ 已删除',now())`);
  return {active:active.rows,archived:archived.rows,folder:folder.id};
}

function inputTime(date){
  return new Date(+date-date.getTimezoneOffset()*60000).toISOString().slice(0,19);
}

let h,database,step='初始化独立项目验收数据';
const checked=[],evidence={};
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const fixture=await seed(h);
  const expected=fixture.active.find(project=>project.name===oldest);
  evidence.projects={active:fixture.active.length,archived:fixture.archived.length};
  const page=await h.browser.newPage({viewport:{width:1440,height:930}});
  page.setDefaultTimeout(22000);
  await page.goto(h.origin);await login(page,h.credential);

  step='验证首次分页、真实加载下一页和同时间戳顺序';
  const raw=await page.evaluate(async()=>{
    const fetchPage=async(cursor)=>{
      const response=await fetch('/api/project-index?'+new URLSearchParams(cursor?{cursor}:{}));
      return response.json();
    };
    const start=await fetchPage();
    const next=await fetchPage(start.nextCursor);
    const last=await fetchPage(next.nextCursor);
    const bootstrap=await (await fetch('/api/bootstrap')).json();
    const invalid=await fetch('/api/project-index?'+new URLSearchParams({view:'favorites',cursor:start.nextCursor}));
    return {pages:[start,next,last].map(item=>item.projects.map(project=>project.id)),lastCursor:last.nextCursor,
      recent:bootstrap.projects.map(item=>item.id),invalid:invalid.status};
  });
  assert.deepEqual(raw.pages.map(items=>items.length),[24,24,18]);
  assert.equal(raw.lastCursor,null);
  assert.equal(raw.invalid,422);
  assert.equal(raw.recent.length,50);
  assert.ok(!raw.recent.includes(expected.id));
  assert.deepEqual(raw.pages.flat().sort(),fixture.active.map(project=>project.id).sort());
  await page.getByRole('button',{name:'项目',exact:true}).click();
  const tiles=gallery(page).locator('.project-list > li');
  await tiles.nth(23).waitFor();
  await page.getByRole('button',{name:'加载更多项目',exact:true}).click();
  await tiles.nth(47).waitFor();
  assert.equal(await tiles.count(),48);
  checked.push('all-sixty-six-projects-page-in-a-stable-order-with-no-gaps-or-duplicates',
    'loading-the-next-page-expands-the-real-project-gallery','a-cursor-cannot-be-reused-after-changing-filters');

  step='查询最近 50 个之外的记录，并按收藏、归档和文件夹筛选';
  await search(page).fill('%_');
  await card(page,oldest).waitFor();
  assert.equal(await tiles.count(),1);
  await page.getByRole('button',{name:'已收藏',exact:true}).click();
  await card(page,oldest).waitFor();
  assert.equal(await tiles.count(),1);
  await page.getByRole('button',{name:folderName,exact:true}).click();
  await card(page,oldest).waitFor();
  assert.equal(await tiles.count(),2);
  await page.getByRole('button',{name:'项目',exact:true}).click();
  await page.getByRole('button',{name:'已归档',exact:true}).click();
  await tiles.nth(23).waitFor();
  await page.getByRole('button',{name:'加载更多项目',exact:true}).click();
  await card(page,oldArchive).waitFor();
  assert.equal(await tiles.count(),30);
  await search(page).fill('较早归档');
  await card(page,oldArchive).waitFor();
  assert.equal(await tiles.count(),1);
  await page.setViewportSize({width:390,height:850});
  assert.equal(await gallery(page).evaluate(node=>node.scrollWidth<=node.clientWidth+2),true);
  await page.screenshot({path:join(h.evidence,'project-index-mobile.png')});
  await page.setViewportSize({width:1440,height:930});
  checked.push('literal-search-finds-old-projects-and-excludes-deleted-ones','favorite-and-folder-filters-cover-results-outside-recent-projects',
    'archived-projects-page-and-search-independently');

  step='为不在最近列表中的项目保存定时任务';
  await page.getByRole('button',{name:'定时任务',exact:true}).click();
  await page.getByRole('button',{name:'创建',exact:true}).click();
  await page.getByLabel('搜索项目名称',{exact:true}).fill('%_');
  const select=page.getByRole('combobox',{name:'目标项目',exact:true});
  await select.locator('option[value="'+expected.id+'"]').waitFor({state:'attached'});
  await select.selectOption(expected.id);
  await page.getByLabel('搜索项目名称',{exact:true}).fill('项目 65');
  await select.locator('option').filter({hasText:'项目 65'}).waitFor({state:'attached'});
  assert.equal(await select.inputValue(),expected.id);
  await page.getByLabel('任务名称',{exact:true}).fill(taskName);
  await page.getByLabel('执行要求',{exact:true}).fill('检查旧项目是否仍可进入定时任务');
  await page.getByLabel('执行时间',{exact:true}).fill(inputTime(new Date(Date.now()+3600000)));
  const [saved]=await Promise.all([page.waitForResponse(reply=>reply.request().method()==='POST'&&
    new URL(reply.url()).pathname==='/api/agent/schedules'),page.getByRole('button',{name:'保存定时任务',exact:true}).click()]);
  assert.equal(saved.status(),201);
  await page.getByText(taskName,{exact:true}).waitFor();
  const receipt=await saved.json();
  const {rows:[target]}=await h.pool.query('SELECT project_id,name FROM agent_schedules WHERE id=$1',[receipt.id]);
  assert.deepEqual(target,{project_id:expected.id,name:taskName});
  checked.push('scheduled-task-target-can-be-found-outside-the-recent-list-and-stays-selected-during-search');
  evidence.oldProject=expected.id;
  evidence.schedule=receipt.id;
  const report=await h.record({status:'passed',target:'workspace-project-index',checked,evidence,
    notCovered:['production-database-traffic','production-runsc']});
  console.log('全量项目索引验收通过 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,90}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'workspace-project-index',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/project-index\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  await h?.destroy();
  await database?.cleanup();
}
