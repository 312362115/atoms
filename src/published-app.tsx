import {useCallback,useEffect,useRef,useState} from 'react';
import {api,applicationPrefix,reason,RequestError} from './requests';
import {Preview} from './app-preview';

export type PublishedProject={id:string;name:string;version:string|null;generation:number;paused:boolean};
type Availability=Pick<PublishedProject,'version'|'generation'|'paused'>;
type LiveFrame={channel:string;document?:string;src?:string;number:number;path?:string;pages?:string[];version:string;generation:number};
const pagePath=()=>window.location.pathname.slice(applicationPrefix().length)||'/';

export default function PublishedApp({project,onExit}:{project:PublishedProject;onExit:()=>void}){
  const [data,setData]=useState<LiveFrame|null>(null);
  const [availability,setAvailability]=useState<Availability>(()=>({version:project.version,generation:project.generation,paused:project.paused}));
  const [error,setError]=useState('');
  const [loading,setLoading]=useState(false);
  const [reload,setReload]=useState(0);
  const [path,setPath]=useState(pagePath);
  const nextObservation=useRef(0);
  const lastObservation=useRef(0);
  const available=availability.version!==null&&!availability.paused;
  const visible=available&&data&&(data.path??'/')===path?data:null;
  const changed=visible&&(visible.version!==availability.version||visible.generation!==availability.generation);
  const loadAgain=()=>setReload(value=>value+1);
  const observe=useCallback((order:number,update:Availability|((value:Availability)=>Availability))=>{
    if(order<lastObservation.current)return;
    lastObservation.current=order;
    setAvailability(previous=>{
      const latest=typeof update==='function'?update(previous):update;
      return previous.version===latest.version&&previous.generation===latest.generation&&previous.paused===latest.paused?previous:latest;
    });
  },[]);
  const navigate=useCallback((next:string)=>{
    if(pagePath()===next)return;
    window.history.pushState(null,'',applicationPrefix()+next);setPath(next);
  },[]);
  useEffect(()=>{
    const pop=()=>setPath(pagePath());
    window.addEventListener('popstate',pop);
    return ()=>window.removeEventListener('popstate',pop);
  },[]);
  useEffect(()=>{
    const controller=new AbortController();
    let checking=false;
    async function check(){
      if(checking||document.visibilityState==='hidden'||controller.signal.aborted)return;
      checking=true;
      const order=++nextObservation.current;
      try{
        const latest=await api<Availability>('/api/live/status',{signal:controller.signal});
        if(!controller.signal.aborted)observe(order,latest);
      }catch{ /* App requests surface session and network errors. */ }
      finally{checking=false;}
    }
    const timer=setInterval(check,5000);
    document.addEventListener('visibilitychange',check);
    return ()=>{controller.abort();clearInterval(timer);document.removeEventListener('visibilitychange',check);};
  },[project.id,observe]);
  useEffect(()=>{
    setError('');
    if(!available){setData(null);setLoading(false);return;}
    const controller=new AbortController();
    const order=++nextObservation.current;
    setLoading(true);
    void api<LiveFrame>('/api/live?page='+encodeURIComponent(path),{signal:controller.signal})
      .then(result=>{
        if(controller.signal.aborted)return;
        setData(result);
        observe(order,{version:result.version,generation:result.generation,paused:false});
      })
      .catch(error=>{
        if(controller.signal.aborted)return;
        if(error instanceof RequestError&&error.code==='APP_PAUSED')observe(order,previous=>({...previous,paused:true}));
        else setError(reason(error));
      }).finally(()=>{if(!controller.signal.aborted)setLoading(false);});
    return ()=>controller.abort();
  },[available,reload,path,project.id,observe]);

  return <div className="published"><header><strong>{project.name}</strong><button onClick={onExit}>退出</button></header>
    {availability.paused?<section className="published-state" aria-label="应用运行状态"><h1>应用已暂停</h1>
      <p>恢复运行后，此地址会重新打开应用。</p></section>:!availability.version&&<p className="empty">应用尚未发布</p>}
    {available&&loading&&!visible&&<p className="empty" role="status">正在加载应用…</p>}
    {changed&&<div className="published-update"><p role="status">线上版本已切换。加载前可复制未保存的内容。</p>
      <button type="button" disabled={loading} onClick={loadAgain}>{loading?'正在加载…':'加载线上版本'}</button></div>}
    {error&&<p className="error" role="alert">{error} <button onClick={loadAgain}>重试</button>
      {path!=='/'&&<button onClick={()=>navigate('/')}>返回应用首页</button>}</p>}
    {visible&&<Preview key={visible.channel} frame={visible} project={project.id}
      version={visible.version} generation={visible.generation} onNavigate={navigate} onReload={loadAgain}/>}
  </div>;
}
