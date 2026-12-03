import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import express from 'express';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import argon2 from 'argon2';
import { database, digest, isId, finalPhases, Problem, transaction } from './db.mjs';
import {databaseReady,readSchema,webBuildReady} from './deployment-readiness.mjs';
import {operationStatus} from './operation-status.mjs';
import { appDomain, hostedReleaseUrl, previewOrigin, production, releaseOrigin, releaseUrl, workbench } from './config.mjs';
import { applicationRows, artifactSource, documentFor, executionArtifact,pagePaths, patchArtifactSource } from './artifact.mjs';
import { mergeVisualEdits,visualPatch } from './visual-edits.mjs';
import { catalogIcon,listVisualIcons } from './visual-icons.mjs';
import { bindVisualAssets,visualMediaEntries } from './visual-assets.mjs';
import { ATTACHMENT_VIDEO_TYPE,MAX_VIDEO_UPLOAD_BYTES } from './video-contract.mjs';
import { createTheme,deleteTheme,listThemes,requestedTheme,resolveTheme,updateTheme } from './themes.mjs';
import { matchApplicationRoute, validateApplicationResult } from './application-routes.mjs';
import { checkedApplicationRows, storedApplicationRows, visibleApplicationRows } from './application-data.mjs';
import {mountApplicationStorage} from './application-storage.mjs';
import {mountApplicationJobs,syncApplicationJobs} from './application-jobs.mjs';
import {pausedApplication} from './problem.mjs';
import {mountStarterTemplates} from './starter-templates.mjs';
import {mountVersionCompare} from './version-compare.mjs';
import {domainConfig,projectDomains} from './project-domains.mjs';
import {hostedAddresses} from './hosted-addresses.mjs';
import {mountProjectOrganization} from './project-organization.mjs';
import {projectListFields} from './project-index.mjs';
import {runtimeObserver} from './runtime-observation.mjs';
import { applicationPath, canonicalJson, MAX_WORKSPACE_BYTES, MAX_WORKSPACE_FILES, normalizeDataTables, workspacePath } from './workspace-contract.mjs';
import { exportProjectVersion } from './project-export.mjs';
import { initialDataSelection, releaseDataOptions, verifyInitialData } from './initial-release-data.mjs';
import { dataEnvironment, dataVersion, planDataChange, projectDataCsv, readProjectData, saveProjectData, validateDataChange } from './project-data.mjs';
import { conversationPageSize, conversationWindow, messageTimeline } from './project-messages.mjs';
import { importFilename, importOptions, importSource, inspectImport, repositoryUpdate } from './project-import.mjs';
import { MAX_PROJECT_IMPORT_BYTES, projectImportDraftMinutes } from './project-import-contract.mjs';
import { githubSource, githubSourceClient } from './github-source.mjs';
import { mountGitHubPush, requireGitHubPushIdle } from './github-push.mjs';
import { mountGitHubRepository } from './github-repository.mjs';
import {loadMediaConfig} from './comfy-media.mjs';
import {diagnosticEntries,diagnosticReport} from './preview-diagnostics.mjs';
import {admitModel,checkModelResources,loadModelCatalog,modelReference,publicModels} from './model-config.mjs';
import {mountModelChecks} from './model-connection.mjs';
import {listModelRequests} from './model-audit.mjs';
import {workflowTeam} from './team-selection.mjs';
import {researchMarkdown} from './research-report.mjs';
import {enqueueMediaRemake,mediaRemakeBodyLimit,mediaRemakeList,requestMediaCancellation,retryMediaRemake} from './media-remakes.mjs';
import { sandbox, sandboxCapacity, sandboxReady } from './sandbox-client.mjs';
import { readFlights } from './read-flights.mjs';
import { listSchedules, nextOccurrence, readReminder, reminderInbox, scheduleHistory } from './schedules.mjs';
import { admitFollowup, followupProjectLimit, modifyFollowup, queuePresence, readFollowups, reorderFollowups } from './followups.mjs';
import { canResearchWith, checkConnector, connectorCatalog, connectorDetails, connectorSpec, enableConnector, validatedConnectors, verifyConnectorTools } from './connectors.mjs';
import { ATTACHMENT_IMAGE_TYPE, MAX_ATTACHMENT_BYTES, MAX_WORKSPACE_ATTACHMENT_BYTES, prepareAttachment } from './agent-attachments.mjs';
import { ATTACHMENT_FOLDER_TYPE } from './attachment-contract.mjs';
import { completeConnectorAuthorization, disconnectConnector, oauthBrowserCookie, oauthCookieOptions,
  startConnectorAuthorization } from './connector-oauth.mjs';

const pool=database();
const {revision:schemaRevision}=await readSchema();
const devMode=process.argv.includes('--dev');
const webDirectory=resolve('dist');
const site=express();
site.disable('x-powered-by');
const apiPort=Number(process.env.PORT || workbench.port || 3000);
const customDomainConfig=domainConfig(process.env);
const hosted=hostedAddresses({pool,workbench,preview:previewOrigin,releaseOrigin,releaseUrl,hostedReleaseUrl,projectFor,requireStudio,throttle});
const domains=projectDomains({pool,config:customDomainConfig,studio:workbench,preview:previewOrigin,appDomain,apiPort,
  hosted,requireStudio,projectFor,throttle});
const runtimeMonitor=runtimeObserver(pool);
const cookieName=production?'__Host-atoms-session':'atoms-session';
const limits=new Map();
const runtimeTiming=process.env.ATOMS_RUNTIME_TIMING === '1';
const previewTtl=Number(process.env.ATOMS_PREVIEW_TTL_SECONDS||900);
if (!Number.isInteger(previewTtl) || previewTtl<1 || previewTtl>3600) throw new Error('预览 TTL 配置无效');
const joinRead=readFlights();
const github=githubSourceClient();
let authInProgress=0;
let exportsInProgress=0;
let attachmentsInProgress=0;
let importsInProgress=0;
const dummyHash=await argon2.hash(randomBytes(24));
async function audience(req) {
  const host=req.headers.host;
  if (host===workbench.host) return {key:'studio',origin:workbench.origin};
  if (host===previewOrigin.host) return {key:'preview',origin:previewOrigin.origin};
  if (releaseOrigin && host===releaseOrigin.host) {
    if (['GET','HEAD'].includes(req.method) && (req.path.startsWith('/assets/')||req.path==='/favicon.svg')) {
      return {key:'assets',origin:releaseOrigin.origin};
    }
    const match=/^\/app\/([a-z0-9-]{6,38})(?=\/|$)/.exec(req.path);
    if (match) {
      const [prefix,label]=match;
      const candidate=/^p-([a-f0-9-]{36})$/.exec(label)?.[1];
      const scope=isId(candidate)?{key:candidate,origin:releaseOrigin.origin}:await hosted.route(host,label);
      if(scope)return {...scope,prefix};
    }
    throw new Problem(404,'站点不可访问');
  }
  const candidate=/^p-([a-f0-9-]{36})\./.exec(host || '')?.[1];
  if(!releaseOrigin && isId(candidate)){
    const url=new URL(releaseUrl(candidate));
    if(host===url.host)return {key:candidate,origin:url.origin};
  }
  const alias=await hosted.route(host)??await domains.route(host);
  if(alias)return alias;
  throw new Problem(404,'站点不可访问');
}
const scopedCookie=req=>req.scope?.prefix?(production?'__Secure-atoms-app-session':'atoms-app-session'):cookieName;
function token(req,name=scopedCookie(req)) {
  return req.headers.cookie?.split(';').map(v=>v.trim()).find(v=>v.startsWith(name+'='))?.slice(name.length+1);
}
function throttle(key, max, duration) {
  const now=Date.now();
  if (limits.size>1000) for (const [id,x] of limits) if (x.until<=now) limits.delete(id);
  const slot=limits.get(key);
  if (!slot || slot.until<=now) {
    limits.set(key,{count:1,until:now+duration});
    return;
  }
  if (slot.count>=max) throw new Problem(429,'请求过于频繁，请稍后重试');
  slot.count++;
}
async function projectFor(req,id,db=pool,lock=false) {
  if (!isId(id)) throw new Problem(404,'项目不可访问');
  const {rows:[project]}=await db.query('SELECT * FROM projects WHERE id=$1 AND account_id=$2 AND deleted_at IS NULL'+(lock?' FOR UPDATE':''),[id,req.account]);
  if (!project) throw new Problem(404,'项目不可访问');
  return project;
}
function requireStudio(req,_res,next) {
  if (req.scope.key!=='studio') return next(new Problem(404,'该接口不可访问'));
  next();
}
function cookie(req, value, seconds) {
  return scopedCookie(req)+'='+value+'; Path='+(req.scope.prefix??'/')+'; HttpOnly; SameSite=Strict; Max-Age='+seconds+(production?'; Secure':'');
}

domains.mountIngress(site);
site.use(async(req,res,next)=>{
  req.requestId=randomUUID();
  res.set('X-Request-Id',req.requestId);
  res.set({'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY'});
  if (production) res.setHeader('Strict-Transport-Security','max-age=31536000');
  try {
    req.scope=await audience(req);
    if (req.scope.prefix) {
      const remainder=req.url.slice(req.scope.prefix.length);
      req.url=remainder.startsWith('/')?remainder:'/'+remainder;
    }
    if(req.scope.key==='preview' && !(req.method==='GET' && /^\/frames\/[0-9a-f-]+$/.test(req.path))) {
      throw new Problem(404,'预览站点只提供应用子文档');
    }
    if (!['GET','HEAD'].includes(req.method) && req.headers.origin!==req.scope.origin) {
      throw new Problem(403,'请求来源不受信任');
    }
    next();
  } catch(e) { next(e); }
});
site.use('/api',(_req,res,next)=>{res.set('Cache-Control','no-store');next();});
const normalBody=express.json({limit:'192kb'});
const editBody=express.json({limit:MAX_WORKSPACE_BYTES+128*1024});
const mediaRemakeBody=express.json({limit:mediaRemakeBodyLimit,inflate:false});
const projectDataBody=express.json({limit:'512kb',inflate:false});
const mediaConfig=loadMediaConfig();
const modelCatalog=loadModelCatalog();
let mediaBodies=0;
site.use('/api',(req,res,next)=>{
  if(req.method==='POST'&&/^\/projects\/[^/]+\/(?:edits|media-remakes|data)\/?$/i.test(req.path))return next();
  normalBody(req,res,next);
});

site.get('/health/live',(_req,res)=>res.set('Cache-Control','no-store').json({ok:true}));
site.get('/health/ready',async (_req,res)=>{
  const [db, runner, web] = await Promise.all([
    databaseReady(pool,schemaRevision).catch(()=>false),sandboxReady(),devMode||webBuildReady(webDirectory),
  ]);
  const ok=db&&runner&&web;
  res.set('Cache-Control','no-store').status(ok ? 200 : 503).json({ok});
});
site.get('/frames/:id',async(req,res)=>{
  if(req.scope.key!=='preview' || !isId(req.params.id)) throw new Problem(404,'预览不可访问');
  const {rows:[version]}=await pool.query(`SELECT v.artifact
    FROM preview_sessions p JOIN sessions s ON s.digest=p.session_digest
    JOIN projects pr ON pr.id=p.project_id AND pr.deleted_at IS NULL
    JOIN versions v ON v.id=p.version_id AND v.project_id=p.project_id
    WHERE p.id=$1 AND p.expires_at>now() AND s.expires_at>now()
    UNION ALL SELECT c.artifact FROM preview_sessions p JOIN sessions s ON s.digest=p.session_digest
    JOIN projects pr ON pr.id=p.project_id AND pr.deleted_at IS NULL
    JOIN race_candidates c ON c.id=p.race_candidate_id JOIN tasks t ON t.id=c.task_id AND t.project_id=p.project_id
    WHERE p.id=$1 AND p.temporary AND p.expires_at>now() AND s.expires_at>now() AND c.phase='ready' AND t.phase IN ('checking','succeeded')`,[req.params.id]);
  if(!version)throw new Problem(410,'预览已过期，请在工作台刷新','PREVIEW_EXPIRED');
  res.removeHeader('X-Frame-Options');
  res.set({'Content-Security-Policy':'frame-ancestors '+workbench.origin+'; sandbox allow-scripts',
    'Cache-Control':'no-store','Referrer-Policy':'no-referrer','Cross-Origin-Resource-Policy':'cross-origin'});
  res.type('html').send(documentFor(version.artifact,req.params.id,{path:requestedPage(req.query.page),previewConsole:true}));
});
site.post('/api/session',async (req,res)=>{
  throttle('login:'+req.socket.remoteAddress,10,60000);
  if (authInProgress>=3) throw new Problem(429,'登录请求过多');
  const {username,password}=req.body || {};
  if (typeof username!=='string' || typeof password!=='string' || username.length>100 || password.length>150) {
    throw new Problem(401,'账号或密码不正确');
  }
  let account;
  authInProgress++;
  try {
    const {rows}=await pool.query('SELECT id,password_hash FROM accounts WHERE username=$1',[username]);
    account=rows[0];
    const valid=await argon2.verify(account?.password_hash || dummyHash,password);
    if (!valid || !account) throw new Problem(401,'账号或密码不正确');
  } finally { authInProgress--; }
  if (req.scope.key!=='studio') {
    req.account=account.id;
    await projectFor(req,req.scope.key);
  }
  const raw=randomBytes(32).toString('hex');
  await pool.query("INSERT INTO sessions VALUES ($1,$2,$3,now()+interval '8 hours')",[digest(raw),account.id,req.scope.audience??req.scope.key]);
  await pool.query('DELETE FROM sessions WHERE expires_at<=now()');
  res.set('Set-Cookie',cookie(req,raw,28800)).json({ok:true});
});
site.use('/api',async (req,_res,next)=>{
  const raw=token(req);
  if (!raw || !/^[a-f0-9]{64}$/.test(raw)) throw new Problem(401,'请使用验收账号登录','SESSION_REQUIRED');
  req.sessionDigest=digest(raw);
  const authQueryStart=performance.now();
  const {rows:[found]}=await pool.query('SELECT account_id FROM sessions WHERE digest=$1 AND audience=$2 AND expires_at>now()',[req.sessionDigest,req.scope.audience??req.scope.key]);
  if (runtimeTiming) req.authQueryMs=performance.now()-authQueryStart;
  if (!found) throw new Problem(401,'验收会话已过期','SESSION_EXPIRED');
  req.account=found.account_id;
  next();
});
site.delete('/api/session',async (req,res)=>{
  await pool.query('DELETE FROM sessions WHERE digest=$1',[req.sessionDigest]);
  res.set('Set-Cookie',cookie(req,'',0)).json({ok:true});
});
site.get('/api/agent/operations',requireStudio,async(req,res)=>{
  const [status,runner]=await Promise.all([operationStatus(pool,req.account,schemaRevision),sandboxCapacity()]);
  res.json({...status,runner});
});
site.get('/api/bootstrap',async (req,res)=>{
  if (req.scope.key==='studio') {
    const [{rows},{rows:folders}]=await Promise.all([pool.query(`SELECT ${projectListFields}
      FROM projects p WHERE p.account_id=$1 AND p.archived_at IS NULL AND p.deleted_at IS NULL ORDER BY p.updated_at DESC,p.id DESC LIMIT 50`,[req.account]),
    pool.query('SELECT id,name FROM project_folders WHERE account_id=$1 ORDER BY created_at,id',[req.account])]);
    return res.json({mode:'studio',projects:await domains.preferredList(pool,rows),folders});
  }
  const project=await projectFor(req,req.scope.key);
  res.json({mode:'published',project:{id:project.id,name:project.name,version:project.published_version,generation:project.generation,
    paused:Boolean(project.published_paused_at)}});
});

site.post('/api/project-folders',requireStudio,async(req,res)=>{
  const name=typeof req.body?.name==='string'?req.body.name.trim():'';
  if(!name || name.length>60)throw new Problem(422,'请输入 1 至 60 字的文件夹名称');
  const {rows:[folder]}=await pool.query(`INSERT INTO project_folders(id,account_id,name) VALUES($1,$2,$3)
    ON CONFLICT DO NOTHING RETURNING id,name`,[randomUUID(),req.account,name]);
  if(!folder)throw new Problem(409,'已有同名文件夹');
  res.status(201).json(folder);
});

site.patch('/api/projects/:id',requireStudio,async(req,res)=>{
  const {name,favorite,folderId}=req.body||{};
  const move=folderId!==undefined;
  if(name===undefined&&favorite===undefined&&!move)throw new Problem(422,'请选择要修改的项目属性');
  if(name!==undefined&&(typeof name!=='string'||!name.trim()||name.trim().length>80))throw new Problem(422,'请输入 1 至 80 字的项目名称');
  if(favorite!==undefined&&typeof favorite!=='boolean')throw new Problem(422,'收藏状态无效');
  if(move&&folderId!==null&&!isId(folderId))throw new Problem(422,'文件夹无效');
  const project=await transaction(pool,async db=>{
    if(folderId){
      const owned=await db.query('SELECT 1 FROM project_folders WHERE id=$1 AND account_id=$2 FOR KEY SHARE',[folderId,req.account]);
      if(!owned.rowCount)throw new Problem(404,'文件夹不可访问');
    }
    const owned=await projectFor(req,req.params.id,db,true);
    const {rows:[updated]}=await db.query(`UPDATE projects SET name=COALESCE($3,name),favorite=COALESCE($4,favorite),
      folder_id=CASE WHEN $5 THEN $6 ELSE folder_id END WHERE id=$1 AND account_id=$2
      RETURNING id,name,current_version,published_version,published_paused_at,generation,updated_at,folder_id,favorite,archived_at`,
    [owned.id,req.account,name?.trim()??null,favorite??null,move,folderId??null]);
    return updated;
  });
  res.json(project);
});
mountProjectOrganization(site,{pool,projectFor,requireStudio,throttle,preferredList:domains.preferredList});

site.get('/api/agent/schedules',requireStudio,async(req,res)=>{
  res.json({schedules:await listSchedules(pool,req.account)});
});
site.get('/api/agent/reminders',requireStudio,async(req,res)=>{
  res.json(await reminderInbox(pool,req.account,req.query.summary==='1'));
});
site.post('/api/agent/reminders/:id/read',requireStudio,async(req,res)=>{
  if(!isId(req.params.id))throw new Problem(404,'提醒不可访问');
  res.json(await readReminder(pool,req.account,req.params.id));
});
site.get('/api/agent/models',requireStudio,(_req,res)=>res.json(publicModels(modelCatalog)));
mountModelChecks(site,{pool,catalog:modelCatalog,requireStudio,throttle});

site.get('/api/agent/connectors',requireStudio,async(req,res)=>{
  res.json({connectors:await connectorCatalog(pool,req.account)});
});
site.get('/api/agent/connectors/:id',requireStudio,async(req,res)=>{
  res.json(await connectorDetails(pool,req.account,req.params.id));
});
site.post('/api/agent/connectors/:id/check',requireStudio,async(req,res)=>{
  throttle('connector-check:'+req.account,12,60000);
  res.json(await checkConnector(pool,req.account,req.params.id));
});
site.post('/api/agent/connectors/:id/authorization',requireStudio,async(req,res)=>{
  const spec=connectorSpec(req.params.id);
  if(!spec?.oauth)throw new Problem(404,'连接器账号授权不可用');
  throttle('connector-auth:'+req.account,10,60000);
  const attempt=await startConnectorAuthorization(pool,spec,req.account,req.sessionDigest);
  res.cookie(oauthBrowserCookie(spec.id),attempt.browser,oauthCookieOptions(spec));
  res.json({authorizationUrl:attempt.url});
});
site.get('/connectors/oauth/callback/:id',requireStudio,async(req,res)=>{
  res.set('Cache-Control','no-store');
  const spec=connectorSpec(req.params.id);
  if(!spec?.oauth)throw new Problem(404,'连接器账号授权不可用');
  let status='connected';
  try {
    await completeConnectorAuthorization(pool,spec,{state:req.query.state,code:req.query.code,
      browser:token(req,oauthBrowserCookie(spec.id)),denied:typeof req.query.error==='string'&&Boolean(req.query.error)},
    access=>verifyConnectorTools(spec,access));
  }catch(error){
    if(error instanceof Problem&&error.reason==='CONNECTOR_OAUTH_INVALID')throw error;
    status=error instanceof Problem&&error.reason==='CONNECTOR_OAUTH_DENIED'?'denied':'failed';
    if(!(error instanceof Problem))console.error('MCP 连接器授权保存失败');
  }
  const {maxAge:_ttl,...cookieOptions}=oauthCookieOptions(spec);
  res.clearCookie(oauthBrowserCookie(spec.id),cookieOptions);
  res.redirect(303,'/connectors/oauth/result/'+spec.id+'?status='+status);
});

const connectorResultScript=`try {
  const signals=new BroadcastChannel('atoms-connector-authorization');
  signals.postMessage({id:location.pathname.split('/').pop(),status:new URL(location.href).searchParams.get('status')});
  signals.close();
} catch {}`;
const connectorResultHash=createHash('sha256').update(connectorResultScript).digest('base64');
site.get('/connectors/oauth/result/:id',requireStudio,(req,res)=>{
  const status=req.query.status;
  if(!connectorSpec(req.params.id)?.oauth||!['connected','denied','failed'].includes(status))throw new Problem(404,'授权结果不可用');
  const message=status==='connected'?'连接器已连接':status==='denied'?'已取消连接器授权':'连接器授权未完成，请回工作台重试';
  res.set({'Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; base-uri 'none'; frame-ancestors 'none'; script-src 'sha256-"+connectorResultHash+"'"});
  res.type('html').send('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width">'+
    '<title>Atoms · 连接器授权</title><main><h1>'+message+'</h1><p>可以关闭此页，或返回工作台。</p><a href="/?view=resources">返回资源页</a></main>'+
    '<script>'+connectorResultScript+'</script></html>');
});
site.put('/api/agent/connectors/:id',requireStudio,async(req,res)=>{
  const {id}=req.params;
  if(!/^[a-z0-9-]{1,30}$/.test(id))throw new Problem(404,'连接器不可访问');
  const {connected}=req.body||{};
  if(typeof connected!=='boolean')throw new Problem(422,'请选择连接或断开');
  if(!connected){
    const revocation=await disconnectConnector(pool,connectorSpec(id),req.account,id);
    return res.json({connected:false,revocation});
  }
  const tools=await enableConnector(pool,req.account,id);
  res.json({connected:true,tools});
});

const resourceSummary='id,name,created_at,media_type,attachment_size,import_info,char_length(content) AS characters';
site.get('/api/design/themes',requireStudio,async(req,res)=>res.json(await listThemes(pool,req.account)));
site.get('/api/design/icons',requireStudio,(req,res)=>res.json(listVisualIcons(req.query)));
site.post('/api/design/themes',requireStudio,async(req,res)=>res.status(201).json(await createTheme(pool,req.account,req.body)));
site.put('/api/design/themes/:themeId',requireStudio,async(req,res)=>res.json(await updateTheme(pool,req.account,req.params.themeId,req.body)));
site.delete('/api/design/themes/:themeId',requireStudio,async(req,res)=>{
  await deleteTheme(pool,req.account,req.params.themeId,req.body);
  res.status(204).end();
});
site.get('/api/agent/resources',requireStudio,async(req,res)=>{
  let rows;
  if(req.query.ids!==undefined){
    const ids=typeof req.query.ids==='string'?req.query.ids.split(','):[];
    if(!ids.length||ids.length>3||ids.some(id=>!isId(id)))throw new Problem(422,'资料标识无效');
    ({rows}=await pool.query(`SELECT ${resourceSummary} FROM agent_resources
      WHERE account_id=$1 AND id=ANY($2::uuid[]) ORDER BY array_position($2::uuid[],id)`,[req.account,ids]));
  }else{
    const search=req.query.q??'';
    const type=req.query.type;
    if(typeof search!=='string'||search.length>100)throw new Problem(422,'资料搜索词无效');
    if(type!==undefined&&!['image','video'].includes(type))throw new Problem(422,'资料类型无效');
    const mediaType=type==='image'?ATTACHMENT_IMAGE_TYPE:type==='video'?ATTACHMENT_VIDEO_TYPE:null;
    ({rows}=await pool.query(`SELECT ${resourceSummary} FROM agent_resources
      WHERE account_id=$1 AND strpos(lower(name),lower($2))>0 AND ($3::text IS NULL OR media_type=$3)
      ORDER BY created_at DESC,id LIMIT 100`,[req.account,search.trim(),mediaType]));
  }
  res.json({resources:rows});
});
site.post('/api/agent/resources',requireStudio,async(req,res)=>{
  const {name,content}=req.body||{};
  if(typeof name!=='string'||!name.trim()||name.length>100||typeof content!=='string'||!content.trim()||content.length>16000||content.includes('\0')){
    throw new Problem(422,'资料需要名称及 1 至 16000 字的文本');
  }
  const {rows:[resource]}=await pool.query(`INSERT INTO agent_resources(id,account_id,name,content) VALUES($1,$2,$3,$4)
    RETURNING ${resourceSummary}`,[randomUUID(),req.account,name.trim(),content.trim()]);
  res.status(201).json(resource);
});
const attachmentBody=express.raw({type:'application/octet-stream',limit:MAX_ATTACHMENT_BYTES,inflate:false});
const videoBody=express.raw({type:'application/octet-stream',limit:MAX_VIDEO_UPLOAD_BYTES,inflate:false});
site.post('/api/agent/resources/files',requireStudio,(req,res,next)=>{
  throttle('attachment:'+req.account,16,60000);
  const kind=req.get('X-Atoms-Attachment-Kind')??'file';
  if(!['file','folder','video'].includes(kind))throw new Problem(422,'附件种类无效');
  if(!req.is('application/octet-stream')||(req.get('Content-Encoding')??'identity')!=='identity'){
    throw new Problem(415,'请直接上传附件文件');
  }
  if(attachmentsInProgress>=3)throw new Problem(429,'附件正在处理，请稍后重试');
  attachmentsInProgress++;
  res.once('close',()=>attachmentsInProgress--);
  return (kind==='video'?videoBody:attachmentBody)(req,res,next);
},async(req,res)=>{
  const kind=req.get('X-Atoms-Attachment-Kind')??'file';
  const controller=new AbortController();
  const disconnected=()=>{if(!res.writableEnded)controller.abort(new Problem(499,'上传已取消'));};
  res.once('close',disconnected);
  try{
    const file=await prepareAttachment(req.get('X-Atoms-Filename'),req.body,{folder:kind==='folder',video:kind==='video',signal:controller.signal});
    controller.signal.throwIfAborted();
    const {resource,created}=await transaction(pool,async db=>{
      await db.query('SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE',[req.account]);
      const {rows:[prior]}=await db.query(`SELECT ${resourceSummary} FROM agent_resources
        WHERE account_id=$1 AND upload_digest=$2`,[req.account,file.digest]);
      if(prior)return {resource:prior,created:false};
      const {rows:[{used}]}=await db.query('SELECT COALESCE(sum(attachment_size),0) AS used FROM agent_resources WHERE account_id=$1',[req.account]);
      if(Number(used)+file.size>MAX_WORKSPACE_ATTACHMENT_BYTES)throw new Problem(413,'工作区附件存储已满','ATTACHMENT_STORAGE_FULL');
      const {rows:[added]}=await db.query(`INSERT INTO agent_resources(id,account_id,name,content,media_type,attachment_size,image_bytes,upload_digest,
        import_info,original_bytes,video_bytes) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ${resourceSummary}`,
      [randomUUID(),req.account,file.name,file.content,file.mediaType,file.size,file.image,file.digest,file.importInfo??null,file.original??null,file.video??null]);
      return {resource:added,created:true};
    });
    res.status(created?201:200).json(resource);
  }finally{res.off('close',disconnected);}
});
site.get('/api/agent/resources/:id',requireStudio,async(req,res)=>{
  if(!isId(req.params.id))throw new Problem(404,'资料不可访问');
  const {rows:[resource]}=await pool.query(`SELECT ${resourceSummary},content FROM agent_resources WHERE id=$1 AND account_id=$2`,
    [req.params.id,req.account]);
  if(!resource)throw new Problem(404,'资料不可访问');
  res.json(resource);
});
site.get('/api/agent/resources/:id/image',requireStudio,async(req,res)=>{
  if(!isId(req.params.id))throw new Problem(404,'截图不可访问');
  const {rows:[resource]}=await pool.query(`SELECT image_bytes FROM agent_resources
    WHERE id=$1 AND account_id=$2 AND media_type=$3`,[req.params.id,req.account,ATTACHMENT_IMAGE_TYPE]);
  if(!resource?.image_bytes)throw new Problem(404,'截图不可访问');
  res.set('Cross-Origin-Resource-Policy','same-origin').type(ATTACHMENT_IMAGE_TYPE).send(resource.image_bytes);
});
site.get('/api/agent/resources/:id/video',requireStudio,async(req,res)=>{
  if(!isId(req.params.id))throw new Problem(404,'视频不可访问');
  const {rows:[resource]}=await pool.query(`SELECT video_bytes FROM agent_resources
    WHERE id=$1 AND account_id=$2 AND media_type=$3`,[req.params.id,req.account,ATTACHMENT_VIDEO_TYPE]);
  const bytes=resource?.video_bytes;
  if(!bytes)throw new Problem(404,'视频不可访问');
  res.set({'Cross-Origin-Resource-Policy':'same-origin','Accept-Ranges':'bytes'}).type(ATTACHMENT_VIDEO_TYPE);
  const range=req.range(bytes.length,{combine:true});
  if(range===-1||range===-2){res.status(416).set('Content-Range','bytes */'+bytes.length).end();return;}
  if(range?.type==='bytes'&&range.length===1){
    const {start,end}=range[0];
    res.status(206).set('Content-Range',`bytes ${start}-${end}/${bytes.length}`).send(bytes.subarray(start,end+1));
    return;
  }
  res.send(bytes);
});
site.get('/api/agent/resources/:id/download',requireStudio,async(req,res)=>{
  if(!isId(req.params.id))throw new Problem(404,'原文件不可访问');
  const {rows:[resource]}=await pool.query(`SELECT name,media_type,original_bytes,video_bytes FROM agent_resources
    WHERE id=$1 AND account_id=$2`,[req.params.id,req.account]);
  if(resource?.video_bytes){
    res.set('Cross-Origin-Resource-Policy','same-origin').attachment(resource.name.replace(/\.[^.]+$/,'.webm')).type(ATTACHMENT_VIDEO_TYPE).send(resource.video_bytes);
    return;
  }
  if(!resource?.original_bytes)throw new Problem(404,'原文件不可访问');
  const filename=resource.name+(resource.media_type===ATTACHMENT_FOLDER_TYPE?'.zip':'');
  res.set('Cross-Origin-Resource-Policy','same-origin').attachment(filename).type('application/octet-stream').send(resource.original_bytes);
});
async function resourceSnapshot(db,account,ids){
  if(!Array.isArray(ids)||ids.length>3||ids.some(id=>!isId(id))||new Set(ids).size!==ids.length){
    throw new Problem(422,'每项任务最多能引用三份资料');
  }
  if(!ids.length)return [];
  const {rows}=await db.query(`SELECT id,name,content,media_type,import_info FROM agent_resources WHERE account_id=$1 AND id=ANY($2::uuid[])
    ORDER BY array_position($2::uuid[],id)`,[account,ids]);
  if(rows.length!==ids.length)throw new Problem(404,'有资料已不可访问');
  return rows;
}

function requireResearchSources(workflow,context,connectors){
  if(workflow==='research'&&!context.some(item=>item.content?.trim()||/^(?:image|video)\//.test(item.media_type??''))&&
    !connectors.some(canResearchWith))throw new Problem(422,'请选择研究资料或已连接的只读检索工具','RESEARCH_SOURCE_REQUIRED');
}

async function scheduleInput(req,db=pool,retained){
  const {projectId,name,prompt,workflow='build',cron=null,timeZone='UTC',runAt,connectors=[],resources=[]}=req.body||{};
  if(typeof name!=='string'||!name.trim()||name.length>80||typeof prompt!=='string'||!prompt.trim()||prompt.length>8000||
    !['build','plan','ask','research','reminder'].includes(workflow)||typeof timeZone!=='string'||timeZone.length>80)throw new Problem(422,'定时任务信息不完整');
  try {new Intl.DateTimeFormat('en',{timeZone});}catch{throw new Problem(422,'时区无效');}
  const next=cron!==null?nextOccurrence(cron,timeZone):new Date(typeof runAt==='string'?runAt:'');
  if(!Number.isFinite(+next)||+next<=Date.now())throw new Problem(422,'请选择未来的执行时间');
  const timing=[name.trim(),prompt.trim(),workflow,cron?.trim()??null,timeZone,next];
  if(workflow==='reminder'){
    if(projectId!=null||!Array.isArray(connectors)||connectors.length||!Array.isArray(resources)||resources.length||req.body?.model!=null){
      throw new Problem(422,'提醒仅需名称、内容和执行时间');
    }
    return [null,...timing,[],'[]',null,null,{}];
  }
  await projectFor(req,projectId,db);
  const [connectorBindings,resourceContext]=await Promise.all([
    validatedConnectors(db,req.account,connectors),resourceSnapshot(db,req.account,resources),
  ]);
  const model=admitModel(modelCatalog,modelReference(req.body?.model),retained?.model_profile);
  checkModelResources(model,resourceContext);
  requireResearchSources(workflow,resourceContext,connectors);
  const team=workflowTeam(workflow,req.body?.teamMode,prompt,retained?.agent_team);
  return [projectId,...timing,connectors,JSON.stringify(resourceContext),model,team,connectorBindings];
}
site.post('/api/agent/schedules',requireStudio,async(req,res)=>{
  const schedule=await transaction(pool,async db=>{
    await db.query('SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE',[req.account]);
    const values=await scheduleInput(req,db);
    const {rows:[schedule]}=await db.query(`INSERT INTO agent_schedules(id,account_id,project_id,name,prompt,workflow,cron,time_zone,next_at,connector_ids,resource_context,model_profile,agent_team,connector_bindings)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,[randomUUID(),req.account,...values]);
    return schedule;
  });
  res.status(201).json(schedule);
});
site.put('/api/agent/schedules/:id',requireStudio,async(req,res)=>{
  if(!isId(req.params.id))throw new Problem(404,'定时任务不可访问');
  const schedule=await transaction(pool,async db=>{
    await db.query('SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE',[req.account]);
    const {rows:[previous]}=await db.query('SELECT project_id,model_profile,agent_team FROM agent_schedules WHERE id=$1 AND account_id=$2 FOR UPDATE',[req.params.id,req.account]);
    if(!previous)throw new Problem(404,'定时任务不可访问');
    if(previous.project_id)await projectFor(req,previous.project_id,db);
    const values=await scheduleInput(req,db,previous);
    const {rows:[updated]}=await db.query(`UPDATE agent_schedules SET project_id=$3,name=$4,prompt=$5,workflow=$6,cron=$7,time_zone=$8,
      next_at=$9,connector_ids=$10,resource_context=$11,model_profile=$12,agent_team=$13,connector_bindings=$14
      WHERE id=$1 AND account_id=$2 RETURNING id`,
    [req.params.id,req.account,...values]);
    return updated;
  });
  res.json(schedule);
});
site.patch('/api/agent/schedules/:id',requireStudio,async(req,res)=>{
  if(!isId(req.params.id))throw new Problem(404,'定时任务不可访问');
  const {enabled}=req.body||{};
  if(typeof enabled!=='boolean')throw new Problem(422,'请选择启用或暂停');
  await transaction(pool,async db=>{
    await db.query('SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE',[req.account]);
    const {rows:[schedule]}=await db.query(`SELECT project_id,cron,time_zone,next_at FROM agent_schedules
      WHERE id=$1 AND account_id=$2 FOR UPDATE`,[req.params.id,req.account]);
    if(!schedule)throw new Problem(404,'定时任务不可访问');
    if(schedule.project_id)await projectFor(req,schedule.project_id,db);
    let next=schedule.next_at;
    if(enabled&&(!next||next<=new Date())){
      if(!schedule.cron)throw new Problem(409,'该一次性任务已结束，请创建新的任务');
      next=nextOccurrence(schedule.cron,schedule.time_zone);
    }
    await db.query('UPDATE agent_schedules SET enabled=$2,next_at=$3 WHERE id=$1',[req.params.id,enabled,next]);
  });
  res.json({enabled});
});
site.get('/api/agent/schedules/:id/runs',requireStudio,async(req,res)=>{
  if(!isId(req.params.id))throw new Problem(404,'定时任务不可访问');
  const known=await pool.query(`SELECT 1 FROM agent_schedules s LEFT JOIN projects p ON p.id=s.project_id
    WHERE s.id=$1 AND s.account_id=$2 AND p.deleted_at IS NULL`,[req.params.id,req.account]);
  if(!known.rowCount)throw new Problem(404,'定时任务不可访问');
  res.json({runs:await scheduleHistory(pool,req.params.id)});
});

async function previousAdmission(db,account,key,fingerprint){
  const {rows:[prior]}=await db.query(`SELECT digest,project_id,task_id,false AS queued FROM request_keys WHERE account_id=$1 AND key=$2
    UNION ALL SELECT fingerprint,project_id,id,true FROM agent_followups WHERE account_id=$1 AND request_key=$2`,[account,key]);
  if(!prior)return null;
  if(prior.digest!==fingerprint)throw new Problem(409,'幂等键已用于其他操作');
  return {projectId:prior.project_id,taskId:prior.task_id,...(prior.queued?{queued:true}:{})};
}

async function activeTasks(db,account){
  const {rows:[{active}]}=await db.query(`SELECT count(*)::integer AS active FROM tasks t JOIN projects p ON p.id=t.project_id
    WHERE p.account_id=$1 AND t.phase NOT IN ('awaiting_approval','succeeded','failed','cancelled')`,[account]);
  return active;
}

async function submit(req,res,kind,existingId,original,repair) {
  const id=existingId || randomUUID();
  const key=req.get('idempotency-key');
  if (!isId(key)) throw new Problem(422,'请求缺少有效幂等键');
  const {baseVersion,generation}=req.body || {};
  const repairContext=repair??original?.repair_context??null;
  const requestedModel=kind==='build'?modelReference(req.body?.model):undefined;
  if(original&&repairContext&&original.base_version!==(baseVersion??null)){
    throw new Problem(409,'项目版本已变化，请在当前预览重新定位问题','REPAIR_TASK_STALE');
  }
  const prompt=req.body?.prompt ?? original?.prompt;
  const workflow=kind==='build'?(req.body?.workflow??original?.workflow??'build'):'build';
  const sameTeamRetry=original&&req.body?.teamMode===undefined&&req.body?.prompt===undefined;
  const team=kind==='build'?(sameTeamRetry?original.agent_team:
    workflowTeam(workflow,req.body?.teamMode??(original?original.agent_team?.mode??'engineer':undefined),prompt,original?.agent_team)):null;
  const targetVersion=original?.target_version ?? req.body?.targetVersion;
  if(req.body?.initialData!==undefined&&(kind!=='publish'||original))throw new Problem(422,'仅首次发布可以选择迁移开发数据');
  const initialData=kind==='publish'?initialDataSelection(original?.initial_data_selection??req.body?.initialData):null;
  const example=original?.example ?? req.body?.example ?? null;
  const queueIfBusy=req.body?.queueIfBusy??false;
  if(typeof queueIfBusy!=='boolean'||(queueIfBusy&&(kind!=='build'||!existingId||original))){
    throw new Problem(422,'只能为现有项目追加后续需求');
  }
  const sourcePatch=kind==='edit'?(req.body?.files??original?.source_patch):null;
  const tableInput=kind==='edit'?(req.body?.dataTables??original?.data_tables_patch):null;
  let tablePatch=null;
  const themeInput=req.body?.theme;
  if(themeInput!==undefined&&(original||!(kind==='edit'||kind==='build'&&!existingId&&!['ask','research'].includes(workflow)))){
    throw new Problem(422,'可在创建项目或编辑当前版本时应用主题');
  }
  const themeRef=themeInput===undefined?undefined:requestedTheme(themeInput);
  const editsTheme=kind==='edit'&&(themeRef!==undefined||original?.theme_selection!=null);
  let designPatch=null;
  let designMedia=[];
  let mediaKinds;
  if(kind==='edit'){
    const requestedDesign=req.body?.visualEdits??original?.visual_patch;
    if(tableInput!=null){
      if(sourcePatch!=null||requestedDesign!=null||editsTheme||!isId(baseVersion))throw new Problem(422,'请单独提交数据表结构变更');
      try{
        tablePatch=normalizeDataTables('data',tableInput);
        if(!Object.keys(tablePatch).length)throw new Error('请选择需要变更的数据表');
      }catch(error){throw new Problem(422,error.message,'DATA_TABLE_SCHEMA_INVALID');}
    }else if(editsTheme){
      if(sourcePatch!=null||requestedDesign!=null||!isId(baseVersion))throw new Problem(422,'请选择当前版本并单独应用主题');
    }else if(requestedDesign!=null){
      if(sourcePatch!=null||!isId(baseVersion))throw new Problem(422,'请选择当前版本并提交同一类型的改动');
      try{
        designPatch=visualPatch(requestedDesign);
        if(!original&&designPatch.some(edit=>edit.changes?.icon&&
          JSON.stringify(edit.changes.icon)!==JSON.stringify(catalogIcon(edit.changes.icon.name)))){
          throw new Error('请从图标库重新选择图标');
        }
      }
      catch(error){throw new Problem(422,error.message,'VISUAL_EDITS_INVALID');}
    }else if(!isId(baseVersion)||!sourcePatch||typeof sourcePatch!=='object'||Array.isArray(sourcePatch)||
      !Object.keys(sourcePatch).length||Object.keys(sourcePatch).length>MAX_WORKSPACE_FILES||Object.entries(sourcePatch).some(([key,value])=>
        (!workspacePath(key)&&!['html','css','js','backend'].includes(key))||(typeof value!=='string'&&value!==null))||
      Buffer.byteLength(JSON.stringify(sourcePatch))>MAX_WORKSPACE_BYTES)throw new Problem(422,'请选择当前版本并提交有效的源文件');
    if(original&&original.base_version!==baseVersion)throw new Problem(409,'当前版本已变化，请在最新源码中重新应用改动');
  }
  const legacyImages=req.body?.visualImages!==undefined;
  if(legacyImages||req.body?.visualMedia!==undefined){
    const media=legacyImages?req.body.visualImages:req.body.visualMedia;
    if(!designPatch||original||!media||typeof media!=='object'||Array.isArray(media)||(legacyImages&&req.body.visualMedia!==undefined)){
      throw new Problem(422,'可视化媒体引用无效');
    }
    try{mediaKinds=visualMediaEntries(designPatch);}
    catch(error){throw new Problem(422,error.message,'VISUAL_EDITS_INVALID');}
    designMedia=Object.entries(media).sort(([left],[right])=>left.localeCompare(right));
    if(designMedia.some(([hash,resource])=>!mediaKinds.has(hash)||!isId(resource)||(legacyImages&&mediaKinds.get(hash)!=='image'))){
      throw new Problem(422,'可视化媒体引用无效');
    }
  }
  if(!['build','plan','ask','research'].includes(workflow))throw new Problem(422,'未知 Agent 方式');
  const connectors=kind==='build'?(req.body?.connectors??original?.connector_ids??[]):[];
  if(!Array.isArray(connectors)||connectors.length>3||connectors.some(id=>typeof id!=='string'))throw new Problem(422,'连接器选择无效');
  const resources=kind==='build'?(req.body?.resources??original?.resources?.map(item=>item.id)??[]):[];
  if(!Array.isArray(resources)||resources.length>3||resources.some(id=>!isId(id))||new Set(resources).size!==resources.length){
    throw new Problem(422,'每项任务最多能引用三份资料');
  }
  if (example!==null && !['budget','temperature'].includes(example)) throw new Problem(422,'未知示例');
  if (existingId && !isId(existingId)) throw new Problem(404,'项目不可访问');
  if (kind==='build' && (typeof prompt!=='string' || !prompt.trim() || prompt.length>8000)) throw new Problem(422,'请输入 1 至 8000 字的需求');
  if (baseVersion!=null && !isId(baseVersion)) throw new Problem(422,'基础版本格式无效');
  if (['restore','publish','rollback'].includes(kind) && !isId(targetVersion)) throw new Problem(422,'请选择目标版本');
  const releasing=['publish','rollback','unpublish'].includes(kind);
  if (releasing && (!Number.isSafeInteger(generation) || generation<0)) throw new Problem(422,'发布状态已变化，请刷新');
  const fingerprint=digest(JSON.stringify({kind,existingId,prompt,baseVersion,targetVersion,generation,example,
    ...(initialData?{initialData}:{}),
    ...(workflow!=='build'?{workflow}:{}),...(connectors.length?{connectors}:{}),...(resources.length?{resources}:{}),
    ...(queueIfBusy?{queueIfBusy}:{}),
    ...(themeRef!==undefined?{theme:themeRef}:{}),
    ...(repairContext?{repair:repairContext}:{}),
    ...(requestedModel!==undefined?{model:requestedModel}:{}),
    ...(team?{team}:{}),
    ...(sourcePatch?{sourcePatch}:{}),...(designPatch?{designPatch}:{}),...(tablePatch?{tablePatch}:{}),
    ...(designMedia.length?legacyImages?{designImages:designMedia}:{designMedia}:{}),retryOf:original?.id}));
  const taskId=randomUUID();
  const result=await transaction(pool,async db=>{
    // Serialize admission before inserting rows that reference the account.
    await db.query('SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE',[req.account]);
    const prior=await previousAdmission(db,req.account,key,fingerprint);
    if(prior)return prior;
    const connectorBindings=await validatedConnectors(db,req.account,connectors,
      original&&req.body?.connectors===undefined?original.connector_bindings??{}:undefined);
    const resourceContext=await resourceSnapshot(db,req.account,resources);
    requireResearchSources(workflow,resourceContext,connectors);
    const model=kind==='build'?admitModel(modelCatalog,requestedModel,original?.model_profile):null;
    checkModelResources(model,resourceContext);
    const active=await activeTasks(db,req.account);
    const themeSelection=themeRef===undefined?(original?.theme_selection??null):{theme:await resolveTheme(db,req.account,themeRef)};
    let profile=example;
    let designAssets=original?.visual_assets??null;
    if (existingId) {
      const project=await projectFor(req,id,db,true);
      const presence=await queuePresence(db,id);
      if(queueIfBusy&&(presence.active||presence.waiting||active>=2)){
        await admitFollowup(db,{id:taskId,account:req.account,project:id,key,fingerprint,prompt:prompt.trim(),workflow,
          example,connectors,connectorBindings,resourceContext,model,team});
        return {projectId:id,taskId,queued:true};
      }
      if(active>=2)throw new Problem(429,'构建队列繁忙，请稍后重试');
      if(presence.active||presence.waiting)throw new Problem(409,'项目已有进行中或等待的任务');
      if (!releasing && project.current_version!==(baseVersion ?? null)) throw new Problem(409,'当前版本已变化，请刷新');
      if (releasing && project.generation!==generation) throw new Problem(409,'线上版本已变化，请刷新');
      if(initialData)await verifyInitialData(db,project,targetVersion,initialData);
      if((kind==='remix'||kind==='import'&&!original?.github_revision)&&project.current_version)throw new Problem(409,'新项目已经有可用版本');
      if(kind==='import'&&!original?.import_source)throw new Problem(409,'导入的源码已不可用');
      if(kind==='import'&&original.github_revision&&original.base_version!==project.current_version){
        throw new Problem(409,'工作台版本已变化，请重新获取仓库更新','GITHUB_PROJECT_CHANGED');
      }
      const sourceId=kind==='remix'||kind==='import'?null:kind==='edit'?project.current_version:targetVersion || project.current_version;
      if (sourceId) {
        const {rows:[source]}=await db.query(`SELECT t.example FROM versions v JOIN tasks t ON t.id=v.source_task
          WHERE v.project_id=$1 AND v.id=$2`,[id,sourceId]);
        if (!source) throw new Problem(404,'目标版本不可访问');
        profile=source.example ?? profile;
        if(kind==='edit'){
          if(designPatch){
            const {rows:[base]}=await db.query(`SELECT artifact->'visualEdits' AS edits,artifact->'visualAssets' AS assets,
              ARRAY(SELECT jsonb_object_keys(COALESCE(artifact->'pages','{}'::jsonb))) AS pages
              FROM versions WHERE project_id=$1 AND id=$2`,[id,sourceId]);
            if(designMedia.length){
              const {rows}=await db.query(`SELECT id,media_type,image_bytes,video_bytes FROM agent_resources
                WHERE account_id=$1 AND id=ANY($2::uuid[]) AND media_type=ANY($3::text[])`,
              [req.account,designMedia.map(([,resource])=>resource),[ATTACHMENT_IMAGE_TYPE,ATTACHMENT_VIDEO_TYPE]]);
              const owned=new Map(rows.map(row=>[row.id,row]));
              designAssets=Object.fromEntries(designMedia.map(([hash,resource])=>{
                const item=owned.get(resource);
                const video=mediaKinds.get(hash)==='video';
                const bytes=video?item?.video_bytes:item?.image_bytes;
                const type=video?ATTACHMENT_VIDEO_TYPE:ATTACHMENT_IMAGE_TYPE;
                if(!bytes||item.media_type!==type||createHash('sha256').update(bytes).digest('hex')!==hash){
                  throw new Problem(422,video?'可视化视频不可用':'可视化图片不可用',video?'VISUAL_VIDEO_UNAVAILABLE':'VISUAL_IMAGE_UNAVAILABLE');
                }
                return [hash,bytes.toString('base64')];
              }));
            }
            try{
              const edits=mergeVisualEdits(base.edits??[],designPatch,['/',...base.pages]);
              bindVisualAssets(edits,{...base.assets,...designAssets});
            }
            catch(error){throw new Problem(422,error.message,'VISUAL_EDITS_INVALID');}
          }else if(editsTheme){
            const {rows:[base]}=await db.query("SELECT artifact->'theme' AS theme FROM versions WHERE project_id=$1 AND id=$2",[id,sourceId]);
            if(canonicalJson(base.theme)===canonicalJson(themeSelection.theme))throw new Problem(409,'当前版本已使用该主题');
          }else{
            const {rows:[base]}=await db.query(
              "SELECT artifact->>'kind' AS kind,artifact->'workspace' AS workspace FROM versions WHERE project_id=$1 AND id=$2",[id,sourceId]);
            if(tablePatch){
              if(base.kind!=='data'||!base.workspace)throw new Problem(422,'当前版本没有可编辑的工作区数据表');
              const tables={...base.workspace.tables,...tablePatch};
              if(JSON.stringify(canonicalJson(tables))===JSON.stringify(canonicalJson(base.workspace.tables??{}))){
                throw new Problem(409,'表结构没有变化');
              }
              patchArtifactSource(base,{},{tables});
            }else patchArtifactSource(base,sourcePatch);
          }
        }
      }
      if (targetVersion) {
        if (kind==='restore' && targetVersion===project.current_version) throw new Problem(409,'该版本已经是工作台当前版本');
        if (kind==='rollback') {
          const known=await db.query('SELECT 1 FROM releases WHERE project_id=$1 AND version_id=$2 LIMIT 1',[id,targetVersion]);
          if (!known.rowCount) throw new Problem(409,'请选择曾上线的版本');
        }
      }
    } else {
      if(active>=2)throw new Problem(429,'构建队列繁忙，请稍后重试');
      const name=example==='budget'?'活动预算台':example==='temperature'?'温度换算器':prompt.trim().replace(/\s+/g,' ').slice(0,40);
      await db.query('INSERT INTO projects(id,account_id,name) VALUES($1,$2,$3)',[id,req.account,name]);
    }
    await db.query('INSERT INTO request_keys VALUES($1,$2,$3,$4,$5)',[req.account,key,fingerprint,id,taskId]);
    await db.query(`INSERT INTO tasks(id,project_id,kind,phase,prompt,base_version,target_version,expected_generation,example,retry_of,workflow,connector_ids,resource_context,source_patch,import_source,visual_patch,visual_assets,theme_selection,repair_context,model_profile,agent_team,data_tables_patch,connector_bindings,github_revision,initial_data_selection)
      VALUES($1,$2,$3,'accepted',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)`,[taskId,id,kind,typeof prompt==='string'?prompt.trim():null,baseVersion ?? null,targetVersion ?? null,generation ?? null,profile,original?.id ?? null,workflow,connectors,JSON.stringify(resourceContext),sourcePatch,kind==='import'?original.import_source:null,
      designPatch?JSON.stringify(designPatch):null,designAssets,themeSelection,repairContext,model,team,tablePatch,connectorBindings,kind==='import'?original.github_revision:null,initialData]);
    await db.query("INSERT INTO task_events(task_id,phase) VALUES($1,'accepted')",[taskId]);
    await db.query('INSERT INTO outbox(task_id) VALUES($1)',[taskId]);
    await db.query('UPDATE projects SET updated_at=now() WHERE id=$1',[id]);
    return {projectId:id,taskId};
  });
  res.status(202).json(result);
}

site.post('/api/projects',requireStudio,(req,res)=>submit(req,res,'build'));

async function startRace(req,res,existingId,repeat){
  const key=req.get('idempotency-key');
  const {baseVersion=null,prompt,models,preset='custom',creativity='balanced',example=null,connectors=[],resources=[],theme}=req.body??{};
  if(!isId(key)||typeof prompt!=='string'||!prompt.trim()||prompt.length>8000||prompt.includes('\0')||
    !['turbo','standard','custom'].includes(preset)||!['balanced','creative'].includes(creativity)||
    !Array.isArray(models)||models.length<2||models.length>4||baseVersion!==null&&(!existingId||!isId(baseVersion))||
    example!==null&&!['budget','temperature'].includes(example)||!Array.isArray(connectors)||connectors.length>3||
    !Array.isArray(resources)||resources.length>3){
    throw new Problem(422,'请输入竞赛需求并选择二至四个模型','RACE_REQUEST_INVALID');
  }
  const requested=models.map(modelReference);
  if(requested.some(item=>!item)||new Set(requested.map(item=>item.id)).size!==requested.length){
    throw new Problem(422,'每位候选方案需要不同的模型','RACE_MODELS_INVALID');
  }
  const themeRef=theme===undefined?undefined:requestedTheme(theme);
  if(existingId&&themeRef!==undefined)throw new Problem(422,'现有项目沿用当前版本的主题');
  const fingerprint=digest(JSON.stringify(['race',existingId,baseVersion,prompt.trim(),requested,preset,creativity,example,
    connectors,resources,themeRef,repeat?.id??null]));
  const result=await transaction(pool,async db=>{
    await db.query('SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE',[req.account]);
    const prior=await previousAdmission(db,req.account,key,fingerprint);
    if(prior)return prior;
    const [connectorBindings,resourceContext]=await Promise.all([
      validatedConnectors(db,req.account,connectors,repeat?repeat.connector_bindings??{}:undefined),resourceSnapshot(db,req.account,resources),
    ]);
    const profiles=requested.map(reference=>admitModel(modelCatalog,reference));
    profiles.forEach(model=>checkModelResources(model,resourceContext));
    if(await activeTasks(db,req.account)>=2)throw new Problem(429,'构建队列繁忙，请稍后重试');
    const projectId=existingId??randomUUID();
    let exampleMode=example;
    if(existingId){
      const project=await projectFor(req,existingId,db,true);
      if(project.current_version!==baseVersion)throw new Problem(409,'当前版本已变化，请重新发起竞赛','RACE_BASE_CHANGED');
      const presence=await queuePresence(db,existingId);
      if(presence.active||presence.waiting)throw new Problem(409,'请等当前项目任务完成后发起竞赛');
      if(baseVersion){
        const {rows:[base]}=await db.query(`SELECT t.example FROM versions v JOIN tasks t ON t.id=v.source_task
          WHERE v.project_id=$1 AND v.id=$2`,[projectId,baseVersion]);
        exampleMode=base?.example??example;
      }
    }else{
      await db.query('INSERT INTO projects(id,account_id,name) VALUES($1,$2,$3)',[projectId,req.account,prompt.trim().replace(/\s+/g,' ').slice(0,40)]);
    }
    const themeSelection=themeRef!==undefined?{theme:await resolveTheme(db,req.account,themeRef)}:repeat?.theme_selection??null;
    const taskId=randomUUID();
    await db.query('INSERT INTO request_keys VALUES($1,$2,$3,$4,$5)',[req.account,key,fingerprint,projectId,taskId]);
    await db.query(`INSERT INTO tasks(id,project_id,kind,phase,prompt,base_version,example,connector_ids,resource_context,theme_selection,retry_of,connector_bindings)
      VALUES($1,$2,'race','accepted',$3,$4,$5,$6,$7,$8,$9,$10)`,[taskId,projectId,prompt.trim(),baseVersion,exampleMode,connectors,
      JSON.stringify(resourceContext),themeSelection,repeat?.id??null,connectorBindings]);
    await db.query('INSERT INTO race_runs(task_id,preset,creativity) VALUES($1,$2,$3)',[taskId,preset,creativity]);
    for(const [position,model] of profiles.entries())await db.query('INSERT INTO race_candidates(id,task_id,position,model_profile) VALUES($1,$2,$3,$4)',
      [randomUUID(),taskId,position,model]);
    await db.query("INSERT INTO task_events(task_id,phase) VALUES($1,'accepted')",[taskId]);
    await db.query('INSERT INTO outbox(task_id) VALUES($1)',[taskId]);
    await db.query('UPDATE projects SET updated_at=now() WHERE id=$1',[projectId]);
    return {projectId,taskId};
  });
  res.status(202).json(result);
}

site.post('/api/projects/races',requireStudio,(req,res)=>startRace(req,res));
site.post('/api/projects/:id/races',requireStudio,(req,res)=>startRace(req,res,req.params.id));
site.get('/api/projects/:id/races/:raceId',requireStudio,async(req,res)=>{
  await projectFor(req,req.params.id);
  if(!isId(req.params.raceId))throw new Problem(404,'竞赛任务不可访问','RACE_UNAVAILABLE');
  const {rows:[run]}=await pool.query(`SELECT r.task_id,r.preset,r.creativity,r.applied_version,t.base_version,v.number AS base_number,
    adoption.race_candidate_id AS adopted_candidate,
    CASE WHEN t.cancel_requested_at IS NOT NULL AND t.phase NOT IN ('succeeded','failed','cancelled') THEN 'cancelling' ELSE t.phase END AS phase
    FROM race_runs r JOIN tasks t ON t.id=r.task_id LEFT JOIN versions v ON v.id=t.base_version
    LEFT JOIN versions picked ON picked.id=r.applied_version LEFT JOIN tasks adoption ON adoption.id=picked.source_task
    WHERE t.project_id=$1 AND t.id=$2`,[req.params.id,req.params.raceId]);
  if(!run)throw new Problem(404,'竞赛任务不可访问','RACE_UNAVAILABLE');
  const {rows:candidates}=await pool.query(`SELECT id,position,model_profile,artifact_hash,error,error_code,diagnostic,
    CASE WHEN phase NOT IN ('ready','failed','cancelled') AND $2='cancelled' THEN 'cancelled'
      WHEN phase NOT IN ('ready','failed','cancelled') AND $2='failed' THEN 'failed' ELSE phase END AS phase
    FROM race_candidates WHERE task_id=$1 ORDER BY position`,[run.task_id,run.phase]);
  res.json({...run,candidates});
});

async function applyRace(req,res,projectId,raceId,candidateId,retryOf=null){
  const key=req.get('idempotency-key');
  if(![projectId,raceId,candidateId,key].every(isId))throw new Problem(422,'请选择有效的竞赛候选');
  const fingerprint=digest(JSON.stringify(['race-apply',projectId,raceId,candidateId,retryOf]));
  const result=await transaction(pool,async db=>{
    await db.query('SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE',[req.account]);
    const prior=await previousAdmission(db,req.account,key,fingerprint);
    if(prior)return prior;
    const project=await projectFor(req,projectId,db,true);
    const {rows:[choice]}=await db.query(`SELECT source.base_version,source.example,r.applied_version,c.model_profile->>'label' AS label
      FROM race_runs r JOIN tasks source ON source.id=r.task_id JOIN race_candidates c ON c.task_id=r.task_id
      WHERE source.id=$1 AND source.project_id=$2 AND c.id=$3 AND source.phase='succeeded' AND c.phase='ready'`,[raceId,projectId,candidateId]);
    if(!choice)throw new Problem(409,'候选尚未通过检查或竞赛尚未结束','RACE_CANDIDATE_UNAVAILABLE');
    if(choice.applied_version)throw new Problem(409,'竞赛已选定候选方案','RACE_ALREADY_APPLIED');
    if(choice.base_version!==project.current_version)throw new Problem(409,'工作台已切换版本，请基于当前版本重新竞赛','RACE_BASE_CHANGED');
    const presence=await queuePresence(db,projectId);
    if(presence.active||presence.waiting||await activeTasks(db,req.account)>=2)throw new Problem(409,'请等待当前构建完成');
    const taskId=randomUUID();
    await db.query('INSERT INTO request_keys VALUES($1,$2,$3,$4,$5)',[req.account,key,fingerprint,projectId,taskId]);
    await db.query(`INSERT INTO tasks(id,project_id,kind,phase,prompt,base_version,example,race_candidate_id,retry_of)
      VALUES($1,$2,'race-apply','accepted',$3,$4,$5,$6,$7)`,[taskId,projectId,'采用 '+choice.label+' 的候选方案',choice.base_version,choice.example,candidateId,retryOf]);
    await db.query("INSERT INTO task_events(task_id,phase) VALUES($1,'accepted')",[taskId]);
    await db.query('INSERT INTO outbox(task_id) VALUES($1)',[taskId]);
    return {projectId,taskId};
  });
  res.status(202).json(result);
}
site.post('/api/projects/:id/races/:raceId/candidates/:candidateId/apply',requireStudio,(req,res)=>
  applyRace(req,res,req.params.id,req.params.raceId,req.params.candidateId));
const archiveBody=express.raw({type:'application/octet-stream',limit:MAX_PROJECT_IMPORT_BYTES,inflate:false});
function importSlot(req,res,next){
  throttle('project-import:'+req.sessionDigest,10,60000);
  if(importsInProgress>=2)throw new Problem(429,'项目包正在检查，请稍后重试');
  importsInProgress++;
  res.once('close',()=>importsInProgress--);
  next();
}
async function inspectDraft(req,res,load){
  const controller=new AbortController();
  const disconnected=()=>{if(!res.writableEnded)controller.abort(new Problem(499,'项目上传已取消'));};
  res.once('close',disconnected);
  try{
    const {filename,inspected}=await load(controller.signal);
    controller.signal.throwIfAborted();
    const draft=await transaction(pool,async db=>{
      const {rowCount}=await db.query('SELECT 1 FROM sessions WHERE digest=$1 AND expires_at>now() FOR UPDATE',[req.sessionDigest]);
      if(!rowCount)throw new Problem(401,'验收会话已过期','SESSION_EXPIRED');
      const {rows:[{pending}]}=await db.query(`SELECT count(*)::integer AS pending FROM project_import_drafts
        WHERE session_digest=$1 AND expires_at>now()`,[req.sessionDigest]);
      if(pending>=4)throw new Problem(429,'请先完成或取消当前的项目导入');
      const id=randomUUID();
      const {rows:[{expires_at}]}=await db.query(`INSERT INTO project_import_drafts(id,session_digest,filename,inspected,expires_at)
        VALUES($1,$2,$3,$4,now()+$5*interval '1 minute') RETURNING expires_at`,[id,req.sessionDigest,filename,inspected,projectImportDraftMinutes]);
      return {...importOptions(id,filename,inspected),expiresAt:expires_at};
    });
    res.status(201).json(draft);
  }finally{res.off('close',disconnected);}
}
site.post('/api/project-imports',requireStudio,importSlot,(req,res,next)=>{
  if(!req.is('application/octet-stream')||(req.get('Content-Encoding')??'identity')!=='identity')throw new Problem(415,'请直接上传 ZIP 项目包');
  return archiveBody(req,res,next);
},(req,res)=>inspectDraft(req,res,async signal=>({filename:importFilename(req.get('X-Atoms-Filename')),
  inspected:await inspectImport(req.body,signal)})));
site.post('/api/project-imports/github',requireStudio,importSlot,(req,res)=>inspectDraft(req,res,async signal=>{
  const {archive,filename,source}=await github.download(githubSource(req.body?.repository,req.body?.ref??''),signal);
  const inspected=await inspectImport(archive,signal);
  return {filename,inspected:{...inspected,projectName:source.name,github:source}};
}));
site.post('/api/projects/:id/github/pull',requireStudio,importSlot,(req,res)=>inspectDraft(req,res,async signal=>{
  const project=await projectFor(req,req.params.id);
  const {rows:[{github:origin}={}]}=await pool.query('SELECT github FROM project_imports WHERE project_id=$1',[project.id]);
  if(!origin?.tracking||!project.current_version)throw new Problem(409,'当前项目没有可获取更新的 GitHub 分支','GITHUB_NOT_TRACKING');
  const {active,waiting}=await queuePresence(pool,project.id);
  if(active||waiting)throw new Problem(409,'请等待当前项目任务完成');
  await requireGitHubPushIdle(pool,project.id);
  if(req.body?.baseVersion!==project.current_version)throw new Problem(409,'工作台版本已变化，请重新获取仓库更新','GITHUB_PROJECT_CHANGED');
  const version=await getArtifact(project.id,project.current_version);
  const address={...githubSource(`${origin.owner}/${origin.name}`,origin.ref),tracking:true};
  const {archive,filename,source}=await github.download(address,signal,origin);
  const inspected=repositoryUpdate(await inspectImport(archive,signal),version.artifact);
  if(inspected.kind!==version.artifact.kind)throw new Problem(422,'仓库更新改变了应用类型','GITHUB_KIND_CHANGED');
  const targetProject={id:project.id,baseVersion:project.current_version,priorRevision:origin.revision};
  return {filename,inspected:{...inspected,projectName:project.name,github:source,targetProject}};
}));
site.delete('/api/project-imports/:draft',requireStudio,async(req,res)=>{
  if(!isId(req.params.draft))throw new Problem(404,'项目导入请求不存在');
  await pool.query('DELETE FROM project_import_drafts WHERE id=$1 AND session_digest=$2',[req.params.draft,req.sessionDigest]);
  res.status(204).end();
});
site.post('/api/project-imports/:draft/confirm',requireStudio,async(req,res)=>{
  const draftId=req.params.draft;
  const key=req.get('idempotency-key');
  const name=typeof req.body?.name==='string'?req.body.name.trim():'';
  const {kind,entries,pages={},profile}=req.body??{};
  if(!isId(draftId)||!isId(key)||!name||name.length>80||name.includes('\0'))throw new Problem(422,'请输入 1 至 80 字的项目名称');
  const fingerprint=digest(JSON.stringify(canonicalJson(['import',draftId,name,kind,entries,pages,...(profile!==undefined?[profile]:[])])));
  const result=await transaction(pool,async db=>{
    await db.query('SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE',[req.account]);
    const prior=await previousAdmission(db,req.account,key,fingerprint);
    if(prior)return prior;
    if(await activeTasks(db,req.account)>=2)throw new Problem(429,'构建队列繁忙，请稍后重试');
    const {rows:[draft]}=await db.query(`SELECT filename,inspected FROM project_import_drafts
      WHERE id=$1 AND session_digest=$2 AND expires_at>now() FOR UPDATE`,[draftId,req.sessionDigest]);
    if(!draft)throw new Problem(404,'项目导入草稿已过期或不可访问，请重新上传','IMPORT_DRAFT_UNAVAILABLE');
    const {github:repository,targetProject}=draft.inspected;
    const source=importSource(draft.inspected,{kind,entries,pages,profile});
    const projectId=targetProject?.id??randomUUID(),taskId=randomUUID();
    if(targetProject){
      const project=await projectFor(req,projectId,db,true);
      const {rows:[{github:linked}={}]}=await db.query('SELECT github FROM project_imports WHERE project_id=$1',[projectId]);
      if(project.current_version!==targetProject.baseVersion||linked?.id!==repository.id||linked.revision!==targetProject.priorRevision){
        throw new Problem(409,'预检后项目或仓库记录已变化，请重新获取仓库更新','GITHUB_PROJECT_CHANGED');
      }
      if(kind!==draft.inspected.kind)throw new Problem(422,'仓库更新需保留当前应用类型','GITHUB_KIND_CHANGED');
      const {active,waiting}=await queuePresence(db,projectId);
      if(active||waiting)throw new Problem(409,'请等待当前项目任务完成');
      await requireGitHubPushIdle(db,projectId);
    }else{
      await db.query('INSERT INTO projects(id,account_id,name) VALUES($1,$2,$3)',[projectId,req.account,name]);
      await db.query(`INSERT INTO project_imports(project_id,filename,format,source_project_name,source_version_number,source_hash,github)
        VALUES($1,$2,$3,$4,$5,$6,$7)`,[projectId,draft.filename,draft.inspected.format,draft.inspected.projectName,
        draft.inspected.versionNumber,draft.inspected.sourceHash,repository?{...repository,revision:null}:null]);
    }
    const storageBuckets=draft.inspected.storageBuckets??[];
    if(!targetProject&&storageBuckets.length)await db.query(`INSERT INTO app_file_buckets(id,project_id,name)
      SELECT gen_random_uuid(),$1,name FROM unnest($2::text[]) name ON CONFLICT(project_id,name) DO NOTHING`,
      [projectId,storageBuckets]);
    const candidate=targetProject&&storageBuckets.length?{...source,importStorageBuckets:storageBuckets}:source;
    await db.query(`INSERT INTO tasks(id,project_id,kind,phase,import_source,base_version,github_revision,prompt)
      VALUES($1,$2,'import','accepted',$3,$4,$5,$6)`,[taskId,projectId,candidate,targetProject?.baseVersion??null,
      repository?.revision??null,repository?`${targetProject?'获取':'导入'} GitHub 源码 ${repository.revision.slice(0,8)}`:null]);
    await db.query('INSERT INTO request_keys VALUES($1,$2,$3,$4,$5)',[req.account,key,fingerprint,projectId,taskId]);
    await db.query("INSERT INTO task_events(task_id,phase) VALUES($1,'accepted')",[taskId]);
    await db.query('INSERT INTO outbox(task_id) VALUES($1)',[taskId]);
    await db.query('DELETE FROM project_import_drafts WHERE id=$1',[draftId]);
    return {projectId,taskId};
  });
  res.status(202).json(result);
});
async function remixSource(db,req,version,selection,lock=false){
  const original=await projectFor(req,req.params.id,db,lock);
  if(selection==='published'&&original.published_version!==version){
    throw new Problem(409,'源项目的线上版本已变化，请重新选择','REMIX_RELEASE_CHANGED');
  }
  const {rows:[source]}=await db.query(`SELECT v.number,v.artifact->>'kind' AS application_kind,t.example
    FROM versions v JOIN tasks t ON t.id=v.source_task WHERE v.project_id=$1 AND v.id=$2`,[original.id,version]);
  if(!source)throw new Problem(404,'来源版本不可访问');
  const environment=selection==='published'?'published':original.current_version===version?'preview':null;
  return {original,source,environment,canCopyData:Boolean(environment)&&['budget','data'].includes(source.application_kind)};
}

site.get('/api/projects/:id/remix-options',requireStudio,async(req,res)=>{
  const {version,selection='version'}=req.query;
  if(!isId(version)||!['version','published'].includes(selection))throw new Problem(422,'请选择要复用的版本');
  const {original,source,canCopyData}=await remixSource(pool,req,version,selection);
  res.json({projectId:original.id,projectName:original.name,versionId:version,versionNumber:source.number,selection,canCopyData});
});
site.post('/api/projects/:id/remixes',requireStudio,async(req,res)=>{
  const sourceId=req.params.id;
  const key=req.get('idempotency-key');
  const {version,selection='version',copyData=false}=req.body??{};
  const name=typeof req.body?.name==='string'?req.body.name.trim():'';
  if(!isId(sourceId)||!isId(version)||!isId(key)||!name||name.length>80||name.includes('\0')||
    !['version','published'].includes(selection)||typeof copyData!=='boolean'){
    throw new Problem(422,'请选择要复用的版本并输入 1 至 80 字的新项目名称');
  }
  const fingerprint=digest(JSON.stringify(['remix',sourceId,version,selection,name,copyData]));
  const result=await transaction(pool,async db=>{
    await db.query('SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE',[req.account]);
    const prior=await previousAdmission(db,req.account,key,fingerprint);
    if(prior)return prior;
    if(await activeTasks(db,req.account)>=2)throw new Problem(429,'构建队列繁忙，请稍后重试');
    const {original,source,environment,canCopyData}=await remixSource(db,req,version,selection,true);
    if(copyData&&!canCopyData){
      throw new Problem(409,'此版本没有可复制的数据环境','REMIX_DATA_UNAVAILABLE');
    }
    const projectId=randomUUID(),taskId=randomUUID();
    await db.query('INSERT INTO projects(id,account_id,name) VALUES($1,$2,$3)',[projectId,req.account,name]);
    await db.query(`INSERT INTO project_remixes(project_id,source_project_id,source_version_id,source_name,source_environment,copied_data)
      VALUES($1,$2,$3,$4,$5,$6)`,[projectId,sourceId,version,original.name,environment,copyData]);
    if(copyData)await db.query(`INSERT INTO app_data(project_id,environment,revision,rows)
      SELECT $1,'preview',0,rows FROM app_data WHERE project_id=$2 AND environment=$3`,[projectId,sourceId,environment]);
    await db.query(`INSERT INTO tasks(id,project_id,kind,phase,target_version,example) VALUES($1,$2,'remix','accepted',$3,$4)`,
      [taskId,projectId,version,source.example]);
    await db.query('INSERT INTO request_keys VALUES($1,$2,$3,$4,$5)',[req.account,key,fingerprint,projectId,taskId]);
    await db.query("INSERT INTO task_events(task_id,phase) VALUES($1,'accepted')",[taskId]);
    await db.query('INSERT INTO outbox(task_id) VALUES($1)',[taskId]);
    return {projectId,taskId};
  });
  res.status(202).json(result);
});
site.post('/api/projects/:id/builds',requireStudio,(req,res)=>submit(req,res,'build',req.params.id));
site.post('/api/projects/:id/repairs',requireStudio,async(req,res)=>{
  const project=await projectFor(req,req.params.id);
  const {previewId,sourceTask,entries,path,model}=req.body??{};
  if(isId(previewId)&&sourceTask===undefined){
    const page=requestedPage(path);
    const evidence=diagnosticEntries(entries).filter(entry=>['warn','error'].includes(entry.level));
    if(!evidence.length)throw new Problem(422,'请选择要修复的预览错误或警告','PREVIEW_ISSUE_REQUIRED');
    const {rows:[lease]}=await pool.query(`SELECT p.version_id,(v.artifact->'pages') ? $4 AS has_page
      FROM preview_sessions p JOIN versions v ON v.id=p.version_id AND v.project_id=p.project_id
      WHERE p.id=$1 AND p.project_id=$2 AND p.session_digest=$3 AND p.temporary IS FALSE AND p.expires_at>now()`,
    [previewId,project.id,req.sessionDigest,page]);
    if(!lease||lease.version_id!==project.current_version||(page!=='/'&&!lease.has_page)){
      throw new Problem(409,'请重新打开当前版本的预览再修复','REPAIR_PREVIEW_STALE');
    }
    req.body={baseVersion:lease.version_id,prompt:'修复 '+page+' 页面的预览问题',model};
    return submit(req,res,'build',project.id,undefined,{source:'preview',report:{path:page,stage:'runtime',entries:evidence}});
  }
  if(isId(sourceTask)&&previewId===undefined){
    const {rows:[failed]}=await pool.query(`SELECT id,base_version,diagnostic,example FROM tasks
      WHERE id=$1 AND project_id=$2 AND kind='build' AND phase='failed'`,[sourceTask,project.id]);
    const report=failed?.diagnostic&&diagnosticReport(failed.diagnostic,requestedPage(failed.diagnostic.path));
    if(!report)throw new Problem(404,'这个任务没有可修复的检查详情','TASK_ISSUE_UNAVAILABLE');
    if(failed.base_version!==project.current_version)throw new Problem(409,'项目版本已变化，请在当前预览重新定位问题','REPAIR_TASK_STALE');
    req.body={baseVersion:failed.base_version,example:failed.example,prompt:'修复 '+report.path+' 的构建问题',model};
    return submit(req,res,'build',project.id,undefined,{source:'candidate',taskId:failed.id,report});
  }
  throw new Problem(422,'请选择一条预览问题或一个失败的构建任务','REPAIR_ISSUE_REQUIRED');
});
site.post('/api/projects/:id/edits',requireStudio,editBody,(req,res)=>submit(req,res,'edit',req.params.id));
site.get('/api/projects/:id/media-remakes',requireStudio,async(req,res)=>{
  await projectFor(req,req.params.id);
  res.json(await mediaRemakeList(pool,req.account,req.params.id,req.query,mediaConfig));
});
site.post('/api/projects/:id/media-remakes',requireStudio,(req,res,next)=>{
  throttle('media-remake:'+req.account,12,60000);
  if(mediaBodies>=2)throw new Problem(429,'请等待正在提交的媒体文件','MEDIA_CAPACITY');
  mediaBodies++;
  res.once('close',()=>mediaBodies--);
  return mediaRemakeBody(req,res,next);
},async(req,res)=>{
  await projectFor(req,req.params.id);
  res.status(202).json(await enqueueMediaRemake(pool,req.account,req.params.id,req.get('idempotency-key'),req.body,mediaConfig));
});
site.post('/api/projects/:id/media-remakes/:job/retry',requireStudio,async(req,res)=>{
  throttle('media-remake:'+req.account,12,60000);
  await projectFor(req,req.params.id);
  res.status(202).json(await retryMediaRemake(pool,req.account,req.params.id,req.params.job,req.get('idempotency-key'),mediaConfig));
});
site.delete('/api/projects/:id/media-remakes/:job',requireStudio,async(req,res)=>{
  await projectFor(req,req.params.id);
  res.json(await requestMediaCancellation(pool,req.account,req.params.id,req.params.job));
});
site.post('/api/projects/:id/restores',requireStudio,(req,res)=>submit(req,res,'restore',req.params.id));
site.post('/api/projects/:id/releases',requireStudio,(req,res)=>{
  const {operation}=req.body || {};
  if (!['publish','rollback','unpublish'].includes(operation)) throw new Problem(422,'未知发布操作');
  return submit(req,res,operation,req.params.id);
});

site.put('/api/projects/:id/followups/order',requireStudio,async(req,res)=>{
  const {expected,order}=req.body||{};
  const valid=ids=>Array.isArray(ids)&&ids.length<=followupProjectLimit&&ids.every(isId)&&new Set(ids).size===ids.length;
  if(!valid(expected)||!valid(order)||expected.length!==order.length||order.some(id=>!expected.includes(id))){
    throw new Problem(422,'队列顺序无效');
  }
  await transaction(pool,async db=>{
    const project=await projectFor(req,req.params.id,db,true);
    await reorderFollowups(db,project.id,expected,order);
  });
  res.status(204).end();
});

async function changeFollowup(req,res,remove){
  const {followupId}=req.params;
  const {revision,prompt}=req.body||{};
  if(!isId(followupId))throw new Problem(404,'后续任务不可访问');
  if(!Number.isSafeInteger(revision)||revision<0||(!remove&&(typeof prompt!=='string'||!prompt.trim()||prompt.length>8000))){
    throw new Problem(422,'请选择有效的后续任务版本和需求');
  }
  const result=await transaction(pool,async db=>{
    const project=await projectFor(req,req.params.id,db,true);
    return modifyFollowup(db,project.id,followupId,revision,remove?null:prompt.trim());
  });
  res.json(result);
}
site.patch('/api/projects/:id/followups/:followupId',requireStudio,(req,res)=>changeFollowup(req,res,false));
site.delete('/api/projects/:id/followups/:followupId',requireStudio,(req,res)=>changeFollowup(req,res,true));
const taskFields=`t.id,t.kind,CASE WHEN t.cancel_requested_at IS NOT NULL AND t.phase NOT IN ('succeeded','failed','cancelled')
    THEN 'cancelling' ELSE t.phase END AS phase,t.prompt,t.output_version,t.target_version,t.error,t.failed_phase,
    t.retry_of,t.example,t.error_code,t.base_version,t.diagnostic,t.created_at,t.changed_at,t.workflow,t.plan,t.plan_approved_at,t.connector_ids,t.answer,t.answer_preview,t.model_profile,t.agent_team,t.active_agent,t.research_report,t.research_resource_id,t.race_candidate_id,
    (SELECT COALESCE(jsonb_agg(jsonb_build_object('agent',c.agent,'purpose',c.purpose,'answer',c.bundle->>'answer') ORDER BY c.created_at,c.agent),'[]'::jsonb)
      FROM agent_specialist_calls c WHERE c.task_id=t.id AND c.state='completed') AS specialist_replies,
    (t.repair_context IS NOT NULL) AS issue_repair,
    (t.visual_patch IS NOT NULL) AS visual_edit,(t.kind='edit' AND t.theme_selection IS NOT NULL) AS theme_edit,
    (SELECT jsonb_build_object('id',a.id,'name',a.connector_name,'tool',a.tool,'destination',a.destination,
      'arguments',a.arguments,'expires_at',a.expires_at) FROM agent_connector_actions a
      WHERE a.id=t.awaiting_tool_id AND a.task_id=t.id AND a.status='pending' AND t.phase='awaiting_approval') AS pending_action,
    EXISTS(SELECT 1 FROM agent_connector_actions a WHERE a.task_id=t.id AND a.status IN ('running','completed','unknown')) AS retry_blocked,
    (SELECT COALESCE(jsonb_agg(jsonb_build_object('id',f.id,'body',f.body,'created_at',f.created_at)
      ORDER BY f.created_at,f.id),'[]'::jsonb) FROM project_plan_feedback f WHERE f.task_id=t.id) AS feedbacks,
    (SELECT COALESCE(jsonb_agg(jsonb_build_object('id',entry->>'id','name',entry->>'name')), '[]'::jsonb)
      FROM jsonb_array_elements(t.resource_context) entry) AS resources`;
async function taskFor(req) {
  const {id,taskId}=req.params;
  await projectFor(req,id);
  if (!isId(taskId)) throw new Problem(404,'任务不可访问');
  const {rows:[task]}=await pool.query(`SELECT ${taskFields},t.source_patch,t.import_source,t.github_revision,t.visual_patch,t.visual_assets,t.theme_selection,
    t.repair_context,t.data_tables_patch,t.connector_bindings,t.initial_data_selection FROM tasks t WHERE t.id=$1 AND t.project_id=$2`,[taskId,id]);
  if (!task) throw new Problem(404,'任务不可访问');
  return task;
}
site.get('/api/projects/:id/tasks/:taskId',requireStudio,async(req,res)=>{
  const task=await taskFor(req);
  const after=req.query.after;
  if (after!==undefined && (typeof after!=='string' || !/^\d{1,18}$/.test(after))) throw new Problem(422,'事件游标无效');
  const [{rows:events},{rows:tools},{rows:actions},modelRequests]=await Promise.all([pool.query(
    'SELECT seq,phase,created_at,agent,detail FROM task_events WHERE task_id=$1 AND seq>$2 ORDER BY seq LIMIT 100',
    [task.id,after??'0']),pool.query(`SELECT id,connector_id,tool,status,created_at,finished_at
      FROM agent_tool_events WHERE task_id=$1 ORDER BY created_at,id`,[task.id]),pool.query(`SELECT id,connector_name,tool,status,created_at,finished_at
      FROM agent_connector_actions WHERE task_id=$1 ORDER BY sequence`,[task.id]),listModelRequests(pool,task.id)]);
  const {source_patch:_internal,import_source:_import,visual_patch:_visual,visual_assets:_images,theme_selection:_theme,
    repair_context:_repair,data_tables_patch:_tables,connector_bindings:_bindings,initial_data_selection:_initialData,...visible}=task;
  res.json({...visible,events,tools,actions,modelRequests});
});

function researchFilename(task){
  const title=task.research_report.title.replace(/[\\/:*?"<>|\x00-\x1f]/g,' ').trim().slice(0,80);
  return (title||'Iris 研究报告')+'.md';
}
site.get('/api/projects/:id/tasks/:taskId/research.md',requireStudio,async(req,res)=>{
  const task=await taskFor(req);
  if(task.phase!=='succeeded'||!task.research_report)throw new Problem(404,'研究报告不可用','RESEARCH_REPORT_UNAVAILABLE');
  res.attachment(researchFilename(task)).type('text/markdown').send(researchMarkdown(task.research_report));
});
site.post('/api/projects/:id/tasks/:taskId/research-resource',requireStudio,async(req,res)=>{
  const {id,taskId}=req.params;
  await projectFor(req,id);
  if(!isId(taskId))throw new Problem(404,'研究报告不可用','RESEARCH_REPORT_UNAVAILABLE');
  const resource=await transaction(pool,async db=>{
    await db.query('SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE',[req.account]);
    const {rows:[task]}=await db.query(`SELECT research_report,research_resource_id FROM tasks
      WHERE id=$1 AND project_id=$2 AND workflow='research' AND phase='succeeded' FOR UPDATE`,[taskId,id]);
    if(!task?.research_report)throw new Problem(404,'研究报告不可用','RESEARCH_REPORT_UNAVAILABLE');
    if(task.research_resource_id){
      const {rows:[existing]}=await db.query(`SELECT ${resourceSummary} FROM agent_resources WHERE account_id=$1 AND id=$2`,
        [req.account,task.research_resource_id]);
      if(existing)return existing;
    }
    const report=researchMarkdown(task.research_report);
    const original=Buffer.from(report);
    const {rows:[{used}]}=await db.query('SELECT COALESCE(sum(attachment_size),0) AS used FROM agent_resources WHERE account_id=$1',[req.account]);
    if(Number(used)+original.length>MAX_WORKSPACE_ATTACHMENT_BYTES)throw new Problem(413,'工作区附件存储已满','ATTACHMENT_STORAGE_FULL');
    const sections=[{label:'概要',offset:0},...[...report.matchAll(/^## (.+)$/gm)].map(match=>({label:match[1].slice(0,160),offset:match.index}))];
    const {rows:[added]}=await db.query(`INSERT INTO agent_resources(id,account_id,name,content,media_type,attachment_size,import_info,original_bytes)
      VALUES($1,$2,$3,$4,'text/markdown',$5,$6,$7) RETURNING ${resourceSummary}`,
    [randomUUID(),req.account,researchFilename(task),report,original.length,{files:1,truncated:false,sections},original]);
    await db.query('UPDATE tasks SET research_resource_id=$2 WHERE id=$1',[taskId,added.id]);
    return added;
  });
  res.json(resource);
});

site.post('/api/projects/:id/tasks/:taskId/plan',requireStudio,async(req,res)=>{
  const {id,taskId}=req.params;
  const {action,feedback=''}=req.body||{};
  if(!isId(taskId))throw new Problem(404,'任务不可访问');
  if(!['approve','revise'].includes(action)||typeof feedback!=='string'||feedback.length>2400||
    (action==='revise'&&!feedback.trim()))throw new Problem(422,'请输入有效的计划反馈');
  await transaction(pool,async db=>{
    await db.query('SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE',[req.account]);
    await projectFor(req,id,db,true);
    const {rows:[task]}=await db.query(`SELECT phase,plan,awaiting_tool_id FROM tasks WHERE id=$1 AND project_id=$2 FOR UPDATE`,[taskId,id]);
    if(!task)throw new Problem(404,'任务不可访问');
    if(task.phase!=='awaiting_approval'||task.awaiting_tool_id||!task.plan)throw new Problem(409,'计划状态已变化，请刷新');
    if(action==='approve'&&task.plan?.questions?.length&&!feedback.trim())throw new Problem(422,'请先回答计划中的问题');
    const {rows:[capacity]}=await db.query(`SELECT count(*)::integer AS active FROM tasks t JOIN projects p ON p.id=t.project_id
      WHERE p.account_id=$1 AND t.phase NOT IN ('awaiting_approval','succeeded','failed','cancelled')`,[req.account]);
    if(capacity.active>=2)throw new Problem(429,'构建队列繁忙，请稍后重试');
    await db.query(`UPDATE tasks SET phase='accepted',resumed_at=now(),changed_at=now(),plan_feedback=$2,
      plan_attempt=plan_attempt+CASE WHEN $3 THEN 0 ELSE 1 END,
      plan_approved_at=CASE WHEN $3 THEN now() ELSE NULL END WHERE id=$1`,[taskId,feedback.trim(),action==='approve']);
    if(feedback.trim())await db.query('INSERT INTO project_plan_feedback(id,project_id,task_id,body) VALUES($1,$2,$3,$4)',
      [randomUUID(),id,taskId,feedback.trim()]);
    await db.query('INSERT INTO task_events(task_id,phase) VALUES($1,$2)',[taskId,action==='approve'?'approved':'plan_revision']);
    await db.query(`INSERT INTO outbox(task_id) VALUES($1) ON CONFLICT(task_id) DO UPDATE SET
      available_at=now(),dispatched_at=NULL`,[taskId]);
  });
  res.status(202).json({projectId:id,taskId});
});
site.post('/api/projects/:id/tasks/:taskId/connector-actions/:actionId',requireStudio,async(req,res)=>{
  const {id,taskId,actionId}=req.params;
  if(!isId(taskId)||!isId(actionId))throw new Problem(404,'连接器写入请求不可访问');
  const {decision}=req.body??{};
  if(!['approve','decline'].includes(decision))throw new Problem(422,'请选择是否同意这项写入');
  await transaction(pool,async db=>{
    await db.query('SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE',[req.account]);
    await projectFor(req,id,db,true);
    const {rows:[task]}=await db.query(`SELECT phase,awaiting_tool_id FROM tasks WHERE id=$1 AND project_id=$2 FOR UPDATE`,[taskId,id]);
    if(!task)throw new Problem(404,'任务不可访问');
    if(task.phase!=='awaiting_approval'||task.awaiting_tool_id!==actionId){
      throw new Problem(409,'连接器请求状态已变化，请刷新','CONNECTOR_APPROVAL_CHANGED');
    }
    const {rows:[capacity]}=await db.query(`SELECT count(*)::integer AS active FROM tasks t JOIN projects p ON p.id=t.project_id
      WHERE p.account_id=$1 AND t.phase NOT IN ('awaiting_approval','succeeded','failed','cancelled')`,[req.account]);
    if(capacity.active>=2)throw new Problem(429,'构建队列繁忙，请稍后重试');
    const approved=decision==='approve';
    const result=await db.query(`UPDATE agent_connector_actions SET status=$3,decided_at=now()
      WHERE id=$1 AND task_id=$2 AND status='pending' AND expires_at>now()`,[actionId,taskId,approved?'approved':'declined']);
    if(!result.rowCount)throw new Problem(409,'连接器确认已过期或已处理','CONNECTOR_APPROVAL_CHANGED');
    await db.query("UPDATE tasks SET phase='accepted',resumed_at=now(),changed_at=now() WHERE id=$1",[taskId]);
    await db.query('INSERT INTO task_events(task_id,phase) VALUES($1,$2)',[taskId,approved?'tool_approved':'tool_declined']);
    await db.query(`INSERT INTO outbox(task_id) VALUES($1) ON CONFLICT(task_id) DO UPDATE SET
      available_at=now(),dispatched_at=NULL`,[taskId]);
  });
  res.status(202).json({projectId:id,taskId});
});
site.post('/api/projects/:id/tasks/:taskId/retry',requireStudio,async(req,res)=>{
  const original=await taskFor(req);
  if (!['failed','cancelled'].includes(original.phase)) throw new Problem(409,'只有失败或已停止的任务可以重试');
  if(original.retry_blocked)throw new Problem(409,'原任务曾执行外部写入。请先核对外部记录再发起新任务','CONNECTOR_ACTION_RETRY_BLOCKED');
  if(original.kind==='race'){
    const {rows:[race]}=await pool.query(`SELECT r.preset,r.creativity,jsonb_agg(c.model_profile ORDER BY c.position) AS models
      FROM race_runs r JOIN race_candidates c ON c.task_id=r.task_id WHERE r.task_id=$1 GROUP BY r.task_id`,[original.id]);
    if(!race)throw new Problem(404,'竞赛任务不可访问','RACE_UNAVAILABLE');
    req.body={...race,baseVersion:original.base_version,prompt:original.prompt,example:original.example,
      connectors:original.connector_ids,resources:original.resources.map(item=>item.id)};
    return startRace(req,res,req.params.id,original);
  }
  if(original.kind==='race-apply'){
    const {rows:[candidate]}=await pool.query('SELECT task_id FROM race_candidates WHERE id=$1',[original.race_candidate_id]);
    if(!candidate)throw new Problem(404,'竞赛候选不可访问');
    return applyRace(req,res,req.params.id,candidate.task_id,original.race_candidate_id,original.id);
  }
  return submit(req,res,original.kind,req.params.id,original);
});
const releasePageSize=50;

async function readReleasePage(db,projectId,before=null) {
  const {rows}=await db.query(`WITH timeline AS (
    SELECT project_id,generation,task_id,version_id,operation,created_at,initial_data FROM releases WHERE project_id=$1
    UNION ALL SELECT project_id,generation,NULL::uuid,version_id,operation,created_at,NULL::jsonb FROM release_availability_events WHERE project_id=$1
  ) SELECT r.generation,r.task_id,r.version_id,r.operation,r.created_at,r.initial_data,
    v.number AS version_number,prior.version_id AS previous_version_id,pv.number AS previous_version_number,
    CASE
      WHEN r.operation<>'publish' THEN r.operation
      WHEN prior.version_id IS NOT NULL THEN 'update'
      WHEN EXISTS (
        SELECT 1 FROM releases earlier
        WHERE earlier.project_id=r.project_id AND earlier.generation<r.generation AND earlier.operation='publish'
      ) THEN 'republish'
      ELSE 'first_publish'
    END AS action
    FROM timeline r
    LEFT JOIN timeline prior ON prior.project_id=r.project_id AND prior.generation=r.generation-1
    LEFT JOIN versions v ON v.project_id=r.project_id AND v.id=r.version_id
    LEFT JOIN versions pv ON pv.project_id=r.project_id AND pv.id=prior.version_id
    WHERE r.project_id=$1 AND ($2::integer IS NULL OR r.generation<$2)
    ORDER BY r.generation DESC LIMIT $3`,[projectId,before,releasePageSize+1]);
  const releases=rows.slice(0,releasePageSize);
  return {releases,nextReleaseBefore:rows.length>releasePageSize?releases.at(-1).generation:null};
}

async function readProjectSnapshot(req,read) {
  return transaction(pool,async db=>{
    // Keep the live pointer, transition state and history on one database snapshot.
    await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const project=await projectFor(req,req.params.id,db);
    return read(db,project);
  });
}

async function readReleaseTask(db,projectId) {
  const {rows:[task]}=await db.query(`SELECT ${taskFields},v.number AS target_version_number
    FROM tasks t
    LEFT JOIN LATERAL (SELECT version_id FROM releases WHERE project_id=t.project_id AND generation<=t.expected_generation
      ORDER BY generation DESC LIMIT 1) prior ON true
    LEFT JOIN versions v ON v.project_id=t.project_id AND v.id=COALESCE(t.target_version,prior.version_id)
    WHERE t.project_id=$1 AND t.kind IN ('publish','rollback','unpublish')
    ORDER BY t.created_at DESC,t.id DESC LIMIT 1`,[projectId]);
  return task??null;
}

site.get('/api/projects/:id/releases',requireStudio,async(req,res)=>{
  const before=req.query.before;
  if (before!==undefined && (typeof before!=='string' || !/^[1-9]\d{0,9}$/.test(before) || Number(before)>2147483647)) {
    throw new Problem(422,'发布记录游标无效');
  }
  res.json(await readProjectSnapshot(req,async(db,project)=>({
    generation:project.generation,publishedVersion:project.published_version,releaseUrl:await domains.preferred(db,project),
    ...await readReleasePage(db,project.id,before===undefined?null:Number(before)),
    releaseTask:await readReleaseTask(db,project.id),
  })));
});
site.get('/api/projects/:id/releases/initial-data',requireStudio,async(req,res)=>{
  if(!isId(req.query.version))throw new Problem(422,'请选择要发布的工作台版本');
  res.json(await readProjectSnapshot(req,(db,project)=>releaseDataOptions(db,project,req.query.version)));
});
site.patch('/api/projects/:id/availability',requireStudio,async(req,res)=>{
  throttle('app-availability:'+req.account,20,60000);
  const {paused,version,generation}=req.body??{};
  if(typeof paused!=='boolean'||!isId(version)||!Number.isSafeInteger(generation)||generation<1){
    throw new Problem(422,'请选择有效的线上运行状态和发布版本');
  }
  const operation=paused?'pause':'resume';
  const changed=()=>new Problem(409,'线上发布状态已变化，请刷新','RELEASE_CHANGED');
  const result=await transaction(pool,async db=>{
    const project=await projectFor(req,req.params.id,db,true);
    if(!project.published_version)throw new Problem(409,'请先发布应用','APP_UNPUBLISHED');
    if(project.published_version!==version)throw changed();
    const current={generation:project.generation,published_paused_at:project.published_paused_at};
    if(project.generation!==generation){
      if(project.generation===generation+1&&Boolean(project.published_paused_at)===paused){
        const prior=await db.query('SELECT 1 FROM release_availability_events WHERE project_id=$1 AND generation=$2 AND operation=$3',
          [project.id,project.generation,operation]);
        if(prior.rowCount)return current;
      }
      throw changed();
    }
    if(Boolean(project.published_paused_at)===paused)return current;
    const {rows:[live]}=await db.query(`SELECT artifact->'workspace'->'jobs' AS jobs FROM versions WHERE id=$1 AND project_id=$2`,
      [version,project.id]);
    if(!live)throw changed();
    const {rows:[updated]}=await db.query(`UPDATE projects SET published_paused_at=CASE WHEN $2 THEN now() ELSE NULL END,
      generation=generation+1,updated_at=now() WHERE id=$1 RETURNING generation,published_paused_at`,[project.id,paused]);
    await syncApplicationJobs(db,project.id,version,updated.generation,live.jobs??[],{paused});
    await db.query('INSERT INTO release_availability_events(project_id,generation,version_id,operation) VALUES($1,$2,$3,$4)',
      [project.id,updated.generation,version,operation]);
    return updated;
  });
  res.json(result);
});
site.get('/api/projects/:id/messages',requireStudio,async(req,res)=>{
  res.json(await readProjectSnapshot(req,(db,project)=>messageTimeline(db,project.id,req.query.q??'',req.query.before)));
});
site.get('/api/projects/:id/conversation',requireStudio,async(req,res)=>{
  res.json(await readProjectSnapshot(req,(db,project)=>conversationWindow(db,project.id,taskFields,req.query)));
});
site.get('/api/projects/:id',requireStudio,async(req,res)=>{
  res.json(await readProjectSnapshot(req,async(db,project)=>{
    const {rows:tasks}=await db.query(`SELECT ${taskFields} FROM tasks t WHERE t.project_id=$1
      ORDER BY t.created_at DESC,t.id DESC LIMIT $2`,[project.id,conversationPageSize+1]);
    const {rows:versions}=await db.query(`SELECT v.id,v.number,v.artifact_hash,v.restored_from,v.source_task,v.created_at,t.kind,t.prompt,t.github_revision,
      (v.thumbnail IS NOT NULL) AS has_thumbnail,
      source.number AS restored_from_number,(published.version_id IS NOT NULL) AS was_published
      FROM versions v JOIN tasks t ON t.id=v.source_task
      LEFT JOIN versions source ON source.project_id=v.project_id AND source.id=v.restored_from
      LEFT JOIN (SELECT DISTINCT version_id FROM releases WHERE project_id=$1 AND version_id IS NOT NULL) published
        ON published.version_id=v.id
      WHERE v.project_id=$1 ORDER BY v.number DESC`,[project.id]);
    const history=await readReleasePage(db,project.id);
    const releaseTask=await readReleaseTask(db,project.id);
    const {rows:[origin]}=await db.query(`SELECT r.source_project_id,r.source_version_id,r.source_name,r.source_environment,r.copied_data,
      v.number AS source_version_number FROM project_remixes r JOIN versions v ON v.id=r.source_version_id WHERE r.project_id=$1`,[project.id]);
    const {rows:[importOrigin]}=await db.query(`SELECT filename,format,source_project_name,source_version_number,source_hash,github,github_origin_only
      FROM project_imports WHERE project_id=$1`,[project.id]);
    const {rows:[templateOrigin]}=await db.query('SELECT template_id,template_name FROM project_template_origins WHERE project_id=$1',[project.id]);
    const platformUrl=await hosted.preferred(db,project);
    return {...project,tasks:tasks.slice(0,conversationPageSize),hasOlderTasks:tasks.length>conversationPageSize,
      versions,...history,releaseTask,remixOrigin:origin??null,importOrigin:importOrigin&&!importOrigin.github_origin_only?importOrigin:null,
      templateOrigin:templateOrigin??null,githubOrigin:importOrigin?.github??null,
      githubPushEnabled:Boolean((importOrigin?.format==='source'||importOrigin?.github?.createdHere)&&githubWrites.canPush(importOrigin.github)),
      githubCreateEnabled:githubCreation.enabled&&!importOrigin?.github,
      followups:await readFollowups(db,project.id),platformUrl,releaseUrl:await domains.preferred(db,project,platformUrl),
      domainsEnabled:Boolean(customDomainConfig)};
  }));
});

site.get('/api/projects/:id/versions/:version/thumbnail',requireStudio,async(req,res)=>{
  const project=await projectFor(req,req.params.id);
  if(!isId(req.params.version))throw new Problem(404,'版本缩略图不可用');
  const {rows:[{thumbnail}={}]}=await pool.query('SELECT thumbnail FROM versions WHERE id=$1 AND project_id=$2',
    [req.params.version,project.id]);
  if(!thumbnail||thumbnail[0]!==0xff||thumbnail[1]!==0xd8)throw new Problem(404,'版本缩略图不可用');
  res.type('jpeg').send(thumbnail);
});
site.post('/api/projects/:id/tasks/:taskId/cancel',requireStudio,async (req,res)=>{
  const project=await projectFor(req,req.params.id);
  if (!isId(req.params.taskId)) throw new Problem(404,'任务不可访问');
  const result=await transaction(pool,async db=>{
    const {rows:[task]}=await db.query(
      'SELECT phase,cancel_requested_at,lease_until>now() AS executing FROM tasks WHERE id=$1 AND project_id=$2 FOR UPDATE',
      [req.params.taskId,project.id]);
    if (!task) throw new Problem(404,'任务不可访问');
    if (finalPhases.includes(task.phase)) return task.phase;
    if (task.executing) {
      if (!task.cancel_requested_at) {
        await db.query('UPDATE tasks SET cancel_requested_at=now(),changed_at=now() WHERE id=$1',[req.params.taskId]);
        await db.query("INSERT INTO task_events(task_id,phase) VALUES($1,'cancelling')",[req.params.taskId]);
      }
      return 'cancelling';
    }
    await db.query("UPDATE tasks SET phase='cancelled',cancel_requested_at=COALESCE(cancel_requested_at,now()),changed_at=now(),lease=NULL,lease_until=NULL WHERE id=$1",[req.params.taskId]);
    await db.query(`UPDATE agent_connector_actions SET status='cancelled',finished_at=now()
      WHERE task_id=$1 AND status IN ('pending','approved')`,[req.params.taskId]);
    await db.query("INSERT INTO task_events(task_id,phase) VALUES($1,'cancelled')",[req.params.taskId]);
    return 'cancelled';
  });
  res.json({phase:result});
});

function executionProjection(column){
  return `jsonb_build_object('kind',${column}->'kind','backend',${column}->'backend','routes',${column}->'workspace'->'routes',
    'profile',${column}->'workspace'->'profile','tables',${column}->'workspace'->'tables','pythonDependencies',${column}->'toolchain'->'pythonDependencies') AS artifact`;
}
async function getArtifact(projectId,versionId,runtimeOnly=false) {
  if (!isId(versionId)) throw new Problem(404,'版本不可用');
  const projection=runtimeOnly?executionProjection('artifact'):'artifact';
  const {rows:[version]}=await pool.query('SELECT '+projection+',id,number,artifact_hash,created_at FROM versions WHERE id=$1 AND project_id=$2',[versionId,projectId]);
  if (!version) throw new Problem(404,'版本不可用');
  return version;
}
async function getRaceArtifact(projectId,candidateId,runtimeOnly=false){
  if(!isId(candidateId))throw new Problem(404,'竞赛候选不可访问','RACE_CANDIDATE_UNAVAILABLE');
  const projection=runtimeOnly?executionProjection('c.artifact'):'c.artifact';
  const {rows:[candidate]}=await pool.query(`SELECT ${projection},c.id,0 AS number,c.artifact_hash,c.changed_at AS created_at
    FROM race_candidates c JOIN tasks t ON t.id=c.task_id WHERE c.id=$1 AND t.project_id=$2 AND c.phase='ready'
    AND t.phase IN ('checking','succeeded')`,[candidateId,projectId]);
  if(!candidate)throw new Problem(404,'竞赛候选还不能预览','RACE_CANDIDATE_UNAVAILABLE');
  return candidate;
}
function requestedPage(value='/') {
  if(!applicationPath(value))throw new Problem(404,'当前版本没有这个页面','APP_PAGE_NOT_FOUND');
  return value;
}
function frame(artifact,path='/') {
  const channel=randomUUID();
  return {channel,document:documentFor(artifact,channel,{path}),path,pages:pagePaths(artifact)};
}

site.get('/api/projects/:id/versions/:version',requireStudio,async(req,res)=>{
  const project=await projectFor(req,req.params.id);
  const version=await getArtifact(project.id,req.params.version);
  res.json({...version,artifact:artifactSource(version.artifact),...frame(version.artifact)});
});
site.get('/api/projects/:id/versions/:version/export.zip',requireStudio,async(req,res)=>{
  const project=await projectFor(req,req.params.id);
  throttle('export:'+req.sessionDigest,8,60000);
  if(exportsInProgress>=2)throw new Problem(429,'项目导出繁忙，请稍后重试');
  exportsInProgress++;
  try {
    const [version,buckets]=await Promise.all([
      getArtifact(project.id,req.params.version),
      req.query.folder===undefined?pool.query('SELECT name FROM app_file_buckets WHERE project_id=$1 ORDER BY name',[project.id]):Promise.resolve({rows:[]}),
    ]);
    const archive=await exportProjectVersion(project,version,req.query.folder,buckets.rows.map(bucket=>bucket.name));
    const filename='atoms-'+project.id+'-v'+version.number+(req.query.folder!==undefined?'-folder':'')+'.zip';
    res.attachment(filename).type('application/zip').send(Buffer.from(archive));
  } finally {exportsInProgress--;}
});
site.post('/api/projects/:id/previews',requireStudio,async(req,res)=>{
  const project=await projectFor(req,req.params.id);
  const {version:target,candidate}=req.body??{};
  if(candidate!==undefined&&target!==undefined)throw new Problem(422,'请选择一个预览目标');
  const race=candidate!==undefined;
  const version=race?await getRaceArtifact(project.id,candidate):await getArtifact(project.id,target);
  const mode=race?'race':target===project.current_version?'current':'history';
  const id=await transaction(pool,async db=>{
    // Serialize leases for this session and cap its short-lived preview handles.
    await projectFor(req,project.id,db,true);
    const session=await db.query('SELECT 1 FROM sessions WHERE digest=$1 AND expires_at>now() FOR UPDATE',[req.sessionDigest]);
    if (!session.rowCount) throw new Problem(401,'验收会话已过期','SESSION_EXPIRED');
    await db.query('DELETE FROM preview_sessions WHERE session_digest=$1 AND expires_at<=now()',[req.sessionDigest]);
    const expired=await db.query(`SELECT id FROM preview_sessions WHERE session_digest=$1
      ORDER BY expires_at DESC OFFSET 23`,[req.sessionDigest]);
    if (expired.rowCount) await db.query('DELETE FROM preview_sessions WHERE id=ANY($1::uuid[])',[expired.rows.map(row=>row.id)]);
    const id=randomUUID();
    await db.query(`INSERT INTO preview_sessions(id,session_digest,project_id,version_id,expires_at,temporary,race_candidate_id)
      VALUES($1,$2,$3,$4,now()+$5*interval '1 second',$6,$7)`,[id,req.sessionDigest,project.id,race?null:target,previewTtl,mode!=='current',race?candidate:null]);
    return id;
  });
  res.status(201).json({...version,artifact:artifactSource(version.artifact),channel:id,src:new URL('/frames/'+id,previewOrigin).href,
    previewId:id,mode,expiresIn:previewTtl,path:'/',pages:pagePaths(version.artifact)});
});
site.delete('/api/previews/:sessionId',requireStudio,async(req,res)=>{
  if (!isId(req.params.sessionId)) throw new Problem(404,'预览不可访问');
  await pool.query('DELETE FROM preview_sessions WHERE id=$1 AND session_digest=$2',[req.params.sessionId,req.sessionDigest]);
  res.status(204).end();
});
site.post('/api/previews/:sessionId/requests',requireStudio,async(req,res)=>{
  if (!isId(req.params.sessionId)) throw new Problem(404,'预览不可访问');
  const {rows:[session]}=await pool.query(`SELECT id,project_id,version_id,race_candidate_id,temporary,temporary_revision,temporary_rows FROM preview_sessions
    WHERE id=$1 AND session_digest=$2 AND expires_at>now()`,[req.params.sessionId,req.sessionDigest]);
  if (!session) throw new Problem(410,'预览已过期，请重载','PREVIEW_EXPIRED');
  return runtime(req,res,session.project_id,req.body,session);
});

async function dataSnapshot(req,environment){
  if(!isId(req.params.id))throw new Problem(404,'项目不可访问');
  const {rows:[snapshot]}=await pool.query(`SELECT v.id AS version,v.number,p.generation,
    COALESCE(v.artifact->>'kind','unavailable') AS kind,
    COALESCE(v.artifact->'workspace'->'tables','{}'::jsonb) AS tables,
    (v.artifact->>'kind'='data' AND v.artifact ? 'workspace') AS schema_editable,
    CASE WHEN $3='preview' AND t.id IS NOT NULL THEN jsonb_build_object('id',t.id,'phase',t.phase,'error',t.error) END AS schema_task,
    CASE WHEN v.artifact->>'kind' IN ('budget','data') THEN COALESCE(d.rows,'[]'::jsonb) ELSE '[]'::jsonb END AS rows,
    CASE WHEN v.artifact->>'kind' IN ('budget','data') THEN COALESCE(d.revision,0) ELSE 0 END AS revision
    FROM projects p LEFT JOIN versions v ON v.project_id=p.id AND v.id=CASE WHEN $3='preview' THEN p.current_version ELSE p.published_version END
    LEFT JOIN app_data d ON d.project_id=p.id AND d.environment=$3
    LEFT JOIN LATERAL (SELECT id,phase,error FROM tasks WHERE project_id=p.id AND data_tables_patch IS NOT NULL AND $3='preview'
      ORDER BY created_at DESC,id DESC LIMIT 1) t ON true
    WHERE p.id=$1 AND p.account_id=$2 AND p.deleted_at IS NULL`,[req.params.id,req.account,environment]);
  if(!snapshot)throw new Problem(404,'项目不可访问');
  if(snapshot.kind==='data')snapshot.rows=visibleApplicationRows(snapshot.kind,snapshot.rows,snapshot.tables);
  return snapshot;
}

site.get('/api/projects/:id/data',requireStudio,async(req,res)=>{
  const environment=dataEnvironment(req.query.environment);
  res.json(await dataSnapshot(req,environment));
});
site.get('/api/projects/:id/data/export.csv',requireStudio,async(req,res)=>{
  throttle('data-export:'+req.sessionDigest,18,60000);
  const environment=dataEnvironment(req.query.environment);
  const snapshot=await dataSnapshot(req,environment);
  if(!['budget','data'].includes(snapshot.kind))throw new Problem(409,'当前环境没有可下载的数据');
  const csv=projectDataCsv(snapshot.kind,req.query.collection,snapshot.rows);
  res.attachment('atoms-'+environment+'-'+req.query.collection+'.csv').type('text/csv').send(csv);
});
site.post('/api/projects/:id/data',requireStudio,projectDataBody,async(req,res)=>{
  throttle('data-change:'+req.sessionDigest,24,60000);
  const project=await projectFor(req,req.params.id);
  const body=req.body??{};
  const {version,generation,revision}=body;
  const environment=dataEnvironment(body.environment);
  const key=req.get('Idempotency-Key');
  if(!isId(key)||!isId(version)||!Number.isSafeInteger(revision)||revision<0||
    (environment==='published'&&(!Number.isSafeInteger(generation)||generation<1))){
    throw new Problem(422,'请基于最新的数据版本提交');
  }
  const fingerprint=digest(JSON.stringify(['studio-data',body]));
  const checkVersion=latest=>{
    if(dataVersion(latest,environment)!==version||(environment==='published'&&latest.generation!==generation)){
      throw new Problem(409,'目标应用版本已变化，请刷新数据后再编辑','DATA_VERSION_CHANGED');
    }
  };
  const find=async db=>{
    const {rows:[existing]}=await db.query('SELECT digest,result FROM mutations WHERE project_id=$1 AND environment=$2 AND key=$3',
      [project.id,environment,key]);
    if(existing&&existing.digest!==fingerprint)throw new Problem(409,'保存请求已变化');
    return existing?.result;
  };
  checkVersion(project);
  const known=await find(pool);
  if(known)return res.json(known);
  const [{artifact},snapshot]=await Promise.all([
    getArtifact(project.id,version,true), readProjectData(pool,project.id,environment),
  ]);
  if(!['budget','data'].includes(artifact.kind))throw new Problem(409,'当前应用没有可编辑的持久化数据');
  if(snapshot.revision!==revision)throw new Problem(409,'已有新数据，请刷新后再保存','DATA_REVISION_CHANGED');
  const current=visibleApplicationRows(artifact.kind,snapshot.rows,artifact.tables);
  const plan=planDataChange(artifact.kind,current,body);
  const input=checkedApplicationRows(artifact.kind,plan.rows,artifact.tables);
  const result=await sandbox({artifact:executionArtifact(artifact),operation:'save',rows:current,input:{rows:input,revision}});
  const checked=validateDataChange(artifact.kind,plan,result);
  const rows=storedApplicationRows(artifact.kind,checked,snapshot.rows,artifact.tables);
  const committed=await transaction(pool,async db=>{
    checkVersion(await projectFor(req,project.id,db,true));
    const previous=await find(db);
    if(previous)return previous;
    const saved=await saveProjectData(db,project.id,environment,revision,rows);
    const receipt={revision:saved.revision};
    await db.query('INSERT INTO mutations(project_id,environment,key,digest,result) VALUES($1,$2,$3,$4,$5)',
      [project.id,environment,key,fingerprint,receipt]);
    return receipt;
  });
  res.json(committed);
});

mountApplicationStorage(site,{pool,projectFor,requireStudio,throttle});
mountApplicationJobs(site,{pool,projectFor,requireStudio,throttle});
mountStarterTemplates(site,{pool,requireStudio,throttle,activeTasks,previousAdmission});
const githubWrites=mountGitHubPush(site,{pool,requireStudio,projectFor,throttle});
const githubCreation=mountGitHubRepository(site,{pool,requireStudio,projectFor,throttle});
hosted.mount(site);
domains.mountAPI(site);
mountVersionCompare(site,{pool,requireStudio,projectFor,throttle});
site.get('/api/projects/:id/runtime-observation',requireStudio,async(req,res)=>{
  throttle('runtime-observation:'+req.account,30,60000);
  const project=await projectFor(req,req.params.id);
  res.json(await runtimeMonitor.read(project,req.query.scope??'current'));
});

site.get('/api/live/status',async(req,res)=>{
  if(req.scope.key==='studio')throw new Problem(404,'已发布应用不可访问');
  const project=await projectFor(req,req.scope.key);
  res.json({version:project.published_version,generation:project.generation,paused:Boolean(project.published_paused_at)});
});
site.get('/api/live',async(req,res)=>{
  if (req.scope.key==='studio') throw new Problem(404,'已发布应用不可访问');
  const started=performance.now();
  const project=await projectFor(req,req.scope.key);
  if(project.published_paused_at)throw pausedApplication();
  runtimeMonitor.track(req,res,project,'page',started);
  const version=await getArtifact(project.id,project.published_version);
  res.json({id:project.id,name:project.name,version:project.published_version,number:version.number,generation:project.generation,
    ...frame(version.artifact,requestedPage(req.query.page))});
});

site.post('/api/runtime/:id',async(req,res)=>{
  if (req.scope.key!==req.params.id) throw new Problem(404,'已发布应用不可访问');
  return runtime(req,res,req.params.id,req.body);
});
site.all(/^\/api\/app\/.+$/,async(req,res)=>{
  if(req.scope.key==='studio'||req.scope.key==='preview')throw new Problem(404,'已发布应用不可访问');
  const generation=req.get('X-Atoms-Generation');
  if(!generation||!/^\d{1,10}$/.test(generation))throw new Problem(422,'应用发布代次无效');
  const payload=req.body||{};
  let input=payload.input??{};
  if(req.method==='GET'){
    const value=req.query.input;
    if(value!==undefined){
      if(typeof value!=='string'||Buffer.byteLength(value)>8192)throw new Problem(422,'业务请求参数无效');
      try{input=JSON.parse(value);}catch{throw new Problem(422,'业务请求参数无效');}
    }
  }
  return runtime(req,res,req.scope.key,{operation:'route',route:{method:req.method,path:req.path.slice('/api/app'.length)},
    version:req.get('X-Atoms-Version'),generation:Number(generation),input,revision:payload.revision,key:req.get('Idempotency-Key')});
});

async function runtime(req,res,projectId,body={},lease) {
  throttle('runtime:'+req.sessionDigest,90,60000);
  const preview=Boolean(lease);
  const temporary=Boolean(lease?.temporary);
  const environment=preview?'preview':'published';
  const {generation,operation,input={},key}=body||{};
  const version=lease?.race_candidate_id??lease?.version_id??body?.version;
  if(!['read','save','route'].includes(operation)||!isId(version)||!input||typeof input!=='object'||Array.isArray(input)){
    throw new Problem(422,'应用请求格式不正确');
  }
  const queryStart=performance.now();
  const project=await projectFor(req,projectId);
  if(!preview&&project.published_paused_at)throw pausedApplication();
  const trace=preview?null:runtimeMonitor.track(req,res,project,operation,queryStart);
  const matches=p=>preview?p.current_version===version:(!p.published_paused_at&&p.published_version===version&&p.generation===generation);
  const changed=()=>new Problem(409,'版本已变化，请刷新',preview?'PREVIEW_CHANGED':'RELEASE_CHANGED');
  if(!temporary&&!matches(project))throw changed();
  const {artifact,artifact_hash:artifactHash}=await (lease?.race_candidate_id?getRaceArtifact(project.id,version,true):getArtifact(project.id,version,true));
  if(artifact.kind==='static')throw new Problem(422,'该应用没有业务数据');
  const custom=operation==='route'?matchApplicationRoute(artifact.routes,body.route,input):null;
  if(trace&&custom){trace.method=custom.route.method;trace.path=custom.route.path;}
  const readOnly=custom?custom.route.mode==='read':operation==='read';
  const current=temporary?{revision:lease.temporary_revision,rows:lease.temporary_rows}:await readProjectData(pool,project.id,environment);
  const visible=visibleApplicationRows(artifact.kind,current.rows,artifact.tables);
  const execute=(action,payload,observe)=>sandbox({artifact:executionArtifact(artifact),operation:action,
    rows:visible,input:payload,...(custom?{route:custom.route}:{})},observe).catch(error=>{
    if(preview||!(error instanceof Problem)||error.reason)throw error;
    const reason=error.status===429?'APP_RUNTIME_CAPACITY':error.status===422?'APP_EXECUTION_FAILED':'APP_RUNNER_UNAVAILABLE';
    throw new Problem(error.status,error.message,reason);
  });
  function validateResult(read){
    try{return read();}
    catch(error){
      if(preview||!(error instanceof Problem)||error.reason)throw error;
      throw new Problem(error.status,error.message,'APP_RUNTIME_OUTPUT');
    }
  }
  if(readOnly){
    const dataQueryMs=performance.now()-queryStart;
    const runnerStart=performance.now();
    const scope={session:req.sessionDigest,project:project.id,environment:temporary?'preview:'+lease.id:environment,version,
      generation:preview?null:project.generation,artifactHash,revision:current.revision,rows:current.rows,
      action:custom?{method:custom.route.method,path:custom.route.path,input:custom.input}:null};
    const flight=joinRead(scope,async()=>{
      let timing;
      try {
        const result=await execute('read',custom?.input??{},stats=>{timing=stats;});
        const payload=validateResult(()=>custom?validateApplicationResult(artifact.kind,custom.route,result):
          {rows:checkedApplicationRows(artifact.kind,result?.rows,artifact.tables)});
        return {response:{revision:current.revision,...payload},timing};
      } catch(error) {
        if(error instanceof Problem)error.runnerTiming=timing;
        throw error;
      }
    });
    function report(timing){
      if(runtimeTiming)res.setHeader('X-Atoms-Runtime-Timing',JSON.stringify({authQueryMs:req.authQueryMs,dataQueryMs,
        runnerMs:performance.now()-runnerStart,...timing,coalesced:flight.coalesced,outcome:flight.coalesced?'joined':timing?.outcome}));
    }
    const {response,timing}=await flight.result.catch(error=>{report(error.runnerTiming);throw error;});
    report(timing);
    return res.json(response);
  }
  const revision=custom?body.revision:input.revision;
  if(!isId(key)||!Number.isSafeInteger(revision)||revision<0)throw new Problem(422,'保存参数不正确');
  const normalized=custom?custom.input:{rows:checkedApplicationRows(artifact.kind,input.rows,artifact.tables),revision};
  const hash=digest(JSON.stringify(custom?{input:normalized,version,revision,method:custom.route.method,path:custom.route.path}:
    {input:normalized,version}));
  const find=async db=>{
    const {rows:[prior]}=temporary?
      await db.query('SELECT digest,result FROM preview_mutations WHERE preview_id=$1 AND key=$2',[lease.id,key]):
      await db.query('SELECT digest,result FROM mutations WHERE project_id=$1 AND environment=$2 AND key=$3',[project.id,environment,key]);
    if(prior&&prior.digest!==hash)throw new Problem(409,'保存请求已变化');
    return prior?.result;
  };
  const prior=await find(pool);
  if(prior)return res.json(prior);
  if(current.revision!==revision)throw new Problem(409,'已有新数据，请刷新后再保存');
  const result=await execute('save',normalized);
  const validated=validateResult(()=>custom?validateApplicationResult(artifact.kind,custom.route,result):{rows:applicationRows(artifact.kind,result?.rows)});
  const packedRows=validateResult(()=>storedApplicationRows(artifact.kind,validated.rows,current.rows,artifact.tables));
  const returnedRows=visibleApplicationRows(artifact.kind,packedRows,artifact.tables);
  const committed=await transaction(pool,async db=>{
    const latest=temporary?null:await projectFor(req,project.id,db,true);
    if(preview){
      const held=await db.query('SELECT 1 FROM preview_sessions WHERE id=$1 AND session_digest=$2 AND expires_at>now() FOR '+(temporary?'UPDATE':'SHARE'),
        [lease.id,req.sessionDigest]);
      if(!held.rowCount)throw new Problem(410,'预览已过期，请重载','PREVIEW_EXPIRED');
    }
    if(latest&&!matches(latest))throw changed();
    const previous=await find(db);
    if(previous)return previous;
    const updated=temporary?(await db.query(`UPDATE preview_sessions SET temporary_revision=temporary_revision+1,temporary_rows=$2
      WHERE id=$1 AND temporary_revision=$3 RETURNING temporary_revision AS revision,temporary_rows AS rows`,
    [lease.id,JSON.stringify(packedRows),revision])).rows[0]:await saveProjectData(db,project.id,environment,revision,packedRows);
    if(!updated)throw new Problem(409,'已有新数据，请刷新后再保存');
    const response=custom?{revision:updated.revision,data:validated.data}:{revision:updated.revision,rows:returnedRows};
    if(temporary){
      await db.query('INSERT INTO preview_mutations(preview_id,key,digest,result) VALUES($1,$2,$3,$4)',
        [lease.id,key,hash,response]);
      await db.query(`DELETE FROM preview_mutations WHERE preview_id=$1 AND ordinal IN
        (SELECT ordinal FROM preview_mutations WHERE preview_id=$1 ORDER BY ordinal DESC OFFSET 32)`,[lease.id]);
    }else{
      await db.query('INSERT INTO mutations(project_id,environment,key,digest,result) VALUES($1,$2,$3,$4,$5)',
        [project.id,environment,key,hash,response]);
    }
    return response;
  });
  res.json(committed);
}

site.use(async(req,_res,next)=>{
  if(req.method!=='GET'||['studio','preview'].includes(req.scope.key)||!applicationPath(req.path))return next();
  const deleted=await pool.query('SELECT 1 FROM projects WHERE id=$1 AND deleted_at IS NOT NULL',[req.scope.key]);
  if(deleted.rowCount)throw new Problem(404,'站点不可访问');
  next();
});
if (devMode) {
  const {createServer}=await import('vite');
  const vite=await createServer({server:{middlewareMode:true,allowedHosts:[workbench.hostname,'.'+appDomain]},appType:'spa'});
  site.use(vite.middlewares);
} else {
  site.use(express.static(webDirectory,{index:false}));
  site.get('/',(_req,res)=>res.sendFile(resolve(webDirectory,'index.html')));
  site.get(/^\//,(req,res,next)=>{
    if(!['studio','preview'].includes(req.scope.key)&&applicationPath(req.path))return res.sendFile(resolve(webDirectory,'index.html'));
    next();
  });
}
site.use((err,req,res,_next)=>{
  if(res.destroyed)return;
  if(res.headersSent){res.destroy();return;}
  const status=err instanceof Problem?err.status:err.code==='23505'?409:err.status===413?413:err.status===400?400:500;
  if(err instanceof Problem)req.runtimeReason=err.reason;
  if(status===500) console.error('API 请求失败');
  const message=err instanceof Problem?err.message:status===409?'项目已有进行中的任务':status===400?'请求内容无效':'请求暂不可用';
  res.status(status).json({message,code:err instanceof Problem&&err.reason?err.reason:'HTTP_'+status,requestId:req.requestId});
});
class ApiModule {
  async onApplicationShutdown(){await runtimeMonitor.stop();}
}
Module({})(ApiModule);
const api=await NestFactory.create(ApiModule,{logger:false,bodyParser:false});
api.use(site);
api.enableShutdownHooks();
await api.listen(apiPort,process.env.HOST || '127.0.0.1');
domains.startMaintenance();
console.log('Atoms API 已就绪。');
