import {useCallback,useEffect,useState} from 'react';
import {Cpu} from 'lucide-react';
import {api} from './requests';

type Tier='light'|'fast'|'balanced'|'intelligence';
export type ModelChoice={id:string;revision:string;label:string;model:string;tier:Tier;vision:boolean};
export type ModelCatalog={models:ModelChoice[];defaultId:string|null;status:'configured'|'deployment-default'|'invalid'};
const labels={light:'轻量',fast:'快速',balanced:'均衡',intelligence:'复杂任务'};
const preferenceKey='atoms-model-preference-v1';
export function isModelChoice(value:unknown):value is ModelChoice{
  const choice=value as Partial<ModelChoice>|null|undefined;
  return Boolean(choice&&typeof choice.id==='string'&&/^[a-z][a-z0-9-]{0,39}$/.test(choice.id)&&
    typeof choice.revision==='string'&&/^[a-f0-9]{64}$/.test(choice.revision)&&typeof choice.label==='string'&&choice.label.length<=56&&
    typeof choice.model==='string'&&choice.model.length<=160&&choice.tier&&Object.hasOwn(labels,choice.tier)&&typeof choice.vision==='boolean');
}
export const modelSelection=(choice:ModelChoice|null)=>choice?{id:choice.id,revision:choice.revision}:null;

export function savedModelChoice():ModelChoice|null{
  try{const value=JSON.parse(localStorage.getItem(preferenceKey)??'null');return isModelChoice(value)?value:null;}
  catch{return null;}
}

export function saveModelChoice(choice:ModelChoice|null){
  try{if(choice)localStorage.setItem(preferenceKey,JSON.stringify(choice));else localStorage.removeItem(preferenceKey);}catch{/* Storage is optional. */}
}

export function useModelCatalog(){
  const [catalog,setCatalog]=useState<ModelCatalog|null>(null);
  const [refresh,setRefresh]=useState(0);
  const reload=useCallback(()=>setRefresh(value=>value+1),[]);
  useEffect(()=>{
    const request=new AbortController();
    void api<ModelCatalog>('/api/agent/models',{signal:request.signal}).then(result=>{
      if(!request.signal.aborted)setCatalog(result);
    }).catch(()=>{});
    return ()=>request.abort();
  },[refresh]);
  return {catalog,reload};
}

export function ModelPicker({catalog,value,onChange,disabled=false,ariaLabel='任务模型',showLabel=false}:{
  catalog:ModelCatalog|null;value:ModelChoice|null;onChange:(choice:ModelChoice|null)=>void;disabled?:boolean;ariaLabel?:string;
  showLabel?:boolean;
}){
  const models=catalog?.models??[];
  const current=value&&models.find(item=>item.id===value.id&&item.revision===value.revision);
  const defaultModel=models.find(item=>item.id===catalog?.defaultId);
  const stale=Boolean(value&&!current);
  const selected=current?.id??(stale?'previous':'');
  return <label className="model-picker" title={current?.model??defaultModel?.model}>
    {showLabel?<span>{ariaLabel}</span>:<><Cpu size={15}/><span className="sr-only">{ariaLabel}</span></>}
    <select value={selected} aria-label={ariaLabel} disabled={disabled||models.length===0}
      onChange={event=>onChange(models.find(item=>item.id===event.target.value)??null)}>
      <option value="">{defaultModel?'默认 · '+defaultModel.label:catalog?.status==='invalid'?'模型配置无效':'部署默认模型'}</option>
      {stale&&<option value="previous" disabled>{value?.label} · 已有任务选择</option>}
      {Object.entries(labels).map(([tier,label])=>{
        const choices=models.filter(item=>item.tier===tier);
        return choices.length>0&&<optgroup label={label} key={tier}>{choices.map(item=>
          <option key={item.id} value={item.id}>{item.label}{item.vision?'':' · 文本'}</option>)}</optgroup>;
      })}
    </select>
  </label>;
}
