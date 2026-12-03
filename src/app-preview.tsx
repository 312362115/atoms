import {useCallback,useEffect,useRef,useState} from 'react';
import {ArrowLeft,LogOut,Monitor,RefreshCw,Smartphone} from 'lucide-react';
import {api,post,reason,RequestError,validId} from './requests';
import {appStorageRequest} from './storage-requests';
import type {StorageDownload} from './storage-requests';
import type {VisualEdit} from './visual-editor';
import {selectionForPreview} from './visual-selection';
import type {VisualSelection} from './visual-selection';
import type {MediaCapture,MediaSource} from './media-remake';
import type {ThemeSnapshot} from '../server/theme-contract.mjs';

type Frame = { channel: string; document?: string; src?:string; number: number; path?:string; pages?:string[] };
type PageEntries={html:string;frontend:string;styles:string|null};
type WorkspaceSource={profile:string;entries:PageEntries & {backend:string|null};pages?:Record<string,PageEntries>;files:Record<string,string>};
type StoredSource={kind:string;html?:string;css?:string;js?:string;backend?:string;workspace?:WorkspaceSource;
  toolchain?:{image:string;compiler:string;runtime:string;react:string;python?:string};visualEdits?:VisualEdit[];theme?:ThemeSnapshot};
export type Artifact = Frame & { previewId:string; mode:'current'|'history'; expiresIn:number; artifact:StoredSource };

type Message = {atoms:string; id:string; key?:string; preview?:'ready'|'failed'; operation:'read'|'save'|'route'|'storage'; input:unknown; route?:{method:string;path:string}; revision?:number};

export function requestPreview(project:string,version:string) {
  return post<Artifact>('/api/projects/'+project+'/previews',{version});
}
export function closePreview(id:string) {
  void api('/api/previews/'+id,{method:'DELETE'}).catch(()=>{});
}

export function Preview({frame, project, version, generation, previewId, templateTrial, mobile=false,onReload,designMode,designDrafts,designMedia,designTargets,designPlayback,
  mediaCapture,onMediaSource,onConsole,onSelectElement,onNavigate}:{
  frame:Frame;project:string;version:string;generation?:number;previewId?:string;templateTrial?:string;mobile?:boolean;onReload?:()=>void;
  designMode?:boolean;designDrafts?:VisualEdit[];designMedia?:Record<string,string>;designTargets?:{active:VisualSelection[];pinned:VisualSelection[]};
  designPlayback?:VisualSelection|null;onSelectElement?:(selection:VisualSelection,append:boolean)=>void;onNavigate?:(path:string)=>void;
  mediaCapture?:MediaCapture|null;onMediaSource?:(source:MediaSource)=>void;
  onConsole?:(page:string,entries:unknown,dropped?:number)=>void;
}) {
  const ref=useRef<HTMLIFrameElement>(null);
  const [state,setState]=useState<'loading'|'ready'|'failed'>('loading');
  const [changed,setChanged]=useState('');
  const [downloadOffer,setDownloadOffer]=useState<StorageDownload|null>(null);
  const [localPage,setLocalPage]=useState(frame.path??'/');
  const timer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const errorSeen=useRef(false);
  const epoch=useRef(0);
  const framePage=useRef(frame.path??'/');
  const navigate=useCallback((path:unknown)=>{
    if(typeof path!=='string'||!frame.pages?.includes(path))return;
    if(onNavigate)onNavigate(path);else if(frame.src)setLocalPage(path);
  },[frame.pages,frame.src,onNavigate]);
  useEffect(()=>{
    const iframe=ref.current;
    let alive=true;
    async function receive(event:MessageEvent) {
      const msg=event.data as Message & {designSelection?:VisualSelection;appendSelection?:boolean;designMediaSource?:MediaSource;
        previewConsole?:unknown;consoleDropped?:number;navigate?:unknown;page?:string};
      if (!iframe?.contentWindow||event.source!==iframe.contentWindow||msg?.atoms!==frame.channel||(msg.page??'/')!==framePage.current)return;
      if (msg.preview==='failed') { errorSeen.current=true;setState('failed');return; }
      if (msg.preview==='ready') { clearTimeout(timer.current);if(!errorSeen.current)setState('ready');return; }
      if(msg.navigate!==undefined){navigate(msg.navigate);return;}
      if(msg.previewConsole!==undefined&&onConsole){
        const dropped=typeof msg.consoleDropped==='number'&&Number.isSafeInteger(msg.consoleDropped)?msg.consoleDropped:0;
        onConsole(framePage.current,msg.previewConsole,dropped);return;
      }
      if(msg.designMediaSource&&onMediaSource){onMediaSource(msg.designMediaSource);return;}
      if(msg.designSelection&&onSelectElement){
        if(msg.designSelection.path===framePage.current&&selectionForPreview(msg.designSelection))onSelectElement(msg.designSelection,msg.appendSelection===true);
        return;
      }
      if (!validId(msg.id) || !['read','save','route','storage'].includes(msg.operation)) return;
      const target=iframe.contentWindow;
      const requestEpoch=epoch.current;
      const send=(value:{result?:unknown;error?:string;status?:number})=>{
        if (alive&&requestEpoch===epoch.current) target.postMessage({atoms:frame.channel,id:msg.id,...value},'*');
      };
      try {
        if(msg.operation==='storage'){
          if(templateTrial)throw new RequestError(422,'创建项目后可以使用应用存储');
          const result=await appStorageRequest(msg.input,{project,version,generation,previewId},file=>{
            if(alive&&requestEpoch===epoch.current)setDownloadOffer(file);
          });
          send({result});
          return;
        }
        const key=validId(msg.key)?msg.key:msg.id;
        const route=templateTrial?'/api/template-trials/'+templateTrial+'/requests':
          previewId?'/api/previews/'+previewId+'/requests':'/api/runtime/'+project;
        const result=await post(route,{version,generation,operation:msg.operation,input:msg.input,key,route:msg.route,revision:msg.revision});
        send({result});
      } catch(e) {
        if (alive&&requestEpoch===epoch.current&&e instanceof RequestError&&
          ['RELEASE_CHANGED','PREVIEW_CHANGED','PREVIEW_EXPIRED','TEMPLATE_TRIAL_EXPIRED','APP_PAUSED'].includes(e.code||''))setChanged(e.message);
        if(alive&&requestEpoch===epoch.current&&onConsole){
          onConsole(framePage.current,[{level:e instanceof RequestError&&e.status<500?'warn':'error',source:'runtime',message:reason(e)}]);
        }
        send({error:reason(e),status:e instanceof RequestError?e.status:undefined});
      }
    }
    window.addEventListener('message',receive);
    return ()=>{alive=false;window.removeEventListener('message',receive);};
  },[frame,project,version,generation,previewId,templateTrial,onMediaSource,onConsole,onSelectElement,navigate]);
  useEffect(()=>{
    const iframe=ref.current;
    if(!iframe)return;
    setState('loading');setChanged('');setDownloadOffer(null);errorSeen.current=false;epoch.current++;
    framePage.current=frame.src?localPage:frame.path??'/';
    timer.current=setTimeout(()=>setState('failed'),10000);
    if(frame.src){
      const route=new URL(frame.src);
      if(localPage!=='/')route.searchParams.set('page',localPage);
      iframe.src=route.href;
    }else if(frame.document)iframe.srcdoc=frame.document;
    return ()=>clearTimeout(timer.current);
  },[frame,localPage]);
  useEffect(()=>{
    if(designMode===undefined||state!=='ready')return;
    ref.current?.contentWindow?.postMessage({atoms:frame.channel,designMode},'*');
  },[frame.channel,state,designMode]);
  useEffect(()=>{
    if(designMode&&designDrafts&&state==='ready')ref.current?.contentWindow?.postMessage({atoms:frame.channel,designDrafts,designMedia},'*');
  },[frame.channel,state,designMode,designDrafts,designMedia]);
  useEffect(()=>{
    if(designMode&&state==='ready')ref.current?.contentWindow?.postMessage({atoms:frame.channel,designTargets},'*');
  },[frame.channel,state,designMode,designTargets]);
  useEffect(()=>{
    if(designMode&&state==='ready'&&designPlayback?.path===localPage){
      ref.current?.contentWindow?.postMessage({atoms:frame.channel,designPlayback:designPlayback.selector},'*');
    }
  },[frame.channel,state,designMode,designPlayback,localPage]);
  useEffect(()=>{
    if(designMode&&state==='ready'&&mediaCapture?.path===localPage){
      ref.current?.contentWindow?.postMessage({atoms:frame.channel,designMediaCapture:mediaCapture},'*');
    }
  },[frame.channel,state,designMode,mediaCapture,localPage]);
  return <>
    {frame.pages&&frame.pages.length>1&&<label className="page-select">页面<select aria-label="应用页面"
      value={onNavigate?frame.path??'/':localPage} onChange={event=>navigate(event.target.value)}>
      {frame.pages.map(path=><option key={path} value={path}>{path==='/'?'首页':path}</option>)}
    </select></label>}
    {state==='loading' && <p role="status" className="empty">正在加载预览…</p>}
    {(state==='failed'||changed) && <p role="alert" className="error">{changed||'应用运行异常，可重载本版本'}
      {onReload && <button onClick={onReload}>重新加载</button>}</p>}
    {downloadOffer&&<div className="app-download-offer" role="status">
      <a href={downloadOffer.href} download>下载 {downloadOffer.name}</a>
      <button type="button" onClick={()=>setDownloadOffer(null)}>取消</button>
    </div>}
    <div className={mobile?'frame mobile':'frame'}><iframe ref={ref} title="应用预览" sandbox="allow-scripts" referrerPolicy="no-referrer"/></div>
  </>;
}

export function StandalonePreview({project,version,onExit}:{project:string;version:string;onExit:()=>void}) {
  const [state,setState]=useState<{revision:number;artifact?:Artifact;error?:string}|null>(null);
  const [mobile,setMobile]=useState(false);
  const [revision,setRevision]=useState(0);
  const data=state?.revision===revision?state:null;
  useEffect(()=>{
    let alive=true;
    let lease:string|undefined;
    requestPreview(project,version).then(artifact=>{
      if(!alive){closePreview(artifact.previewId);return;}
      lease=artifact.previewId;
      setState({revision,artifact});
    }).catch(error=>{if(alive)setState({revision,error:reason(error)});});
    return ()=>{alive=false;if(lease)closePreview(lease);};
  },[project,version,revision]);
  return <main className="standalone-preview">
    <header><a href={'/?project='+project}><ArrowLeft size={16}/>返回项目</a>
      <strong>应用预览 {data?.artifact?'· V'+data.artifact.number:''}</strong>
      <div className="preview-devices"><button aria-pressed={mobile} onClick={()=>setMobile(value=>!value)}>
        {mobile?<Monitor size={16}/>:<Smartphone size={16}/>} {mobile?'桌面预览':'手机预览'}</button>
        <button aria-label="刷新预览" onClick={()=>setRevision(value=>value+1)}><RefreshCw size={16}/></button>
        <button className="icon-button" aria-label="退出" title="退出" onClick={onExit}><LogOut size={16}/></button></div>
    </header>
    <div className="preview-content">
      {data?.artifact?<Preview key={data.artifact.channel} frame={data.artifact} project={project} version={version}
        previewId={data.artifact.previewId} mobile={mobile}
        onReload={()=>setRevision(value=>value+1)}/>:
        data?.error?<p className="error" role="alert">{data.error}</p>:<p className="empty" role="status">正在加载预览…</p>}
    </div>
  </main>;
}
