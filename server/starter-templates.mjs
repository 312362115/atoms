import {readFile} from 'node:fs/promises';
import {documentFor,executionArtifact,pack} from './artifact.mjs';
import {digest,isId,Problem,transaction} from './db.mjs';
import {checkedApplicationRows,storedApplicationRows,visibleApplicationRows} from './application-data.mjs';
import {sandbox} from './sandbox-client.mjs';
import {randomUUID} from 'node:crypto';

const categories=[
  {id:'operations',name:'运营管理'},
  {id:'utilities',name:'实用工具'},
  {id:'collaboration',name:'团队协作'},
];
const common=await readFile(new URL('./starter-templates/ui.css',import.meta.url),'utf8');
const source=async file=>readFile(new URL('./starter-templates/'+file,import.meta.url),'utf8');
const definitions=[
  {id:'budget',name:'活动预算台',category:'operations',kind:'budget',example:'budget',
    description:'编辑活动支出，实时核对总额和分类小计。',
    style:'.metrics .metric:first-child{background:#194f3e;color:#fff;border-color:#194f3e}.metrics .metric:first-child span{color:#d5ebdf}.budget-row{margin-bottom:8px}.budget-row .bar{justify-content:space-between}'},
  {id:'inventory',name:'库存台账',category:'operations',kind:'data',
    description:'管理物料及库存数量，查看待补货品项。',
    style:':root{background:#f0f3fa;--ink:#182548;--sub:#495b78;--accent:#343cb1;--line:#d7dfed;color:var(--ink)}.metrics .metric:first-child{background:#202a60;border-color:#202a60;color:white}.metrics .metric:first-child span{color:#dce4ff}',
    tables:{inventory:[{name:'sku',type:'string',required:true,unique:true},{name:'name',type:'string',required:true},
      {name:'quantity',type:'integer',required:true},{name:'minimum',type:'integer',required:true,default:0}]}},
  {id:'temperature',name:'温度换算器',category:'utilities',kind:'static',example:'temperature',
    description:'把摄氏温度换算为华氏温度，支持小数和负数。',
    style:':root{background:#e8f0fa;--ink:#112742;--sub:#385b7c;--accent:#12669b;--line:#ccdfef;color:var(--ink)} main{width:min(720px,100%)}.panel .metric{background:#daeafa}.panel .metric strong{font-size:38px}'},
  {id:'checklist',name:'应用上线清单',category:'collaboration',kind:'data',
    description:'勾选发布前后的检查项，保存工作进度。',
    style:':root{background:#f6efe3;--ink:#3b291d;--sub:#72533e;--accent:#994617;--line:#e9d7c5;color:var(--ink)}.metrics .metric:first-child{background:#753c20;border-color:#753c20;color:#fff}.metrics .metric:first-child span{color:#ffded2}.check-item{display:flex;align-items:center;gap:10px;color:var(--ink)}.check-item input{width:18px;min-height:18px;accent-color:var(--accent)}',
    tables:{checklist:[{name:'done',type:'boolean',required:true,default:false}]}},
];
const backend="export function handle({operation,rows,input}){return {rows:operation==='read'?rows:input.rows};}";
const templates=new Map(await Promise.all(definitions.map(async item=>{
  const {id,name,category,kind,example,description,style,tables}=item;
  const [html,js]=await Promise.all([source(id+'.html'),source(id+'.js')]);
  const css=common+'\n'+style;
  const staticOnly=kind==='static';
  const workspace=pack({kind,workspace:{
    profile:staticOnly?'static-web-v1':'node-web-v1',
    entries:{html:'index.html',frontend:'app.js',styles:'style.css',backend:staticOnly?null:'backend.mjs'},
    files:{'index.html':html,'app.js':js,'style.css':css,...(staticOnly?{}:{'backend.mjs':backend})},
    ...(tables?{tables}:{}),
  }});
  const preview=pack({kind,html,js,css,backend:staticOnly?'':backend});
  return [id,{id,name,category,kind,example,description,workspace,preview,revision:digest(JSON.stringify(workspace))}];
})));

export const starterTemplates=()=>[...templates.values()];
const changed=()=>new Problem(410,'模板试用已结束或版本已更新，请重新打开','TEMPLATE_TRIAL_EXPIRED');

function templateFor(id){
  const entry=templates.get(id);
  if(!entry)throw new Problem(404,'模板不存在','TEMPLATE_NOT_FOUND');
  return entry;
}

async function trialFor(db,req,hold=false){
  if(!isId(req.params.trial))throw changed();
  const {rows:[trial]}=await db.query(`SELECT id,template_id,template_revision,revision,rows FROM template_trials
    WHERE id=$1 AND session_digest=$2 AND expires_at>now()${hold?' FOR UPDATE':''}`,[req.params.trial,req.sessionDigest]);
  const entry=templates.get(trial?.template_id);
  if(!entry||trial.template_revision!==entry.revision)throw changed();
  return {trial,entry};
}

export function mountStarterTemplates(site,{pool,requireStudio,throttle,activeTasks,previousAdmission}){
  site.get('/api/templates',requireStudio,async(req,res)=>{
    const {rows}=await pool.query('SELECT template_id FROM template_bookmarks WHERE account_id=$1',[req.account]);
    const bookmarks=new Set(rows.map(row=>row.template_id));
    res.json({categories,templates:starterTemplates().map(({id,name,description,kind,category})=>({
      id,name,description,kind,category,saved:bookmarks.has(id),cover:'/starter-templates/'+id+'.webp',
    }))});
  });
  site.put('/api/templates/:template/bookmark',requireStudio,async(req,res)=>{
    const {id}=templateFor(req.params.template);
    if(typeof req.body?.saved!=='boolean')throw new Problem(422,'请选择收藏状态');
    if(req.body.saved)await pool.query('INSERT INTO template_bookmarks(account_id,template_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[req.account,id]);
    else await pool.query('DELETE FROM template_bookmarks WHERE account_id=$1 AND template_id=$2',[req.account,id]);
    res.json({saved:req.body.saved});
  });
  site.post('/api/templates/:template/trials',requireStudio,async(req,res)=>{
    throttle('template-trial:'+req.sessionDigest,24,60000);
    const entry=templateFor(req.params.template);
    const id=randomUUID();
    await transaction(pool,async db=>{
      const held=await db.query('SELECT digest FROM sessions WHERE digest=$1 AND expires_at>now() FOR UPDATE',[req.sessionDigest]);
      if(!held.rowCount)throw new Problem(401,'验收会话已过期');
      await db.query('DELETE FROM template_trials WHERE session_digest=$1 AND expires_at<=now()',[req.sessionDigest]);
      await db.query(`DELETE FROM template_trials WHERE id IN (SELECT id FROM template_trials WHERE session_digest=$1
        ORDER BY expires_at DESC,id OFFSET 5)`,[req.sessionDigest]);
      await db.query(`INSERT INTO template_trials(id,template_id,template_revision,session_digest,expires_at)
        VALUES($1,$2,$3,$4,now()+interval '15 minutes')`,[id,entry.id,entry.revision,req.sessionDigest]);
    });
    res.status(201).json({trialId:id,channel:id,number:0,path:'/',pages:['/'],document:documentFor(entry.preview,id)});
  });
  site.delete('/api/template-trials/:trial',requireStudio,async(req,res)=>{
    if(isId(req.params.trial))await pool.query('DELETE FROM template_trials WHERE id=$1 AND session_digest=$2',[req.params.trial,req.sessionDigest]);
    res.status(204).end();
  });
  site.post('/api/template-trials/:trial/requests',requireStudio,async(req,res)=>{
    throttle('template-runtime:'+req.sessionDigest,90,60000);
    const {trial,entry}=await trialFor(pool,req);
    const {operation,key,input}=req.body??{};
    const {kind,workspace}=entry.workspace;
    if(kind==='static'||!['read','save'].includes(operation))throw new Problem(422,'此模板不支持该试用操作');
    const artifact=executionArtifact(entry.preview);
    const rows=visibleApplicationRows(kind,trial.rows,workspace.tables);
    if(operation==='read'){
      const result=await sandbox({artifact,operation,rows,input:{}});
      return res.json({revision:trial.revision,rows:checkedApplicationRows(kind,result?.rows,workspace.tables)});
    }
    const revision=input?.revision;
    if(!Number.isSafeInteger(revision)||revision<0||!isId(key))throw new Problem(422,'试用模板的保存参数无效');
    const normalized=checkedApplicationRows(kind,input.rows,workspace.tables);
    const fingerprint=digest(JSON.stringify([revision,normalized]));
    const conflict=()=>new Problem(409,'试用数据已变化，请重新打开预览','DATA_REVISION_CHANGED');
    async function known(db){
      const {rows:[entry]}=await db.query('SELECT fingerprint,result FROM template_trial_mutations WHERE trial_id=$1 AND key=$2',[trial.id,key]);
      if(entry&&entry.fingerprint!==fingerprint)throw conflict();
      return entry?.result;
    }
    const previous=await known(pool);
    if(previous)return res.json(previous);
    if(trial.revision!==revision)throw conflict();
    const result=await sandbox({artifact,operation,rows,input:{rows:normalized,revision}});
    const stored=storedApplicationRows(kind,result?.rows,trial.rows,workspace.tables);
    const committed=await transaction(pool,async db=>{
      const fresh=await trialFor(db,req,true);
      const prior=await known(db);
      if(prior)return prior;
      if(fresh.trial.revision!==revision)throw conflict();
      const saved={revision:revision+1,rows:visibleApplicationRows(kind,stored,workspace.tables)};
      await db.query('UPDATE template_trials SET rows=$2,revision=$3 WHERE id=$1',[trial.id,JSON.stringify(stored),saved.revision]);
      await db.query('INSERT INTO template_trial_mutations(trial_id,key,fingerprint,result) VALUES($1,$2,$3,$4)',
        [trial.id,key,fingerprint,saved]);
      await db.query(`DELETE FROM template_trial_mutations WHERE trial_id=$1 AND key IN (
        SELECT key FROM template_trial_mutations WHERE trial_id=$1 ORDER BY created_at DESC,key OFFSET 16)`,[trial.id]);
      return saved;
    });
    res.json(committed);
  });
  site.post('/api/templates/:template/projects',requireStudio,async(req,res)=>{
    const entry=templateFor(req.params.template);
    const key=req.get('Idempotency-Key');
    const name=typeof req.body?.name==='string'?req.body.name.trim():'';
    if(!isId(key)||!name||name.length>80||/[\x00-\x1f\x7f]/.test(name))throw new Problem(422,'请输入 1 至 80 字的项目名称');
    const fingerprint=digest(JSON.stringify(['template',entry.id,entry.revision,name]));
    const accepted=await transaction(pool,async db=>{
      await db.query('SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE',[req.account]);
      const prior=await previousAdmission(db,req.account,key,fingerprint);
      if(prior)return prior;
      if(await activeTasks(db,req.account)>=2)throw new Problem(429,'构建队列繁忙，请稍后重试');
      const projectId=randomUUID(),taskId=randomUUID();
      await db.query('INSERT INTO projects(id,account_id,name) VALUES($1,$2,$3)',[projectId,req.account,name]);
      await db.query('INSERT INTO project_template_origins(project_id,template_id,template_name,template_revision) VALUES($1,$2,$3,$4)',
        [projectId,entry.id,entry.name,entry.revision]);
      await db.query("INSERT INTO tasks(id,project_id,kind,phase,prompt,example,import_source) VALUES($1,$2,'import','accepted',$3,$4,$5)",
        [taskId,projectId,'从模板创建 '+entry.name,entry.example??null,entry.workspace]);
      await db.query('INSERT INTO request_keys VALUES($1,$2,$3,$4,$5)',[req.account,key,fingerprint,projectId,taskId]);
      await db.query("INSERT INTO task_events(task_id,phase) VALUES($1,'accepted')",[taskId]);
      await db.query('INSERT INTO outbox(task_id) VALUES($1)',[taskId]);
      return {projectId,taskId};
    });
    res.status(202).json(accepted);
  });
}
