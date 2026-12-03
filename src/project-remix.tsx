import {useState} from 'react';
import type {FormEvent} from 'react';
import * as Dialog from '@radix-ui/react-dialog';

export type RemixSelection={projectId:string;versionId:string;selection:'version'|'published'};
export type RemixTarget=RemixSelection & {projectName:string;versionNumber:number;canCopyData:boolean};
export type RemixOrigin={source_project_id:string;source_version_id:string;source_name:string;source_version_number:number;
  source_environment:'preview'|'published'|null;copied_data:boolean};

export function ProjectRemixDialog({target,busy,error,onClose,onSubmit}:{target:RemixTarget;busy:boolean;error:string;
  onClose:()=>void;onSubmit:(name:string,copyData:boolean)=>Promise<void>}){
  const [name,setName]=useState(()=>target.projectName.slice(0,76)+' 副本');
  const [copyData,setCopyData]=useState(false);
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    if(name.trim()&&!busy)await onSubmit(name.trim(),copyData);
  }
  return <Dialog.Root open onOpenChange={open=>{if(!open&&!busy)onClose();}}>
    <Dialog.Portal><Dialog.Overlay className="dialog-overlay"/>
      <Dialog.Content className="agent-dialog remix-dialog">
        <Dialog.Title>创建 Remix 项目</Dialog.Title>
        <Dialog.Description>从 {target.projectName} 的 {target.selection==='published'?'线上 ':''}V{target.versionNumber} 开始。</Dialog.Description>
        <form onSubmit={submit} className="remix-form">
          <label>新项目名称<input required maxLength={80} value={name} onChange={event=>setName(event.target.value)} disabled={busy}/></label>
          {target.canCopyData&&<label className="remix-copy"><input type="checkbox" checked={copyData} disabled={busy}
            onChange={event=>setCopyData(event.target.checked)}/>
            将{target.selection==='published'?'线上':'开发'}数据复制到新项目的开发预览
          </label>}
          {error&&<p role="alert" className="error">{error}</p>}
          <div className="actions">
            <Dialog.Close asChild><button type="button" disabled={busy}>取消</button></Dialog.Close>
            <button type="submit" className="primary" disabled={busy||!name.trim()}>{busy?'正在创建…':'创建 Remix'}</button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
