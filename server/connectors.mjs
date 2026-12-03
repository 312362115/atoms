import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {AjvJsonSchemaValidator} from '@modelcontextprotocol/sdk/validation/ajv';
import {digest,Problem} from './db.mjs';
import {canonicalJson} from './workspace-contract.mjs';
import {bindingChanged,connectorUrl,oauthSettings,oauthConnectionState,oauthToken,markOAuthRejected} from './connector-oauth.mjs';

const catalog=[
  ['github','GitHub','读取仓库、文件和议题作为构建上下文。'],
  ['supabase','Supabase','读取项目与数据库结构，帮助构建兼容的应用。'],
  ['asana','Asana','从项目和任务读取需求。'],
  ['box','Box','读取已授权的文件和目录。'],
  ['dropbox','Dropbox','从已授权空间读取文件。'],
  ['todoist','Todoist','读取项目、待办和备注。'],
  ['linear','Linear','读取问题、项目和团队上下文。'],
  ['analytics','Google Analytics','读取已授权站点的分析数据。'],
  ['search-console','Search Console','读取搜索表现和索引报告。'],
  ['web-search','网页检索','通过工作区授权的 MCP 服务检索网页来源。'],
];
const configured=new Map();
const toolList=value=>Array.isArray(value)&&new Set(value).size===value.length&&value.every(tool=>
  typeof tool==='string'&&/^[\w.-]{1,64}$/.test(tool));
if(process.env.ATOMS_CONNECTORS_FILE){
  try {
    const entries=JSON.parse(await readFile(process.env.ATOMS_CONNECTORS_FILE,'utf8'));
    for(const entry of entries){
      const endpoint=connectorUrl(entry.url);
      const reads=entry.tools??[];
      const writes=entry.writeTools??[];
      const research=entry.researchTools??[];
      if(!/^[a-z0-9-]{1,30}$/.test(entry.id)||configured.has(entry.id)||
        !toolList(reads)||!toolList(writes)||!toolList(research)||research.some(tool=>!reads.includes(tool))||!reads.length&&!writes.length||reads.length+writes.length>20||
        writes.some(tool=>reads.includes(tool))||(writes.length&&endpoint.search)||
        (entry.tokenEnv!==undefined&&(!/^ATOMS_CONNECTOR_[A-Z0-9_]+$/.test(entry.tokenEnv)||entry.oauth!==undefined)))throw new Error('Invalid connector');
      const name=typeof entry.name==='string'?entry.name.slice(0,80):entry.id;
      const oauth=oauthSettings(entry.oauth,endpoint,entry.id);
      const configuration=digest(JSON.stringify([endpoint.href,oauth?.fingerprint??null,
        entry.tokenEnv?digest(process.env[entry.tokenEnv]??''):null,[...reads].sort(),[...writes].sort(),[...research].sort()]));
      configured.set(entry.id,{id:entry.id,name,endpoint,tokenEnv:entry.tokenEnv,tools:new Set(reads),writeTools:new Set(writes),researchTools:new Set(research),
        oauth,configuration});
    }
  }catch{throw new Error('连接器配置格式无效，请检查 MCP 端点、工具清单与凭据变量名');}
}

export const connectorSpec=(id)=>configured.get(id);
export const canResearchWith=id=>Boolean(configured.get(id)?.tools.size);
const connectionColumns=`connector_id,connection_id,connected_at,(oauth_grant IS NOT NULL) AS oauth_grant,oauth_fingerprint,
  oauth_expires_at,oauth_refreshable,oauth_reauthorization,tool_catalog,checked_at,checked_configuration,check_status`;
const authorizationNeeded=()=>new Problem(409,'连接器需要重新授权','CONNECTOR_REAUTHORIZATION_REQUIRED');

function publicHealth(spec,row,state){
  const verified=row?.checked_configuration===spec?.configuration&&row?.checked_at;
  if(state==='reauthorize')return {status:'reauthorize',checkedAt:verified?row.checked_at:null,tools:[]};
  return verified?{status:row.check_status,checkedAt:row.checked_at,tools:row.tool_catalog}:
    {status:'unchecked',checkedAt:null,tools:[]};
}

function configuredConnector(item){
  const spec=configured.get(item);
  if(!spec)throw new Problem(404,'连接器尚未配置','CONNECTOR_UNCONFIGURED');
  return spec;
}

async function connectionRow(db,account,id){
  const {rows:[row]}=await db.query('SELECT '+connectionColumns+' FROM agent_connectors WHERE account_id=$1 AND connector_id=$2',[account,id]);
  return row;
}

function requireBinding(spec,row,id){
  if(row?.connection_id!==id)throw bindingChanged();
  if(oauthConnectionState(spec,row)!=='connected')throw authorizationNeeded();
}

export async function connectorCatalog(db,account){
  const {rows}=await db.query('SELECT '+connectionColumns+' FROM agent_connectors WHERE account_id=$1',[account]);
  const enabled=new Map(rows.map(row=>[row.connector_id,row]));
  const all=[...catalog,...[...configured.values()].filter(item=>!catalog.some(([id])=>id===item.id))
    .map(item=>[item.id,item.name,'使用配置的 MCP 服务提供只读上下文。'])];
  return all.map(([id,name,description])=>{
    const spec=configured.get(id);
    const row=enabled.get(id);
    const state=spec?oauthConnectionState(spec,row):'disconnected';
    const health=publicHealth(spec,row,state);
    return {id,name,description,configured:Boolean(spec),connected:state==='connected',
      authorization:spec?.oauth?'oauth':'service',reauthorize:state==='reauthorize',allows_write:Boolean(spec?.writeTools.size),
      provides_search:Boolean(spec?.researchTools.size),health:health.status,toolCount:health.tools.length};
  });
}

async function openConnector(spec,signal,{db,account,access,connectionId}={}){
  const token=access??(spec.tokenEnv?process.env[spec.tokenEnv]:undefined);
  if(spec.tokenEnv&&!token)throw new Problem(503,'连接器凭据尚未配置');
  const secrets=new Set([token,spec.oauth?.clientSecretEnv?process.env[spec.oauth.clientSecretEnv]:undefined].filter(Boolean));
  let writeInFlight=false;
  function redact(text){for(const secret of secrets)text=text.replaceAll(secret,'[secret]');return text;}
  async function request(input,init){
    const deadline=AbortSignal.any([init?.signal,signal,AbortSignal.timeout(12000)].filter(Boolean));
    if(new URL(typeof input==='string'||input instanceof URL?input:input.url).href!==spec.endpoint.href){
      throw new Problem(502,'MCP 连接器请求地址发生变化');
    }
    const headers=new Headers(init?.headers);
    async function send(bearer){
      if(bearer)headers.set('Authorization','Bearer '+bearer);
      return fetch(input,{...init,headers,redirect:'error',signal:deadline});
    }
    if(!spec.oauth||access){
      if(connectionId)requireBinding(spec,await connectionRow(db,account,spec.id),connectionId);
      return send(token);
    }
    let credential=await oauthToken(db,spec,account,deadline,{connectionId});
    secrets.add(credential.access);
    if(credential.refresh)secrets.add(credential.refresh);
    let response=await send(credential.access);
    if(response.status===401&&init?.method!=='DELETE'&&!writeInFlight){
      await response.body?.cancel();
      credential=await oauthToken(db,spec,account,deadline,{connectionId,rejectedRevision:credential.revision});
      secrets.add(credential.access);
      if(credential.refresh)secrets.add(credential.refresh);
      response=await send(credential.access);
      if(response.status===401){
        await response.body?.cancel();
        await markOAuthRejected(db,spec,account,credential.revision);
        throw new Problem(409,'连接器需要重新授权','CONNECTOR_REAUTHORIZATION_REQUIRED');
      }
    }
    return response;
  }
  const transport=new StreamableHTTPClientTransport(spec.endpoint,{
    fetch:request,
  });
  const client=new Client({name:'atoms-agent',version:'1.0.0'});
  async function writeOnce(name,args){
    writeInFlight=true;
    try{return await client.callTool({name,arguments:args},undefined,{signal,timeout:12000});}
    finally{writeInFlight=false;}
  }
  try {await client.connect(transport,{signal,timeout:10000});return {client,redact,writeOnce};}
  catch(error){
    await client.close().catch(()=>{});
    if(error instanceof Problem)throw error;
    throw new Problem(502,'无法建立 MCP 连接');
  }
}

async function discoverTools(client,spec,signal){
  const results=new Map(),seen=new Set();
  const total=spec.tools.size+spec.writeTools.size;
  let cursor;
  for(let page=0;page<8;page++){
    const {tools,nextCursor}=await client.listTools(cursor?{cursor}:{},{signal,timeout:8000});
    for(const tool of tools){
      if(JSON.stringify(tool.inputSchema).length<=12000&&
        (tool.annotations?.readOnlyHint===true?spec.tools.has(tool.name):spec.writeTools.has(tool.name)))results.set(tool.name,tool);
    }
    if(!nextCursor||results.size>=total)return [...results.values()];
    if(seen.has(nextCursor))break;
    seen.add(nextCursor);
    cursor=nextCursor;
  }
  throw new Problem(502,'连接器工具目录超出检查范围','CONNECTOR_CATALOG_LIMIT');
}

async function probeConnector(spec,options){
  const signal=AbortSignal.timeout(12000);
  const {client}=await openConnector(spec,signal,options);
  try {
    const tools=await discoverTools(client,spec,signal);
    if(!tools.length)throw new Problem(422,'MCP 服务没有提供已配置的工具','CONNECTOR_NO_TOOLS');
    return tools.map(tool=>({name:tool.name,access:tool.annotations?.readOnlyHint===true?'read':'write',
      research:spec.researchTools.has(tool.name)}));
  }finally {await client.close().catch(()=>{});}
}

export function verifyConnectorTools(spec,access){return probeConnector(spec,{access});}

export async function connectorDetails(db,account,id){
  const spec=configured.get(id);
  if(!spec&&!catalog.some(([known])=>known===id))throw new Problem(404,'连接器不可访问');
  const row=spec?await connectionRow(db,account,id):null;
  const state=spec?oauthConnectionState(spec,row):'disconnected';
  return {id,configured:Boolean(spec),connection:state,connectedAt:row?.connected_at??null,
    ...publicHealth(spec,row,state)};
}

const checking=new Set();
export async function checkConnector(db,account,id){
  const spec=configuredConnector(id);
  const key=account+':'+id;
  if(checking.has(key)||checking.size>=4)throw new Problem(429,'连接检查正在进行，请稍候');
  checking.add(key);
  try{
    const row=await connectionRow(db,account,id);
    const state=oauthConnectionState(spec,row);
    if(state==='disconnected')throw new Problem(409,'请先连接此服务');
    let tools=[],status='healthy';
    try{
      if(state==='reauthorize')throw authorizationNeeded();
      tools=await probeConnector(spec,{db,account,connectionId:row.connection_id});
    }catch(error){
      if(error instanceof Problem&&error.reason==='CONNECTOR_BINDING_CHANGED')throw error;
      status=error instanceof Problem&&error.reason==='CONNECTOR_REAUTHORIZATION_REQUIRED'?'reauthorize':
        error instanceof Problem&&error.reason==='CONNECTOR_NO_TOOLS'?'no_tools':'unavailable';
    }
    const written=await db.query(`UPDATE agent_connectors SET checked_at=now(),checked_configuration=$3,check_status=$4,tool_catalog=$5
      WHERE account_id=$1 AND connector_id=$2 AND connection_id=$6`,
    [account,id,spec.configuration,status,JSON.stringify(tools),row.connection_id]);
    if(!written.rowCount)throw bindingChanged();
    return connectorDetails(db,account,id);
  }finally{checking.delete(key);}
}

export async function enableConnector(db,account,id){
  const spec=configured.get(id);
  if(!spec)throw new Problem(409,'此连接器需要部署方配置 MCP 服务');
  if(spec.oauth)throw new Problem(409,'请先授权外部连接器账号','CONNECTOR_REAUTHORIZATION_REQUIRED');
  const tools=await verifyConnectorTools(spec);
  await db.query(`INSERT INTO agent_connectors(account_id,connector_id,tool_catalog,checked_at,checked_configuration,check_status)
    VALUES($1,$2,$3,now(),$4,'healthy') ON CONFLICT(account_id,connector_id)
    DO UPDATE SET connected_at=now(),connection_id=gen_random_uuid(),oauth_grant=NULL,oauth_revision=NULL,oauth_fingerprint=NULL,oauth_expires_at=NULL,
      oauth_refreshable=false,oauth_reauthorization=false,tool_catalog=excluded.tool_catalog,checked_at=excluded.checked_at,
      checked_configuration=excluded.checked_configuration,check_status='healthy'`,[account,id,JSON.stringify(tools),spec.configuration]);
  return tools.map(tool=>tool.name);
}

export async function validatedConnectors(db,account,ids,expected){
  if(!Array.isArray(ids)||ids.length>3||ids.some(id=>typeof id!=='string'||!/^[a-z0-9-]{1,30}$/.test(id))||new Set(ids).size!==ids.length){
    throw new Problem(422,'每个任务最多可选择三个连接器');
  }
  if(!ids.length)return {};
  const {rows}=await db.query('SELECT '+connectionColumns+' FROM agent_connectors WHERE account_id=$1 AND connector_id=ANY($2::text[])',[account,ids]);
  const bindings=Object.fromEntries(rows.map(row=>[row.connector_id,{
    connection:row.connection_id,configuration:configured.get(row.connector_id)?.configuration,
  }]));
  if(expected!==undefined&&ids.some(id=>!bindings[id]||expected?.[id]?.connection!==bindings[id].connection||
    expected?.[id]?.configuration!==bindings[id].configuration))throw bindingChanged();
  if(rows.length!==ids.length||rows.some(row=>!configured.has(row.connector_id)||
    oauthConnectionState(configured.get(row.connector_id),row)!=='connected'))throw new Problem(409,'选中的连接器未连接或需要重新授权');
  return bindings;
}

function toolText(result,redact){
  const text=Array.isArray(result.content)?result.content.filter(item=>item.type==='text').map(item=>item.text).join('\n'):'';
  return redact(text||(result.structuredContent?JSON.stringify(result.structuredContent):'')).slice(0,9000);
}

function actionTool(spec,tool,redact,writeOnce,connectionId){
  const validator=new AjvJsonSchemaValidator().getValidator(tool.inputSchema);
  const destination=spec.endpoint.origin;
  const contractHash=digest(JSON.stringify(canonicalJson([spec.endpoint.href,spec.oauth?.fingerprint??null,
    spec.tokenEnv?digest(process.env[spec.tokenEnv]??''):null,tool.name,tool.description??null,tool.inputSchema,tool.annotations??null])));
  return {connector:spec.id,connectorName:spec.name,destination,remoteTool:tool.name,contractHash,connectionId,
    validate(args){
      if(redact(JSON.stringify(args))!==JSON.stringify(args)||!validator(args).valid){
        throw new Problem(422,'写入工具参数与配置不匹配','CONNECTOR_ACTION_INPUT_INVALID');
      }
    },
    async execute(args){
      const result=await writeOnce(tool.name,args);
      if(result.isError)throw new Problem(502,'连接器未确认写入结果','CONNECTOR_ACTION_UNKNOWN');
      return toolText(result,redact);
    },
  };
}

export async function openTaskTools(db,task,{allowWrites=false}={}){
  const clients=[];
  const tools=new Map();
  const close=()=>Promise.allSettled(clients.map(client=>client.close()));
  try {
    let account,bindings;
    if(task.connector_ids?.length){
      const {rows:[project]}=await db.query('SELECT account_id FROM projects WHERE id=$1',[task.project_id]);
      account=project.account_id;
      bindings=await validatedConnectors(db,account,task.connector_ids,task.connector_bindings??{});
    }
    for(const id of task.connector_ids??[]){
      const spec=configured.get(id);
      const connectionId=bindings[id].connection;
      const {client,redact,writeOnce}=await openConnector(spec,task.signal,{db,account,connectionId});
      clients.push(client);
      const discovered=await discoverTools(client,spec,task.signal);
      if(!discovered.length)throw new Problem(422,spec.name+' 没有可用的工具');
      for(const tool of discovered){
        if(tools.size>=20)break;
        const write=tool.annotations?.readOnlyHint!==true;
        if(write&&!allowWrites)continue;
        const name='connector_'+digest(id+'\0'+tool.name).slice(0,24);
        const description=(spec.name+' / '+tool.name+' '+(tool.description||'')).slice(0,610);
        const definition={type:'function',function:{name,description:write?'需用户逐次确认的外部写入。'+description:description,
          parameters:tool.inputSchema}};
        if(write){
          try{tools.set(name,{definition,action:actionTool(spec,tool,redact,writeOnce,connectionId)});}
          catch{throw new Problem(422,'写入工具的参数定义无效','CONNECTOR_ACTION_SCHEMA_INVALID');}
          continue;
        }
        tools.set(name,{
          definition,
          researchInfo:{connector:spec.name,toolName:tool.name,web:spec.researchTools.has(tool.name)},
          async invoke(args){
            const event=randomUUID();
            await db.query(`INSERT INTO agent_tool_events(id,task_id,connector_id,tool,status) VALUES($1,$2,$3,$4,'running')`,
              [event,task.id,id,tool.name]);
            let status='failed';
            try {
              requireBinding(spec,await connectionRow(db,account,id),connectionId);
              const result=await client.callTool({name:tool.name,arguments:args},undefined,{signal:task.signal,timeout:12000});
              if(result.isError)throw new Problem(502,'工具执行失败');
              status='completed';
              if(task.workflow==='research'&&spec.researchTools.has(tool.name)&&result.structuredContent){
                return {text:redact(JSON.stringify(result.structuredContent)).slice(0,16000),eligible:true};
              }
              const text=toolText(result,redact);
              return task.workflow==='research'?{text,eligible:true}:text;
            }catch(error){
              if(task.signal.aborted)throw task.signal.reason;
              if(error instanceof Problem&&['CONNECTOR_REAUTHORIZATION_REQUIRED','CONNECTOR_BINDING_CHANGED'].includes(error.reason))throw error;
              return task.workflow==='research'?{text:'此连接器工具未能读取数据。',eligible:false}:'此连接器工具未能读取数据。';
            }finally{
              await db.query('UPDATE agent_tool_events SET status=$2,finished_at=now() WHERE id=$1',[event,status]);
            }
          },
        });
      }
    }
    return {tools,close};
  }catch(error){await close();throw error instanceof Problem?error:new Problem(502,'无法读取连接器工具');}
}
