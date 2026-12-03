import {useEffect,useState} from 'react';
import type {ReactNode} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {GitCompareArrows,X} from 'lucide-react';
import {api,post,reason} from './requests';
import type {ModelCatalog,ModelChoice} from './model-picker';
import type {DiagnosticReport} from '../server/preview-diagnostics.mjs';
import {IssueDetails} from './preview-console';

type Preset='turbo'|'standard'|'custom';
type Creativity='balanced'|'creative';
export type RaceOptions={preset:Preset;creativity:Creativity;models:ModelChoice[]};
export type RaceFrame={id:string;channel:string;src:string;previewId:string;number:number;path?:string;pages?:string[]};
type Candidate={id:string;position:number;model_profile:ModelChoice;phase:string;artifact_hash:string|null;error:string|null;diagnostic:DiagnosticReport|null};
type Race={task_id:string;preset:Preset;creativity:Creativity;applied_version:string|null;adopted_candidate:string|null;
  base_version:string|null;base_number:number|null;phase:string;candidates:Candidate[]};
const names={turbo:'快速组',standard:'标准组',custom:'自选模型'};
const states:Record<string,string>={accepted:'待处理',planning:'准备中',generating:'生成源码',building:'隔离构建',checking:'检查中',
  ready:'可预览',succeeded:'候选已就绪',failed:'失败',cancelled:'已停止',cancelling:'正在停止'};
const finished=new Set(['succeeded','failed','cancelled']);

function presetModels(preset:Preset,models:ModelChoice[]){
  const priority=preset==='turbo'?['fast','light','balanced','intelligence']:['balanced','intelligence','fast','light'];
  return [...models].sort((left,right)=>priority.indexOf(left.tier)-priority.indexOf(right.tier)).slice(0,2);
}

export function RaceSettings({catalog,current,onClose,onSave}:{catalog:ModelCatalog|null;current:RaceOptions|null;onClose:()=>void;
  onSave:(value:RaceOptions|null)=>void}){
  const models=catalog?.models??[];
  const [preset,setPreset]=useState<Preset>(current?.preset??'standard');
  const [creativity,setCreativity]=useState<Creativity>(current?.creativity??'balanced');
  const [custom,setCustom]=useState<string[]>(current?.models.map(model=>model.id)??presetModels('standard',models).map(model=>model.id));
  const selected=preset==='custom'?models.filter(model=>custom.includes(model.id)):presetModels(preset,models);
  function choose(id:string){setCustom(previous=>previous.includes(id)?previous.filter(item=>item!==id):[...previous,id].slice(0,4));}
  return <Dialog.Root open onOpenChange={open=>{if(!open)onClose();}}>
    <Dialog.Portal><Dialog.Overlay className="dialog-overlay"/>
      <Dialog.Content className="agent-dialog race-settings">
        <header><Dialog.Title>多模型竞赛</Dialog.Title><Dialog.Close asChild><button type="button" className="icon-button"
          aria-label="关闭竞赛设置"><X size={17}/></button></Dialog.Close></header>
        <Dialog.Description>向所选模型发送同一份需求，再比较通过检查的方案。</Dialog.Description>
        {models.length<2?<p role="status">工作台需要至少两个已登记的模型。</p>:<>
          <div className="resource-tabs" aria-label="竞赛预设">{(Object.keys(names) as Preset[]).map(item=>
            <button key={item} type="button" aria-pressed={preset===item} onClick={()=>setPreset(item)}>{names[item]}</button>)}</div>
          {preset==='custom'?<ul className="race-choices">{models.map(model=><li key={model.id}>
            <label><input type="checkbox" checked={custom.includes(model.id)} disabled={custom.length>=4&&!custom.includes(model.id)}
              onChange={()=>choose(model.id)}/><strong>{model.label}</strong><span>{model.model}</span></label>
          </li>)}</ul>:<ul className="race-choices">{selected.map(model=><li key={model.id}>
            <strong>{model.label}</strong><span>{model.model}</span>
          </li>)}</ul>}
          <label>创意程度<select aria-label="创意程度" value={creativity} onChange={event=>setCreativity(event.target.value as Creativity)}>
            <option value="balanced">平衡</option><option value="creative">创意</option></select></label>
        </>}
        <footer><div className="actions">
          {current&&<button type="button" onClick={()=>onSave(null)}>退出竞赛</button>}
          <button type="button" className="primary" disabled={selected.length<2} onClick={()=>onSave({preset,creativity,models:selected})}>保存竞赛设置</button>
        </div></footer>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

export function RaceModeButton({current,onClick,disabled}:{current:RaceOptions|null;onClick:()=>void;disabled?:boolean}){
  return <button type="button" className="context-trigger" aria-label="多模型竞赛" aria-pressed={Boolean(current)} disabled={disabled} onClick={onClick}>
    <GitCompareArrows size={15}/>{current?'竞赛 · '+current.models.length+' 个模型':'多模型竞赛'}
  </button>;
}

function Trial({project,candidate,render}:{project:string;candidate:Candidate;render:(frame:RaceFrame)=>ReactNode}){
  const [frame,setFrame]=useState<RaceFrame|null>(null);
  const [error,setError]=useState('');
  const [refresh,setRefresh]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    let previewId:string|undefined;
    setFrame(null);setError('');
    function close(id:string){void api('/api/previews/'+id,{method:'DELETE'}).catch(()=>{});}
    void post<RaceFrame>('/api/projects/'+project+'/previews',{candidate:candidate.id}).then(result=>{
      if(controller.signal.aborted){close(result.previewId);return;}
      previewId=result.previewId;setFrame(result);
    }).catch(error=>{if(!controller.signal.aborted)setError(reason(error));});
    return ()=>{controller.abort();if(previewId)close(previewId);};
  },[project,candidate.id,refresh]);
  return <section className="race-trial" aria-label={'候选预览 '+candidate.model_profile.label}>
    <header><h3>{candidate.model_profile.label}</h3><button type="button" onClick={()=>setRefresh(value=>value+1)}>重新加载候选</button></header>
    {error?<p role="alert" className="error">{error}</p>:frame?render(frame):<p role="status">正在打开候选预览…</p>}
  </section>;
}

export function RacePanel({project,taskId,currentVersion,busy,render,onApply,onReturn}:{
  project:string;taskId:string;currentVersion:string|null;busy:boolean;render:(frame:RaceFrame)=>ReactNode;
  onApply:(candidateId:string)=>void;onReturn:()=>void;
}){
  const [run,setRun]=useState<Race|null>(null);
  const [primary,setPrimary]=useState<string|null>(null);
  const [secondary,setSecondary]=useState<string|null>(null);
  const [error,setError]=useState('');
  useEffect(()=>{
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>|undefined;
    async function refresh(){
      try{
        const result=await api<Race>('/api/projects/'+project+'/races/'+taskId,{signal:controller.signal});
        if(controller.signal.aborted)return;
        setRun(result);setError('');
        if(!finished.has(result.phase)||busy)timer=setTimeout(refresh,1200);
      }catch(error){if(!controller.signal.aborted){setError(reason(error));timer=setTimeout(refresh,3500);}}
    }
    void refresh();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[project,taskId,busy]);

  const candidates=run?.candidates??[];
  const ready=candidates.filter(candidate=>candidate.phase==='ready');
  const first=ready.find(candidate=>candidate.id===primary)??ready[0];
  const second=ready.find(candidate=>candidate.id===secondary&&candidate.id!==first?.id);
  const adopted=ready.find(candidate=>candidate.id===run?.adopted_candidate);
  const stale=run&&run.base_version!==currentVersion;
  const allowApply=run?.phase==='succeeded'&&!stale&&!run.applied_version&&!busy;
  return <section className="race-panel" aria-label="竞赛结果">
    <header className="race-heading"><div><h2>竞赛结果</h2>{run&&<p>{names[run.preset]} · {run.base_number?'基于 V'+run.base_number:'首次创建'} · {states[run.phase]??run.phase}</p>}</div>
      <button type="button" onClick={onReturn}>返回工作台预览</button></header>
    {error&&<p role="alert" className="error">{error}</p>}
    {!run&&!error&&<p role="status">正在读取竞赛结果…</p>}
    {run?.applied_version&&<p role="status">已采用 {adopted?.model_profile.label??'所选'} 方案。</p>}
    {stale&&!run?.applied_version&&<p role="status">工作台版本已变化。可以查看候选结果，并基于当前版本重新竞赛。</p>}
    <ul className="race-candidates">{candidates.map(candidate=><li key={candidate.id}>
      <strong>{candidate.model_profile.label}</strong><span>{states[candidate.phase]??candidate.phase}</span>
      {candidate.error&&<p className="error">{candidate.error}</p>}
      {candidate.diagnostic&&<IssueDetails issue={candidate.diagnostic} canResolve={false}/>}
      {candidate.phase==='ready'&&<div className="actions">
        <button type="button" aria-label={'预览 '+candidate.model_profile.label} aria-pressed={first?.id===candidate.id}
          onClick={()=>setPrimary(candidate.id)}>预览</button>
        {ready.length>1&&first?.id!==candidate.id&&<button type="button" aria-label={'对照 '+candidate.model_profile.label}
          aria-pressed={second?.id===candidate.id} onClick={()=>setSecondary(previous=>previous===candidate.id?null:candidate.id)}>对照</button>}
        <button type="button" className="primary" aria-label={'采用 '+candidate.model_profile.label} disabled={!allowApply}
          onClick={()=>onApply(candidate.id)}>采用</button>
      </div>}
    </li>)}</ul>
    <div className="race-trials" data-comparing={Boolean(second)}>
      {first&&<Trial key={first.id} project={project} candidate={first} render={render}/>}
      {second&&<Trial key={second.id} project={project} candidate={second} render={render}/>}
    </div>
  </section>;
}
