import {useEffect,useState} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {api,post,reason} from './requests';

type Creation={id:string;owner:string;name:string;phase:'creating'|'unknown'|'failed'|'succeeded';error:string|null;startedAt:string};
type Settings={owner:string|null;names:string[];operation:Creation|null};

export function GitHubRepository({project,version,linked,onClose,onChange,onPush}:{project:string;version:string;linked:boolean;
  onClose:()=>void;onChange:()=>void;onPush:()=>void}){
  const [settings,setSettings]=useState<Settings|null>(null);
  const [creation,setCreation]=useState<Creation|null>(null);
  const [name,setName]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const prefix='/api/projects/'+project+'/github/repository';
  useEffect(()=>{
    const controller=new AbortController();
    void api<Settings>(prefix,{signal:controller.signal}).then(data=>{
      if(controller.signal.aborted)return;
      setSettings(data);setCreation(data.operation);setName(data.names.length===1?data.names[0]:'');
    }).catch(error=>{if(!controller.signal.aborted)setError(reason(error));});
    return ()=>controller.abort();
  },[prefix]);

  async function send(path:string,values:unknown){
    setBusy(true);setError('');
    try{
      const result=await post<Creation>(path,values);
      setCreation(result);
      if(result.phase==='succeeded')onChange();
    }catch(error){setError(reason(error));}
    finally{setBusy(false);}
  }

  const pending=creation?.phase==='creating'||creation?.phase==='unknown';
  const connected=creation?.phase==='succeeded';
  return <Dialog.Root open onOpenChange={open=>{if(!open&&!busy)onClose();}}>
    <Dialog.Portal><Dialog.Overlay className="dialog-overlay"/>
      <Dialog.Content className="agent-dialog github-push-dialog">
        <Dialog.Title>连接 GitHub</Dialog.Title>
        <Dialog.Description>为这个项目创建私有仓库。仓库关联后可以审阅并推送当前源码。</Dialog.Description>
        {!settings&&!error&&<p role="status">正在读取获准的仓库名称…</p>}
        {error&&<p className="error" role="alert">{error}</p>}
        {creation?.error&&<p className="error" role="alert">{creation.error}</p>}
        {connected?<p role="status">已关联 <a href={'https://github.com/'+encodeURIComponent(creation.owner)+'/'+encodeURIComponent(creation.name)}
          target="_blank" rel="noreferrer">{creation.owner}/{creation.name}</a></p>:
          pending?<p role="status">正在核对 {creation.owner}/{creation.name}</p>:
          settings&&<form id="github-repository-form" className="project-import-form" onSubmit={event=>{
            event.preventDefault();if(name&&!busy)void send(prefix,{name,version});
          }}>
            {settings.owner&&<p>GitHub 账号 <strong>{settings.owner}</strong></p>}
            <label>仓库名称<select required disabled={busy} value={name} onChange={event=>setName(event.target.value)}>
              <option value="">选择获准的仓库名称</option>
              {settings.names.map(candidate=><option key={candidate} value={candidate}>{candidate}</option>)}
            </select></label>
          </form>}
        <div className="actions github-push-actions">
          <button type="button" disabled={busy} onClick={onClose}>关闭</button>
          {connected?<button type="button" className="primary" disabled={!linked||busy} onClick={onPush}>审阅首次推送</button>:
            pending?<><button type="button" disabled={busy} onClick={()=>void send(prefix+'/'+creation.id+'/reconcile',{retry:true})}>重试创建</button>
              <button type="button" className="primary" disabled={busy}
                onClick={()=>void send(prefix+'/'+creation.id+'/reconcile',{})}>检查仓库</button></>:
              <button type="submit" form="github-repository-form" className="primary" disabled={busy||!name}>{busy?'正在创建…':'确认创建私有仓库'}</button>}
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
