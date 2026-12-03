export const MAX_WORKSPACE_BYTES=2*1024*1024;
export const MAX_BUILD_BYTES=20*1024*1024;
export const MAX_WORKSPACE_FILES=100;
export const MAX_BUILD_WIRE_BYTES=2*MAX_BUILD_BYTES+256*1024;
export const MAX_RUNTIME_WIRE_BYTES=4*1024*1024+256*1024;
export const MAX_WORKSPACE_PAGES=8;
export const MAX_APPLICATION_ROUTES=8;
export const MAX_ROUTE_JSON_BYTES=48*1024;
export const PYTHON_WEB_PROFILE='python-web-v1';
export const PYTHON_ASGI_PROFILE='python-asgi-v1';

export const isPythonProfile=profile=>profile===PYTHON_WEB_PROFILE||profile===PYTHON_ASGI_PROFILE;

const modulePattern=/\.(?:mjs|js|jsx|ts|tsx)$/;
const filePattern=/\.(?:html|mjs|js|jsx|ts|tsx|py|css|json|md|txt|ya?ml|svg|png|jpe?g|webp|gif|webm|mp4)$/;
const binaryPattern=/\.(?:png|jpe?g|webp|gif|webm|mp4)$/;
const pythonModule=/^(?:[A-Za-z_]\w*\/)*[A-Za-z_]\w*\.py$/;
const object=value=>Boolean(value&&typeof value==='object'&&!Array.isArray(value));
const methods=new Set(['GET','POST','PUT','PATCH','DELETE']);
const fieldTypes=new Set(['string','boolean','number','integer','object','array']);
const fieldName=key=>/^[A-Za-z_][\w-]{0,63}$/.test(key)&&!['__proto__','constructor','prototype'].includes(key);
const dataTypes=new Set([...fieldTypes,'json']);

export function isRecordValue(value,depth=0){
  if(value===null||typeof value==='boolean'||typeof value==='string')return true;
  if(typeof value==='number')return Number.isFinite(value);
  if(depth>=6||!value||typeof value!=='object')return false;
  if(Array.isArray(value))return value.length<=100&&value.every(item=>isRecordValue(item,depth+1));
  const fields=Object.entries(value);
  return fields.length<=50&&fields.every(([key,item])=>key.length<=80&&!['__proto__','constructor','prototype'].includes(key)&&
    isRecordValue(item,depth+1));
}

export function canonicalJson(value){
  if(Array.isArray(value))return value.map(canonicalJson);
  if(object(value))return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonicalJson(value[key])]));
  return value;
}

export function dataFieldMatches(type,value){
  if(type==='json')return isRecordValue(value);
  if(type==='integer')return Number.isSafeInteger(value);
  if(type==='number')return Number.isFinite(value);
  if(type==='array')return Array.isArray(value);
  if(type==='object')return object(value);
  return typeof value===type;
}

export function normalizeDataTables(kind,value){
  if(value===undefined)return {};
  if(!object(value)||Object.keys(value).length>16||(kind!=='data'&&Object.keys(value).length)){
    throw new Error('仅通用全栈应用可声明数据表，最多 16 张');
  }
  const tables=Object.entries(value).map(([name,fields])=>{
    if(!fieldName(name)||name.length>48||name==='atoms_probe'||!Array.isArray(fields)||fields.length>32){
      throw new Error('数据表名称或字段数量无效');
    }
    const names=new Set(),keys=new Set();
    return [name,fields.map(field=>{
      if(!object(field)||Object.keys(field).some(key=>!['name','key','type','required','unique','default'].includes(key))){
        throw new Error('数据表字段格式无效');
      }
      const {name,key=name,type,required=false,unique=false}=field;
      if(typeof name!=='string'||typeof key!=='string'||!fieldName(name)||!fieldName(key)||names.has(name)||keys.has(key)||
        !dataTypes.has(type)||typeof required!=='boolean'||typeof unique!=='boolean'||
        (unique&&['object','array','json'].includes(type))){
        throw new Error('数据表字段名称、类型或约束无效');
      }
      names.add(name);keys.add(key);
      const hasDefault=Object.hasOwn(field,'default');
      if(hasDefault&&(!isRecordValue(field.default)||Buffer.byteLength(JSON.stringify(field.default))>2048||
        (field.default===null?required:!dataFieldMatches(type,field.default)))){
        throw new Error('字段 '+name+' 的默认值与类型不符');
      }
      return {name,key,type,required,unique,...(hasDefault?{default:canonicalJson(field.default)}:{})};
    })];
  });
  const normalized=Object.fromEntries(tables);
  if(Buffer.byteLength(JSON.stringify(normalized))>48*1024)throw new Error('数据表结构超过大小限制');
  return normalized;
}

function normalizeShape(shape){
  if(!object(shape)||Object.keys(shape).length>32||Object.entries(shape).some(([key,type])=>!fieldName(key)||!fieldTypes.has(type))){
    throw new Error('业务路由字段声明无效');
  }
  return canonicalJson(shape);
}

export function routeValue(shape,value){
  if(!object(value)||!isRecordValue(value)||Buffer.byteLength(JSON.stringify(value))>MAX_ROUTE_JSON_BYTES||
    Object.keys(value).length!==Object.keys(shape).length){
    throw new Error('业务路由 JSON 字段或大小不符合约定');
  }
  for(const [key,type] of Object.entries(shape)){
    const field=value[key];
    const matches=type==='integer'?Number.isSafeInteger(field):type==='array'?Array.isArray(field):
      type==='object'?object(field):typeof field===type;
    if(!Object.hasOwn(value,key)||!matches)throw new Error('业务路由字段类型不正确 '+key);
  }
  return canonicalJson(value);
}

function routeDeclarations(kind,profile,routes){
  if(routes===undefined)return [];
  if(!Array.isArray(routes)||routes.length>MAX_APPLICATION_ROUTES||(kind==='static'&&routes.length)){
    throw new Error('业务路由只适用于带后端的应用，最多 8 项');
  }
  const python=isPythonProfile(profile);
  const seen=new Set();
  return routes.map(route=>{
    if(!object(route))throw new Error('业务路由格式无效');
    const {method,path,handler,mode}=route;
    const validHandler=python?handler===undefined:typeof handler==='string'&&fieldName(handler)&&!handler.includes('-')&&handler!=='handle';
    if(!methods.has(method)||!applicationPath(path)||path==='/'||!validHandler||!['read','write'].includes(mode)||(method==='GET'&&mode!=='read')){
      throw new Error('业务路由的方法、路径或处理函数无效');
    }
    const key=method+' '+path;
    if(seen.has(key))throw new Error('业务路由重复 '+key);
    seen.add(key);
    const input=normalizeShape(route.input??{});
    const output=normalizeShape(route.output);
    const probeInput=routeValue(input,route.probe?.input??{});
    const rows=route.probe?.rows??[];
    if(!Array.isArray(rows)||rows.length>8||!isRecordValue(rows)||Buffer.byteLength(JSON.stringify(rows))>MAX_ROUTE_JSON_BYTES){
      throw new Error('业务路由测试记录无效');
    }
    return {method,path,...(python?{}:{handler}),mode,input,output,probe:{input:probeInput,rows:canonicalJson(rows)}};
  }).sort((left,right)=>((left.method+' '+left.path)<(right.method+' '+right.path)?-1:1));
}

export const appJobKey=value=>typeof value==='string'&&/^[a-z][a-z0-9-]{1,39}$/.test(value);

function jobDeclarations(kind,value,routes){
  if(value===undefined)return [];
  if(!Array.isArray(value)||value.length>8||(kind==='static'&&value.length))throw new Error('后台任务仅适用于带后端的应用，最多 8 项');
  const seen=new Set();
  return value.map(job=>{
    if(!object(job)||Object.keys(job).some(key=>!['id','name','cron','timeZone','method','path','input'].includes(key))){
      throw new Error('后台任务配置格式无效');
    }
    const {id,name,cron,timeZone,method,path}=job;
    const route=routes.find(item=>item.method===method&&item.path===path);
    if(!appJobKey(id)||seen.has(id)||typeof name!=='string'||!name.trim()||name.trim().length>80||/[\x00-\x1f\x7f]/.test(name)||
      typeof cron!=='string'||cron.length>80||cron.trim().split(/\s+/).length!==5||
      typeof timeZone!=='string'||!timeZone.length||timeZone.length>80||!route){
      throw new Error('后台任务需要唯一名称、五段 Cron、时区和已声明的路由');
    }
    try{new Intl.DateTimeFormat('en',{timeZone});}
    catch{throw new Error('后台任务时区无效');}
    seen.add(id);
    return {id,name:name.trim(),cron:cron.trim().replace(/\s+/g,' '),timeZone,method,path,input:routeValue(route.input,job.input??{})};
  }).sort((left,right)=>left.id<right.id?-1:1);
}

export function workspacePath(path){
  return typeof path==='string'&&path.length<=160&&filePattern.test(path)&&
    path.split('/').every(part=>/^[\w-][\w.-]{0,63}$/.test(part));
}

export function workspaceProfile(kind,backend,preferred){
  if(kind==='static')return 'static-web-v1';
  if(typeof backend!=='string'||!backend.endsWith('.py'))return 'node-web-v1';
  return preferred===PYTHON_ASGI_PROFILE?PYTHON_ASGI_PROFILE:PYTHON_WEB_PROFILE;
}

export function pythonBackendBundle(workspace){
  const entry=workspace.entries.backend;
  const directory=entry.slice(0,entry.lastIndexOf('/')+1);
  const files=Object.fromEntries(Object.entries(workspace.files).filter(([path])=>path.endsWith('.py')||
    directory&&path.startsWith(directory)&&/\.(?:json|txt|ya?ml)$/.test(path)));
  return JSON.stringify(canonicalJson({entry,files}));
}

export function applicationPath(path){
  return typeof path==='string'&&path.length<=120&&
    (path==='/'||(/^\/(?:[a-z0-9][a-z0-9-]{0,47})(?:\/[a-z0-9][a-z0-9-]{0,47})*$/).test(path)&&
      !['api','assets','frames','health','connectors'].includes(path.split('/')[1]));
}

function validateFiles(files){
  if(!object(files))throw new Error('工作区缺少源文件');
  const entries=Object.entries(files);
  if(!entries.length||entries.length>MAX_WORKSPACE_FILES)throw new Error('工作区应包含 1 至 100 个源文件');
  if(entries.some(([path,value])=>!workspacePath(path)||typeof value!=='string')){
    throw new Error('工作区文件名或文本格式无效');
  }
  if(Buffer.byteLength(JSON.stringify(files))>MAX_WORKSPACE_BYTES)throw new Error('工作区源码超过 2 MiB');
  const names=new Set(entries.map(([path])=>path.toLowerCase()));
  if(names.size!==entries.length)throw new Error('工作区文件名不能仅靠大小写区分');
  for(const [path,value] of entries){
    const parts=path.toLowerCase().split('/');
    if(parts.some((_,index)=>index>0&&names.has(parts.slice(0,index).join('/')))){
      throw new Error('工作区文件与目录重名');
    }
    if(binaryPattern.test(path)&&(!value||value.length%4!==0||!/^[A-Za-z0-9+/]+={0,2}$/.test(value))){
      throw new Error('媒体文件必须是 Base64 编码');
    }
  }
  return Object.fromEntries(entries.sort(([left],[right])=>left<right?-1:left>right?1:0));
}

export function normalizeWorkspace(kind,workspace){
  if(!object(workspace)||!object(workspace.entries))throw new Error('工作区缺少入口清单');
  const profile=workspaceProfile(kind,workspace.entries.backend,workspace.profile);
  if(workspace.profile!==profile)throw new Error('工作区构建类型与应用类型不匹配');
  const files=validateFiles(workspace.files);
  const exists=(path,pattern)=>workspacePath(path)&&pattern.test(path)&&Object.hasOwn(files,path);
  function page(value){
    if(!object(value))throw new Error('页面入口格式无效');
    const {html,frontend,styles=null}=value;
    if(!exists(html,/\.html$/)||!exists(frontend,modulePattern)||(styles!==null&&!exists(styles,/\.css$/))){
      throw new Error('工作区入口不存在或文件类型不受支持');
    }
    if(!files[html].trim())throw new Error('页面 HTML 入口为空');
    return {html,frontend,styles};
  }
  const {backend=null}=workspace.entries;
  const backendPattern=isPythonProfile(profile)?pythonModule:/\.(?:mjs|js|ts)$/;
  if(kind==='static'?backend!==null:!exists(backend,backendPattern)||!files[backend].trim()){
    throw new Error('工作区后端入口无效');
  }
  if(isPythonProfile(profile)&&Object.keys(files).some(path=>path.endsWith('.py')&&!pythonModule.test(path))){
    throw new Error('Python 源文件与包目录需要使用有效的模块名');
  }
  const entries={...page(workspace.entries),backend};
  const declared=routeDeclarations(kind,profile,workspace.routes);
  const jobs=jobDeclarations(kind,workspace.jobs,declared);
  const tables=normalizeDataTables(kind,workspace.tables);
  const declarations={...(declared.length?{routes:declared}:{}),...(Object.keys(tables).length?{tables}:{}),...(jobs.length?{jobs}:{})};
  if(workspace.pages===undefined)return {profile,entries,files,...declarations};
  if(!object(workspace.pages))throw new Error('应用页面路由格式无效');
  const routes=Object.keys(workspace.pages).sort();
  if(routes.length>=MAX_WORKSPACE_PAGES||routes.some(path=>path==='/'||!applicationPath(path))){
    throw new Error('应用路由应为非保留路径，含首页最多 8 页');
  }
  const pages=Object.fromEntries(routes.map(path=>[path,page(workspace.pages[path])]));
  return {profile,entries,...(routes.length?{pages}:{}),files,...declarations};
}

export function buildOperation(operation){
  return operation==='compile'||operation==='check';
}
