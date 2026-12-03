import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login} from './flow.mjs';
import {staticWorkspace} from './workspace-fixtures.mjs';

const docker=promisify(execFile);
const fixtureName='atoms-release-fixture-'+randomBytes(8).toString('hex');
const runtimeTag='atoms-sandbox:'+fixtureName;
const incompatibleTag=runtimeTag+'-alternate';
const alternateError='alternate runner toolchain fixture';
const configured=process.env.ATOMS_SANDBOX_IMAGE||'atoms-sandbox:local';
const execute=(...args)=>docker('docker',args,{timeout:20000}).then(result=>result.stdout.trim());
let database,h,control,temporary,container,aliasCreated=false,alternateCreated=false,step='准备两份本机镜像';
const checked=[];

async function build(h,requirement){
  const baseUrl=await h.modelServer(async(req,res)=>{
    for await(const _chunk of req){ /* Consume the fixture request. */ }
    res.writeHead(200,{'Content-Type':'application/json'})
      .end(JSON.stringify({choices:[{message:{content:JSON.stringify(staticWorkspace)}}]}));
  });
  await h.worker({OPENAI_MODEL:'fixture-runner-image',OPENAI_BASE_URL:baseUrl});
  const page=await h.browser.newPage();
  page.setDefaultTimeout(16000);
  page.on('dialog',dialog=>void dialog.accept());
  await page.goto(h.origin);
  await login(page,h.credential);
  await page.getByLabel('描述你的应用').fill(requirement);
  const [reply]=await Promise.all([
    page.waitForResponse(response=>new URL(response.url()).pathname==='/api/projects'&&response.request().method()==='POST'),
    page.getByRole('button',{name:'开始构建',exact:true}).click(),
  ]);
  assert.equal(reply.status(),202);
  const request=await reply.json();
  const result=await waitFor(async()=>{
    const {rows:[row]}=await h.pool.query("SELECT phase,output_version,error_code,diagnostic FROM tasks WHERE id=$1 "+
      "AND phase IN ('succeeded','failed','cancelled')",[request.taskId]);
    return row||false;
  },'新的构建任务终态',30000);
  return {page,request,result};
}

try{
  const base=await execute('image','inspect','--format','{{.Id}}',configured);
  assert.match(base,/^sha256:[a-f0-9]{64}$/);
  const baseTags=JSON.parse(await execute('image','inspect','--format','{{json .RepoTags}}',base));
  assert.ok(baseTags?.length,'Fixture base image needs an existing local tag');
  temporary=await mkdtemp('/tmp/atoms-runner-image-');
  const replacement=join(temporary,'build-workspace.mjs');
  await writeFile(replacement,'export async function compileWorkspace(){throw Error('+JSON.stringify(alternateError)+');}\n');
  container=await execute('create','--pull=never','--name',fixtureName,'--label','atoms.acceptance=runner-image',base,'node','--version');
  await execute('cp',replacement,container+':/opt/atoms/build-workspace.mjs');
  const alternate=await execute('commit','--change','LABEL atoms.acceptance=runner-image',container,incompatibleTag);
  alternateCreated=true;
  assert.match(alternate,/^sha256:[a-f0-9]{64}$/);
  assert.notEqual(alternate,base);
  await execute('tag',base,runtimeTag);
  aliasCreated=true;
  database=await startDedicatedPostgres();
  process.env.ATOMS_SANDBOX_IMAGE=runtimeTag;
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});

  step='将专用测试标签改指到另一份镜像，原 Runner 继续用已核对的镜像';
  await execute('tag',alternate,runtimeTag);
  assert.equal(await execute('image','inspect','--format','{{.Id}}',runtimeTag),alternate);
  const {page,result,request}=await build(h,'验收标签切换后构建多文件页面');
  assert.equal(result.phase,'succeeded');
  const {rows:[seal]}=await h.pool.query("SELECT artifact->'toolchain'->>'image' AS compiler_image FROM versions WHERE id=$1",[result.output_version]);
  assert.equal(seal.compiler_image,base);
  const preview=page.frameLocator('iframe[title="应用预览"]');
  await preview.getByRole('heading',{name:'静态工作区'}).waitFor();
  await preview.getByText('已加载相对模块',{exact:true}).waitFor();
  const [publish]=await Promise.all([
    page.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/releases')&&response.request().method()==='POST'),
    page.getByRole('button',{name:'发布此版本',exact:true}).click(),
  ]);
  assert.equal(publish.status(),202);
  const link=page.getByRole('link',{name:'打开线上应用'});
  await link.waitFor();
  const live=await h.browser.newPage();
  await live.goto(await link.getAttribute('href'));
  await login(live,h.credential);
  await live.frameLocator('iframe[title="应用预览"]').getByRole('heading',{name:'静态工作区'}).waitFor();
  checked.push('mutable-local-image-tag-changes-after-runner-is-ready','running-runner-still-uses-its-original-compiler-image',
    'recorded-compiler-id-matches-version-and-browser-renders-preview-and-published-app');

  step='新 Runner 读取同一个标签时使用新镜像';
  await h.destroy();
  h=null;
  control=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const changed=await build(control,'核对新 Runner 使用测试标签指向的编译器');
  assert.equal(changed.result.phase,'failed');
  assert.equal(changed.result.error_code,'WORKSPACE_BUILD_FAILED');
  assert.match(JSON.stringify(changed.result.diagnostic),new RegExp(alternateError));
  checked.push('new-runner-resolves-new-tag-and-observably-uses-alternate-toolchain');
  const report=await control.record({status:'passed',target:'runner-image-pinning',checked,
    evidence:{originalImage:base,alternateImage:alternate,storedCompilerImage:seal.compiler_image,
      compiledVersion:result.output_version,successfulBuild:request.taskId,alternateBuild:changed.request.taskId},notCovered:['production-runsc','production-release']});
  console.log('Runner 镜像固定验收通过 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,75}$/.test(error.message)?error.message:error.name;
  await (control??h)?.record({status:'failed',target:'runner-image-pinning',checked,step,reason}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/runner-image\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  await control?.destroy();
  await h?.destroy();
  await database?.cleanup();
  if(container)await execute('rm',container);
  if(aliasCreated)await execute('image','rm',runtimeTag);
  if(alternateCreated)await execute('image','rm',incompatibleTag);
  if(temporary)await rm(temporary,{recursive:true,force:true});
}
