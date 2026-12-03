import {useEffect,useState} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {api,reason} from './requests';

export type InitialDataSelection={rows?:string;files?:string};
type Snapshot={available:false}|{available:true;data:{count:number;token:string|null;blocked:boolean};
  files:{files:number;folders:number;bytes:number;token:string|null;blocked:boolean}};
type Props={project:string;version:string;disabled:boolean;onReview:(kind:'data'|'storage')=>void;
  onPublish:(selection:InitialDataSelection)=>Promise<boolean>};

const size=(bytes:number)=>bytes<1024?bytes+' B':bytes<1024*1024?(bytes/1024).toFixed(1)+' KiB':(bytes/(1024*1024)).toFixed(1)+' MiB';

export default function InitialReleaseData(props:Props){
  const [open,setOpen]=useState(false);
  return <><button type="button" disabled={props.disabled} onClick={()=>setOpen(true)}>迁移开发数据</button>
    {open&&<DataDialog {...props} onClose={()=>setOpen(false)}/>}</>;
}

function DataDialog({project,version,disabled,onReview,onPublish,onClose}:Props&{onClose:()=>void}){
  const [snapshot,setSnapshot]=useState<Snapshot|null>(null);
  const [rows,setRows]=useState(false);
  const [files,setFiles]=useState(false);
  const [error,setError]=useState('');
  const [saving,setSaving]=useState(false);
  const [refresh,setRefresh]=useState(0);
  useEffect(()=>{
    const abort=new AbortController();
    setSnapshot(null);setRows(false);setFiles(false);setError('');
    void api<Snapshot>('/api/projects/'+project+'/releases/initial-data?'+new URLSearchParams({version}),{signal:abort.signal})
      .then(result=>{if(!abort.signal.aborted)setSnapshot(result);})
      .catch(error=>{if(!abort.signal.aborted)setError(reason(error));});
    return ()=>abort.abort();
  },[project,version,refresh]);

  async function migrate(){
    if(saving||disabled||!snapshot?.available)return;
    const selection:InitialDataSelection={};
    if(rows&&snapshot.data.token)selection.rows=snapshot.data.token;
    if(files&&snapshot.files.token)selection.files=snapshot.files.token;
    if(!Object.keys(selection).length)return;
    setSaving(true);setError('');
    try{if(await onPublish(selection))onClose();else setError('发布状态已变化，请重新核对。');}
    catch(error){setError(reason(error));}
    finally{setSaving(false);}
  }

  return <Dialog.Root open onOpenChange={open=>{if(!open&&!saving)onClose();}}>
    <Dialog.Portal><Dialog.Overlay className="dialog-overlay"/>
      <Dialog.Content className="agent-dialog initial-release-dialog">
        <Dialog.Title>迁移开发数据</Dialog.Title>
        <Dialog.Description>选择首次发布时要复制到线上的记录和文件。</Dialog.Description>
        {!snapshot&&!error&&<p role="status">正在核对开发数据…</p>}
        {error&&<p className="error" role="alert">{error}</p>}
        {snapshot?.available===false&&<p>只有首次发布当前工作台版本时才能迁移。</p>}
        {snapshot?.available&&<div className="initial-release-options">
          <article><label><input type="checkbox" checked={rows} onChange={event=>setRows(event.target.checked)}
            disabled={saving||!snapshot.data.token}/> 业务记录</label>
            <small>{snapshot.data.blocked?'线上已有业务记录':`${snapshot.data.count} 条记录`}</small>
            <button type="button" disabled={saving} onClick={()=>{onReview('data');onClose();}}>查看开发数据</button></article>
          <article><label><input type="checkbox" checked={files} onChange={event=>setFiles(event.target.checked)}
            disabled={saving||!snapshot.files.token}/> 应用文件</label>
            <small>{snapshot.files.blocked?'线上已有应用文件':`${snapshot.files.files} 个文件 · ${snapshot.files.folders} 个文件夹 · ${size(snapshot.files.bytes)}`}</small>
            <button type="button" disabled={saving} onClick={()=>{onReview('storage');onClose();}}>查看开发文件</button></article>
        </div>}
        <div className="actions"><button type="button" disabled={saving} onClick={onClose}>取消</button>
          <button type="button" disabled={saving||!snapshot&&!error} onClick={()=>setRefresh(value=>value+1)}>重新核对</button>
          <button type="button" className="primary" disabled={saving||disabled||!snapshot?.available||!rows&&!files}
            onClick={()=>void migrate()}>{saving?'正在提交…':'确认迁移并发布'}</button></div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
