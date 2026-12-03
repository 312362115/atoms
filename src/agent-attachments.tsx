import {useCallback,useEffect,useRef,useState} from 'react';
import type {ClipboardEvent,Dispatch,SetStateAction} from 'react';
import {FileText,FolderOpen,Image as ImageIcon,Paperclip,Video,X} from 'lucide-react';
import {api,reason} from './requests';

export type AgentResource={id:string;name:string;characters:number;created_at:string;media_type:string|null;attachment_size:number|null;
  import_info:{files:number;truncated:boolean;sections:{label:string;offset:number}[]}|null};
export const referenceLimit=3;
const documentExtensions='txt|md|csv|json|pdf|docx|xlsx|pptx';
const folderDocument=new RegExp('\\.(?:'+documentExtensions+')$','i');
const attachmentAccept=[...documentExtensions.split('|'),'png','jpg','jpeg','webp','mp4','webm'].map(extension=>'.'+extension).join(',');
const maxBytes=6*1024*1024;
const maxVideoBytes=20*1024*1024;

export const isImageResource=(item?:AgentResource)=>Boolean(item?.media_type?.startsWith('image/'));
export const isVideoResource=(item?:AgentResource)=>item?.media_type==='video/webm';
export const isFolderResource=(item?:AgentResource)=>item?.media_type==='application/vnd.atoms.reference-folder';
export const resourceImageUrl=(id:string)=>'/api/agent/resources/'+id+'/image';
export const resourceVideoUrl=(id:string)=>'/api/agent/resources/'+id+'/video';

export function UploadPicker({onFiles,disabled,label='上传附件',folder=false,accept=attachmentAccept,multiple=true}:{
  onFiles:(files:File[])=>void;disabled:boolean;label?:string;folder?:boolean;accept?:string;multiple?:boolean;
}){
  const input=useRef<HTMLInputElement>(null);
  const Icon=folder?FolderOpen:Paperclip;
  return <>
    <input ref={input} hidden type="file" multiple={multiple} accept={folder?undefined:accept}
      {...(folder?{webkitdirectory:''}:{})} aria-label={label} onChange={event=>{
      const files=Array.from(event.currentTarget.files??[]);
      event.currentTarget.value='';
      if(files.length)onFiles(files);
    }}/>
    <button type="button" className="context-trigger" disabled={disabled} onClick={()=>input.current?.click()}>
      <Icon size={15}/> <span className="upload-label">{label}</span>
    </button>
  </>;
}

async function folderArchive(input:File[]){
  const paths=input.map(file=>({file,parts:file.webkitRelativePath.normalize('NFC').split('/')}));
  const name=paths[0]?.parts[0];
  if(!name||paths.some(row=>row.parts[0]!==name||row.parts.length<2))throw new Error('请选择一个完整文件夹');
  const supported=paths.filter(row=>row.parts.slice(1).every(part=>!part.startsWith('.'))&&folderDocument.test(row.file.name));
  if(!supported.length)throw new Error('文件夹没有可导入的文本、PDF 或 Office 文档');
  if(supported.length>24)throw new Error('文件夹最多包含 24 份文档');
  if(supported.reduce((total,row)=>total+row.file.size,0)>maxBytes)throw new Error('文件夹中的文档合计超过 6 MiB');
  const {zipSync}=await import('fflate');
  const entries=await Promise.all(supported.map(async ({file,parts})=>[
    parts.slice(1).join('/'),new Uint8Array(await file.arrayBuffer()),
  ] as const));
  if(new Set(entries.map(entry=>entry[0])).size!==entries.length)throw new Error('文件夹中存在重名路径');
  entries.sort(([left],[right])=>left<right?-1:left>right?1:0);
  const result=zipSync(Object.fromEntries(entries),{level:1,mtime:new Date(2020,0,1)});
  return {file:new File([Uint8Array.from(result).buffer],name),skipped:input.length-supported.length};
}

export function useAttachmentUpload(){
  const controller=useRef<AbortController|null>(null);
  const [uploading,setUploading]=useState(false);
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  useEffect(()=>()=>controller.current?.abort(),[]);
  const reset=useCallback(()=>{
    controller.current?.abort();controller.current=null;setUploading(false);setError('');setNotice('');
  },[]);
  async function upload(files:File[],limit:number,onFile:(file:AgentResource)=>void,folder=false){
    if(controller.current||!files.length)return;
    if((folder?1:files.length)>limit){setError(limit>0?`还可以添加 ${limit} 份附件`:'本次任务最多引用三份资料');return;}
    const request=new AbortController();
    controller.current=request;setUploading(true);setError('');setNotice('');
    const errors:string[]=[];
    try{
      const archive=folder?await folderArchive(files):null;
      for(const file of archive?[archive.file]:files){
        if(request.signal.aborted)return;
        try{
          const video=!folder&&/\.(?:mp4|webm)$/i.test(file.name);
          if(file.size>(video?maxVideoBytes:maxBytes))throw new Error(video?'视频超过 20 MiB':'附件超过 6 MiB');
          const stored=await api<AgentResource>('/api/agent/resources/files',{method:'POST',body:file,signal:request.signal,
            headers:{'Content-Type':'application/octet-stream','X-Atoms-Filename':encodeURIComponent(file.name),
              ...(folder||video?{'X-Atoms-Attachment-Kind':folder?'folder':'video'}:{})}});
          if(!request.signal.aborted){
            onFile(stored);
            if(archive?.skipped)setNotice(`已跳过 ${archive.skipped} 份隐藏或不支持的文件。`);
          }
        }catch(e){if(!request.signal.aborted)errors.push(file.name+'：'+reason(e));}
      }
    }catch(e){if(!request.signal.aborted)errors.push(reason(e));}
    finally{
      if(controller.current===request){
        controller.current=null;
        if(!request.signal.aborted){setUploading(false);setError(errors.join('。'));}
      }
    }
  }
  return {upload,uploading,error,notice,reset};
}

export function useAgentResources(selection?:{ids:string[];setIds:Dispatch<SetStateAction<string[]>>}){
  const [localIds,setLocalIds]=useState<string[]>([]);
  const ids=selection?.ids??localIds;
  const setIds=selection?.setIds??setLocalIds;
  const [known,setKnown]=useState<Record<string,AgentResource>>({});
  const transfer=useAttachmentUpload();
  const missing=ids.filter(id=>!known[id]).join(',');
  useEffect(()=>{
    if(!missing)return;
    const controller=new AbortController();
    void api<{resources:AgentResource[]}>('/api/agent/resources?ids='+encodeURIComponent(missing),{signal:controller.signal})
      .then(({resources})=>{
        if(!controller.signal.aborted)setKnown(previous=>({...previous,...Object.fromEntries(resources.map(item=>[item.id,item]))}));
      }).catch(()=>{});
    return ()=>controller.abort();
  },[missing]);
  function addFiles(files:File[],folder=false){
    void transfer.upload(files,referenceLimit-ids.length,item=>{
      setKnown(previous=>({...previous,[item.id]:item}));
      setIds(previous=>previous.includes(item.id)?previous:[...previous,item.id].slice(0,referenceLimit));
    },folder);
  }
  function paste(event:ClipboardEvent<HTMLTextAreaElement>){
    const images=Array.from(event.clipboardData.files).filter(file=>/^image\/(?:png|jpeg|webp)$/.test(file.type));
    if(images.length){event.preventDefault();addFiles(images);}
  }
  const replace=useCallback((next:string[]=[])=>{
    transfer.reset();setIds(next);
  },[transfer.reset,setIds]);
  return {ids,setIds,known,addFiles,paste,replace,resetUpload:transfer.reset,uploading:transfer.uploading,error:transfer.error,notice:transfer.notice};
}

export type AgentResourceSelection=ReturnType<typeof useAgentResources>;

export function AttachmentSelection({selection}:{selection:AgentResourceSelection}){
  return <>
    {!!selection.ids.length&&<ul className="attachment-selection" aria-label="本次引用资料">{selection.ids.map(id=>{
      const item=selection.known[id];
      const Icon=isImageResource(item)?ImageIcon:isVideoResource(item)?Video:isFolderResource(item)?FolderOpen:FileText;
      return <li key={id} title={item?.name}><Icon size={13}/><span>{item?.name??'已选资料'}</span>
        <button type="button" className="icon-button" aria-label={'移除 '+(item?.name??'资料')} onClick={()=>selection.setIds(previous=>previous.filter(value=>value!==id))}>
          <X size={13}/>
        </button></li>;
    })}</ul>}
    {selection.uploading&&<p role="status" className="attachment-feedback">正在上传附件…</p>}
    {selection.notice&&<p role="status" className="attachment-feedback">{selection.notice}</p>}
    {selection.error&&<p role="alert" className="error attachment-feedback">{selection.error}</p>}
  </>;
}
