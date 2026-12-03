import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, createHash, createPublicKey, X509Certificate } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile, access } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import http from 'node:http';
import https from 'node:https';
import { once } from 'node:events';
import pg from 'pg';
import { chromium } from 'playwright';
import { modelConfig } from '../../server/model-config.mjs';

const studioName = 'studio.atoms.test';
const appDomain = 'apps.atoms.test';
const loopbacks = new Set(['localhost', '127.0.0.1', '[::1]']);

export async function waitFor(check, label, timeout = 25000) {
  const end = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await delay(180);
  } while (Date.now() < end);
  throw new Error(label + '等待超时');
}

async function listen(server, target) {
  server.listen(target);
  await once(server, 'listening');
  return server;
}

function close(server) {
  server.closeAllConnections?.();
  return new Promise(resolve => server.close(resolve));
}


function certificate(directory,hosts=[]) {
  const key = join(directory, 'tls.key');
  const cert = join(directory, 'tls.crt');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=' + studioName, '-addext', 'subjectAltName='+[studioName,'*.'+appDomain,...hosts].map(host=>'DNS:'+host).join(','),
    '-keyout', key, '-out', cert], {stdio:'ignore'});
  return Promise.all([readFile(key), readFile(cert)]).then(([key,cert])=>{
    const publicKey = createPublicKey(new X509Certificate(cert).publicKey.export({type:'spki',format:'pem'}));
    const pin = createHash('sha256').update(publicKey.export({type:'spki',format:'der'})).digest('base64');
    return { key, cert, pin };
  });
}

async function caddyCertificate(directory) {
  const caPath = join(directory, 'ca.crt');
  const caKey = join(directory, 'ca.key');
  const certPath = join(directory, 'tls.crt');
  const keyPath = join(directory, 'tls.key');
  const csr = join(directory, 'tls.csr');
  const extensions = join(directory, 'tls.ext');
  const browserHome = join(directory, 'browser-home');
  const trustStore = 'sql:' + join(browserHome, '.pki', 'nssdb');
  const openssl = args => execFileSync('openssl', args, {stdio:'ignore'});
  openssl(['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=Atoms local acceptance CA',
    '-addext','basicConstraints=critical,CA:TRUE','-addext','keyUsage=critical,keyCertSign,cRLSign',
    '-keyout',caKey,'-out',caPath]);
  openssl(['req','-new','-newkey','rsa:2048','-nodes','-subj','/CN='+studioName,'-keyout',keyPath,'-out',csr]);
  await writeFile(extensions,'basicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\n'+
    'subjectAltName=DNS:'+studioName+',DNS:*.'+appDomain+'\n');
  openssl(['x509','-req','-days','1','-in',csr,'-CA',caPath,'-CAkey',caKey,'-CAcreateserial',
    '-out',certPath,'-extfile',extensions]);
  await mkdir(join(browserHome,'.pki','nssdb'),{recursive:true,mode:0o700});
  execFileSync('certutil',['-N','--empty-password','-d',trustStore],{stdio:'ignore'});
  execFileSync('certutil',['-A','-d',trustStore,'-n','Atoms local acceptance CA','-t','C,,','-i',caPath],{stdio:'ignore'});
  return {ca:await readFile(caPath),certPath,keyPath,browserHome};
}
function upstream(req, res, target, body) {
  const destination = http.request({...target, method:req.method, path:req.url, headers:req.headers}, reply=>{
    res.writeHead(reply.statusCode,reply.headers);
    reply.pipe(res);
  });
  res.once('close',()=>{if (!res.writableFinished) destination.destroy();});
  destination.on('error',()=>{ if (!res.headersSent) res.writeHead(502); res.end(); });
  if (body === undefined) req.pipe(destination); else destination.end(body);
}

export async function createHarness(mode, {databaseUrl=process.env.ATOMS_TEST_DATABASE_URL,caddy=false,agentFixture,mediaFixture,modelFixture,githubFixture,domainFixture}={}) {
  const provider = process.env.ATOMS_ACCEPTANCE_SANDBOX || 'docker';
  if (!['docker','runsc'].includes(provider)) throw new Error('ATOMS_ACCEPTANCE_SANDBOX 必须是 docker 或 runsc');
  if (provider === 'runsc' && process.platform !== 'linux') throw new Error('runsc 验收需要 Linux 主机');
  if (caddy && (provider!=='runsc' || mode!=='fixture')) throw new Error('Caddy 定向验收需要专用 Linux/runsc fixture 环境');
  if (mode === 'real' && !modelConfig()) {
    throw new Error('真实模型验收缺少模型名称和可用的模型连接配置。');
  }
  if (!databaseUrl) throw new Error('设置专用本机 PostgreSQL 的 ATOMS_TEST_DATABASE_URL。');
  let adminUrl;
  try { adminUrl=new URL(databaseUrl); }
  catch { throw new Error('ATOMS_TEST_DATABASE_URL 不是有效的连接地址'); }
  if (!loopbacks.has(adminUrl.hostname) || !['postgres:', 'postgresql:'].includes(adminUrl.protocol)) {
    throw new Error('验收数据库必须是回环地址上的 PostgreSQL。');
  }
  const directory = await mkdtemp('/tmp/atoms-a-');
  const evidence = resolve('.data/acceptance-evidence', mode + '-' + new Date().toISOString().replace(/[:.]/g,'-'));
  await mkdir(evidence,{recursive:true,mode:0o700});
  const databaseName = 'atoms_verify_' + randomBytes(9).toString('hex');
  const admin = new pg.Client({connectionString:adminUrl.href});
  admin.on('error',()=>{});
  const sockets = [];
  const processes = [];
  let databaseCreated=false;
  let pool;
  let restoredPool;
  let restoredDatabase;
  let browser;
  let rejectNextCandidate=false;
  let candidateGate;
  let routeGate;
  const events=[];
  const env={...process.env,NODE_ENV:'production',HOST:'127.0.0.1',APP_BASE_DOMAIN:appDomain,
    ATOMS_DATA_DIR:directory,SANDBOX_PROVIDER:provider,ATOMS_MODEL_CALLS_PER_HOUR:'12'};

  if(agentFixture&&mode==='fixture')Object.assign(env,{
    ATOMS_CONNECTORS_FILE:agentFixture.connectorsFile,NODE_EXTRA_CA_CERTS:agentFixture.rootCert,
    ...(agentFixture.oauthEncryptionKey?{ATOMS_CONNECTOR_ENCRYPTION_KEY:agentFixture.oauthEncryptionKey}:{}),
  });

  for (const key of ['OPENAI_API_KEY','OPENAI_BASE_URL','OPENAI_MODEL','ATOMS_MODEL_TOKEN_LIMIT_FIELD','ATOMS_COMFY_ORIGIN','ATOMS_COMFY_WORKFLOWS','ATOMS_COMFY_TOKEN']) delete env[key];
  for(const key of Object.keys(env))if(key.startsWith('ATOMS_CUSTOM_DOMAIN_'))delete env[key];
  for (const key of ['ATOMS_GITHUB_API_URL','ATOMS_GITHUB_ARCHIVE_URL','ATOMS_GITHUB_READ_REPOSITORIES','ATOMS_GITHUB_READ_TOKEN',
    'ATOMS_GITHUB_GRAPHQL_URL','ATOMS_GITHUB_WRITE_REPOSITORIES','ATOMS_GITHUB_WRITE_TOKEN','ATOMS_GITHUB_CREATE_OWNER',
    'ATOMS_GITHUB_CREATE_TOKEN']) delete env[key];
  if(githubFixture&&mode==='fixture')Object.assign(env,{ATOMS_GITHUB_API_URL:githubFixture.origin,
    ATOMS_GITHUB_ARCHIVE_URL:githubFixture.origin+'/archives',NODE_EXTRA_CA_CERTS:githubFixture.rootCert,
    ATOMS_GITHUB_READ_REPOSITORIES:githubFixture.repository,ATOMS_GITHUB_READ_TOKEN:githubFixture.secret});
  if(githubFixture?.writeKey&&mode==='fixture')Object.assign(env,{ATOMS_GITHUB_GRAPHQL_URL:githubFixture.origin+'/graphql',
    ATOMS_GITHUB_WRITE_REPOSITORIES:githubFixture.writeRepositories??githubFixture.repository,ATOMS_GITHUB_WRITE_TOKEN:githubFixture.writeKey});
  if(githubFixture?.createKey&&mode==='fixture')Object.assign(env,{ATOMS_GITHUB_CREATE_OWNER:githubFixture.owner,
    ATOMS_GITHUB_CREATE_TOKEN:githubFixture.createKey});
  for(const key of Object.keys(env))if(key.startsWith('ATOMS_MODEL_KEY_'))delete env[key];
  if(mode==='fixture'){
    delete env.ATOMS_MODEL_PROFILES_FILE;
    for(const key of ['ATOMS_MODEL_TOKENS_PER_HOUR','ATOMS_MODEL_COST_MICROS_PER_HOUR','ATOMS_MODEL_MAX_INPUT_TOKENS',
      'ATOMS_MODEL_INPUT_PRICE_MICROS_PER_MILLION','ATOMS_MODEL_OUTPUT_PRICE_MICROS_PER_MILLION','ATOMS_MODEL_STREAM_USAGE'])delete env[key];
    if(modelFixture)env.ATOMS_MODEL_PROFILES_FILE=modelFixture;
  }
  if(mediaFixture&&mode==='fixture')Object.assign(env,{ATOMS_COMFY_ORIGIN:mediaFixture.origin,ATOMS_COMFY_WORKFLOWS:mediaFixture.workflows});

  async function destroy() {
    await browser?.close().catch(()=>{});
    for (const proc of processes) {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGTERM');
    }
    await Promise.all(processes.map(async proc=>{
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      const exited=once(proc,'exit').catch(()=>{});
      const cut=setTimeout(()=>proc.kill('SIGKILL'),3200);
      try { await exited; } finally { clearTimeout(cut); }
    }));
    await Promise.all(sockets.map(close));
    await pool?.end();
    await restoredPool?.end();
    if (restoredDatabase) await admin.query('DROP DATABASE "'+restoredDatabase+'" WITH (FORCE)');
    if (databaseCreated) await admin.query('DROP DATABASE "'+databaseName+'" WITH (FORCE)');
    await admin.end().catch(()=>{});
    await rm(directory,{recursive:true,force:true});
  }
  function start(file,args=[],override={}) {
    const proc=spawn(process.execPath,[file,...args],{env:{...env,...override},stdio:'ignore'});
    proc.on('error',()=>{});
    processes.push(proc);
    return proc;
  }
  try {
    await admin.connect().catch(()=>{throw new Error('无法连接专用本机测试 PostgreSQL');});
    await admin.query('CREATE DATABASE "'+databaseName+'"');
    databaseCreated=true;
    const dbUrl=new URL(adminUrl.href);
    dbUrl.pathname='/'+databaseName;
    env.DATABASE_URL=dbUrl.href;
    pool=new pg.Pool({connectionString:dbUrl.href});
    pool.on('error',()=>{});
    const backend=http.createServer();
    await listen(backend,{host:'127.0.0.1',port:caddy?3000:0});
    const apiPort=backend.address().port;
    await close(backend); // Release the ephemeral port just before starting the API.
    let tls,port,proxy;
    if (caddy) {
      tls=await caddyCertificate(directory);
      port=443;
      const config=join(directory,'Caddyfile');
      await writeFile(config,'{\n admin off\n auto_https disable_redirects\n}\n'+await readFile('deploy/Caddyfile','utf8'));
      proxy=spawn('caddy',['run','--config',config,'--adapter','caddyfile'],{stdio:'ignore',env:{...process.env,
        ATOMS_STUDIO_HOST:studioName,ATOMS_APP_DOMAIN:appDomain,ATOMS_PROXY_BIND:'127.0.0.1',
        ATOMS_TLS_CERT:tls.certPath,ATOMS_TLS_KEY:tls.keyPath}});
      proxy.on('error',()=>{});
      processes.push(proxy);
    } else {
      tls=await certificate(directory,domainFixture?.hosts);
      const frontend=await listen(https.createServer({key:tls.key,cert:tls.cert},(req,res)=>{
        if(domainFixture&&/^\/internal(?:\/|$)/.test(req.url)){res.writeHead(404).end();return;}
        upstream(req,res,{host:'127.0.0.1',port:apiPort},undefined);
      }),{host:'127.0.0.1',port:0});
      sockets.push(frontend);
      port=frontend.address().port;
    }
    const portSuffix=caddy?'':':'+port;
    const origin='https://'+studioName+portSuffix;
    Object.assign(env,{SITE_ORIGIN:origin,PREVIEW_ORIGIN:'https://preview.'+appDomain+portSuffix,
      PORT:String(apiPort),APP_PORT:new URL(origin).port});
    if(domainFixture&&mode==='fixture'&&!caddy)Object.assign(env,{
      NODE_EXTRA_CA_CERTS:join(directory,'tls.crt'),ATOMS_CUSTOM_DOMAIN_INGRESS:'https://127.0.0.1:'+port,
      ATOMS_CUSTOM_DOMAIN_PORT:String(port),ATOMS_CUSTOM_DOMAIN_DNS_SERVERS:domainFixture.nameserver,
      ATOMS_CUSTOM_DOMAIN_CNAME:domainFixture.cname,ATOMS_CUSTOM_DOMAIN_ADDRESSES:'127.0.0.1',
      ATOMS_CUSTOM_DOMAIN_ALLOWLIST:domainFixture.allowlist,
    });
    const runnerSocket=join(directory,'runner.sock');
    const proxySocket=join(directory,'relay.sock');
    env.ATOMS_RUNNER_SOCKET=proxySocket;
    const relay=await listen(http.createServer(async(req,res)=>{
      try {
        const chunks=[];
        for await(const chunk of req) chunks.push(chunk);
        const body=Buffer.concat(chunks);
        if (rejectNextCandidate && req.method==='POST' && JSON.parse(body).operation==='check') {
          rejectNextCandidate=false;
          events.push({check:'release-candidate-forced-failure',source:'fixture runner relay'});
          res.writeHead(422).end('{}');
          return;
        }
        if (candidateGate && req.method==='POST' && JSON.parse(body).operation==='check') {
          const gate=candidateGate;
          candidateGate=undefined;
          gate.arrived();
          await gate.released;
        }
        if(routeGate&&req.method==='POST'&&JSON.parse(body).route?.path===routeGate.path){
          const gate=routeGate;
          routeGate=undefined;
          gate.arrived();
          await gate.released;
        }
        upstream(req,res,{socketPath:runnerSocket},body);
      } catch { res.writeHead(400).end('{}'); }
    }),proxySocket);
    sockets.push(relay);
    for(const command of ['migrate','account']){
      const [code]=await once(start('scripts/setup.mjs',[command]),'exit');
      if (code!==0) throw new Error('验收数据库初始化失败：'+command);
    }
    const runner=start('server/runner.mjs',[],{ATOMS_RUNNER_SOCKET:runnerSocket,NODE_ENV:provider==='runsc'?'production':'development'});
    let api=start('server/index.mjs');
    const waitForApi=()=>waitFor(async()=>{
      if (runner.exitCode!==null || api.exitCode!==null) throw new Error('API 或 Runner 未启动，请检查镜像和运行时配置');
      try {
        await access(runnerSocket);
        return await new Promise(resolve=>{
          const probe=http.get({host:'127.0.0.1',port:apiPort,path:'/health/ready',
            headers:{Host:new URL(origin).host},signal:AbortSignal.timeout(1200)},response=>{
            response.resume();
            resolve(response.statusCode===200);
          });
          probe.on('error',()=>resolve(false));
        });
      } catch { return false; }
    },'API 和 Runner');
    await waitForApi();
    function requestLocalHttps(url, path, {headers={},body,method}={}) {
      const target=new URL(url);
      if (Number(target.port||443)!==port || target.protocol!=='https:' ||
          !(target.hostname===studioName || target.hostname.endsWith('.'+appDomain)||domainFixture?.hosts.includes(target.hostname)) ||
          !path.startsWith('/') || path.startsWith('//')) throw new Error('仅允许本轮私有 HTTPS 代理');
      return new Promise((resolve,reject)=>{
        const payload=body===undefined?undefined:JSON.stringify(body);
        const request=https.request({host:'127.0.0.1',port,path,agent:false,ca:tls.ca||tls.cert,servername:target.hostname,
          method:method||(payload?'POST':'GET'),signal:AbortSignal.timeout(10000),
          headers:{...headers,Host:target.host,Origin:target.origin,...(payload?{'Content-Type':'application/json'}:{})}},
        response=>{
          const chunks=[];
          response.on('data',chunk=>chunks.push(chunk));
          response.on('end',()=>resolve({status:response.statusCode,body:Buffer.concat(chunks).toString(),headers:response.headers}));
          response.on('error',reject);
        });
        request.on('error',reject);
        request.end(payload);
      });
    }
    if(caddy)await waitFor(async()=>{
      if(proxy.exitCode!==null)throw new Error('Caddy 私有验收代理未启动');
      return await requestLocalHttps(origin,'/health/ready').then(response=>response.status===200,()=>false);
    },'Caddy HTTPS 健康探针',8000);
    const credential=JSON.parse(await readFile(join(directory,'acceptance.json'),'utf8'));
    const mapped=[studioName,'*.'+appDomain,...(domainFixture?.hosts??[])];
    const args=['--no-proxy-server','--host-resolver-rules='+mapped.map(name=>'MAP '+name+' 127.0.0.1').join(', ')];
    if(!caddy)args.push('--ignore-certificate-errors-spki-list='+[tls.pin,agentFixture?.browserPin].filter(Boolean).join(','));
    browser=await chromium.launch({args,...(caddy?{env:{...process.env,HOME:tls.browserHome}}:{})});
    return {
      mode,provider,evidence,origin,browser,credential,pool,events,destroy,
      databaseName,
      temporaryDirectory:directory,
      async restartApi() {
        if(api.exitCode===null&&api.signalCode===null){
          const exited=once(api,'exit');api.kill('SIGTERM');await exited;
        }
        api=start('server/index.mjs');
        await waitForApi();
      },
      askDomain(hostname) {
        if(!domainFixture)throw new Error('没有私有域名验收配置');
        return new Promise((resolve,reject)=>{
          const request=http.get({host:'127.0.0.1',port:apiPort,signal:AbortSignal.timeout(5000),
            path:'/internal/custom-domain-tls?'+new URLSearchParams({domain:hostname})},response=>{
            response.resume();resolve(response.statusCode);
          });
          request.on('error',reject);
        });
      },
      async worker(modelEnv) { return start('server/worker.mjs',[],modelEnv); },
      async stopApi() {
        const exited=once(api,'exit');
        api.kill('SIGTERM');
        const timer=setTimeout(()=>api.kill('SIGKILL'),3200);
        try { await exited; } finally { clearTimeout(timer); }
      },
      async createRestoreDatabase() {
        if (mode!=='fixture' || restoredDatabase) throw new Error('该验收仅可分配一个恢复数据库');
        const name='atoms_verify_restore_'+randomBytes(9).toString('hex');
        await admin.query('CREATE DATABASE "'+name+'"');
        restoredDatabase=name;
        const restoredUrl=new URL(adminUrl.href);
        restoredUrl.pathname='/'+name;
        restoredPool=new pg.Pool({connectionString:restoredUrl.href});
        restoredPool.on('error',()=>{});
        return {name,pool:restoredPool};
      },
      async startRestoredApi(restoredCluster) {
        if (mode!=='fixture'||(!restoredDatabase&&!restoredCluster)||(api.exitCode===null&&api.signalCode===null)){
          throw new Error('恢复库未分配，或原 API 尚未停止');
        }
        const target=new URL(restoredCluster??adminUrl.href);
        if(restoredCluster){
          if(!loopbacks.has(target.hostname)||!['postgres:','postgresql:'].includes(target.protocol)||
            target.pathname!=='/'+databaseName||target.port===adminUrl.port){
            throw new Error('物理恢复必须使用独立回环实例和同名验收数据库');
          }
        }else target.pathname='/'+restoredDatabase;
        api=start('server/index.mjs',[],{DATABASE_URL:target.href});
        await waitForApi();
      },
      requestLocalHttps,
      probeRunner(payload) {
        if (mode!=='fixture') throw new Error('运行器负载注入仅用于 fixture');
        return new Promise((resolve,reject)=>{
          const request=http.request({socketPath:runnerSocket,path:'/execute',method:'POST',
            headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(10000)},response=>{
            response.resume();
            response.on('end',()=>resolve({status:response.statusCode,headers:response.headers}));
            response.on('error',reject);
          });
          request.on('error',reject);
          request.end(JSON.stringify(payload));
        });
      },
      async modelServer(handle) {
        const server=await listen(http.createServer(handle),{host:'127.0.0.1',port:0});
        sockets.push(server);
        return 'http://127.0.0.1:'+server.address().port+'/v1';
      },
      holdNextCandidate() {
        if (mode!=='fixture' || candidateGate) throw new Error('只能暂停一次本机 fixture 的候选检查');
        let arrived,release;
        const entered=new Promise(resolve=>{arrived=resolve;});
        const held=new Promise(resolve=>{release=resolve;});
        const timeout=setTimeout(release,12000);
        candidateGate={arrived,released:held};
        return {entered,release:()=>{clearTimeout(timeout);release();}};
      },
      holdNextRoute(path) {
        if(mode!=='fixture'||routeGate)throw new Error('只能暂停一次本机 fixture 的路由执行');
        const entered=Promise.withResolvers();
        const released=Promise.withResolvers();
        const timeout=setTimeout(released.resolve,22000);
        routeGate={path,arrived:entered.resolve,released:released.promise};
        return {entered:entered.promise,release:()=>{clearTimeout(timeout);released.resolve();}};
      },
      failNextCandidate() {
        if(mode!=='fixture') throw new Error('故障注入仅用于 fixture');
        rejectNextCandidate=true;
      },
      async record(report) {
        const path=join(evidence,'report.json');
        const transport=caddy?'caddy-loopback-private-ca-verified':'private-https-self-signed-pinned';
        await writeFile(path,JSON.stringify({mode,transport,runtime:provider,...report},null,2)+'\n');
        return path;
      },
    };
  } catch(error) {
    await destroy().catch(()=>{});
    throw error;
  }
}
