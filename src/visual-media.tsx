import {useEffect,useRef,useState} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {Video,X} from 'lucide-react';
import {isImageResource,isVideoResource,resourceImageUrl,resourceVideoUrl,UploadPicker,useAttachmentUpload} from './agent-attachments';
import type {AgentResource} from './agent-attachments';
import {api,apiFetch,reason} from './requests';

export type MediaKind='image'|'video';
export type VisualMedia={id:string;name:string;hash:string;url:string;kind:MediaKind};

export async function readVisualMedia(kind:MediaKind,id:string,name:string,signal:AbortSignal):Promise<VisualMedia>{
  const video=kind==='video';
  const response=await apiFetch((video?resourceVideoUrl:resourceImageUrl)(id),{signal});
  if(!response.ok||response.headers.get('content-type')!==(video?'video/webm':'image/webp')){
    throw new Error((video?'视频':'图片')+'不可用，请重新选择。');
  }
  const blob=await response.blob();
  const [digest,url]=await Promise.all([blob.arrayBuffer().then(bytes=>crypto.subtle.digest('SHA-256',bytes)),new Promise<string>((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(String(reader.result));
    reader.onerror=()=>reject(reader.error);
    reader.readAsDataURL(blob);
  })]);
  signal.throwIfAborted();
  return {id,name,url,kind,hash:Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('')};
}

export function VisualMediaPicker({kind,onPick,onClose}:{kind:MediaKind;onPick:(media:VisualMedia)=>void;onClose:()=>void}){
  const [query,setQuery]=useState('');
  const [items,setItems]=useState<AgentResource[]>([]);
  const [loading,setLoading]=useState(true);
  const [picking,setPicking]=useState(false);
  const [error,setError]=useState('');
  const active=useRef<AbortController|null>(null);
  const returnFocus=useRef(document.activeElement);
  const upload=useAttachmentUpload();
  const video=kind==='video';
  const label=video?'视频':'图片';
  const formats=video?'MP4 或 WebM':'PNG、JPEG 或 WebP';
  useEffect(()=>()=>active.current?.abort(),[]);
  useEffect(()=>{
    const controller=new AbortController();
    setLoading(true);setError('');
    const search=new URLSearchParams({type:kind,q:query});
    void api<{resources:AgentResource[]}>('/api/agent/resources?'+search,{signal:controller.signal})
      .then(({resources})=>{if(!controller.signal.aborted)setItems(resources);})
      .catch(error=>{if(!controller.signal.aborted){setItems([]);setError(reason(error));}})
      .finally(()=>{if(!controller.signal.aborted)setLoading(false);});
    return ()=>controller.abort();
  },[query,kind]);

  async function choose(item:AgentResource){
    if(active.current)return;
    if(!(video?isVideoResource(item):isImageResource(item))){setError('请选择 '+formats+' '+label+'。');return;}
    const request=new AbortController();
    active.current=request;setPicking(true);setError('');
    try{
      const media=await readVisualMedia(kind,item.id,item.name,request.signal);
      if(!request.signal.aborted)onPick(media);
    }catch(error){if(!request.signal.aborted)setError(reason(error));}
    finally{
      active.current=null;
      if(!request.signal.aborted)setPicking(false);
    }
  }
  function uploadMedia(files:File[]){
    if(picking||upload.uploading)return;
    const supported=video?/\.(?:mp4|webm)$/i:/\.(?:png|jpe?g|webp)$/i;
    if(files.length!==1||!supported.test(files[0].name)){setError('请选择一个 '+formats+' '+label+'。');return;}
    setError('');
    void upload.upload(files,1,item=>void choose(item));
  }

  return <Dialog.Root open onOpenChange={open=>{if(!open)onClose();}}>
    <Dialog.Portal><Dialog.Overlay className="dialog-overlay"/>
      <Dialog.Content className="agent-dialog visual-media-dialog" onDragOver={event=>{
        if(event.dataTransfer.types.includes('Files'))event.preventDefault();
      }} onDrop={event=>{
        if(event.dataTransfer.files.length){event.preventDefault();uploadMedia(Array.from(event.dataTransfer.files));}
      }} onCloseAutoFocus={event=>{
        const element=returnFocus.current;
        if(element instanceof HTMLElement&&element.isConnected){event.preventDefault();element.focus();}
      }}>
        <header><Dialog.Title>替换{label}</Dialog.Title><Dialog.Close asChild>
          <button type="button" className="icon-button" aria-label={'关闭'+label+'选择'}><X size={17}/></button>
        </Dialog.Close></header>
        <Dialog.Description>{video?'上传或拖入 30 秒以内的 MP4、WebM，也可从资料库选择。':'上传 PNG、JPEG、WebP，或从资料库选择图片。'}</Dialog.Description>
        <div className="visual-media-controls">
          <input type="search" aria-label={'搜索'+label} placeholder={'搜索'+label} maxLength={100} value={query} onChange={event=>setQuery(event.target.value)}/>
          <UploadPicker label={'上传替换'+label} accept={video?'.mp4,.webm':'.png,.jpg,.jpeg,.webp'} multiple={false} disabled={picking||upload.uploading}
            onFiles={uploadMedia}/>
        </div>
        {(picking||upload.uploading||loading)&&<p role="status">{picking?'正在载入'+label+'…':upload.uploading?'正在处理'+label+'…':'正在读取资料库…'}</p>}
        {(error||upload.error)&&<p className="error" role="alert">{error||upload.error}</p>}
        {!loading&&!error&&(!items.length?<p>没有找到{label}。</p>:<ul className="visual-media-grid">{items.map(item=><li key={item.id}>
          <button type="button" disabled={picking||upload.uploading} onClick={()=>void choose(item)}>
            {video?<span className="visual-video-tile" aria-hidden="true"><Video size={28}/></span>:
              <img src={resourceImageUrl(item.id)} alt="" loading="lazy"/>}<span>{item.name}</span>
          </button>
        </li>)}</ul>)}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
