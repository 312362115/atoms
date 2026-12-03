import {Buffer} from 'node:buffer';
import {pack} from './artifact.mjs';
import {Problem} from './problem.mjs';
import {sandbox} from './sandbox-client.mjs';
import {applicationPath,MAX_WORKSPACE_BYTES,MAX_WORKSPACE_FILES,MAX_WORKSPACE_PAGES,normalizeDataTables,workspacePath,workspaceProfile} from './workspace-contract.mjs';
import {MAX_PROJECT_IMPORT_BYTES,projectKinds} from './project-import-contract.mjs';
import {storageBucketNames} from './storage-io.mjs';

const object=value=>value&&typeof value==='object'&&!Array.isArray(value);
const failureMessages={
  IMPORT_ARCHIVE_INVALID:'项目 ZIP 已损坏或无法解压',
  IMPORT_ARCHIVE_LIMIT:'项目包超过文件数或大小上限。请仅打包源码和项目资源。',
  IMPORT_ARCHIVE_PATH:'项目包有重复文件或不安全的路径',
  IMPORT_EMPTY_SOURCE:'项目包没有可导入的源码',
  IMPORT_SOURCE_ENCODING:'源码需要使用 UTF-8 编码',
  IMPORT_MANIFEST_INVALID:'项目包的入口或路由清单无效',
  IMPORT_INTEGRITY:'项目包中的文件与 SHA-256 清单不一致',
};

export function importFilename(encoded){
  let name;
  try{name=typeof encoded==='string'?decodeURIComponent(encoded).trim():'';}
  catch{throw new Problem(422,'项目包文件名无效');}
  if(!name||name.length>160||!/[.]zip$/i.test(name)||/[\\/\u0000-\u001f\u007f]/.test(name))throw new Problem(422,'请选择 ZIP 项目包');
  return name;
}

export async function inspectImport(data,signal){
  if(!Buffer.isBuffer(data)||!data.length)throw new Problem(422,'请选择 ZIP 项目包');
  if(data.length>MAX_PROJECT_IMPORT_BYTES)throw new Problem(413,'项目 ZIP 超过 48 MiB','IMPORT_ARCHIVE_LIMIT');
  let result;
  try{result=await sandbox({operation:'inspect-project',input:{base64:data.toString('base64')}},undefined,signal);}
  catch(error){
    if(error instanceof Problem&&error.status===422){
      throw new Problem(422,'项目包过于复杂或检查超时','IMPORT_ARCHIVE_LIMIT');
    }
    throw error;
  }
  if(result?.unsupported)throw new Problem(503,'当前隔离镜像缺少项目导入工具','IMPORT_TOOLCHAIN_UNAVAILABLE');
  if(result?.error)throw new Problem(422,failureMessages[result.error]??failureMessages.IMPORT_ARCHIVE_INVALID,result.error);
  const files=Object.entries(result?.files??{});
  if(!object(result?.files)||!files.length||files.length>MAX_WORKSPACE_FILES||
    files.some(([path,content])=>!workspacePath(path)||typeof content!=='string'||content.includes('\0'))||
    Buffer.byteLength(JSON.stringify(result.files))>MAX_WORKSPACE_BYTES||!['bundle','source'].includes(result.format)||
    !projectKinds.has(result.kind)||!object(result.entries)||!object(result.pages)||!Array.isArray(result.routes)||
    !Array.isArray(result.requiredRoutes)||result.requiredRoutes.length>=MAX_WORKSPACE_PAGES||
    result.requiredRoutes.some(path=>path==='/'||!applicationPath(path))){
    throw new Problem(503,'隔离运行器返回无效的项目清单','IMPORT_RUNNER_RESULT');
  }
  try{return {...result,...(result.tables===undefined?{}:{tables:normalizeDataTables(result.kind,result.tables)}),
    ...(result.storageBuckets===undefined?{}:{storageBuckets:storageBucketNames(result.storageBuckets)})};}
  catch(error){throw new Problem(422,error.message,'IMPORT_MANIFEST_INVALID');}
}

export function importOptions(id,filename,inspected){
  const {files,routes,tables:_tables,jobs:_jobs,storageBuckets:_buckets,visualEdits:_visual,visualAssets:_images,
    targetProject:_target,...fields}=inspected;
  return {id,filename,files:Object.keys(files).sort(),routeCount:routes.length,...fields};
}

export function repositoryUpdate(inspected,artifact){
  if(inspected.format==='bundle'||Object.hasOwn(inspected,'visualEdits'))return inspected;
  const workspace=artifact.workspace;
  function matching(entries){
    return Object.fromEntries(Object.entries(entries).map(([key,path])=>[key,path&&Object.hasOwn(inspected.files,path)?path:null]));
  }
  const maintainedPages=Object.fromEntries(Object.entries(workspace?.pages??{}).map(([path,entries])=>[path,matching(entries)]));
  const entries=workspace?matching(workspace.entries):{};
  for(const [key,path] of Object.entries(inspected.entries))entries[key]??=path;
  return {...inspected,kind:artifact.kind,profile:workspace?.profile??inspected.profile,entries,
    pages:{...inspected.pages,...maintainedPages},requiredRoutes:[...new Set([...inspected.requiredRoutes,...Object.keys(maintainedPages)])],
    routes:workspace?.routes??[],tables:workspace?.tables,jobs:workspace?.jobs,theme:artifact.theme,
    visualEdits:artifact.visualEdits,visualAssets:artifact.visualAssets};
}

export function importSource(inspected,{kind,entries,pages,profile:requested}){
  const profile=workspaceProfile(kind,entries?.backend,requested??inspected.profile);
  const inspectedProfile=inspected.profile??workspaceProfile(inspected.kind,inspected.entries?.backend);
  if(!projectKinds.has(kind)||!object(entries)||!object(pages)||(requested!==undefined&&profile!==requested)||
    inspected.format==='bundle'&&(kind!==inspected.kind||profile!==inspectedProfile)||
    inspected.requiredRoutes.some(path=>!Object.hasOwn(pages,path))){
    throw new Problem(422,'请为工作区和来源页面选择有效入口','IMPORT_ENTRIES_INVALID');
  }
  return pack({kind,workspace:{profile,entries,pages,
    routes:inspected.routes,tables:inspected.tables,jobs:inspected.jobs,files:inspected.files},visualEdits:inspected.visualEdits,visualAssets:inspected.visualAssets,theme:inspected.theme});
}
