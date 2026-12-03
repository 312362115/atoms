import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import {once} from 'node:events';
import {join} from 'node:path';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {fullWorkspace} from './workspace-fixtures.mjs';

const alias='budget.release.test',second='expenses.release.test',noCertificate='pending.release.test';
const ingress='gateway.release.test';
const record='从稳定地址保存的采购项';
const newPrompt='把采购表的主标题换成更新版';
const updatedTitle='采购记录 · 域名更新版';
const app=page=>page.frameLocator('iframe[title="应用预览"]');
const panel=page=>page.getByRole('region',{name:'自定义域名',exact:true});
const card=(page,name)=>panel(page).getByRole('article',{name,exact:true});

function encodedName(name){
  return Buffer.concat([...name.split('.').map(part=>Buffer.concat([Buffer.from([part.length]),Buffer.from(part,'ascii')])),Buffer.from([0])]);
}

async function dnsFixture(){
  const types={A:1,CNAME:5,TXT:16};
  const entries=new Map();
  const queries={TXT:0,CNAME:0,A:0,AAAA:0};
  const server=dgram.createSocket('udp4');
  server.on('message',(request,rinfo)=>{
    if(request.length<17||request.readUInt16BE(4)!==1)return;
    let offset=12;
    const parts=[];
    while(offset<request.length&&request[offset]){
      const size=request[offset++];
      if(size>63||offset+size>request.length)return;
      parts.push(request.toString('ascii',offset,offset+size));offset+=size;
    }
    offset++;
    if(offset+4>request.length)return;
    const type=request.readUInt16BE(offset),name=parts.join('.').toLowerCase();
    const kind={1:'A',5:'CNAME',16:'TXT',28:'AAAA'}[type];
    if(kind)queries[kind]++;
    const value=entries.get(type+':'+name);
    const header=Buffer.alloc(12);
    header.writeUInt16BE(request.readUInt16BE(0),0);header.writeUInt16BE(0x8180,2);
    header.writeUInt16BE(1,4);header.writeUInt16BE(value?1:0,6);
    const buffers=[header,request.subarray(12,offset+4)];
    if(value){
      const data=type===16?Buffer.concat([Buffer.from([Buffer.byteLength(value)]),Buffer.from(value)]):
        type===5?encodedName(value):Buffer.from(value.split('.').map(Number));
      const answer=Buffer.alloc(12);
      answer.writeUInt16BE(0xc00c,0);answer.writeUInt16BE(type,2);answer.writeUInt16BE(1,4);
      answer.writeUInt32BE(5,6);answer.writeUInt16BE(data.length,10);
      buffers.push(answer,data);
    }
    server.send(Buffer.concat(buffers),rinfo.port,rinfo.address);
  });
  server.bind(0,'127.0.0.1');
  await once(server,'listening');
  return {server,queries,nameserver:'127.0.0.1:'+server.address().port,hosts:[alias,second],cname:ingress,allowlist:'*.release.test',
    set(type,name,value){entries.set(types[type]+':'+name,value);},remove(type,name){entries.delete(types[type]+':'+name);}};
}

async function responseThrough(page,path,action,status,method='POST'){
  const [reply]=await Promise.all([page.waitForResponse(response=>response.request().method()===method&&
    new URL(response.url()).pathname.endsWith(path)),action()]);
  const data=await reply.json().catch(()=>null);
  if(reply.status()!==status)throw Error(data?.code??'DOMAINS_HTTP_'+reply.status());
  return data;
}

async function complete(h,id){
  const row=await waitFor(async()=>(await h.pool.query(`SELECT phase,output_version,error_code FROM tasks
    WHERE id=$1 AND phase IN ('succeeded','failed','cancelled')`,[id])).rows[0],'域名验收构建与发布任务',75000);
  if(row.phase!=='succeeded')throw Error(row.error_code??'DOMAIN_TASK_FAILED');
  return row.output_version;
}

async function connect(page,name,routing='CNAME'){
  await panel(page).getByLabel('域名',{exact:true}).fill(name);
  await panel(page).getByLabel('DNS 路由').selectOption({label:routing});
  return responseThrough(page,'/domains',()=>panel(page).getByRole('button',{name:'连接域名',exact:true}).click(),201);
}

async function verify(page,name){
  return responseThrough(page,'/verify',()=>card(page,name).getByRole('button',{name:'验证 DNS 与 HTTPS',exact:true}).click(),200);
}

async function livePage(h,link){
  const page=await h.browser.newPage();
  await page.goto(link);
  await login(page,h.credential);
  return page;
}

let dns,database,h,worker,step='初始化私有 DNS 和 HTTPS';
const checked=[],evidence={};
try{
  dns=await dnsFixture();
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl,domainFixture:dns});
  const versionTwo={changes:{files:{'src/content.ts':'export const heading=()=>'+JSON.stringify(updatedTitle)+';'}}};
  const model=await h.modelServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const {messages}=JSON.parse(Buffer.concat(chunks));
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(messages.some(item=>item.content?.includes(newPrompt))?versionTwo:fullWorkspace)}}]}));
  });
  worker=await h.worker({OPENAI_BASE_URL:model,OPENAI_MODEL:'domain-fixture'});
  const page=await h.browser.newPage({viewport:{width:1440,height:950}});
  page.setDefaultTimeout(24000);
  page.on('dialog',dialog=>{if(dialog.type()==='confirm')void dialog.accept();else void dialog.dismiss();});
  await page.goto(h.origin);
  await login(page,h.credential);

  step='生成并发布预算应用后绑定域名';
  await page.getByLabel('描述你的应用').fill('创建采购表用于独立域名验收');
  const created=await responseThrough(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建',exact:true}).click(),202);
  const v1=await complete(h,created.taskId);
  evidence.project=created.projectId;
  await app(page).getByRole('heading',{name:'采购记录 · 首版'}).waitFor();
  await page.getByRole('button',{name:'发布',exact:true}).click();
  await page.getByRole('button',{name:'设置平台地址',exact:true}).click();
  const hosted=page.getByRole('dialog',{name:'平台地址',exact:true});
  await hosted.getByLabel('平台地址名称').fill('domains-fallback');
  await responseThrough(page,'/hosted-address',()=>hosted.getByRole('button',{name:'保存平台地址',exact:true}).click(),200,'PATCH');
  await hosted.getByRole('button',{name:'关闭',exact:true}).click();
  await page.getByRole('button',{name:'预览',exact:true}).click();
  const released=await responseThrough(page,'/releases',()=>page.getByRole('button',{name:'发布此版本',exact:true}).click(),202);
  assert.equal(await complete(h,released.taskId),v1);
  const fallback=await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
  assert.equal(new URL(fallback).hostname.split('.')[0],'domains-fallback');
  const canonical=await livePage(h,fallback);
  await app(canonical).getByLabel('采购项').fill(record);
  await app(canonical).getByRole('button',{name:'保存采购项'}).click();
  await app(canonical).getByText('后端已核验 '+record,{exact:true}).waitFor();
  await page.getByRole('button',{name:'发布',exact:true}).click();
  const requested=await connect(page,alias);
  assert.equal(await h.askDomain(alias),404);
  assert.equal((await h.requestLocalHttps(requested.origin,'/api/bootstrap')).status,404);
  const absent=await verify(page,alias);
  assert.equal(absent.failure,'ownership');
  const ownership=requested.dns.find(item=>item.type==='TXT');
  await card(page,alias).getByText(ownership.value,{exact:true}).waitFor();
  dns.set('TXT',ownership.name,ownership.value);
  dns.set('CNAME',alias,'wrong.release.test');
  const wrong=await verify(page,alias);
  assert.equal(wrong.failure,'routing');
  assert.equal(await h.askDomain(alias),404);
  dns.set('CNAME',alias,ingress);
  const verified=await verify(page,alias);
  assert.equal(verified.state,'active');
  assert.equal(await h.askDomain(alias),204);
  assert.equal((await h.requestLocalHttps(h.origin,'/internal/custom-domain-tls?domain='+alias)).status,404);
  checked.push('unverified-domain-denied-to-app-and-certificate-access','actual-txt-and-cname-queries-reject-missing-proof-and-wrong-target',
    'local-ingress-proves-https-before-connecting','certificate-approval-is-unavailable-via-the-user-facing-proxy');

  step='检查域名会话、选择首选地址和拒绝不匹配的证书';
  const savedCookie=(await canonical.context().cookies(fallback)).find(cookie=>cookie.name==='__Host-atoms-session');
  assert.ok(savedCookie);
  const copied=await h.requestLocalHttps(verified.origin,'/api/bootstrap',{headers:{Cookie:savedCookie.name+'='+savedCookie.value}});
  assert.equal(copied.status,401);
  const liveAlias=await livePage(h,verified.origin);
  await app(liveAlias).getByText('后端已核验 '+record,{exact:true}).waitFor();
  await responseThrough(page,'/primary',()=>card(page,alias).getByRole('button',{name:'设为首选地址',exact:true}).click(),200);
  await card(page,alias).getByText('首选地址 · 已连接',{exact:true}).waitFor();
  await waitFor(async()=>(await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href'))===verified.origin,'工作台使用首选地址');
  const projects=await page.evaluate(async()=>{
    const response=await fetch('/api/bootstrap');
    return (await response.json()).projects;
  });
  assert.equal(projects.find(project=>project.id===created.projectId).releaseUrl,verified.origin);
  const pending=await connect(page,noCertificate,'A / AAAA');
  const dnsProof=pending.dns.find(item=>item.type==='TXT');
  dns.set('TXT',dnsProof.name,dnsProof.value);dns.set('A',noCertificate,'127.0.0.1');
  const invalidCertificate=await verify(page,noCertificate);
  assert.equal(invalidCertificate.state,'tls');
  assert.equal(invalidCertificate.failure,'tls');
  assert.equal(await h.askDomain(noCertificate),204);
  await card(page,noCertificate).getByText('等待 HTTPS',{exact:true}).waitFor();
  checked.push('same-project-alias-has-its-own-session-and-the-same-application-data','primary-domain-is-used-by-workbench-open-link',
    'valid-address-and-txt-alone-cannot-route-with-a-mismatched-https-certificate');

  step='第二个域名通过 A 记录生效，更新和回滚沿用原地址和数据';
  const addressDomain=await connect(page,second,'A / AAAA');
  const addressProof=addressDomain.dns.find(item=>item.type==='TXT');
  dns.set('TXT',addressProof.name,addressProof.value);dns.set('A',second,'127.0.0.1');
  const secondActive=await verify(page,second);
  assert.equal(secondActive.state,'active');
  const liveSecond=await livePage(h,secondActive.origin);
  await app(liveSecond).getByText('后端已核验 '+record,{exact:true}).waitFor();
  await page.getByLabel('描述修改').fill(newPrompt);
  const changed=await responseThrough(page,'/builds',()=>page.getByRole('button',{name:'提交需求',exact:true}).click(),202);
  const v2=await complete(h,changed.taskId);
  await page.getByRole('button',{name:'预览',exact:true}).click();
  await app(page).getByRole('heading',{name:updatedTitle,exact:true}).waitFor();
  const promoted=await responseThrough(page,'/releases',()=>page.getByRole('button',{name:'发布此版本',exact:true}).click(),202);
  assert.equal(await complete(h,promoted.taskId),v2);
  await liveAlias.reload();await liveSecond.reload();
  await app(liveAlias).getByRole('heading',{name:updatedTitle,exact:true}).waitFor();
  await app(liveSecond).getByText('后端已核验 '+record,{exact:true}).waitFor();
  await page.getByRole('button',{name:'发布',exact:true}).click();
  const reverted=await responseThrough(page,'/releases',()=>page.getByRole('button',{name:'回滚至 V1',exact:true}).click(),202);
  assert.equal(await complete(h,reverted.taskId),v1);
  await h.restartApi();
  await liveAlias.reload();
  await app(liveAlias).getByRole('heading',{name:'采购记录 · 首版',exact:true}).waitFor();
  await app(liveAlias).getByText('后端已核验 '+record,{exact:true}).waitFor();
  checked.push('verified-a-record-alias-serves-the-same-project','updates-and-rollback-preserve-alias-addresses-and-data',
    'api-restart-preserves-domain-binding-and-app-session');

  step='断开首选域名并回退到平台地址';
  await page.setViewportSize({width:390,height:850});
  assert.equal(await panel(page).evaluate(node=>node.scrollWidth<=node.clientWidth+2),true);
  await card(page,alias).scrollIntoViewIfNeeded();
  await page.screenshot({path:join(h.evidence,'verified-domain-mobile.png')});
  await responseThrough(page,'/domains/'+verified.id,()=>card(page,alias).getByRole('button',{name:'断开域名',exact:true}).click(),204,'DELETE');
  assert.equal(await h.askDomain(alias),404);
  assert.equal((await h.requestLocalHttps(verified.origin,'/api/bootstrap')).status,404);
  await waitFor(async()=>(await page.getByRole('link',{name:'打开线上应用'}).getAttribute('href'))===fallback,'断开后恢复平台地址');
  await liveSecond.reload();
  await app(liveSecond).getByText('后端已核验 '+record,{exact:true}).waitFor();
  dns.remove('TXT',addressProof.name);
  const revoked=await verify(page,second);
  assert.equal(revoked.state,'dns');
  assert.equal(await h.askDomain(second),404);
  checked.push('mobile-domain-panel-does-not-overflow','disconnect-revokes-alias-and-restores-fallback-without-unpublishing',
    'ownership-record-removal-revokes-an-existing-alias-authorization');
  evidence.dnsQueries=dns.queries;
  evidence.versions={v1,v2};
  assert.ok(dns.queries.TXT>0&&dns.queries.CNAME>0&&dns.queries.A>0);
  const path=await h.record({status:'passed',target:'custom-application-domains',checked,evidence,
    notCovered:['external-dns-propagation','public-ca-certificate-issuance','production-runsc']});
  console.log('发布域名浏览器验收通过 '+path);
}catch(error){
  const reason=/^[A-Z0-9_]{3,80}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'custom-application-domains',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/project-domains\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
  if(dns)await new Promise(resolve=>dns.server.close(resolve));
}
