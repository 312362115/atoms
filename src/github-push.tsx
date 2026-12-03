import {useEffect,useState} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {api,post,reason} from './requests';

type Operation={id:string;phase:'prepared'|'sending'|'unknown'|'succeeded'|'failed';base:string;version:string;
  commit:string|null;paths:{path:string;change:'added'|'modified'|'removed'}[];error:string|null;expiresAt:string};
type Plan=Operation&{number?:number};
const changes={added:'新增',modified:'修改',removed:'删除'};
const status={prepared:'待确认',sending:'提交中',unknown:'待核对',succeeded:'已推送',failed:'失败'};

export function GitHubPush({project,version,repository,branch,url,locked,onClose,onChange}:{project:string;version:string;repository:string;
  branch:string;url:string;locked:boolean;onClose:()=>void;onChange:()=>void}){
  const [plan,setPlan]=useState<Plan|null>(null);
  const [history,setHistory]=useState<Operation[]>([]);
  const [busy,setBusy]=useState(false);
  const [loading,setLoading]=useState(true);
  const [error,setError]=useState('');
  const path='/api/projects/'+project+'/github/pushes';
  useEffect(()=>{
    const abort=new AbortController();
    void api<{operations:Operation[]}>(path,{signal:abort.signal}).then(result=>{
      if(!abort.signal.aborted)setHistory(result.operations);
    }).catch(error=>{if(!abort.signal.aborted)setError(reason(error));}).finally(()=>{
      if(!abort.signal.aborted)setLoading(false);
    });
    return ()=>abort.abort();
  },[path]);
  const unresolved=history.some(row=>row.phase==='sending'||row.phase==='unknown');

  async function inspect(){
    if(busy||locked||unresolved)return;
    setBusy(true);setError('');setPlan(null);
    try{setPlan(await post<Plan>(path,{version}));}
    catch(error){setError(reason(error));}
    finally{setBusy(false);}
  }

  async function run(id:string,action:'confirm'|'reconcile'){
    if(busy)return;
    setBusy(true);setError('');
    try{
      const result=await post<Operation>(path+'/'+id+'/'+action,{});
      if(result.phase==='prepared'){setPlan(null);setError('推送确认已变化，请重新检查');return;}
      setPlan(null);setHistory(previous=>[result,...previous.filter(item=>item.id!==result.id)]);
      if(result.phase==='succeeded')onChange();
    }catch(error){
      setError(reason(error));
      if(action==='confirm'){
        setPlan(null);
        const latest=await api<{operations:Operation[]}>(path).catch(()=>null);
        if(latest)setHistory(latest.operations);
      }
    }
    finally{setBusy(false);}
  }

  return <Dialog.Root open onOpenChange={open=>{if(!open&&!busy)onClose();}}>
    <Dialog.Portal><Dialog.Overlay className="dialog-overlay"/>
      <Dialog.Content className="agent-dialog github-push-dialog">
        <Dialog.Title>推送到 GitHub</Dialog.Title>
        <Dialog.Description><a href={url} target="_blank" rel="noreferrer">{repository}</a> · {branch}</Dialog.Description>
        {loading&&<p role="status">正在读取推送记录…</p>}
        {error&&<p role="alert" className="error">{error}</p>}
        {plan&&<section aria-label="待推送的文件">
          <p>V{plan.number} · 基于提交 <code>{plan.base.slice(0,8)}</code></p>
          <ul className="github-push-files">{plan.paths.map(item=><li key={item.path}><code>{item.path}</code><span>{changes[item.change]}</span></li>)}</ul>
        </section>}
        <div className="actions github-push-actions">
          <button type="button" disabled={busy} onClick={onClose}>关闭</button>
          {plan?<button type="button" className="primary" disabled={busy||locked||plan.version!==version} onClick={()=>void run(plan.id,'confirm')}>
            {busy?'正在提交…':'确认推送'}</button>:
            <button type="button" className="primary" disabled={busy||locked||loading||unresolved} onClick={()=>void inspect()}>
              {busy?'正在处理…':'检查待推送改动'}</button>}
        </div>
        {history.length>0&&<section className="github-push-history" aria-label="推送记录"><h2>推送记录</h2>
          {history.map(item=><article key={item.id}>
            <strong>{status[item.phase]}</strong> {item.commit&&<a href={url+'/commit/'+item.commit} target="_blank" rel="noreferrer">{item.commit.slice(0,8)}</a>}
            {item.error&&<p className="error">{item.error}</p>}
            {(item.phase==='sending'||item.phase==='unknown')&&<button type="button" disabled={busy} onClick={()=>void run(item.id,'reconcile')}>检查远端结果</button>}
          </article>)}
        </section>}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
