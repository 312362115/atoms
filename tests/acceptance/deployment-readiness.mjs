import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {once} from 'node:events';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {readSchema,webBuildReady} from '../../server/deployment-readiness.mjs';
import {createHarness} from './harness.mjs';
import {login} from './flow.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';

const run=promisify(execFile);
const earlierRevision='0'.repeat(64);
const checked=[];
let database,h,temporary,step='验证打包后的工作台入口';

try{
  temporary=await mkdtemp('/tmp/atoms-web-readiness-');
  await mkdir(join(temporary,'assets'));
  assert.equal(await webBuildReady(temporary),false);
  await writeFile(join(temporary,'index.html'),'<script type="module" src="/assets/workbench.js"></script><link rel="stylesheet" href="/assets/workbench.css">');
  assert.equal(await webBuildReady(temporary),false);
  await writeFile(join(temporary,'assets','workbench.js'),'');
  await writeFile(join(temporary,'assets','workbench.css'),'body{margin:0}');
  assert.equal(await webBuildReady(temporary),false);
  await writeFile(join(temporary,'assets','workbench.js'),'document.title="Atoms";');
  assert.equal(await webBuildReady(temporary),true);
  checked.push('web-index-and-its-entry-assets-must-exist-and-be-nonempty');

  step='使用私有 HTTPS 验证旧数据库结构导致未就绪';
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const setupDatabase=new URL(database.databaseUrl);
  setupDatabase.pathname='/'+h.databaseName;
  const migrate=()=>run(process.execPath,['scripts/setup.mjs','migrate'],{timeout:20000,
    env:{...process.env,DATABASE_URL:setupDatabase.href,ATOMS_DATA_DIR:h.temporaryDirectory}});
  const {revision}=await readSchema();
  async function health(status){
    const reply=await h.requestLocalHttps(h.origin,'/health/ready');
    assert.equal(reply.status,status);
    assert.equal(reply.headers['cache-control'],'no-store');
    assert.deepEqual(JSON.parse(reply.body),{ok:status===200});
  }
  await health(200);
  await h.pool.query('INSERT INTO atoms_schema_revisions(revision) VALUES($1)',[earlierRevision]);
  await h.pool.query('DELETE FROM atoms_schema_revisions WHERE revision=$1',[revision]);
  await h.pool.query('DROP TABLE task_model_requests');
  assert.equal((await h.pool.query('SELECT 1 FROM accounts WHERE id=1')).rowCount,1);
  assert.equal((await h.requestLocalHttps(h.origin,'/health/live')).status,200);
  await health(503);
  checked.push('active-api-and-existing-account-remain-live-but-old-schema-is-not-ready');

  step='验证未迁移的 Worker 不领取任务，失败迁移不发布就绪状态';
  const rejectedWorker=await h.worker();
  const workerExit=rejectedWorker.exitCode??(await once(rejectedWorker,'exit'))[0];
  assert.equal(workerExit,1);
  await h.pool.query("CREATE FUNCTION fixture_reject_schema_commit() RETURNS trigger LANGUAGE plpgsql AS $$ "+
    "BEGIN RAISE EXCEPTION 'fixture rejects migration commit'; END $$; "+
    "CREATE CONSTRAINT TRIGGER fixture_schema_commit AFTER INSERT ON atoms_schema_revisions "+
    "DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fixture_reject_schema_commit()");
  await assert.rejects(migrate(),{code:1});
  const {rows:[unchanged]}=await h.pool.query("SELECT to_regclass('task_model_requests') AS requests");
  assert.equal(unchanged.requests,null);
  await health(503);
  checked.push('worker-refuses-old-schema-and-failed-migration-rolls-back-ddl-and-revision');

  step='数据库迁移成功后恢复就绪并验证浏览器登录';
  await h.pool.query('DROP TRIGGER fixture_schema_commit ON atoms_schema_revisions');
  await migrate();
  await migrate();
  const {rows:revisions}=await h.pool.query('SELECT revision FROM atoms_schema_revisions ORDER BY revision');
  assert.deepEqual(revisions.map(row=>row.revision),[earlierRevision,revision].sort());
  const {rows:[migrated]}=await h.pool.query("SELECT to_regclass('task_model_requests') AS requests");
  assert.equal(migrated.requests,'task_model_requests');
  await health(200);
  const page=await h.browser.newPage();
  page.setDefaultTimeout(10000);
  await page.goto(h.origin);
  await login(page,h.credential);
  await page.getByRole('button',{name:'项目',exact:true}).click();
  await page.getByRole('heading',{name:'项目',exact:true}).waitFor();
  checked.push('committed-migration-restores-readiness-without-worker-and-preserves-earlier-revision',
    'original-account-can-open-projects-in-real-chromium');
  await h.worker({OPENAI_MODEL:''});
  await page.getByRole('button',{name:'新建项目',exact:true}).click();
  await page.getByLabel('描述你的应用').fill('验收检查迁移后的任务派发');
  await page.getByRole('button',{name:'开始构建',exact:true}).click();
  await page.getByRole('alert').filter({hasText:'模型尚未配置'}).waitFor();
  checked.push('worker-processes-new-tasks-after-migration');
  const path=await h.record({status:'passed',target:'deployment-readiness',checked,notCovered:['production-systemd','production-runsc','external-model']});
  console.log('部署就绪验收通过 '+path);
}catch(error){
  const reason=/^[A-Z0-9_]{3,75}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'deployment-readiness',checked,step,reason}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/deployment-readiness\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  await h?.destroy();
  await database?.cleanup();
  if(temporary)await rm(temporary,{recursive:true,force:true});
}
