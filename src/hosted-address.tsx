import {useEffect,useState} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {api,reason} from './requests';

type Settings={current:string|null;suggestion:string;hostSuffix:string;platformUrl:string;legacy:string;
  issued:{label:string;primary:boolean;url:string}[]};
const validate=(label:string)=>/^[a-z0-9][a-z0-9-]{4,28}[a-z0-9]$/.test(label);

type AddressProps={project:string;published:boolean;onChange:()=>void};

export default function HostedAddressControl(props:AddressProps){
  const [open,setOpen]=useState(false);
  return <><button type="button" onClick={()=>setOpen(true)}>设置平台地址</button>
    {open&&<HostedAddress {...props} onClose={()=>setOpen(false)}/>}</>;
}

function HostedAddress({project,published,onClose,onChange}:AddressProps&{onClose:()=>void}){
  const endpoint='/api/projects/'+project+'/hosted-address';
  const [settings,setSettings]=useState<Settings|null>(null);
  const [label,setLabel]=useState('');
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const [saving,setSaving]=useState(false);
  useEffect(()=>{
    const controller=new AbortController();
    void api<Settings>(endpoint,{signal:controller.signal}).then(result=>{
      if(controller.signal.aborted)return;
      setSettings(result);setLabel(result.current??result.suggestion);
    }).catch(error=>{if(!controller.signal.aborted)setError(reason(error));});
    return ()=>controller.abort();
  },[endpoint]);

  async function save(next:string|null){
    if(!settings||saving)return;
    setSaving(true);setError('');setNotice('');
    try{
      const result=await api<Settings>(endpoint,{method:'PATCH',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({label:next,expected:settings.current})});
      setSettings(result);setLabel(result.current??result.suggestion);setNotice('平台地址已保存');onChange();
    }catch(error){setError(reason(error));}
    finally{setSaving(false);}
  }

  async function copy(){
    if(!settings)return;
    try{await navigator.clipboard.writeText(settings.platformUrl);setNotice('地址已复制');}
    catch{setNotice('请选中地址后复制。');}
  }

  return <Dialog.Root open onOpenChange={open=>{if(!open&&!saving)onClose();}}>
    <Dialog.Portal><Dialog.Overlay className="dialog-overlay"/>
      <Dialog.Content className="agent-dialog hosted-address-dialog">
        <Dialog.Title>平台地址</Dialog.Title>
        <Dialog.Description>{published?'已生效的平台地址可以继续打开同一应用。':'保存名称后，地址将在首次发布时生效。'}</Dialog.Description>
        {!settings&&!error&&<p role="status">正在读取平台地址…</p>}
        {error&&<p role="alert" className="error">{error}</p>}
        {settings&&<>
          <p className="observation-address">{published?<a href={settings.platformUrl} target="_blank" rel="noreferrer">{settings.platformUrl}</a>:
            <code>{settings.platformUrl}</code>}</p>
          <form onSubmit={event=>{event.preventDefault();if(validate(label))void save(label);}}>
            <label>平台地址名称<input autoCapitalize="none" spellCheck={false} required value={label} maxLength={30}
              disabled={saving} onChange={event=>{setLabel(event.target.value);setError('');setNotice('');}}
              aria-describedby="hosted-address-format"/></label>
            <p id="hosted-address-format" className="observation-address">{settings.hostSuffix&&settings.hostSuffix+' · '}6 至 30 个小写字母、数字或连字符</p>
            <div className="actions">
              {published&&<button type="button" onClick={()=>void copy()}>复制平台地址</button>}
              {settings.current&&<button type="button" disabled={saving} onClick={()=>void save(null)}>使用系统地址</button>}
              <button type="submit" className="primary" disabled={saving||!validate(label)||settings.current===label}>保存平台地址</button>
            </div>
          </form>
          {published&&settings.issued.some(item=>!item.primary)&&<details>
            <summary>已有平台链接</summary>
            <ul>{settings.issued.filter(item=>!item.primary).map(item=><li key={item.label}>
              <a href={item.url} target="_blank" rel="noreferrer">{item.url}</a></li>)}</ul>
          </details>}
        </>}
        {notice&&<p role="status">{notice}</p>}
        <div className="actions"><button type="button" disabled={saving} onClick={onClose}>关闭</button></div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
