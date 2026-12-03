import {pack,patchArtifactSource} from './artifact.mjs';
import {Problem} from './problem.mjs';
import {applicationPath,MAX_WORKSPACE_BYTES,MAX_WORKSPACE_FILES,workspacePath} from './workspace-contract.mjs';

const inlineLimit=24*1024;
const rangeLimit=8000;
const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const binaryPath=/\.(?:png|jpe?g|webp|gif|webm|mp4)$/;
const patchFields=new Set(['files','entries','pages','routes','tables','jobs','visualEdits']);
const entryFields=new Set(['html','frontend','styles','backend']);

export function modelWorkspace(artifact){
  if(!artifact)return artifact;
  const {workspace,visualAssets:_assets,...source}=artifact;
  if(!workspace)return source;
  const important=Object.values(workspace.entries).filter(Boolean);
  const paths=[...new Set([...important,...Object.keys(workspace.files)])];
  const inline=new Map();
  let bytes=0;
  const sourceIndex=paths.map(path=>{
    const source=workspace.files[path];
    const size=Buffer.byteLength(JSON.stringify(source));
    const included=!binaryPath.test(path)&&source.length<=rangeLimit&&bytes+size<=inlineLimit;
    if(included){
      inline.set(path,source);
      bytes+=size;
    }
    return {path,characters:source.length,inline:included};
  });
  return {...source,workspace:{...workspace,files:Object.fromEntries(inline)},sourceIndex};
}

export function modelSourceTool(artifact){
  if(!artifact?.workspace)return null;
  const files=artifact.workspace.files;
  return {
    definition:{type:'function',function:{name:'read_workspace_source',description:
      '读取当前任务的源码快照。使用 sourceIndex 中的文本路径，通过 nextOffset 分段读取。',
    parameters:{type:'object',additionalProperties:false,required:['path'],properties:{
      path:{type:'string'},offset:{type:'integer',minimum:0,description:'从零开始的 UTF-16 偏移量'},
      length:{type:'integer',minimum:1,maximum:rangeLimit}}}}},
    invoke({path,offset=0,length=rangeLimit,...extra}){
      if(Object.keys(extra).length||!workspacePath(path)||!Object.hasOwn(files,path)||binaryPath.test(path)){
        return {error:'当前任务的源码快照中没有此文本文件'};
      }
      const source=files[path];
      if(!Number.isSafeInteger(offset)||offset<0||offset>source.length||!Number.isSafeInteger(length)||length<1||length>rangeLimit){
        return {error:'读取范围无效'};
      }
      let end=Math.min(offset+length,source.length);
      if(end<source.length&&source.charCodeAt(end)>=0xdc00&&source.charCodeAt(end)<=0xdfff&&
        source.charCodeAt(end-1)>=0xd800&&source.charCodeAt(end-1)<=0xdbff)end++;
      return {path,offset,content:source.slice(offset,end),nextOffset:end<source.length?end:null};
    },
  };
}

const invalid=message=>new Problem(422,message,'MODEL_SOURCE_CHANGES_INVALID');

function replaceText(path,source,edit){
  if(typeof source!=='string'||!isObject(edit)||Object.keys(edit).length!==1||!Array.isArray(edit.replace)||
    !edit.replace.length||edit.replace.length>20)throw invalid('项目文件改动格式无效 '+path);
  for(const replacement of edit.replace){
    if(!isObject(replacement)||Object.keys(replacement).length!==2||typeof replacement.before!=='string'||
      !replacement.before||typeof replacement.after!=='string')throw invalid('项目文件替换格式无效 '+path);
    const {before,after}=replacement;
    const start=source.indexOf(before);
    if(start<0||source.indexOf(before,start+1)>=0)throw invalid('待替换内容需要恰好匹配一次 '+path);
    source=source.slice(0,start)+after+source.slice(start+before.length);
    if(source.length>MAX_WORKSPACE_BYTES)throw invalid('项目文件超过大小限制 '+path);
  }
  return source;
}

export function applyModelResult(decoded,base,theme=base?.theme){
  if(!isObject(decoded)||!Object.hasOwn(decoded,'changes')){
    if(!isObject(decoded))return pack(decoded);
    const workspace=decoded.workspace;
    if(decoded.kind==='data'&&base?.workspace?.tables&&!isObject(workspace))throw invalid('请保留已有工作区和数据表结构');
    const tables=decoded.kind==='data'&&isObject(workspace)&&workspace.tables===undefined?base?.workspace?.tables:undefined;
    const jobs=decoded.kind!=='static'&&isObject(workspace)&&workspace.jobs===undefined?base?.workspace?.jobs:undefined;
    return pack({...decoded,...(tables||jobs?{workspace:{...workspace,...(tables?{tables}:{}),...(jobs?{jobs}:{})}}:{}),
      visualEdits:decoded.visualEdits??base?.visualEdits,visualAssets:base?.visualAssets,theme});
  }
  const {changes}=decoded;
  if(!base?.workspace||Object.keys(decoded).length!==1||!isObject(changes)||
    !Object.keys(changes).length||Object.keys(changes).some(key=>!patchFields.has(key))){
    throw invalid('增量改动需要已有工作区及有效的改动清单');
  }
  const {workspace}=base;
  const files=changes.files??{};
  if((Object.hasOwn(changes,'files')&&!isObject(changes.files))||Object.keys(files).length>MAX_WORKSPACE_FILES){
    throw invalid('改动清单中的文件无效');
  }
  const patch=new Map();
  for(const [path,edit] of Object.entries(files)){
    if(!workspacePath(path))throw invalid('项目文件路径无效');
    const old=workspace.files[path];
    if(edit===null&&!Object.hasOwn(workspace.files,path))throw invalid('待删除的项目文件不存在 '+path);
    patch.set(path,edit===null||typeof edit==='string'?edit:replaceText(path,old,edit));
  }
  const manifest={};
  if(Object.hasOwn(changes,'entries')){
    if(!isObject(changes.entries)||Object.keys(changes.entries).some(key=>!entryFields.has(key))){
      throw invalid('改动清单中的入口无效');
    }
    manifest.entries={...workspace.entries,...changes.entries};
  }
  if(Object.hasOwn(changes,'pages')){
    if(!isObject(changes.pages))throw invalid('改动清单中的页面无效');
    const pages=new Map(Object.entries(workspace.pages??{}));
    for(const [path,entry] of Object.entries(changes.pages)){
      if(path==='/'||!applicationPath(path))throw invalid('改动清单中的页面路径无效');
      if(entry===null)pages.delete(path);else pages.set(path,entry);
    }
    manifest.pages=Object.fromEntries(pages);
  }
  if(Object.hasOwn(changes,'routes'))manifest.routes=changes.routes;
  if(Object.hasOwn(changes,'jobs'))manifest.jobs=changes.jobs;
  if(Object.hasOwn(changes,'tables')){
    if(!isObject(changes.tables))throw invalid('数据表结构变更无效');
    manifest.tables={...workspace.tables,...changes.tables};
  }
  try{return patchArtifactSource(base,Object.fromEntries(patch),manifest,
    Object.hasOwn(changes,'visualEdits')?changes.visualEdits:base.visualEdits,theme);}
  catch(error){if(error instanceof Problem)throw invalid(error.message);throw error;}
}
