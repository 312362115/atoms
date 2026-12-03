import {structuredPatch} from 'diff';
import {projectSourceFiles} from './artifact.mjs';
import {digest,isId,Problem} from './db.mjs';
import {canonicalJson} from './workspace-contract.mjs';

const binaryFile=/\.(?:png|jpe?g|webp|gif|webm|mp4)$/i;
const maxTextBytes=320000;
const maxShownLines=1500;
const maxShownBytes=132000;
const maxLineLength=800;

function file(path,text){
  const binary=binaryFile.test(path);
  return {path,text,binary,bytes:Buffer.byteLength(text,binary?'base64':'utf8')};
}

function entry(key,name,group,before,after,change){
  return {key,name,group,before,after,change};
}

function sourceChanges(base,target){
  const old=projectSourceFiles(base);
  const next=projectSourceFiles(target);
  const changed=[],removed=[],added=[];
  for(const [path,oldText] of Object.entries(old)){
    const key='source:'+path;
    if(!Object.hasOwn(next,path))removed.push(file(path,oldText));
    else if(next[path]!==oldText)changed.push(entry(key,path,'source',file(path,oldText),file(path,next[path]),'modified'));
  }
  for(const [path,text] of Object.entries(next))if(!Object.hasOwn(old,path))added.push(file(path,text));
  function grouped(files){
    const result=new Map();
    for(const item of files){
      const hash=(item.binary?'bytes:':'text:')+digest(item.text);
      const group=result.get(hash)??[];
      group.push(item);result.set(hash,group);
    }
    return result;
  }
  const older=grouped(removed),newer=grouped(added),renamed=new Set();
  for(const [hash,values] of older){
    const targets=newer.get(hash);
    if(values.length===1&&targets?.length===1){
      const [from]=values,[to]=targets;
      renamed.add(from.path);renamed.add(to.path);
      changed.push(entry('source:'+to.path,to.path,'source',from,to,'renamed'));
    }
  }
  for(const item of removed)if(!renamed.has(item.path))changed.push(entry('source:'+item.path,item.path,'source',item,null,'removed'));
  for(const item of added)if(!renamed.has(item.path))changed.push(entry('source:'+item.path,item.path,'source',null,item,'added'));
  return changed.sort((left,right)=>left.name<right.name?-1:1);
}

function applicationConfig(artifact){
  const {workspace}=artifact;
  return {
    entries:{kind:artifact.kind,...(workspace?{profile:workspace.profile,entries:workspace.entries,pages:workspace.pages??{}}:{})},
    routes:workspace?.routes??[],
    tables:workspace?.tables??{},
    jobs:workspace?.jobs??[],
    theme:artifact.theme??null,
    visual:{edits:artifact.visualEdits??[],assets:artifact.visualAssetHashes??[]},
    build:artifact.toolchain??null,
  };
}

const configNames={
  entries:'入口与页面',routes:'业务路由',tables:'数据表结构',jobs:'后台任务',theme:'应用主题',visual:'可视化调整',build:'构建工具链',
};

export function versionChanges(base,target){
  const previous=applicationConfig(base);
  const next=applicationConfig(target);
  const configuration=Object.entries(configNames).flatMap(([id,name])=>{
    const path=id+'.json';
    const oldText=JSON.stringify(canonicalJson(previous[id]),null,2)+'\n';
    const newText=JSON.stringify(canonicalJson(next[id]),null,2)+'\n';
    return oldText===newText?[]:[entry('config:'+id,name,'config',file(path,oldText),file(path,newText),'modified')];
  });
  return [...sourceChanges(base,target),...configuration];
}

function summarize(change){
  const brief=source=>source?{path:source.path,binary:source.binary,bytes:source.bytes}:null;
  return {...change,before:brief(change.before),after:brief(change.after)};
}

export function changeDetail(change){
  const {before,after}=change;
  const brief=summarize(change);
  if(before?.binary||after?.binary)return {...brief,status:'binary',hunks:[],truncated:false};
  if(change.change==='renamed')return {...brief,status:'renamed',hunks:[],truncated:false};
  if((before?.bytes??0)+(after?.bytes??0)>maxTextBytes)return {...brief,status:'large',hunks:[],truncated:false};
  const patch=structuredPatch(before?.path??'/dev/null',after?.path??'/dev/null',before?.text??'',after?.text??'',
    undefined,undefined,{context:3,timeout:65,maxEditLength:4000});
  if(!patch)return {...brief,status:'large',hunks:[],truncated:false};
  let visibleLines=0,visibleBytes=0,truncated=false,shortLines=false;
  const hunks=[];
  for(const hunk of patch.hunks){
    let old=hunk.oldStart,next=hunk.newStart;
    const lines=[];
    for(const line of hunk.lines){
      const operation=line[0];
      const text=line.slice(1);
      const shortened=text.length>maxLineLength;
      const fragment=shortened?text.slice(0,maxLineLength):text;
      const bytes=Buffer.byteLength(fragment);
      if(visibleLines>=maxShownLines||visibleBytes+bytes>maxShownBytes){truncated=true;break;}
      visibleLines++;visibleBytes+=bytes;shortLines||=shortened;
      lines.push({operation,old:operation===' '||operation==='-'?old++:null,
        new:operation===' '||operation==='+'?next++:null,text:fragment,shortened});
    }
    if(lines.length)hunks.push({oldStart:hunk.oldStart,oldLines:hunk.oldLines,newStart:hunk.newStart,newLines:hunk.newLines,lines});
    if(truncated)break;
  }
  return {...brief,status:'text',hunks,truncated:truncated||shortLines};
}

function versionSummary(version){
  const {id,number,created_at,artifact_hash,kind,restored_from,artifact}=version;
  return {id,number,created_at,artifact_hash,kind,restored_from,workspace:Boolean(artifact.workspace)};
}

export function mountVersionCompare(site,{pool,requireStudio,projectFor,throttle}){
  const prefix='/api/projects/:id/compare';
  async function comparison(req){
    const project=await projectFor(req,req.params.id);
    const invalidPair=()=>new Problem(422,'请选择两个不同的项目版本','COMPARE_VERSIONS_INVALID');
    if(!isId(req.query.base)||!isId(req.query.target))throw invalidPair();
    const base=req.query.base.toLowerCase(),target=req.query.target.toLowerCase();
    if(base===target)throw invalidPair();
    const {rows}=await pool.query(`SELECT v.id,v.number,v.created_at,v.artifact_hash,v.restored_from,t.kind,
      jsonb_build_object('kind',v.artifact->>'kind','workspace',v.artifact->'workspace','theme',v.artifact->'theme',
        'visualEdits',v.artifact->'visualEdits','toolchain',v.artifact->'toolchain',
        'visualAssetHashes',ARRAY(SELECT jsonb_object_keys(CASE WHEN jsonb_typeof(v.artifact->'visualAssets')='object'
          THEN v.artifact->'visualAssets' ELSE '{}'::jsonb END) ORDER BY 1))
      || CASE WHEN v.artifact?'workspace' THEN '{}'::jsonb ELSE jsonb_build_object(
        'html',v.artifact->>'html','css',v.artifact->>'css','js',v.artifact->>'js','backend',v.artifact->>'backend') END AS artifact
      FROM versions v JOIN tasks t ON t.id=v.source_task WHERE v.project_id=$1 AND v.id=ANY($2::uuid[])`,
    [project.id,[base,target]]);
    if(rows.length!==2)throw new Problem(404,'比较的版本不可访问','COMPARE_VERSION_UNAVAILABLE');
    const from=rows.find(row=>row.id===base),to=rows.find(row=>row.id===target);
    return {from,to,changes:versionChanges(from.artifact,to.artifact)};
  }
  site.get(prefix,requireStudio,async(req,res)=>{
    throttle('version-comparison:'+req.account,72,60000);
    const {from,to,changes}=await comparison(req);
    res.json({base:versionSummary(from),target:versionSummary(to),changes:changes.map(summarize)});
  });
  site.get(prefix+'/file',requireStudio,async(req,res)=>{
    throttle('version-diff-file:'+req.account,72,60000);
    if(typeof req.query.file!=='string'||req.query.file.length>180)throw new Problem(422,'请选择一个变更文件');
    const {changes}=await comparison(req);
    const selected=changes.find(change=>change.key===req.query.file);
    if(!selected)throw new Problem(404,'这个文件不在当前版本差异中','COMPARE_FILE_UNAVAILABLE');
    res.json(changeDetail(selected));
  });
}
