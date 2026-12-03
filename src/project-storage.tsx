import {useEffect,useRef,useState} from 'react';
import type {FormEvent} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {Box,Download,File,Folder,FolderPlus,Plus,RefreshCw,Upload,X} from 'lucide-react';
import {api,post,reason} from './requests';
import {storageUrl,uploadObject} from './storage-requests';
import type {StoredEntry} from './storage-requests';

type Environment='preview'|'published';
type StorageSummary={buckets:{name:string;created_at:string|null}[];usage:{entries:number;bytes:number};limits:{maxBuckets:number;maxEnvironmentBytes:number}};
type Operation={kind:'bucket'|'folder'|'rename'|'deleteFile'|'deleteBucket';entry?:StoredEntry};
const environmentNames={preview:'开发',published:'线上'};
const actionNames={bucket:'新建文件桶',folder:'新建文件夹',rename:'重命名文件',deleteFile:'删除条目',deleteBucket:'删除文件桶'};
const shortName=(path:string)=>path.slice(path.lastIndexOf('/')+1);
const inFolder=(folder:string,value:string)=>folder?folder+'/'+value:value;
function formatSize(bytes:number){
  return bytes>=1024*1024?(bytes/(1024*1024)).toFixed(1)+' MiB':bytes>=1024?(bytes/1024).toFixed(1)+' KiB':bytes+' B';
}

function StorageDialog({operation,environment,bucket,onClose,onSave}:{
  operation:Operation;environment:Environment;bucket:string;onClose:()=>void;onSave:(name:string)=>Promise<void>;
}){
  const [name,setName]=useState(operation.entry?shortName(operation.entry.path):'');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const removing=operation.kind==='deleteFile'||operation.kind==='deleteBucket';
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    if(busy)return;
    setBusy(true);setError('');
    try{await onSave(name.normalize('NFC'));}
    catch(error){setError(reason(error));}finally{setBusy(false);}
  }
  return <Dialog.Root open onOpenChange={open=>{if(!open&&!busy)onClose();}}>
    <Dialog.Portal><Dialog.Overlay className="dialog-overlay"/>
      <Dialog.Content className="agent-dialog storage-dialog">
        <header><Dialog.Title>{actionNames[operation.kind]}</Dialog.Title><Dialog.Close asChild>
          <button type="button" className="icon-button" aria-label="关闭文件操作" disabled={busy}><X size={17}/></button>
        </Dialog.Close></header>
        <Dialog.Description>{operation.kind==='bucket'?'私有文件桶 · 开发和线上分别保存文件':environmentNames[environment]+' · '+bucket}</Dialog.Description>
        <form className="agent-form data-edit-form" onSubmit={submit}>
          {removing?<p>确认删除 {operation.entry?.path??bucket}？</p>:<label>
            {operation.kind==='bucket'?'文件桶名称':operation.kind==='folder'?'文件夹名称':'新文件名'}
            <input required maxLength={operation.kind==='bucket'?63:100}
              pattern={operation.kind==='bucket'?'[a-z0-9][a-z0-9\\-]{1,61}[a-z0-9]':undefined}
              value={name} onChange={event=>setName(event.target.value)}/></label>}
          {error&&<p className="error" role="alert">{error}</p>}
          <div className="actions">
            <button className="primary" type="submit" disabled={busy}>{busy?'提交中…':removing?'确认删除':'保存'}</button>
            <button type="button" disabled={busy} onClick={onClose}>取消</button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

export function ProjectStoragePanel({project}:{project:string}){
  const base='/api/projects/'+project+'/storage';
  const [environment,setEnvironment]=useState<Environment>('preview');
  const [bucket,setBucket]=useState('uploads');
  const [folder,setFolder]=useState('');
  const [summary,setSummary]=useState<StorageSummary|null>(null);
  const [entries,setEntries]=useState<StoredEntry[]|null>(null);
  const [reload,setReload]=useState(0);
  const [operation,setOperation]=useState<Operation|null>(null);
  const [status,setStatus]=useState('');
  const [error,setError]=useState('');
  const upload=useRef<HTMLInputElement>(null);
  const uploading=useRef(false);
  const [busy,setBusy]=useState(false);

  useEffect(()=>{
    const controller=new AbortController();
    const query={environment};
    void Promise.all([
      api<StorageSummary>(base+'?'+new URLSearchParams(query),{signal:controller.signal}),
      api<{entries:StoredEntry[]}>(storageUrl(base,bucket,{...query,folder}),{signal:controller.signal}),
    ]).then(([info,listing])=>{
      if(!controller.signal.aborted){setSummary(info);setEntries(listing.entries);}
    }).catch(error=>{if(!controller.signal.aborted)setError(reason(error));});
    return ()=>controller.abort();
  },[base,bucket,environment,folder,reload]);

  function refresh(){
    setEntries(null);setError('');setReload(value=>value+1);
  }
  function navigate(next:string){
    if(folder===next)return;
    setStatus('');setError('');setEntries(null);setFolder(next);
  }
  function selectBucket(next:string){
    if(next===bucket)return;
    setStatus('');setError('');setEntries(null);setFolder('');setBucket(next);
  }
  async function uploadFiles(files:File[]){
    if(uploading.current||!files.length)return;
    uploading.current=true;setBusy(true);setError('');
    let saved=0;
    try{
      for(const file of files){
        const key=inFolder(folder,file.name.normalize('NFC'));
        setStatus('正在上传 '+(saved+1)+' / '+files.length);
        await uploadObject(storageUrl(base,bucket,{environment,key},'/object'),file);
        saved++;
      }
      refresh();setStatus('已上传 '+saved+' 个文件');
    }catch(error){
      refresh();setError(reason(error));setStatus(saved?'已上传 '+saved+' 个文件':'');
    }finally{uploading.current=false;setBusy(false);}
  }
  async function saveOperation(name:string){
    if(!operation)return;
    const bucketPath=base+'/buckets';
    const entry=operation.entry;
    if(!['deleteFile','deleteBucket','bucket'].includes(operation.kind)&&(!name.trim()||/[\\/]/.test(name))){
      throw new Error('请输入单个文件或文件夹名称');
    }
    switch(operation.kind){
      case 'bucket':
        await post(bucketPath+'?'+new URLSearchParams({environment}),{name});
        setBucket(name);setFolder('');
        break;
      case 'folder':
        await post(storageUrl(base,bucket,{environment},'/folders'),{key:inFolder(folder,name)});
        break;
      case 'rename':
        if(!entry)return;
        await api(storageUrl(base,bucket,{environment,key:entry.path},'/object'),{method:'PATCH',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({key:inFolder(folder,name),entryId:entry.id})});
        break;
      case 'deleteFile':
        if(!entry)return;
        await api(storageUrl(base,bucket,{environment,key:entry.path,entryId:entry.id},'/object'),{method:'DELETE'});
        break;
      case 'deleteBucket':
        await api(storageUrl(base,bucket,{environment}),{method:'DELETE'});
        setBucket('uploads');setFolder('');
        break;
    }
    setOperation(null);setStatus({bucket:'文件桶已创建',folder:'文件夹已创建',rename:'文件已重命名',deleteFile:'已删除',deleteBucket:'文件桶已删除'}[operation.kind]);
    refresh();
  }

  const trail=folder?folder.split('/'):[];
  return <section className="project-storage-panel" aria-label="应用存储">
    <header className="data-panel-heading"><h2><Box size={17}/> 应用存储</h2>
      <button type="button" className="icon-button" aria-label="刷新文件列表" disabled={busy} onClick={refresh}><RefreshCw size={16}/></button></header>
    <div className="data-panel-controls">
      <div className="resource-tabs" role="group" aria-label="存储环境">{(Object.keys(environmentNames) as Environment[]).map(item=>
        <button key={item} type="button" disabled={busy} aria-pressed={item===environment} onClick={()=>{
          if(item===environment)return;
          setStatus('');setError('');setEntries(null);setFolder('');setEnvironment(item);
        }}>{environmentNames[item]}</button>)}</div>
      {summary&&<span>{formatSize(summary.usage.bytes)} / {formatSize(summary.limits.maxEnvironmentBytes)}</span>}
    </div>
    <div className="data-panel-controls">
      <label>文件桶<select aria-label="文件桶" value={bucket} disabled={busy||!summary} onChange={event=>selectBucket(event.target.value)}>
        {(summary?.buckets??[{name:'uploads'}]).map(item=><option key={item.name} value={item.name}>{item.name}</option>)}</select></label>
      <div className="actions">
        <span>私有</span>
        <button type="button" disabled={busy||!summary||summary.buckets.length>=summary.limits.maxBuckets}
          onClick={()=>setOperation({kind:'bucket'})}><Plus size={15}/>新建文件桶</button>
        {bucket!=='uploads'&&<button type="button" disabled={busy} onClick={()=>setOperation({kind:'deleteBucket'})}>删除文件桶</button>}
      </div>
    </div>
    <div className="data-panel-controls">
      <nav className="storage-breadcrumb" aria-label="文件路径"><button type="button" disabled={busy||!folder} onClick={()=>navigate('')}>{bucket}</button>
        {trail.map((part,index)=><button key={index} type="button" disabled={busy||index===trail.length-1}
          onClick={()=>navigate(trail.slice(0,index+1).join('/'))}>{part}</button>)}</nav>
      <div className="actions">
        <button type="button" disabled={busy||!entries} onClick={()=>setOperation({kind:'folder'})}><FolderPlus size={15}/>新建文件夹</button>
        <button type="button" className="primary" disabled={busy||!entries} onClick={()=>upload.current?.click()}><Upload size={15}/>上传文件</button>
        <input ref={upload} type="file" hidden multiple aria-label="选择上传文件"
          onChange={event=>{const files=[...(event.currentTarget.files??[])];event.currentTarget.value='';void uploadFiles(files);}}/>
      </div>
    </div>
    {status&&<p role="status" className="data-panel-notice">{status}</p>}
    {error&&<p role="alert" className="error">{error}</p>}
    {!entries&&!error&&<p className="empty" role="status">正在读取文件…</p>}
    {entries?.length===0&&<p className="empty">这个文件夹还没有文件。</p>}
    {entries&&entries.length>0&&<ul className="storage-entries" aria-label="文件列表">
      {entries.map(entry=><li key={entry.id}>
        {entry.kind==='folder'?<button type="button" className="storage-entry-name" disabled={busy} onClick={()=>navigate(entry.path)}>
          <Folder size={16}/>{shortName(entry.path)}</button>:
          <div className="storage-entry-name"><File size={16}/><span>{shortName(entry.path)}</span><small>{formatSize(entry.size)}</small></div>}
        <div className="actions">
          {entry.kind==='file'&&<>
            <a className="data-export" href={storageUrl(base,bucket,{environment,key:entry.path},'/object')} download aria-label={'下载 '+shortName(entry.path)}>
              <Download size={15}/>下载</a>
            <button type="button" disabled={busy} aria-label={'重命名 '+shortName(entry.path)} onClick={()=>setOperation({kind:'rename',entry})}>重命名</button>
          </>}
          <button type="button" disabled={busy} aria-label={'删除 '+shortName(entry.path)} onClick={()=>setOperation({kind:'deleteFile',entry})}>删除</button>
        </div>
      </li>)}
    </ul>}
    {operation&&<StorageDialog operation={operation} environment={environment} bucket={bucket} onClose={()=>setOperation(null)} onSave={saveOperation}/>}
  </section>;
}
