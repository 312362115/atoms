import {useEffect,useRef,useState} from 'react';
import {ArrowDownToLine,Search} from 'lucide-react';
import {api,reason} from './requests';

type TimelineMessage={id:string;source:'prompt'|'feedback'|'followup';created_at:string;status:string;preview:string};
type Page={messages:TimelineMessage[];total:number;nextBefore:string|null};
export type ConversationFocus={id:string;taskId:string|null;source:'prompt'|'feedback'|'followup';body?:string;
  status?:string;created_at?:string};

const time=new Intl.DateTimeFormat('zh-CN',{dateStyle:'medium',timeStyle:'short'});
const sourceNames={prompt:'项目需求',feedback:'计划反馈',followup:'后续需求'};
const queueStatuses:Record<string,string>={pending:'等待中',expired:'已过期',cancelled:'已移出'};
export const followupMessageStatus=(value?:string)=>queueStatuses[value??'']??'后续需求';

function Match({text,query}:{text:string;query:string}){
  const index=query?text.toLowerCase().indexOf(query.toLowerCase()):-1;
  if(index<0)return text;
  const end=index+query.length;
  return <>{text.slice(0,index)}<mark>{text.slice(index,end)}</mark>{text.slice(end)}</>;
}

export function ProjectMessages({project,jumping,onJump}:{project:string;jumping:boolean;onJump:(id:string)=>void}){
  const [search,setSearch]=useState('');
  const [loaded,setLoaded]=useState<{query:string;page:Page}|null>(null);
  const [error,setError]=useState('');
  const [morePending,setMorePending]=useState(false);
  const [refresh,setRefresh]=useState(0);
  const request=useRef<AbortController|null>(null);
  const query=search.trim();
  const page=loaded?.query===query?loaded.page:null;
  const base='/api/projects/'+project+'/messages';

  useEffect(()=>{
    const controller=new AbortController();
    request.current=controller;
    setLoaded(null);setError('');setMorePending(false);
    const params=new URLSearchParams({q:query});
    const timer=setTimeout(()=>{
      void api<Page>(base+'?'+params,{signal:controller.signal})
        .then(result=>{if(!controller.signal.aborted)setLoaded({query,page:result});})
        .catch(error=>{if(!controller.signal.aborted)setError(reason(error));});
    },query?180:0);
    return ()=>{clearTimeout(timer);controller.abort();};
  },[base,query,refresh]);

  async function more(){
    if(!page?.nextBefore||!request.current||morePending)return;
    const signal=request.current.signal;
    const params=new URLSearchParams({q:query,before:page.nextBefore});
    setMorePending(true);setError('');
    try{
      const result=await api<Page>(base+'?'+params,{signal});
      if(signal.aborted)return;
      const existing=new Set(page.messages.map(message=>message.id));
      setLoaded({query,page:{...result,messages:[...page.messages,...result.messages.filter(message=>!existing.has(message.id))]}});
    }catch(e){if(!signal.aborted)setError(reason(e));}
    finally{if(!signal.aborted)setMorePending(false);}
  }

  return <section className="timeline" aria-label="消息时间线">
    <label className="project-search"><Search size={15}/><span className="sr-only">搜索消息</span>
      <input type="search" maxLength={160} value={search} onChange={event=>setSearch(event.target.value)} placeholder="搜索消息"/>
    </label>
    {error&&<p className="error" role="alert">{error} <button type="button" onClick={()=>setRefresh(value=>value+1)}>重新加载</button></p>}
    {!page&&!error&&<p className="empty" role="status">正在读取消息…</p>}
    {page&&<>
      <p className="timeline-count" role="status">{page.total} 条{query?'匹配消息':'消息'}</p>
      {page.messages.length===0?<p className="empty">{query?'没有匹配的消息':'项目还没有消息'}</p>:
        <ol className="timeline-list">{page.messages.map(message=><li key={message.id}>
          <header><span>{sourceNames[message.source]}{message.source==='followup'&&' · '+followupMessageStatus(message.status)}</span>
            <time dateTime={message.created_at}>{time.format(new Date(message.created_at))}</time></header>
          <p><Match text={message.preview} query={query}/></p>
          <button type="button" disabled={jumping} onClick={()=>onJump(message.id)}><ArrowDownToLine size={15}/>跳转到消息</button>
        </li>)}</ol>}
      {page.nextBefore&&<button type="button" disabled={morePending} onClick={()=>void more()}>{morePending?'正在读取…':'加载更早消息'}</button>}
    </>}
  </section>;
}
