import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import https from 'node:https';
import {join} from 'node:path';
import {unzipSync,zipSync} from 'fflate';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace} from './workspace-fixtures.mjs';

const repo='acme/checkout';
const publicRepo='mdn/beginner-html-site-styled';
const branch='release/acceptance';
const first='a'.repeat(40),second='b'.repeat(40),third='c'.repeat(40);
const originalHeading='采购记录 · GitHub 初版';
const updatedHeading='采购记录 · GitHub 更新';
const thirdHeading='采购记录 · GitHub 后续提交';
const liveRecord='发布前已保存的验收记录';
const previewRecord='开发版本已保存的验收记录';
const usePublic=process.argv.includes('--public');
const usePush=process.argv.includes('--push');
const treeSha='d'.repeat(40);
const nodeId='fixture-branch-id';

function archive(title){
  const files={...fullWorkspace.workspace.files,
    'index.html':'<!doctype html><html><body><main id="root"></main><script type="module" src="./src/index.tsx"></script></body></html>',
    'src/content.ts':`export function heading(){return ${JSON.stringify(title)};}`,
    '.env':'SYNTHETIC_EXCLUDED=does-not-enter-the-import',
  };
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([name,data])=>['acme-checkout/'+name,Buffer.from(data)]))));
}

async function repositoryFixture(directory){
  const rootCert=join(directory,'github.crt'),key=join(directory,'github.key');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',rootCert],{stdio:'ignore'});
  const secret=randomBytes(20).toString('hex');
  const writeKey=usePush?randomBytes(20).toString('hex'):null;
  const archives=new Map([[first,archive(originalHeading)],[second,archive(updatedHeading)],[third,archive(thirdHeading)]]);
  let revision=first,origin,race=false,lost=false,privateRepo=true;
  const counts={metadata:0,refs:0,archives:0,unauthorized:0,unexpected:0};
  const pushes={attempts:0,applied:0};
  const commits=[];
  const files=new Map(Object.entries(unzipSync(archives.get(first))).map(([name,bytes])=>[name.slice('acme-checkout/'.length),Buffer.from(bytes)]));
  const linkedBranch={oid:first,tree:{oid:treeSha}};
  function json(res,body){return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));}
  const server=https.createServer({key:await readFile(key),cert:await readFile(rootCert)},async(req,res)=>{
    const url=new URL(req.url,origin);
    if(usePush&&url.pathname==='/graphql'&&req.method==='POST'){
      if(req.headers.authorization!=='Bearer '+writeKey){counts.unauthorized++;return res.writeHead(403).end();}
      try{
        const chunks=[];
        for await(const chunk of req)chunks.push(chunk);
        const {query,variables}=JSON.parse(Buffer.concat(chunks));
        if(query.includes('AtomsSyncBranch')){
          assert.deepEqual([variables.owner,variables.name,variables.ref],['acme','checkout','refs/heads/'+branch]);
          return json(res,{data:{repository:{databaseId:45231,isPrivate:privateRepo,isArchived:false,viewerPermission:'WRITE',
            ref:{id:nodeId,target:{...linkedBranch,oid:revision,history:{nodes:commits}}}}}});
        }
        assert.match(query,/createCommitOnBranch/);
        pushes.attempts++;
        if(race){race=false;revision=second;}
        const input=variables.input;
        assert.equal(input.branch.id,nodeId);
        if(revision!==input.expectedHeadOid)return json(res,{errors:[{type:'UNPROCESSABLE',message:'Expected head oid does not match branch head'}]});
        for(const file of input.fileChanges.additions)files.set(file.path,Buffer.from(file.contents,'base64'));
        for(const file of input.fileChanges.deletions)files.delete(file.path);
        const oid=createHash('sha1').update(input.clientMutationId).digest('hex');
        commits.unshift({oid,message:input.message.headline+'\n\n'+input.message.body,parents:{nodes:[{oid:revision}]}});
        revision=oid;
        pushes.applied++;
        if(lost){lost=false;res.destroy();return;}
        return json(res,{data:{createCommitOnBranch:{clientMutationId:input.clientMutationId,commit:{oid},ref:{id:nodeId}}}});
      }catch{counts.unexpected++;if(!res.headersSent)res.writeHead(500);return res.end();}
    }
    if(usePush&&url.pathname==='/repos/'+repo+'/git/trees/'+treeSha){
      if(req.headers.authorization!=='Bearer '+writeKey){counts.unauthorized++;return res.writeHead(403).end();}
      return json(res,{sha:treeSha,truncated:false,tree:[...files].map(([path,bytes])=>({path,mode:'100644',type:'blob',
        sha:createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex')}))});
    }
    if(req.method!=='GET'){counts.unexpected++;return res.writeHead(405).end();}
    if(url.pathname.startsWith('/archives/')){
      const sha=url.pathname.split('/').at(-1);
      if(req.headers.authorization||url.searchParams.get('ticket')!=='temporary-test-ticket'||!archives.has(sha)){
        counts.unexpected++;return res.writeHead(403).end();
      }
      counts.archives++;
      return res.writeHead(200,{'content-type':'application/zip'}).end(archives.get(sha));
    }
    if(!url.pathname.startsWith('/repos/'+repo)||req.headers.authorization!=='Bearer '+secret){
      counts.unauthorized++;return res.writeHead(404).end();
    }
    if(url.pathname==='/repos/'+repo){
      counts.metadata++;
      return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({id:45231,full_name:repo,private:true,default_branch:branch}));
    }
    const path=decodeURIComponent(url.pathname);
    if(path==='/repos/'+repo+'/commits/heads/'+branch){
      counts.refs++;
      return res.writeHead(200,{'content-type':'text/plain'}).end(revision);
    }
    const sha=url.pathname.split('/').at(-1);
    if(url.pathname.startsWith('/repos/'+repo+'/zipball/')&&archives.has(sha)){
      return res.writeHead(302,{location:origin+'/archives/'+repo+'/legacy.zip/'+sha+'?ticket=temporary-test-ticket'}).end();
    }
    counts.unexpected++;
    res.writeHead(404).end();
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  origin='https://127.0.0.1:'+server.address().port;
  return {server,origin,rootCert,repository:repo,secret,writeKey,counts,files,pushes,commits,move(sha){revision=sha;},
    raceOnce(){race=true;},loseReply(){lost=true;},setPrivate(value){privateRepo=value;}};
}

function frame(page){return page.frameLocator('iframe[title="应用预览"]');}

async function posted(page,path,action,status){
  const [response]=await Promise.all([page.waitForResponse(reply=>reply.request().method()==='POST'&&
    new URL(reply.url()).pathname.endsWith(path)),action()]);
  const body=await response.json();
  if(response.status()!==status)throw Error(body.code??'GITHUB_RESPONSE_'+response.status());
  return body;
}

async function finished(h,id,expected='succeeded'){
  const row=await waitFor(async()=>(await h.pool.query(`SELECT phase,output_version,error_code,github_revision,
    import_source IS NOT NULL AS has_source FROM tasks WHERE id=$1 AND phase IN ('succeeded','failed','cancelled')`,[id])).rows[0],
  '仓库导入任务终态',70000);
  if(row.phase!==expected)throw Error(row.error_code??'UNEXPECTED_IMPORT_STATE');
  return row;
}

async function inspectNew(page,repository,ref=''){
  await page.getByRole('button',{name:'导入项目',exact:true}).click();
  const modal=page.getByRole('dialog',{name:'导入项目',exact:true});
  await modal.getByRole('button',{name:'GitHub',exact:true}).click();
  await modal.getByLabel('GitHub 仓库').fill(repository);
  if(ref)await modal.getByLabel('分支或提交 SHA').fill(ref);
  const draft=await posted(page,'/api/project-imports/github',()=>modal.getByRole('button',{name:'检查仓库',exact:true}).click(),201);
  await modal.getByRole('link',{name:new RegExp(draft.github.revision.slice(0,8))}).waitFor();
  return {modal,draft};
}

async function checkUpdate(page,status=201){
  await page.getByRole('button',{name:'获取 GitHub 更新',exact:true}).click();
  const modal=page.getByRole('dialog',{name:'获取 GitHub 更新',exact:true});
  const draft=await posted(page,'/github/pull',()=>modal.getByRole('button',{name:'检查分支更新',exact:true}).click(),status);
  return {modal,draft};
}

async function save(page,title){
  const app=frame(page);
  await app.getByLabel('采购项').fill(title);
  await app.getByRole('button',{name:'保存采购项'}).click();
  await app.getByText('后端已核验 '+title,{exact:true}).waitFor();
}

async function editHeading(h,page,title){
  await page.getByRole('button',{name:'源码',exact:true}).click();
  const source=page.getByRole('region',{name:'项目源码'});
  await source.getByRole('button',{name:'content.ts',exact:true}).click();
  await source.getByRole('button',{name:'编辑源码',exact:true}).click();
  await source.getByLabel('编辑 src/content.ts').fill('export function heading(){return '+JSON.stringify(title)+';}');
  const edit=await posted(page,'/edits',()=>source.getByRole('button',{name:'保存为新版本',exact:true}).click(),202);
  await finished(h,edit.taskId);
  await page.getByRole('button',{name:'预览',exact:true}).click();
  await frame(page).getByRole('heading',{name:title,exact:true}).waitFor();
}

let database,h,worker,fixture,temporary,step='初始化独立验收环境';
const checked=[],evidence={};
try{
  if(!usePublic){
    temporary=await mkdtemp('/tmp/atoms-github-');
    fixture=await repositoryFixture(temporary);
  }
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl,githubFixture:fixture});
  const page=await h.browser.newPage({viewport:{width:1440,height:950}});
  page.setDefaultTimeout(28000);
  page.on('dialog',dialog=>void dialog.accept());
  await page.goto(h.origin);
  await login(page,h.credential);
  const store=async project=>(await h.pool.query(`SELECT p.current_version,p.published_version,i.github FROM projects p
    JOIN project_imports i ON i.project_id=p.id WHERE p.id=$1`,[project])).rows[0];

  step='预检真实仓库格式并锁定来源提交';
  const {modal,draft}=await inspectNew(page,'https://github.com/'+(usePublic?publicRepo:repo),usePublic?'':branch);
  assert.equal(draft.github.tracking,true);
  assert.match(draft.github.revision,/^[a-f0-9]{40}$/);
  assert.ok(draft.files.length>1);
  assert.ok(!draft.files.includes('.env'));
  if(fixture){
    assert.equal(draft.github.revision,first);
    if(!usePush)fixture.move(second);
    await modal.getByLabel('应用类型').selectOption('data');
    await modal.getByLabel('后端入口').selectOption('server/index.ts');
  }
  await page.setViewportSize({width:390,height:850});
  assert.equal(await modal.evaluate(dialog=>dialog.scrollWidth<=dialog.clientWidth+2),true);
  await page.screenshot({path:join(h.evidence,'github-inspection.png')});
  await page.setViewportSize({width:1440,height:950});
  const initial=await posted(page,'/confirm',()=>modal.getByRole('button',{name:'导入并构建',exact:true}).click(),202);
  assert.equal((await store(initial.projectId)).github.revision,null);
  worker=await h.worker({});
  const original=await finished(h,initial.taskId);
  assert.equal(original.github_revision,draft.github.revision);
  assert.equal((await store(initial.projectId)).github.revision,draft.github.revision);
  evidence.project=initial.projectId;evidence.original=original.output_version;evidence.firstRevision=draft.github.revision;
  if(usePush){
    step='比较并显式提交工作台源码，拒绝变更的分支基线';
    await frame(page).getByRole('heading',{name:originalHeading}).waitFor();
    await editHeading(h,page,updatedHeading);
    await page.getByRole('button',{name:'推送到 GitHub',exact:true}).click();
    const push=page.getByRole('dialog',{name:'推送到 GitHub',exact:true});
    const inspect=()=>push.getByRole('button',{name:'检查待推送改动',exact:true}).click();
    const confirm=()=>push.getByRole('button',{name:'确认推送',exact:true}).click();
    fixture.setPrivate(false);
    const blocked=await posted(page,'/github/pushes',inspect,403);
    assert.equal(blocked.code,'GITHUB_PRIVATE_REQUIRED');
    assert.equal(fixture.pushes.attempts,0);
    fixture.setPrivate(true);
    const review=await posted(page,'/github/pushes',inspect,201);
    assert.deepEqual(review.paths,[{path:'src/content.ts',change:'modified'}]);
    await push.getByRole('region',{name:'待推送的文件'}).getByText('src/content.ts',{exact:true}).waitFor();
    assert.equal(fixture.pushes.attempts,0);
    fixture.raceOnce();
    const denied=await posted(page,'/confirm',confirm,200);
    assert.equal(denied.phase,'failed');
    assert.equal(denied.errorCode,'GITHUB_REMOTE_ADVANCED');
    assert.equal(fixture.pushes.applied,0);
    const outOfDate=await posted(page,'/github/pushes',inspect,409);
    assert.equal(outOfDate.code,'GITHUB_REMOTE_ADVANCED');
    checked.push('public-repositories-cannot-be-a-push-target','review-shows-only-changed-source-and-makes-no-commit',
      'branch-advance-between-review-and-mutation-rejects-the-commit');

    step='正常提交后，网络丢失响应的第二次提交通过读取远端确认';
    fixture.move(first);
    await posted(page,'/github/pushes',inspect,201);
    const successful=await posted(page,'/confirm',confirm,200);
    assert.equal(successful.phase,'succeeded');
    assert.match(fixture.files.get('src/content.ts').toString(),new RegExp(updatedHeading));
    assert.ok(fixture.files.has('.env'));
    assert.equal((await store(initial.projectId)).github.revision,successful.commit);
    await push.getByRole('button',{name:'关闭',exact:true}).click();
    await editHeading(h,page,thirdHeading);
    await page.getByRole('button',{name:'推送到 GitHub',exact:true}).click();
    const next=await posted(page,'/github/pushes',inspect,201);
    assert.equal(next.base,successful.commit);
    fixture.loseReply();
    const unconfirmed=await posted(page,'/confirm',confirm,200);
    assert.equal(unconfirmed.phase,'unknown');
    const recovered=await posted(page,'/reconcile',()=>push.getByRole('button',{name:'检查远端结果',exact:true}).click(),200);
    assert.equal(recovered.phase,'succeeded');
    assert.equal(fixture.pushes.applied,2);
    assert.equal(fixture.pushes.attempts,3);
    assert.equal((await store(initial.projectId)).github.revision,recovered.commit);
    assert.equal((await store(initial.projectId)).published_version,null);
    assert.equal(fixture.counts.unauthorized,0);
    assert.equal(fixture.counts.unexpected,0);
    await push.getByRole('link',{name:recovered.commit.slice(0,8),exact:true}).waitFor();
    await page.screenshot({path:join(h.evidence,'github-push-succeeded.png')});
    checked.push('changed-files-are-committed-with-unmanaged-repository-files-preserved',
      'sync-baseline-advances-without-publishing-the-application','lost-response-is-reconciled-without-repeating-the-mutation');
    evidence.pushCounts=fixture.pushes;
    evidence.commits=[successful.commit,recovered.commit];
  }else if(usePublic){
    await frame(page).getByRole('heading',{level:1}).first().waitFor();
    const image=frame(page).getByRole('img',{name:/Firefox logo/});
    await image.waitFor();
    await waitFor(async()=>image.evaluate(node=>node.complete&&node.naturalWidth>0),'仓库本地图片实际解码');
    await page.getByRole('complementary',{name:'GitHub 来源'}).getByRole('link',{name:publicRepo,exact:true}).waitFor();
    evidence.publicRepository=publicRepo;
    evidence.sourceFiles=draft.files.length;
    checked.push('public-github-preflight-resolves-real-branch-and-commit','real-source-archive-builds-and-previews-with-no-model',
      'relative-image-from-real-repository-decodes-inside-isolated-preview',
      'committed-project-links-to-the-public-github-source');
  }else{
    await frame(page).getByRole('heading',{name:originalHeading}).waitFor();
    assert.equal(fixture.counts.archives,1);
    checked.push('allowed-private-repository-only-uses-provisioned-read-token','identifies-and-displays-a-pinned-commit',
      'branch-moved-after-preflight-but-first-build-still-uses-confirmed-commit','no-model-needed-to-import-and-build',
      'repository-modal-fits-mobile-viewport');

    step='先发布并保存数据，再预检仓库更新';
    await save(page,previewRecord);
    const release=await posted(page,'/releases',()=>page.getByRole('button',{name:'发布此版本',exact:true}).click(),202);
    await finished(h,release.taskId);
    const live=await h.browser.newPage();
    await live.goto(await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href'));
    await login(live,h.credential);
    await save(live,liveRecord);
    const {modal:pull,draft:update}=await checkUpdate(page);
    assert.equal(update.github.revision,second);
    h.failNextCandidate();
    const pending=await posted(page,'/confirm',()=>pull.getByRole('button',{name:'构建仓库更新',exact:true}).click(),202);
    assert.equal(pending.projectId,initial.projectId);
    const failed=await finished(h,pending.taskId,'failed');
    assert.equal(failed.has_source,true);
    assert.deepEqual(await store(initial.projectId),{current_version:original.output_version,published_version:original.output_version,
      github:{...draft.github,revision:first}});
    await frame(live).getByText('后端已核验 '+liveRecord,{exact:true}).waitFor();
    checked.push('failed-update-preserves-both-version-pointers-and-last-github-commit');

    step='上游再次变化后，从已确认的提交显式重试';
    fixture.move(third);
    const repaired=await posted(page,'/retry',()=>page.getByRole('button',{name:'重试',exact:true}).click(),202);
    const latest=await finished(h,repaired.taskId);
    assert.equal(latest.github_revision,second);
    assert.equal(latest.has_source,false);
    assert.equal(fixture.counts.archives,2);
    await frame(page).getByRole('heading',{name:updatedHeading}).waitFor();
    await frame(page).getByText('后端已核验 '+previewRecord,{exact:true}).waitFor();
    await frame(live).getByRole('heading',{name:originalHeading}).waitFor();
    assert.equal((await store(initial.projectId)).published_version,original.output_version);
    await page.getByRole('button',{name:'历史',exact:true}).click();
    const version=page.locator('.versions article').filter({has:page.getByText('V2',{exact:true})});
    await version.getByRole('link',{name:second.slice(0,8),exact:true}).waitFor();
    checked.push('retry-reuses-confirmed-sha-even-after-the-branch-advances','preview-data-and-published-app-remain-intact',
      'version-history-stores-the-exact-upstream-commit');

    step='获取下一次更新并识别已同步状态';
    const {modal:next,draft:nextDraft}=await checkUpdate(page);
    assert.equal(nextDraft.github.revision,third);
    const updateAgain=await posted(page,'/confirm',()=>next.getByRole('button',{name:'构建仓库更新'}).click(),202);
    await finished(h,updateAgain.taskId);
    await frame(page).getByRole('heading',{name:thirdHeading}).waitFor();
    const unchanged=await checkUpdate(page,409);
    assert.equal(unchanged.draft.code,'GITHUB_ALREADY_CURRENT');
    assert.equal(fixture.counts.unexpected,0);
    assert.equal(fixture.counts.unauthorized,0);
    checked.push('remote-branch-remains-trackable-after-a-successful-pull','already-current-branch-does-not-create-a-duplicate-version',
      'archive-redirect-never-receives-api-bearer');
    evidence.retriedVersion=latest.output_version;
    evidence.remoteFixtureCalls=fixture.counts;
  }
  const path=await h.record({status:'passed',target:usePush?'github-atomic-push':usePublic?'github-public-source':'github-branch-updates',checked,evidence,
    notCovered:['private-github-production-credential',usePush?'external-github-write':'github-push','production-runsc']});
  console.log('GitHub 源码验收通过 '+path);
}catch(error){
  const reason=/^[A-Z0-9_]{3,90}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:usePush?'github-atomic-push':usePublic?'github-public-source':'github-branch-updates',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/github-source\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
  if(fixture)await new Promise((resolve,reject)=>fixture.server.close(error=>error?reject(error):resolve()));
  if(temporary)await rm(temporary,{recursive:true,force:true});
}
