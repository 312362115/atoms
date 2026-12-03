import {useEffect,useRef,useState} from 'react';
import type {FormEvent,ReactNode} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {ArrowUpRight,Layers3,Search,Star,X} from 'lucide-react';
import {api,post,reason} from './requests';

type Starter={
  id:string;name:string;description:string;kind:'budget'|'data'|'static';category:string;saved:boolean;cover:string;
};
type Catalog={categories:{id:string;name:string}[];templates:Starter[]};
export type TemplateTrial={trialId:string;channel:string;number:number;document:string;path:string;pages:string[]};
export type StarterGalleryProps={
  compact?:boolean;
  onCreated:(project:string)=>void;
  renderTrial:(trial:TemplateTrial,onReload:()=>void)=>ReactNode;
};

function TemplateDialog({starter,onClose,onCreated,renderTrial}:{
  starter:Starter;onClose:()=>void;onCreated:StarterGalleryProps['onCreated'];renderTrial:StarterGalleryProps['renderTrial'];
}){
  const path='/api/templates/'+starter.id;
  const [trial,setTrial]=useState<TemplateTrial|null>(null);
  const [reload,setReload]=useState(0);
  const [previewError,setPreviewError]=useState('');
  const [error,setError]=useState('');
  const [name,setName]=useState(starter.name);
  const [saving,setSaving]=useState(false);
  const intent=useRef<{name:string;key:string}|null>(null);

  useEffect(()=>{
    let open=true,trialId:string|undefined;
    const close=(id:string)=>void api('/api/template-trials/'+id,{method:'DELETE'}).catch(()=>{});
    setTrial(null);setPreviewError('');
    void post<TemplateTrial>(path+'/trials',{}).then(result=>{
      if(!open){close(result.trialId);return;}
      trialId=result.trialId;setTrial(result);
    }).catch(error=>{if(open)setPreviewError(reason(error));});
    return ()=>{open=false;if(trialId)close(trialId);};
  },[path,reload]);

  async function create(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    if(saving||!name.trim())return;
    const clean=name.trim();
    if(intent.current?.name!==clean)intent.current={name:clean,key:crypto.randomUUID()};
    setSaving(true);setError('');
    try{
      const result=await post<{projectId:string}>(path+'/projects',{name:clean},intent.current.key);
      onCreated(result.projectId);
    }catch(error){setError(reason(error));}
    finally{setSaving(false);}
  }

  const retry=()=>setReload(value=>value+1);
  return <Dialog.Root open onOpenChange={open=>{if(!open&&!saving)onClose();}}>
    <Dialog.Portal><Dialog.Overlay className="dialog-overlay"/>
      <Dialog.Content className="agent-dialog project-template-dialog">
        <header><Dialog.Title>{starter.name}</Dialog.Title><Dialog.Close asChild>
          <button type="button" className="icon-button" disabled={saving} aria-label="关闭模板预览"><X size={17}/></button>
        </Dialog.Close></header>
        <Dialog.Description>{starter.description}</Dialog.Description>
        <div className="template-live" aria-label="模板试用">
          {trial?renderTrial(trial,retry):previewError?<div className="empty">
            <p className="error" role="alert">{previewError}</p><button type="button" onClick={retry}>重新打开试用</button>
          </div>:<p className="empty" role="status">正在打开试用…</p>}
        </div>
        <form className="template-create" onSubmit={create}>
          <label>项目名称<input value={name} maxLength={80} onChange={event=>setName(event.target.value)} required/></label>
          <button className="primary" disabled={saving||!name.trim()}>{saving?'正在创建…':'使用模板'} <ArrowUpRight size={16}/></button>
        </form>
        {error&&<p className="error" role="alert">{error}</p>}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

export function StarterGallery({compact=false,onCreated,renderTrial}:StarterGalleryProps){
  const [catalog,setCatalog]=useState<Catalog|null>(null);
  const [category,setCategory]=useState('');
  const [query,setQuery]=useState('');
  const [savedOnly,setSavedOnly]=useState(false);
  const [selected,setSelected]=useState<Starter|null>(null);
  const [pending,setPending]=useState<string|null>(null);
  const [error,setError]=useState('');
  const [reload,setReload]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    void api<Catalog>('/api/templates',{signal:controller.signal}).then(result=>{
      if(!controller.signal.aborted){setCatalog(result);setError('');}
    }).catch(error=>{if(!controller.signal.aborted)setError(reason(error));});
    return ()=>controller.abort();
  },[reload]);

  async function save(starter:Starter){
    setPending(starter.id);setError('');
    try{
      const result=await api<{saved:boolean}>('/api/templates/'+starter.id+'/bookmark',{method:'PUT',
        headers:{'Content-Type':'application/json'},body:JSON.stringify({saved:!starter.saved})});
      setCatalog(current=>current&&({...current,templates:current.templates.map(item=>item.id===starter.id?{...item,saved:result.saved}:item)}));
    }catch(error){setError(reason(error));}
    finally{setPending(null);}
  }

  const term=query.trim().toLocaleLowerCase();
  const filtered=catalog?.templates.filter(item=>(!category||item.category===category)&&(!savedOnly||item.saved)&&
    (item.name+' '+item.description).toLocaleLowerCase().includes(term))??[];
  return <section className="starter-gallery" aria-label="模板库">
    {!compact&&catalog&&<div className="starter-filters">
      <label className="project-search"><Search size={16}/><span className="sr-only">搜索模板</span>
        <input type="search" placeholder="搜索模板" value={query} onChange={event=>setQuery(event.target.value)}/></label>
      <nav className="resource-tabs" aria-label="模板分类">
        <button type="button" aria-pressed={!category} onClick={()=>setCategory('')}>全部</button>
        {catalog.categories.map(item=><button type="button" key={item.id} aria-pressed={category===item.id} onClick={()=>setCategory(item.id)}>{item.name}</button>)}
      </nav>
      <button type="button" aria-pressed={savedOnly} onClick={()=>setSavedOnly(value=>!value)}><Star size={15}/>已收藏</button>
    </div>}
    {error&&<p className="error" role="alert">{error} <button type="button" onClick={()=>setReload(value=>value+1)}>重试</button></p>}
    {!catalog&&!error&&<p className="empty" role="status">正在读取模板…</p>}
    {catalog&&filtered.length===0&&<p className="empty">{savedOnly?'没有匹配的收藏模板':'没有匹配的模板'}</p>}
    <ul className="starter-grid">{filtered.map(item=>{
      const label=catalog?.categories.find(category=>category.id===item.category)?.name;
      return <li key={item.id} className="starter-tile">
        <button type="button" className="starter-open" aria-label={'预览 '+item.name} onClick={()=>setSelected(item)}>
          <span className="starter-art" aria-hidden="true"><Layers3 size={30}/><img loading="lazy" alt="" src={item.cover}
            onError={event=>{event.currentTarget.hidden=true;}}/></span>
          <span className="starter-text"><strong>{item.name}</strong><small>{item.description}</small></span>
        </button>
        <div className="starter-footer"><span>{label} · {item.kind==='static'?'纯前端':'全栈'}</span>
          <button type="button" className="icon-button" aria-pressed={item.saved} disabled={pending!==null}
            aria-label={(item.saved?'取消收藏 ':'收藏 ')+item.name} onClick={()=>void save(item)}>
            <Star size={16} fill={item.saved?'currentColor':'none'}/></button></div>
      </li>;
    })}</ul>
    {selected&&<TemplateDialog key={selected.id} starter={selected} onClose={()=>setSelected(null)} renderTrial={renderTrial}
      onCreated={project=>{setSelected(null);onCreated(project);}}/>}
  </section>;
}
