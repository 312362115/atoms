import {useEffect,useState} from 'react';
import type {ReactNode} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {FileCode2,Plus} from 'lucide-react';
import {api,post,reason} from './requests';
import {useProjectIndex} from './project-index';

export type OrganizedProject={id:string;name:string;archived_at?:string|null;published_version:string|null;published_paused_at:string|null;
  current_version:string|null;generation:number;folder_id:string|null;favorite:boolean;updated_at?:string;latest_phase?:string|null;
  current_thumbnail?:boolean;published_thumbnail?:boolean;releaseUrl?:string|null};
export type OrganizationChange={kind:'rename';name:string}|{kind:'archive';at:string|null}|{kind:'delete'}|
  {kind:'unpublish';generation:number};
type Folder={id:string;name:string};

function ProjectActions({project,onClose,onChange}:{project:OrganizedProject;onClose:()=>void;onChange:(value:OrganizationChange)=>void}){
  const [choice,setChoice]=useState<'menu'|'rename'|'delete'|'unpublish'>('menu');
  const [name,setName]=useState(project.name);
  const [confirmation,setConfirmation]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const path='/api/projects/'+project.id;
  async function save(action:()=>Promise<OrganizationChange>){
    setBusy(true);setError('');
    try{const result=await action();onChange(result);onClose();}
    catch(error){setError(reason(error));}
    finally{setBusy(false);}
  }
  function archive(){
    void save(async()=>{
      const result=await api<{archived_at:string|null}>(path+'/archive',{method:'PATCH',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({archived:!project.archived_at})});
      return {kind:'archive',at:result.archived_at};
    });
  }
  async function unpublish(){
    const task=await post<{taskId:string}>(path+'/releases',{operation:'unpublish',baseVersion:project.current_version,generation:project.generation},crypto.randomUUID());
    const finishBy=Date.now()+45000;
    while(Date.now()<finishBy){
      const status=await api<{phase:string;error?:string|null}>(path+'/tasks/'+task.taskId);
      if(status.phase==='succeeded'){
        const state=await api<{generation:number}>(path);
        return {kind:'unpublish',generation:state.generation} as const;
      }
      if(status.phase==='failed'||status.phase==='cancelled')throw new Error(status.error??'下线任务已停止');
      await new Promise(resolve=>setTimeout(resolve,700));
    }
    throw new Error('下线任务仍在处理，可在发布页查看状态。');
  }
  const back=()=>{setChoice('menu');setError('');};
  return <Dialog.Root open onOpenChange={open=>{if(!open&&!busy)onClose();}}>
    <Dialog.Portal><Dialog.Overlay className="dialog-overlay"/>
      <Dialog.Content className="agent-dialog organization-dialog">
        <Dialog.Title>{choice==='rename'?'重命名项目':choice==='delete'?'删除项目':choice==='unpublish'?'下线应用':'项目操作'}</Dialog.Title>
        <Dialog.Description>{project.name}</Dialog.Description>
        {error&&<p className="error" role="alert">{error}</p>}
        {choice==='menu'?<div className="project-operation-menu">
          <button type="button" disabled={busy} onClick={()=>setChoice('rename')}>重命名项目</button>
          <button type="button" disabled={busy} onClick={archive}>{project.archived_at?'恢复项目':'归档项目'}</button>
          {project.published_version&&<button type="button" disabled={busy} onClick={()=>setChoice('unpublish')}>下线应用</button>}
          <button type="button" disabled={busy} onClick={()=>setChoice('delete')}>删除项目</button>
        </div>:choice==='rename'?<form onSubmit={event=>{
          event.preventDefault();
          if(!name.trim()||busy)return;
          void save(async()=>({kind:'rename',name:(await api<{name:string}>(path,{method:'PATCH',headers:{'Content-Type':'application/json'},
            body:JSON.stringify({name})})).name}));
        }}><label>项目名称<input value={name} maxLength={80} required disabled={busy} onChange={event=>setName(event.target.value)}/></label>
          <div className="actions"><button type="button" disabled={busy} onClick={back}>返回</button>
            <button type="submit" className="primary" disabled={busy||!name.trim()}>保存</button></div></form>:
          choice==='delete'?<form onSubmit={event=>{
            event.preventDefault();
            if(confirmation!==project.name||busy)return;
            void save(async()=>{await api(path,{method:'DELETE',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:confirmation})});
              return {kind:'delete'};});
          }}><p>删除后，项目会从工作台移除，已发布应用将停止访问。项目文件由系统内部保留。</p>
            <label>输入项目名称以确认<input value={confirmation} required maxLength={80} disabled={busy}
              onChange={event=>setConfirmation(event.target.value)}/></label>
            <div className="actions"><button type="button" disabled={busy} onClick={back}>取消</button>
              <button type="submit" className="organization-danger" disabled={busy||confirmation!==project.name}>确认删除项目</button></div>
          </form>:<><p>下线后发布地址停止提供应用，工作台与已有数据保留。</p>
            <div className="actions"><button type="button" disabled={busy} onClick={back}>取消</button>
              <button type="button" className="primary" disabled={busy} onClick={()=>void save(unpublish)}>{busy?'正在下线…':'确认下线'}</button></div></>}
        {choice==='menu'&&busy&&<p role="status">正在保存项目状态…</p>}
        {choice==='menu'&&<div className="actions"><button type="button" disabled={busy} onClick={onClose}>关闭</button></div>}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

function FolderActions({folder,onClose,onChange}:{folder:Folder;onClose:()=>void;onChange:(folder:Folder|null)=>void}){
  const [name,setName]=useState(folder.name);
  const [deleting,setDeleting]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  async function save(){
    setBusy(true);setError('');
    try{
      const updated=await api<Folder|null>('/api/project-folders/'+folder.id,{method:deleting?'DELETE':'PATCH',
        headers:{'Content-Type':'application/json'},body:JSON.stringify({name:deleting?folder.name:name})});
      onChange(deleting?null:updated);onClose();
    }catch(error){setError(reason(error));}
    finally{setBusy(false);}
  }
  return <Dialog.Root open onOpenChange={open=>{if(!open&&!busy)onClose();}}>
    <Dialog.Portal><Dialog.Overlay className="dialog-overlay"/>
      <Dialog.Content className="agent-dialog organization-dialog">
        <Dialog.Title>{deleting?'移除文件夹':'管理文件夹'}</Dialog.Title>
        <Dialog.Description>{folder.name}</Dialog.Description>
        {error&&<p className="error" role="alert">{error}</p>}
        <form onSubmit={event=>{event.preventDefault();if(!busy&&(deleting||name.trim()))void save();}}>
          {deleting?<p>文件夹里的项目会移动到全部项目列表，项目和数据会保留。</p>:
            <label>文件夹名称<input value={name} maxLength={60} required disabled={busy} onChange={event=>setName(event.target.value)}/></label>}
          <div className="actions"><button type="button" disabled={busy} onClick={()=>deleting?setDeleting(false):onClose()}>取消</button>
            {!deleting&&<button type="button" disabled={busy} onClick={()=>{setError('');setDeleting(true);}}>移除文件夹</button>}
            <button type="submit" className={deleting?'organization-danger':'primary'} disabled={busy||!deleting&&!name.trim()}>
              {deleting?'确认移除文件夹':'保存名称'}</button></div>
        </form>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

export default function ProjectOrganization({folder,onCreate,onImport,render,onProjectChange,onFolderChange,onSync}:{
  folder:Folder|undefined;onCreate:()=>void;onImport:()=>void;
  render:(rows:OrganizedProject[],archived:boolean,onManage:(row:OrganizedProject)=>void,onUpdated:()=>void)=>ReactNode;
  onProjectChange:(row:OrganizedProject,change:OrganizationChange)=>void;onFolderChange:(id:string,folder:Folder|null)=>void;
  onSync:(projects:OrganizedProject[],folders:Folder[])=>void;
}){
  const [view,setView]=useState<'all'|'favorites'|'archive'>('all');
  const [search,setSearch]=useState('');
  const [refresh,setRefresh]=useState(0);
  const [managed,setManaged]=useState<OrganizedProject|null>(null);
  const [manageFolder,setManageFolder]=useState(false);
  const archived=view==='archive';
  const {rows,error,loading,next,reload,more}=useProjectIndex(view,folder?.id,search);
  useEffect(()=>{
    let controller:AbortController|undefined;
    function sync(){
      controller?.abort();
      const request=new AbortController();controller=request;
      void api<{mode:string;projects:OrganizedProject[];folders:Folder[]}>('/api/bootstrap',{signal:request.signal}).then(result=>{
        if(!request.signal.aborted&&result.mode==='studio')onSync(result.projects,result.folders);
      }).catch(()=>{});
    }
    const focus=()=>{sync();reload();};
    sync();window.addEventListener('focus',focus);
    return ()=>{controller?.abort();window.removeEventListener('focus',focus);};
  },[onSync,refresh,reload]);

  function updated(){setRefresh(value=>value+1);reload();}
  return <section className="dashboard-page"><header><h1>{folder?.name??'项目'}</h1>
    <div className="actions">{folder&&<button type="button" onClick={()=>setManageFolder(true)}>管理文件夹</button>}
      <button type="button" onClick={onImport}><FileCode2 size={16}/>导入项目</button>
      <button className="primary" onClick={onCreate}><Plus size={16}/>新建</button></div></header>
    <nav className="resource-tabs" aria-label="项目筛选">
      <button type="button" aria-pressed={view==='all'} onClick={()=>setView('all')}>全部</button>
      <button type="button" aria-pressed={view==='favorites'} onClick={()=>setView('favorites')}>已收藏</button>
      {!folder&&<button type="button" aria-pressed={archived} onClick={()=>setView('archive')}>已归档</button>}
    </nav>
    <label className="project-search"><span className="sr-only">搜索项目</span>
      <input type="search" placeholder="搜索项目" value={search} maxLength={80} onChange={event=>setSearch(event.target.value)}/></label>
    {error&&<p className="error" role="alert">{error} <button type="button" onClick={reload}>重试</button></p>}
    {rows===null&&!error&&<p role="status">正在读取项目…</p>}
    {rows&&(rows.length?render(rows,archived,setManaged,updated):
      <p className="empty">{search.trim()?'没有匹配的项目':archived?'暂无归档项目':view==='favorites'?'暂无收藏项目':'还没有项目'}</p>)}
    {next&&<button type="button" disabled={loading} onClick={()=>void more()}>{loading?'正在读取…':'加载更多项目'}</button>}
    {managed&&<ProjectActions project={managed} onClose={()=>setManaged(null)} onChange={change=>{
      onProjectChange(managed,change);
      updated();
    }}/>}
    {folder&&manageFolder&&<FolderActions folder={folder} onClose={()=>setManageFolder(false)}
      onChange={value=>{onFolderChange(folder.id,value);updated();}}/>}
  </section>;
}
