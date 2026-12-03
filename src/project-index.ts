import {useCallback,useEffect,useRef,useState} from 'react';
import {api,reason} from './requests';
import type {OrganizedProject} from './project-organization';

export type ProjectIndexView='all'|'favorites'|'archive'|'published';
type Page={projects:OrganizedProject[];nextCursor:string|null};
type Result={key:string;rows:OrganizedProject[]|null;next:string|null;error:string;loading:boolean};

export function useProjectIndex(view:ProjectIndexView,folder:string|undefined,search:string,revision=0){
  const trimmed=search.trim();
  const query=new URLSearchParams({view,search:trimmed,...(folder?{folder}:{})}).toString();
  const [refresh,setRefresh]=useState(0);
  const [state,setState]=useState<Result>({key:'',rows:null,next:null,error:'',loading:true});
  const controller=useRef<AbortController|null>(null);
  const reload=useCallback(()=>setRefresh(value=>value+1),[]);

  useEffect(()=>{
    const request=new AbortController();controller.current=request;
    setState({key:query,rows:null,next:null,error:'',loading:true});
    const timer=setTimeout(()=>{
      void api<Page>('/api/project-index?'+query,{signal:request.signal}).then(page=>{
        if(!request.signal.aborted)setState({key:query,rows:page.projects,next:page.nextCursor,error:'',loading:false});
      }).catch(error=>{
        if(!request.signal.aborted)setState({key:query,rows:null,next:null,error:reason(error),loading:false});
      });
    },trimmed?180:0);
    return ()=>{clearTimeout(timer);request.abort();};
  },[query,refresh,trimmed,revision]);

  const current=state.key===query?state:null;
  async function more(){
    const signal=controller.current?.signal;
    if(!current?.next||current.loading||!signal||signal.aborted)return;
    setState(previous=>({...previous,loading:true,error:''}));
    try{
      const page=await api<Page>('/api/project-index?'+query+'&cursor='+encodeURIComponent(current.next),{signal});
      if(signal.aborted)return;
      setState(previous=>previous.key!==query?previous:{...previous,
        rows:[...new Map([...(previous.rows??[]),...page.projects].map(project=>[project.id,project])).values()],next:page.nextCursor,loading:false});
    }catch(error){
      if(!signal.aborted)setState(previous=>previous.key!==query?previous:{...previous,error:reason(error),loading:false});
    }
  }

  return {rows:current?.rows??null,next:current?.next??null,error:current?.error??'',loading:current?.loading??true,reload,more};
}
