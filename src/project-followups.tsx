import {useState} from 'react';
import {ArrowDown,ArrowUp} from 'lucide-react';
import {api,reason} from './requests';
import type {ModelChoice} from './model-picker';
import type {AgentTeam} from '../server/agent-team.mjs';

export type Followup={
  id:string;
  prompt:string;
  workflow:'build'|'plan'|'ask'|'research';
  revision:number;
  status:'pending'|'cancelled'|'expired';
  connector_ids:string[];
  resources:{id:string;name:string}[];
  model_profile:ModelChoice|null;
  agent_team:AgentTeam|null;
};

const names={build:'构建',plan:'先制定计划',ask:'问答与查资料',research:'Iris 深度研究'};

export function ProjectFollowups({project,followups,onRefresh,onReuse}:{
  project:string;followups:Followup[];onRefresh:()=>void;onReuse:(item:Followup)=>void;
}){
  const [editing,setEditing]=useState<string|null>(null);
  const [prompt,setPrompt]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const pending=followups.filter(item=>item.status==='pending');
  const ended=followups.filter(item=>item.status!=='pending').slice(0,4);
  const url='/api/projects/'+project+'/followups';

  async function send(path:string,method:string,body:unknown){
    setBusy(true);setError('');
    try {
      await api(path,{method,headers:{'content-type':'application/json'},body:JSON.stringify(body)});
      return true;
    }catch(failure){setError(reason(failure));return false;}
    finally{setBusy(false);onRefresh();}
  }
  function move(index:number,shift:number){
    const expected=pending.map(item=>item.id);
    const order=expected.slice();
    const [id]=order.splice(index,1);
    order.splice(index+shift,0,id);
    void send(url+'/order','PUT',{expected,order});
  }
  async function save(item:Followup){
    if(await send(url+'/'+item.id,'PATCH',{prompt,revision:item.revision}))setEditing(null);
  }
  async function remove(item:Followup){
    if(await send(url+'/'+item.id,'DELETE',{revision:item.revision})&&editing===item.id)setEditing(null);
  }

  if(!pending.length&&!ended.length&&!error)return null;
  return <section className="followup-queue" aria-label="后续任务">
    <h3>后续任务{pending.length>0&&' · '+pending.length+' 项等待'}</h3>
    {error&&<p className="error" role="alert">{error}</p>}
    {pending.length>0&&<ol aria-label="等待顺序">
      {pending.map((item,index)=><li key={item.id}>
        <div className="followup-label"><small>{names[item.workflow]}{item.agent_team?' · 团队':''}{item.model_profile&&' · '+item.model_profile.label}</small><small>等待中</small></div>
        {editing===item.id?<label>修改后续需求<textarea value={prompt} rows={3} maxLength={8000}
          onChange={event=>setPrompt(event.target.value)}/></label>:<p>{item.prompt}</p>}
        <div className="followup-actions">
          {editing===item.id?<><button type="button" disabled={busy||!prompt.trim()} onClick={()=>void save(item)}>保存</button>
            <button type="button" disabled={busy} onClick={()=>setEditing(null)}>取消编辑</button></>:
            <><button type="button" disabled={busy} onClick={()=>{setEditing(item.id);setPrompt(item.prompt);}}>编辑需求</button>
              <button type="button" className="icon-button" aria-label="上移" title="上移" disabled={busy||index===0}
                onClick={()=>move(index,-1)}><ArrowUp size={15}/></button>
              <button type="button" className="icon-button" aria-label="下移" title="下移" disabled={busy||index===pending.length-1}
                onClick={()=>move(index,1)}><ArrowDown size={15}/></button></>}
          <button type="button" disabled={busy} onClick={()=>void remove(item)}>移出队列</button>
        </div>
      </li>)}
    </ol>}
    {ended.length>0&&<details><summary>最近移出或过期的需求</summary>
      <ul>{ended.map(item=><li key={item.id}><small>{item.status==='expired'?'已过期':'已移出'}</small>
        <p>{item.prompt}</p><button type="button" onClick={()=>onReuse(item)}>重填需求</button></li>)}</ul>
    </details>}
  </section>;
}
