import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import https from 'node:https';
import {join} from 'node:path';
import {zipSync} from 'fflate';
import sharp from 'sharp';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace} from './workspace-fixtures.mjs';

const owner='acme',repo='launch-app',fullName=`${owner}/${repo}`,branch='trunk';
const remotePath='/repos/'+fullName;
const first='a'.repeat(40),treeId='b'.repeat(40),peer='e'.repeat(40);
const proofData='只在开发数据库的验收采购行';
const updatedTitle='采购记录 · 仓库更新';
const withMedia=process.argv.includes('--visual');
const testTarget=withMedia?'github-visual-assets':'github-repository-creation';
const frame=page=>page.frameLocator('iframe[title="应用预览"]');
const mark=page=>frame(page).locator('img[alt="采购标记"]');
const clip=page=>frame(page).locator('video#repository-clip');
const sha=(...parts)=>{const hash=createHash('sha1');for(const part of parts)hash.update(part);return hash.digest('hex');};
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');

async function message(request){
  const chunks=[];
  for await(const chunk of request)chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks));
}

async function provisioner(directory){
  const rootCert=join(directory,'github.crt'),key=join(directory,'github.key');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',rootCert],{stdio:'ignore'});
  const [secret,writeKey,createKey]=[0,1,2].map(()=>randomBytes(20).toString('hex'));
  let origin,description,head=first,repositoryCreated=false;
  const files=new Map([['README.md',Buffer.from('# launch-app\n')]]);
  const counts={creates:0,pushes:0,archives:0,failures:0};
  const info=()=>({id:41414,owner:{id:201},private:true,full_name:fullName,default_branch:branch,description});
  const json=(response,status,body)=>response.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(body));
  const server=https.createServer({key:await readFile(key),cert:await readFile(rootCert)},async(req,res)=>{
    try{
      const target=new URL(req.url,origin),path=decodeURIComponent(target.pathname);
      const auth=req.headers.authorization;
      if(path==='/user'){
        assert.equal(auth,'Bearer '+createKey);
        return json(res,200,{id:201,login:owner,type:'User'});
      }
      if(path==='/repos/acme/occupied'){
        assert.equal(auth,'Bearer '+createKey);
        return json(res,200,{...info(),id:999,full_name:owner+'/occupied',description:'Other repository'});
      }
      if(path==='/user/repos'){
        assert.equal(auth,'Bearer '+createKey);
        assert.equal(req.method,'POST');
        const body=await message(req);
        assert.deepEqual(Object.keys(body).sort(),['auto_init','description','name','private']);
        assert.equal(body.private,true);assert.equal(body.auto_init,true);assert.equal(body.name,repo);
        assert.match(body.description,/^Atoms repository [0-9a-f-]{36}$/);
        counts.creates++;
        assert.equal(repositoryCreated,false);
        repositoryCreated=true;
        description=body.description;
        res.destroy();
        return;
      }
      if(path===remotePath){
        assert.ok(['Bearer '+secret,'Bearer '+createKey].includes(auth));
        return repositoryCreated?json(res,200,info()):res.writeHead(404).end();
      }
      if(path===remotePath+'/branches/'+branch){
        assert.equal(auth,'Bearer '+createKey);
        return json(res,200,{name:branch,commit:{sha:head}});
      }
      if(path==='/graphql'){
        assert.equal(auth,'Bearer '+writeKey);
        const {query,variables}=await message(req);
        if(query.includes('AtomsSyncBranch')){
          assert.equal(variables.ref,'refs/heads/'+branch);
          return json(res,200,{data:{repository:{databaseId:41414,isPrivate:true,isArchived:false,viewerPermission:'WRITE',
            ref:{id:'private-branch',target:{oid:head,tree:{oid:treeId}}}}}});
        }
        assert.match(query,/createCommitOnBranch/);
        assert.equal(repositoryCreated,true);
        const input=variables.input;
        assert.equal(input.expectedHeadOid,head);
        assert.equal(input.branch.id,'private-branch');
        assert.deepEqual(input.fileChanges.deletions,[]);
        for(const item of input.fileChanges.additions)files.set(item.path,Buffer.from(item.contents,'base64'));
        head=sha(input.clientMutationId);
        counts.pushes++;
        return json(res,200,{data:{createCommitOnBranch:{clientMutationId:input.clientMutationId,commit:{oid:head},ref:{id:'private-branch'}}}});
      }
      if(path===remotePath+'/git/trees/'+treeId){
        assert.equal(auth,'Bearer '+writeKey);
        return json(res,200,{sha:treeId,truncated:false,tree:[...files].map(([path,bytes])=>({path,type:'blob',mode:'100644',
          sha:sha('blob '+bytes.length+'\0',bytes)}))});
      }
      if(path===remotePath+'/commits/heads/'+branch){
        assert.equal(auth,'Bearer '+secret);
        return res.writeHead(200,{'Content-Type':'text/plain'}).end(head);
      }
      if(path===remotePath+'/zipball/'+head){
        assert.equal(auth,'Bearer '+secret);
        return res.writeHead(302,{location:origin+'/archives/'+fullName+'/legacy.zip/'+head}).end();
      }
      if(path==='/archives/'+fullName+'/legacy.zip/'+head){
        assert.equal(auth,undefined);
        counts.archives++;
        const zip=zipSync(Object.fromEntries([...files].map(([name,data])=>['acme-launch-'+head.slice(0,8)+'/'+name,data])));
        return res.writeHead(200,{'Content-Type':'application/zip'}).end(Buffer.from(zip));
      }
      throw Error('UNEXPECTED_FIXTURE_ENDPOINT');
    }catch{counts.failures++;if(!res.headersSent)res.writeHead(500);res.end();}
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  origin='https://127.0.0.1:'+server.address().port;
  return {server,origin,rootCert,secret,writeKey,createKey,owner,repository:fullName,writeRepositories:fullName+',acme/occupied',counts,files,
    corrupt(path,newRevision){
      const original=files.get(path);
      const bytes=Buffer.from(original);bytes[bytes.length-1]^=1;
      files.set(path,bytes);head=newRevision;
      return ()=>files.set(path,original);
    },
    peerEdit(){files.set('src/content.ts',Buffer.from('export const heading=()=>'+JSON.stringify(updatedTitle)+';'));head=peer;}};
}

async function post(page,path,action,expected){
  const [response]=await Promise.all([page.waitForResponse(reply=>reply.request().method()==='POST'&&
    new URL(reply.url()).pathname.endsWith(path)),action()]);
  const data=await response.json();
  if(response.status()!==expected)throw Error(data.code??'REPOSITORY_HTTP_'+response.status());
  return data;
}

async function completed(h,id){
  const row=await waitFor(async()=>(await h.pool.query(`SELECT phase,output_version,error_code FROM tasks
    WHERE id=$1 AND phase IN ('succeeded','failed','cancelled')`,[id])).rows[0],'仓库链路构建终态',60000);
  if(row.phase!=='succeeded')throw Error(row.error_code??'UNEXPECTED_BUILD_PHASE');
  return row.output_version;
}

function videoSample(color,dimensions){
  const image=process.env.ATOMS_SANDBOX_IMAGE??'atoms-sandbox:github-visual-local';
  return execFileSync('docker',['run','--rm','--network','none','--pull','never','--entrypoint','/bin/sh',image,'-ec',
    'ffmpeg -v error -f lavfi -i "$1" -t 1.3 -c:v libvpx -deadline realtime /tmp/sample.webm && cat /tmp/sample.webm',
    'sample',`color=${color}:size=${dimensions}:rate=24`],{timeout:18000,maxBuffer:512*1024});
}

async function mediaInfo(page){
  const [picture,movie]=await Promise.all([
    waitFor(()=>mark(page).evaluate(node=>node.complete&&node.naturalWidth===95&&node.currentSrc),'图片实际解码'),
    waitFor(()=>clip(page).evaluate(node=>node.readyState>=2&&node.videoWidth===216&&!node.error&&node.currentSrc),'视频实际解码'),
  ]);
  return {picture:Buffer.from(picture.split(',')[1],'base64'),movie:Buffer.from(movie.split(',')[1],'base64')};
}

async function replaceMedia(h,page){
  await page.getByRole('button',{name:'选择页面元素'}).click();
  const editor=page.getByRole('region',{name:'可视化编辑'});
  await mark(page).click();
  await editor.getByRole('button',{name:'替换图片',exact:true}).click();
  const red=await sharp({create:{width:95,height:60,channels:3,background:'#bd413e'}}).png().toBuffer();
  await page.getByRole('dialog',{name:'替换图片'}).getByLabel('上传替换图片')
    .setInputFiles({name:'同步验收图片.png',mimeType:'image/png',buffer:red});
  await waitFor(()=>mark(page).evaluate(node=>node.naturalWidth===95),'替换图片就绪');
  await editor.getByRole('button',{name:'暂存此项',exact:true}).click();
  await clip(page).click({position:{x:90,y:32}});
  await editor.getByRole('button',{name:'替换视频',exact:true}).click();
  await page.getByRole('dialog',{name:'替换视频'}).getByLabel('上传替换视频')
    .setInputFiles({name:'同步验收视频.webm',mimeType:'video/webm',buffer:videoSample('blue','216x120')});
  await mediaInfo(page);
  await editor.getByRole('button',{name:'暂存此项',exact:true}).click();
  const edit=await post(page,'/edits',()=>editor.getByRole('button',{name:'保存可视化改动',exact:true}).click(),202);
  return completed(h,edit.taskId);
}

let fixture,directory,database,h,worker,step='初始化仓库创建环境';
const checked=[],evidence={};
try{
  directory=await mkdtemp('/tmp/atoms-repo-create-');
  fixture=await provisioner(directory);
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl,githubFixture:fixture});
  const source=structuredClone(fullWorkspace);
  if(withMedia){
    source.workspace.files['src/assets/opening.webm']=videoSample('red','144x80').toString('base64');
    source.workspace.files['src/index.tsx']=source.workspace.files['src/index.tsx'].replace('function App(){',
      'import opening from "./assets/opening.webm"; function App(){').replace('<p>{info.label}</p>',
      '<p>{info.label}</p><video id="repository-clip" src={opening} controls muted playsInline preload="auto" width={240} height={135}/>');
  }
  const model=await h.modelServer(async(req,res)=>{
    await message(req);
    res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({choices:[{message:{content:JSON.stringify(source)}}]}));
  });
  worker=await h.worker({OPENAI_BASE_URL:model,OPENAI_MODEL:'github-repository-fixture'});
  const page=await h.browser.newPage({viewport:{width:1440,height:940}});
  page.setDefaultTimeout(24000);
  page.on('dialog',dialog=>{
    if(dialog.type()==='confirm'&&/^确认将 V\d+ 设为线上版本？$/.test(dialog.message()))void dialog.accept();
    else void dialog.dismiss();
  });
  await page.goto(h.origin);
  await login(page,h.credential);

  step='构建自己的项目，用界面创建私库并核对断线';
  await page.getByLabel('描述你的应用').fill('仓库关联验收，构建一个采购清单');
  const project=await post(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建',exact:true}).click(),202);
  let initial=await completed(h,project.taskId);
  evidence.project=project.projectId;
  await frame(page).getByRole('heading',{name:'采购记录 · 首版'}).waitFor();
  await frame(page).getByLabel('采购项').fill(proofData);
  await frame(page).getByRole('button',{name:'保存采购项'}).click();
  await frame(page).getByText('后端已核验 '+proofData,{exact:true}).waitFor();
  let savedMedia,live;
  if(withMedia){
    step='真实浏览器替换图片和视频后封存版本';
    initial=await replaceMedia(h,page);
    savedMedia=await mediaInfo(page);
    step='发布已封存的图片和视频版本';
    const publish=await post(page,'/releases',()=>page.getByRole('button',{name:'发布此版本',exact:true}).click(),202);
    await completed(h,publish.taskId);
    live=await h.browser.newPage({viewport:{width:390,height:850}});
    await live.goto(await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href'));
    await login(live,h.credential);
    assert.deepEqual(await mediaInfo(live),savedMedia);
    checked.push('replacement-webp-and-webm-are-sealed-and-decode-in-the-published-application');
  }
  step='构建自己的项目，用界面创建私库并核对断线';
  await page.getByRole('button',{name:'连接 GitHub',exact:true}).click();
  const github=page.getByRole('dialog',{name:'连接 GitHub',exact:true});
  const connect=()=>github.getByRole('button',{name:'确认创建私有仓库',exact:true}).click();
  await github.getByLabel('仓库名称').selectOption('occupied');
  const collided=await post(page,'/github/repository',connect,201);
  assert.equal(collided.phase,'failed');
  assert.equal(fixture.counts.creates,0);
  await github.getByLabel('仓库名称').selectOption(repo);
  const creating=await post(page,'/github/repository',connect,201);
  assert.equal(creating.phase,'unknown');
  assert.equal(fixture.counts.creates,1);
  const recovered=await post(page,'/reconcile',()=>github.getByRole('button',{name:'检查仓库',exact:true}).click(),200);
  assert.equal(recovered.phase,'succeeded');
  assert.equal(fixture.counts.creates,1);
  assert.equal(fixture.counts.pushes,0);
  const {rows:[link]}=await h.pool.query('SELECT github,github_origin_only FROM project_imports WHERE project_id=$1',[project.projectId]);
  assert.equal(link.github.ref,branch);
  assert.equal(link.github.unseeded,true);
  assert.equal(link.github_origin_only,true);
  checked.push('an-existing-name-never-gets-linked-by-accident','private-repository-created-from-a-generated-project',
    'lost-create-response-reconciles-without-creating-twice','creating-and-linking-have-no-source-write');

  step='审阅和推送初版源码，保留仓库脚手架且隔离业务数据';
  await github.getByRole('button',{name:'审阅首次推送',exact:true}).click();
  const push=page.getByRole('dialog',{name:'推送到 GitHub',exact:true});
  const plan=await post(page,'/github/pushes',()=>push.getByRole('button',{name:'检查待推送改动',exact:true}).click(),201);
  assert.ok(plan.paths.some(item=>item.path==='atoms.workspace.json'&&item.change==='added'));
  assert.ok(plan.paths.some(item=>item.path==='server/index.ts'&&item.change==='added'));
  assert.ok(!plan.paths.some(item=>item.path==='README.md'));
  await page.setViewportSize({width:390,height:850});
  assert.equal(await push.evaluate(node=>node.scrollWidth<=node.clientWidth+2),true);
  await page.screenshot({path:join(h.evidence,'first-github-push-mobile.png')});
  await page.setViewportSize({width:1440,height:940});
  const firstPush=await post(page,'/confirm',()=>push.getByRole('button',{name:'确认推送',exact:true}).click(),200);
  assert.equal(firstPush.phase,'succeeded');
  assert.equal(fixture.counts.pushes,1);
  assert.equal(fixture.files.get('README.md').toString(),'# launch-app\n');
  assert.ok([...fixture.files.values()].every(bytes=>!bytes.toString().includes(proofData)));
  const manifest=JSON.parse(fixture.files.get('atoms.workspace.json'));
  assert.deepEqual(manifest.entries,{backend:'server/index.ts',frontend:'src/index.tsx',html:'index.html',styles:'src/style.css'});
  const {rows:[seeded]}=await h.pool.query('SELECT github,github_sync_version FROM project_imports WHERE project_id=$1',[project.projectId]);
  assert.equal(seeded.github.unseeded,undefined);
  assert.equal(seeded.github_sync_version,initial);
  checked.push('new-private-repository-seeds-source-and-entrypoint-manifest-from-the-current-version',
    'first-push-preserves-the-scaffold-and-excludes-application-records','first-push-review-remains-usable-on-mobile');

  step='从新仓库拉回外部改版并检查已有记录';
  await push.getByRole('button',{name:'关闭',exact:true}).click();
  if(withMedia){
    step='推送后的两种素材逐字节一致并拒绝受损归档';
    const picture=sha256(savedMedia.picture),movie=sha256(savedMedia.movie);
    const picturePath='visual/assets/'+picture+'.webp',moviePath='visual/assets/'+movie+'.webm';
    assert.deepEqual(manifest.visualAssets,[picture,movie].sort());
    assert.deepEqual(fixture.files.get(picturePath),savedMedia.picture);
    assert.deepEqual(fixture.files.get(moviePath),savedMedia.movie);
    assert.ok(plan.paths.some(entry=>entry.path===picturePath)&&plan.paths.some(entry=>entry.path===moviePath));
    for(const [path,invalidRevision] of [[picturePath,'f'.repeat(40)],[moviePath,'d'.repeat(40)]]){
      const repair=fixture.corrupt(path,invalidRevision);
      await page.getByRole('button',{name:'获取 GitHub 更新',exact:true}).click();
      const invalid=page.getByRole('dialog',{name:'获取 GitHub 更新',exact:true});
      const rejection=await post(page,'/github/pull',()=>invalid.getByRole('button',{name:'检查分支更新',exact:true}).click(),422);
      assert.equal(rejection.code,'IMPORT_INTEGRITY');
      await invalid.getByRole('button',{name:'取消',exact:true}).click();
      repair();
    }
    const {rows:[unaffected]}=await h.pool.query(`SELECT p.current_version,p.published_version,i.github->>'revision' AS revision
      FROM projects p JOIN project_imports i ON i.project_id=p.id WHERE p.id=$1`,[project.projectId]);
    assert.deepEqual(unaffected,{current_version:initial,published_version:initial,revision:firstPush.commit});
    assert.deepEqual(await mediaInfo(live),savedMedia);
    evidence.assets={picture,movie};
    checked.push('both-managed-media-files-are-listed-in-source-review-and-committed-byte-for-byte',
      'corrupt-image-and-video-archives-are-rejected-without-advancing-local-or-published-versions');
  }
  step='从新仓库拉回外部改版并检查已有记录';
  fixture.peerEdit();
  await page.getByRole('button',{name:'获取 GitHub 更新',exact:true}).click();
  const pull=page.getByRole('dialog',{name:'获取 GitHub 更新',exact:true});
  const inspected=await post(page,'/github/pull',()=>pull.getByRole('button',{name:'检查分支更新',exact:true}).click(),201);
  assert.equal(inspected.github.revision,peer);
  if(withMedia)assert.ok(inspected.files.every(file=>!file.startsWith('visual/assets/')));
  const updated=await post(page,'/confirm',()=>pull.getByRole('button',{name:'构建仓库更新',exact:true}).click(),202);
  assert.equal(updated.projectId,project.projectId);
  await completed(h,updated.taskId);
  await frame(page).getByRole('heading',{name:updatedTitle}).waitFor();
  await frame(page).getByText('后端已核验 '+proofData,{exact:true}).waitFor();
  if(withMedia){
    assert.deepEqual(await mediaInfo(page),savedMedia);
    await page.screenshot({path:join(h.evidence,'github-media-restored.png')});
    checked.push('valid-pull-builds-and-decodes-both-media-assets-without-treating-them-as-source-files');
  }
  assert.equal(fixture.counts.failures,0);
  checked.push('outside-edits-round-trip-through-pull-and-isolated-build','application-data-is-preserved-across-the-round-trip');
  evidence.counts=fixture.counts;
  evidence.firstPush=firstPush.commit;
  const path=await h.record({status:'passed',target:testTarget,checked,evidence,
    notCovered:['live-github-credentials','external-github-create-or-push','production-runsc']});
  console.log('GitHub 私库创建与初始化验收通过 '+path);
}catch(error){
  const reason=/^[A-Z0-9_]{3,90}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:testTarget,step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/github-repository\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
  if(fixture)await new Promise((resolve,reject)=>fixture.server.close(error=>error?reject(error):resolve()));
  if(directory)await rm(directory,{recursive:true,force:true});
}
