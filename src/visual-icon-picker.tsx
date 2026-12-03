import {createElement,useEffect,useRef,useState} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {X} from 'lucide-react';
import type {VisualIcon} from './visual-editor';
import {api,reason} from './requests';

type IconPage={items:VisualIcon[];next:number|null};
const cacheKey='atoms-recent-design-icons-v1';
function recentIcons():string[]{
  try{
    const stored:unknown=JSON.parse(localStorage.getItem(cacheKey)??'[]');
    return Array.isArray(stored)?stored.filter((name):name is string=>typeof name==='string'&&/^[a-z0-9-]{1,70}$/.test(name)).slice(0,8):[];
  }catch{return [];}
}

export function IconPreview({icon,size=22}:{icon:VisualIcon;size?:number}){
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    {icon.nodes.map(([tag,attributes],index)=>createElement(tag,{...attributes,key:index}))}
  </svg>;
}

export function VisualIconPicker({onPick,onClose}:{onPick:(icon:VisualIcon)=>void;onClose:()=>void}){
  const [query,setQuery]=useState('');
  const [items,setItems]=useState<VisualIcon[]>([]);
  const [recent,setRecent]=useState<VisualIcon[]>([]);
  const [next,setNext]=useState<number|null>(null);
  const [loading,setLoading]=useState(true);
  const [error,setError]=useState('');
  const [revision,setRevision]=useState(0);
  const pending=useRef<AbortController|null>(null);
  const focusBefore=useRef(document.activeElement);

  useEffect(()=>{
    const ids=recentIcons();
    if(!ids.length)return;
    const controller=new AbortController();
    void api<IconPage>('/api/design/icons?'+new URLSearchParams({ids:ids.join(',')}),{signal:controller.signal})
      .then(({items})=>{if(!controller.signal.aborted)setRecent(items);}).catch(()=>{});
    return ()=>controller.abort();
  },[]);

  async function load(offset=0){
    pending.current?.abort();
    const controller=new AbortController();
    pending.current=controller;setLoading(true);setError('');
    if(!offset){setItems([]);setNext(null);}
    try{
      const result=await api<IconPage>('/api/design/icons?'+new URLSearchParams({q:query,after:String(offset)}),{signal:controller.signal});
      if(!controller.signal.aborted){setItems(previous=>offset?[...previous,...result.items]:result.items);setNext(result.next);}
    }catch(error){if(!controller.signal.aborted)setError(reason(error));}
    finally{if(pending.current===controller){pending.current=null;setLoading(false);}}
  }
  useEffect(()=>{void load();return ()=>pending.current?.abort();},[query,revision]);

  function pick(icon:VisualIcon){
    try{localStorage.setItem(cacheKey,JSON.stringify([icon.name,...recentIcons().filter(name=>name!==icon.name)].slice(0,8)));}catch{/* Selection works with storage disabled. */}
    onPick(icon);
  }

  function grid(icons:VisualIcon[]){
    return <ul className="visual-icon-grid">{icons.map(icon=><li key={icon.name}>
      <button type="button" title={icon.name} onClick={()=>pick(icon)}><IconPreview icon={icon}/><span>{icon.name}</span></button>
    </li>)}</ul>;
  }

  return <Dialog.Root open onOpenChange={open=>{if(!open)onClose();}}><Dialog.Portal><Dialog.Overlay className="dialog-overlay"/>
    <Dialog.Content className="agent-dialog visual-icon-dialog" onCloseAutoFocus={event=>{
      const element=focusBefore.current;
      if(element instanceof HTMLElement&&element.isConnected){event.preventDefault();element.focus();}
    }}>
      <header><Dialog.Title>替换 SVG 图标</Dialog.Title><Dialog.Close asChild><button type="button" className="icon-button"
        aria-label="关闭图标库"><X size={17}/></button></Dialog.Close></header>
      <Dialog.Description className="sr-only">搜索 Lucide 图标并应用到当前选区。</Dialog.Description>
      <input type="search" aria-label="搜索图标" placeholder="搜索图标" maxLength={80} value={query} onChange={event=>setQuery(event.target.value)}/>
      {!query.trim()&&recent.length>0&&<section aria-label="最近使用的图标"><h3>最近使用</h3>{grid(recent)}</section>}
      <section aria-label="图标搜索结果">
        {items.length>0&&grid(items)}
        {loading&&<p role="status">正在读取图标…</p>}
        {!loading&&!error&&items.length===0&&<p>没有匹配的图标。</p>}
        {error&&<p className="error" role="alert">{error} <button type="button" onClick={()=>setRevision(value=>value+1)}>重试</button></p>}
        {next!==null&&<button type="button" disabled={loading} onClick={()=>void load(next)}>查看更多</button>}
      </section>
    </Dialog.Content>
  </Dialog.Portal></Dialog.Root>;
}
