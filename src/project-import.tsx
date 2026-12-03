import {useEffect,useRef,useState} from 'react';
import type {FormEvent} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {Github,Plus,Upload} from 'lucide-react';
import {api,reason} from './requests';

type Kind='static'|'data'|'budget';
type PythonProfile='python-web-v1'|'python-asgi-v1';
type PageEntries={html:string|null;frontend:string|null;styles:string|null};
type ImportEntries=PageEntries & {backend:string|null};
type ImportPage=PageEntries & {id:string;path:string;fixed:boolean};
type GitHubSource={owner:string;name:string;ref:string;revision:string|null;tracking:boolean;unseeded?:boolean};
type ImportDraft={id:string;filename:string;format:'bundle'|'source';files:string[];kind:Kind;profile:string;entries:ImportEntries;
  pages:Record<string,PageEntries>;requiredRoutes:string[];projectName:string;versionNumber:number|null;
  routeCount:number;skipped:number;unresolved?:number;expiresAt:string;github?:GitHubSource};
export type ImportSelection={name:string;kind:Kind;entries:ImportEntries;pages:Record<string,PageEntries>;profile?:PythonProfile};
export type ImportOrigin={filename:string;format:'bundle'|'source';source_project_name:string;
  source_version_number:number|null;source_hash:string|null;github:GitHubSource|null};
export type RepositoryUpdate={project:string;baseVersion:string};
export const githubUrl=(source:GitHubSource)=>'https://github.com/'+encodeURIComponent(source.owner)+'/'+encodeURIComponent(source.name);
const emptyPage:PageEntries={html:null,frontend:null,styles:null};
const maxArchiveBytes=48*1024*1024;
const maxSubpages=7;

function EntrySelect({label,files,value,disabled,optional=false,onChange}:{label:string;files:string[];value:string|null;
  disabled:boolean;optional?:boolean;onChange:(value:string|null)=>void}){
  return <label>{label}<select required={!optional} disabled={disabled} value={value??''}
    onChange={event=>onChange(event.target.value||null)}>
    <option value="">{optional?'无':'请选择文件'}</option>
    {files.map(file=><option key={file} value={file}>{file}</option>)}
  </select></label>;
}

function PageFields({files,value,disabled,onChange}:{files:string[];value:PageEntries;disabled:boolean;
  onChange:(key:keyof PageEntries,value:string|null)=>void}){
  return <div className="import-entries">
    <EntrySelect label="HTML 入口" files={files.filter(path=>/\.html$/.test(path))} value={value.html} disabled={disabled}
      onChange={file=>onChange('html',file)}/>
    <EntrySelect label="前端入口" files={files.filter(path=>/\.(?:mjs|js|jsx|ts|tsx)$/.test(path))} value={value.frontend} disabled={disabled}
      onChange={file=>onChange('frontend',file)}/>
    <EntrySelect label="样式入口" files={files.filter(path=>/\.css$/.test(path))} value={value.styles} disabled={disabled} optional
      onChange={file=>onChange('styles',file)}/>
  </div>;
}

function ImportForm({draft,busy,onClose,onSubmit,updating}:{draft:ImportDraft;busy:boolean;onClose:()=>void;updating:boolean;
  onSubmit:(id:string,values:ImportSelection)=>Promise<void>}){
  const [name,setName]=useState(()=>(draft.projectName||draft.filename.replace(/\.zip$/i,'')).slice(0,80));
  const [kind,setKind]=useState(draft.kind);
  const [pythonProfile,setPythonProfile]=useState<PythonProfile>(draft.profile==='python-asgi-v1'?'python-asgi-v1':'python-web-v1');
  const [entries,setEntries]=useState(draft.entries);
  const [pages,setPages]=useState<ImportPage[]>(()=>Object.entries(draft.pages).map(([path,page])=>({
    ...page,path,id:crypto.randomUUID(),fixed:draft.requiredRoutes.includes(path),
  })));
  const cleanPaths=pages.map(page=>page.path.trim());
  const python=kind!=='static'&&entries.backend?.endsWith('.py');
  const readable=Boolean(entries.html&&entries.frontend&&(kind==='static'||entries.backend))&&
    pages.every(page=>page.html&&page.frontend&&page.path.trim())&&new Set(cleanPaths).size===cleanPaths.length;
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    if(!readable||!name.trim()||busy)return;
    await onSubmit(draft.id,{name:name.trim(),kind,entries:{...entries,backend:kind==='static'?null:entries.backend},
      ...(python?{profile:pythonProfile}:{}),
      pages:Object.fromEntries(pages.map(({path,html,frontend,styles})=>[path.trim(),{html,frontend,styles}]))});
  }
  return <form className="project-import-form" onSubmit={submit}>
    <label>{updating?'项目名称':'新项目名称'}<input required maxLength={80} value={name} disabled={busy}
      readOnly={updating} onChange={event=>setName(event.target.value)}/></label>
    <label>应用类型<select value={kind} disabled={busy||draft.format==='bundle'||updating} onChange={event=>setKind(event.target.value as Kind)}>
      <option value="static">纯前端应用</option><option value="data">通用全栈应用</option><option value="budget">预算全栈应用</option>
    </select></label>
    <fieldset><legend>首页</legend>
      <PageFields files={draft.files} value={entries} disabled={busy} onChange={(key,file)=>setEntries(current=>({...current,[key]:file}))}/>
      {kind!=='static'&&<EntrySelect label="后端入口" files={draft.files.filter(path=>/\.(?:mjs|js|ts|py)$/.test(path)&&
        (draft.format!=='bundle'||Boolean(draft.profile?.startsWith('python-'))===path.endsWith('.py')))}
        value={entries.backend} disabled={busy} onChange={file=>setEntries(value=>({...value,backend:file}))}/>}
      {python&&<label>Python 运行方式<select value={pythonProfile} disabled={busy||draft.format==='bundle'}
        onChange={event=>setPythonProfile(event.target.value as PythonProfile)}>
        <option value="python-web-v1">WSGI</option><option value="python-asgi-v1">ASGI / FastAPI</option>
      </select></label>}
    </fieldset>
    {pages.map((page,index)=><fieldset key={page.id}><legend>子页 {index+1}</legend>
      <div className="import-page-path">
        <label>页面路径<input required placeholder="/reports" maxLength={120} value={page.path} readOnly={page.fixed} disabled={busy}
          onChange={event=>{
            const path=event.target.value;
            setPages(current=>current.map(item=>item.id===page.id?{...item,path}:item));
          }}/></label>
        {!page.fixed&&<button type="button" disabled={busy} onClick={()=>setPages(current=>current.filter(item=>item.id!==page.id))}>移除页面</button>}
      </div>
      <PageFields files={draft.files} value={page} disabled={busy}
        onChange={(key,file)=>setPages(current=>current.map(item=>item.id===page.id?{...item,[key]:file}:item))}/>
    </fieldset>)}
    <div className="actions import-form-actions">
      {pages.length<maxSubpages&&<button type="button" disabled={busy}
        onClick={()=>setPages(current=>[...current,{...emptyPage,id:crypto.randomUUID(),path:'',fixed:false}])}>
        <Plus size={15}/>添加子页</button>}
      <button type="button" disabled={busy} onClick={onClose}>取消</button>
      <button type="submit" className="primary" disabled={busy||!readable||!name.trim()}>{busy?'正在提交…':updating?'构建仓库更新':'导入并构建'}</button>
    </div>
  </form>;
}

export function ProjectImportDialog({busy,error,onClose,onInspect,onSubmit,update}:{busy:boolean;error:string;
  onClose:()=>void;onInspect:()=>void;onSubmit:(id:string,values:ImportSelection)=>Promise<void>;update?:RepositoryUpdate|null}){
  const [draft,setDraft]=useState<ImportDraft|null>(null);
  const [checking,setChecking]=useState(false);
  const [uploadError,setUploadError]=useState('');
  const [mode,setMode]=useState<'archive'|'github'>(update?'github':'archive');
  const [repository,setRepository]=useState('');
  const [ref,setRef]=useState('');
  const upload=useRef<AbortController|null>(null);
  const picker=useRef<HTMLInputElement>(null);
  useEffect(()=>()=>upload.current?.abort(),[]);
  function discard(value:ImportDraft|null){
    if(value)void api('/api/project-imports/'+value.id,{method:'DELETE'}).catch(()=>{});
  }
  function close(){
    if(busy)return;
    upload.current?.abort();
    discard(draft);
    onClose();
  }
  async function inspect(path:string,options:RequestInit){
    if(upload.current)return;
    setUploadError('');onInspect();
    discard(draft);setDraft(null);
    const controller=new AbortController();
    upload.current=controller;setChecking(true);
    try{
      const inspected=await api<ImportDraft>(path,{...options,method:'POST',signal:controller.signal});
      if(!controller.signal.aborted)setDraft(inspected);else discard(inspected);
    }catch(e){if(!controller.signal.aborted)setUploadError(reason(e));}
    finally{
      if(upload.current===controller){upload.current=null;if(!controller.signal.aborted)setChecking(false);}
    }
  }
  function inspectZip(file:File){
    if(!/\.zip$/i.test(file.name)||file.size>maxArchiveBytes){setUploadError('请选择 48 MiB 以内的项目 ZIP');return;}
    void inspect('/api/project-imports',{body:file,headers:{'Content-Type':'application/octet-stream','X-Atoms-Filename':encodeURIComponent(file.name)}});
  }
  function selectMode(next:typeof mode){
    if(mode===next)return;
    discard(draft);setDraft(null);setUploadError('');onInspect();setMode(next);
  }
  function changeRepository(value:string,field:(next:string)=>void){
    if(draft){discard(draft);setDraft(null);}
    setUploadError('');onInspect();field(value);
  }
  function inspectRepository(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    const endpoint=update?'/api/projects/'+update.project+'/github/pull':'/api/project-imports/github';
    void inspect(endpoint,{headers:{'Content-Type':'application/json'},body:JSON.stringify(update?
      {baseVersion:update.baseVersion}:{repository:repository.trim(),ref:ref.trim()})});
  }
  return <Dialog.Root open onOpenChange={open=>{if(!open)close();}}>
    <Dialog.Portal><Dialog.Overlay className="dialog-overlay"/>
      <Dialog.Content className="agent-dialog project-import-dialog">
        <Dialog.Title>{update?'获取 GitHub 更新':'导入项目'}</Dialog.Title>
        <Dialog.Description>{update?'从仓库源码构建新的工作台版本。当前版本保留在历史中，线上版本和业务数据继续可用。':
          '检查来源和入口后，在隔离环境构建项目。'}</Dialog.Description>
        {!update&&<div className="resource-tabs import-modes" role="group" aria-label="导入方式">
          <button type="button" aria-pressed={mode==='archive'} disabled={busy||checking} onClick={()=>selectMode('archive')}>ZIP 文件</button>
          <button type="button" aria-pressed={mode==='github'} disabled={busy||checking} onClick={()=>selectMode('github')}><Github size={15}/> GitHub</button>
        </div>}
        {mode==='archive'?<div className="actions import-picker">
          <input ref={picker} hidden type="file" accept=".zip" aria-label="选择 ZIP 项目包" onChange={event=>{
            const file=event.currentTarget.files?.[0];event.currentTarget.value='';if(file)inspectZip(file);
          }}/>
          <button type="button" disabled={busy||checking} onClick={()=>picker.current?.click()}><Upload size={16}/> {draft?'更换 ZIP':'选择 ZIP'}</button>
        </div>:<form className="project-import-form import-repository" onSubmit={inspectRepository}>
          {!update&&<><label>GitHub 仓库<input required maxLength={240} autoCapitalize="none" disabled={busy||checking}
            placeholder="owner/repository" value={repository} onChange={event=>changeRepository(event.target.value,setRepository)}/></label>
            <label>分支或提交 SHA<input maxLength={200} autoCapitalize="none" disabled={busy||checking}
              placeholder="留空使用默认分支" value={ref} onChange={event=>changeRepository(event.target.value,setRef)}/></label></>}
          <div className="actions"><button type="submit" disabled={busy||checking||!update&&!repository.trim()}>
            {draft?'重新检查':update?'检查分支更新':'检查仓库'}</button></div>
        </form>}
        {checking&&<p className="project-import-summary" role="status">{mode==='github'?'正在读取仓库和检查源码…':'正在检查项目包…'}</p>}
        {(uploadError||error)&&<p className="error" role="alert">{uploadError||error}</p>}
        {draft?<>
          {draft.github?.revision&&<p className="project-import-summary"><a href={githubUrl(draft.github)+'/commit/'+draft.github.revision}
            target="_blank" rel="noreferrer">{draft.github.owner}/{draft.github.name} · {draft.github.revision.slice(0,8)}</a>
            {draft.github.tracking&&` · ${draft.github.ref}`}</p>}
          <p className="project-import-summary">{draft.filename} · {draft.files.length} 个源码文件
            {draft.format==='bundle'&&' · 已核对 SHA-256'}{draft.routeCount>0&&` · ${draft.routeCount} 条业务路由`}</p>
          {draft.skipped>0&&<p className="project-import-summary">已跳过 {draft.skipped} 个非源码文件或构建缓存。</p>}
          {Boolean(draft.unresolved)&&<p className="project-import-summary">HTML 中有未解析的脚本或样式引用。请检查入口。</p>}
          <ImportForm key={draft.id} draft={draft} busy={busy} onClose={close} onSubmit={onSubmit} updating={Boolean(update)}/>
        </>:<div className="actions"><button type="button" onClick={close}>取消</button></div>}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
