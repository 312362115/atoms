import {useEffect,useRef,useState} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {X} from 'lucide-react';
import {resourceImageUrl,resourceVideoUrl} from './agent-attachments';
import {api,post,reason} from './requests';
import {readVisualMedia} from './visual-media';
import type {MediaKind,VisualMedia} from './visual-media';

export type MediaCapture={id:string;path:string;selector:string};
export type MediaSource={id:string;mediaType:string;base64:string}|{id:string;error:string};
type Phase='queued'|'submitted'|'generating'|'succeeded'|'failed'|'cancelling'|'cancelled';
type Job={id:string;phase:Phase;resource_id:string|null;instruction:string;error_code:string|null;can_retry:boolean;created_at:string};
type Listing={configured:boolean;configuration:'ready'|'disabled'|'invalid';jobs:Job[]};
const running=new Set<Phase>(['queued','submitted','generating','cancelling']);
const phases:Record<Phase,string>={queued:'等待处理',submitted:'等待生成服务',generating:'正在生成',succeeded:'可预览',
  failed:'生成失败',cancelling:'正在取消',cancelled:'已取消'};
const errors:Record<string,string>={MEDIA_CONFIGURATION_CHANGED:'生成服务的配置已变化。',MEDIA_PROVIDER_INCOMPATIBLE:'生成服务的任务接口与当前版本不兼容。',
  MEDIA_PROVIDER_REJECTED:'生成服务拒绝了原素材或工作流。',MEDIA_PROVIDER_INPUT:'生成服务未确认原素材。',
  MEDIA_PROVIDER_AUTH:'生成服务拒绝了授权。',MEDIA_OUTPUT_INVALID:'生成服务未提供可用的媒体文件。',
  MEDIA_GENERATION_FAILED:'生成服务未完成此次重制。',MEDIA_DEADLINE:'生成超过了等待时限。',
  MEDIA_DELIVERY_UNKNOWN:'生成服务的受理结果无法确认。',MEDIA_CANCEL_UNCONFIRMED:'已停止接收结果。生成服务的取消状态待确认。',
  ATTACHMENT_IMAGE_INVALID:'图片无法解码。',ATTACHMENT_VIDEO_INVALID:'视频无法解码。',ATTACHMENT_VIDEO_LIMIT:'视频超出处理范围。',
  ATTACHMENT_STORAGE_FULL:'资料库储存空间不足。',ATTACHMENT_VIDEO_TOOLCHAIN_UNAVAILABLE:'隔离运行器缺少视频转码工具。'};
const time=new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit'});

export function MediaRemakeDialog({project,version,kind,target,source,selectionCount,onClose,onPick}:{
  project:string;version:string;kind:MediaKind;target:MediaCapture;source:MediaSource|null;selectionCount:number;
  onClose:()=>void;onPick:(asset:VisualMedia)=>void;
}){
  const [list,setList]=useState<Listing|null>(null);
  const [selected,setSelected]=useState<string|null>(null);
  const [instruction,setInstruction]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [refresh,setRefresh]=useState(0);
  const pending=useRef<AbortController|null>(null);
  const request=useRef<{signature:string;key:string}|null>(null);
  const focusBefore=useRef(document.activeElement);
  const endpoint='/api/projects/'+project+'/media-remakes';
  const query=new URLSearchParams({baseVersion:version,path:target.path,selector:target.selector,kind}).toString();
  const label=kind==='video'?'视频':'图片';
  const job=list?.jobs.find(item=>item.id===selected)??list?.jobs[0];
  const processing=!!list?.jobs.some(item=>running.has(item.phase));
  useEffect(()=>()=>pending.current?.abort(),[]);
  useEffect(()=>{
    const controller=new AbortController();
    let retry:ReturnType<typeof setTimeout>|undefined;
    async function load(){
      try{
        const next=await api<Listing>(endpoint+'?'+query,{signal:controller.signal});
        if(controller.signal.aborted)return;
        setList(next);
        if(next.jobs.some(item=>running.has(item.phase)))retry=setTimeout(load,1300);
      }catch(error){
        if(controller.signal.aborted)return;
        setError(reason(error));
        retry=setTimeout(load,3500);
      }
    }
    void load();
    return ()=>{controller.abort();clearTimeout(retry);};
  },[endpoint,query,refresh]);

  async function action(operation:()=>Promise<Job>){
    if(busy)return;
    setBusy(true);setError('');
    try{
      const updated=await operation();
      setSelected(updated.id);
      setList(current=>current?{...current,jobs:[updated,...current.jobs.filter(item=>item.id!==updated.id)]}:current);
      setRefresh(value=>value+1);
    }catch(error){setError(reason(error));}
    finally{setBusy(false);}
  }
  async function send(path:string,signature:string,data:unknown){
    if(request.current?.signature!==signature)request.current={signature,key:crypto.randomUUID()};
    const result=await post<Job>(path,data,request.current.key);
    request.current=null;
    return result;
  }
  function generate(){
    if(!source||'error' in source||!list?.configured)return;
    const instructions=instruction.trim();
    void action(()=>send(endpoint,'start '+source.id+' '+instructions,{kind,baseVersion:version,path:target.path,selector:target.selector,
      instructions,mediaType:source.mediaType,base64:source.base64}));
  }
  async function useResult(item:Job){
    if(busy||!item.resource_id)return;
    const controller=new AbortController();
    pending.current=controller;setBusy(true);setError('');
    try{
      const extension=kind==='video'?'webm':'webp';
      const result=await readVisualMedia(kind,item.resource_id,'重制'+label+'-'+item.id.slice(0,8)+'.'+extension,controller.signal);
      if(!controller.signal.aborted)onPick(result);
    }catch(error){if(!controller.signal.aborted)setError(reason(error));}
    finally {pending.current=null;setBusy(false);}
  }

  return <Dialog.Root open onOpenChange={open=>{if(!open&&!busy)onClose();}}><Dialog.Portal><Dialog.Overlay className="dialog-overlay"/>
    <Dialog.Content className="agent-dialog media-remake-dialog" onCloseAutoFocus={event=>{
      const element=focusBefore.current;
      if(element instanceof HTMLElement&&element.isConnected){event.preventDefault();element.focus();}
    }}>
      <header><Dialog.Title>重制{label}</Dialog.Title><Dialog.Close asChild>
        <button type="button" className="icon-button" disabled={busy} aria-label="关闭重制窗口"><X size={17}/></button>
      </Dialog.Close></header>
      <Dialog.Description>{selectionCount>1?'以选区第一个元素为参考，生成结果可试用到当前选区。':'以选中的'+label+'为参考生成替换素材。'}</Dialog.Description>
      {!list&&!error&&<p role="status">正在读取重制任务…</p>}
      {list&&!list.configured&&<p role="status">{list.configuration==='invalid'?'媒体生成服务的工作流配置无效。':'此工作台尚未配置'+label+'重制。'}</p>}
      {list?.configured&&<>
        {!source&&<p role="status">正在读取原素材…</p>}
        {source&&'error' in source&&<p className="error" role="alert">{source.error}</p>}
        <label>重制说明<textarea rows={3} maxLength={1200} value={instruction} placeholder="描述希望保留或调整的内容"
          disabled={busy} onChange={event=>setInstruction(event.target.value)}/></label>
        <div className="actions"><button type="button" className="primary" disabled={busy||processing||!source||'error' in source}
          onClick={generate}>开始重制</button></div>
      </>}
      {list&&list.jobs.length>0&&<section className="media-remake-results" aria-label="重制任务">
        <ul>{list.jobs.map(item=><li key={item.id}><button type="button" aria-pressed={item.id===job?.id} onClick={()=>setSelected(item.id)}>
          <span>{time.format(new Date(item.created_at))} · {phases[item.phase]}</span><span title={item.instruction}>{item.instruction||'重制'+label}</span>
        </button></li>)}</ul>
        {job&&<div className="media-remake-preview">
          <p role="status">{phases[job.phase]}</p>
          {job.error_code&&<p className="error">{errors[job.error_code]??'重制未完成，请查看或重试。'}</p>}
          {job.resource_id&&(kind==='video'?<video controls playsInline preload="metadata" aria-label="重制视频预览" src={resourceVideoUrl(job.resource_id)}/>:
            <img src={resourceImageUrl(job.resource_id)} alt="重制图片预览"/>)}
          <div className="actions">
            {job.resource_id&&<button className="primary" type="button" disabled={busy} onClick={()=>void useResult(job)}>用于选区预览</button>}
            {job.can_retry&&list.configured&&<button type="button" disabled={busy||processing}
              onClick={()=>void action(()=>send(endpoint+'/'+job.id+'/retry','retry '+job.id,{}))}>重试重制</button>}
            {running.has(job.phase)&&<button type="button" disabled={busy||job.phase==='cancelling'}
              onClick={()=>void action(()=>api<Job>(endpoint+'/'+job.id,{method:'DELETE'}))}>取消重制</button>}
          </div>
        </div>}
      </section>}
      {error&&<p className="error" role="alert">{error}</p>}
    </Dialog.Content>
  </Dialog.Portal></Dialog.Root>;
}
