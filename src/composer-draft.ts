import {useCallback,useEffect,useRef,useState} from 'react';
import {isModelChoice} from './model-picker';
import type {ModelChoice} from './model-picker';
import type {RaceOptions} from './race-mode';
import type {TeamMode} from '../server/agent-team.mjs';
import {clearComposerDrafts,draftStorageKey} from './composer-draft-storage';

export type ComposerMode='build'|'plan'|'ask'|'research';
export type ComposerExample='budget'|'temperature';
type Submission={signature:string;key:string};
type Retry={taskId:string;team:TeamMode;model:ModelChoice|null;modelChanged:boolean};
type Draft={
  text:string;mode:ComposerMode;example:ComposerExample|null;connectorIds:string[];resourceIds:string[];submission?:Submission;
  retry?:Retry;race?:RaceOptions;
};
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const modes=new Set<ComposerMode>(['build','plan','ask','research']);
const home='home';
export const emptyComposerDraft:Draft={text:'',mode:'build',example:null,connectorIds:[],resourceIds:[]};
const scopeOf=(project:string|null)=>project&&uuid.test(project)?project:home;

function fromStorage():Record<string,Draft>{
  try{
    const raw=JSON.parse(sessionStorage.getItem(draftStorageKey)??'{}');
    if(!raw||typeof raw!=='object'||Array.isArray(raw))return {};
    const permits=(value:unknown,pattern:RegExp):string[]=>Array.isArray(value)
      ?[...new Set(value.filter((id):id is string=>typeof id==='string'&&pattern.test(id)))].slice(0,3):[];
    return Object.fromEntries(Object.entries(raw).flatMap(([scope,value])=>{
      if((scope!==home&&!uuid.test(scope))||!value||typeof value!=='object')return [];
      const draft=value as Partial<Draft>;
      const submission=draft.submission;
      const retry=draft.retry;
      const restoredRetry=scope!==home&&retry&&typeof retry.taskId==='string'&&uuid.test(retry.taskId)&&
        (retry.team==='team'||retry.team==='engineer')&&(retry.model===null||isModelChoice(retry.model))&&
        typeof retry.modelChanged==='boolean'?retry:undefined;
      const race=draft.race;
      return [[scope,{
        text:typeof draft.text==='string'?draft.text.slice(0,8000):'',
        mode:draft.mode&&modes.has(draft.mode)?draft.mode:'build',
        example:scope===home&&(draft.example==='budget'||draft.example==='temperature')?draft.example:null,
        connectorIds:permits(draft.connectorIds,/^[a-z0-9-]{1,30}$/),resourceIds:permits(draft.resourceIds,uuid),
        ...(submission&&typeof submission.signature==='string'&&submission.signature.length<=64000&&
          typeof submission.key==='string'&&uuid.test(submission.key)?{submission}:{}),
        ...(restoredRetry?{retry:restoredRetry}:{}),
        ...(!restoredRetry&&draft.mode==='build'&&race&&['turbo','standard','custom'].includes(race.preset)&&['balanced','creative'].includes(race.creativity)&&
          Array.isArray(race.models)&&race.models.length>=2&&race.models.length<=4&&race.models.every(isModelChoice)&&
          new Set(race.models.map(model=>model.id)).size===race.models.length?{race}:{}),
      }]];
    }));
  }catch{return {};}
}

export function useComposerDraft(project:string|null){
  const [drafts,setDrafts]=useState(fromStorage);
  const latest=useRef(drafts);
  const mounted=useRef(false);
  const scope=scopeOf(project);
  useEffect(()=>{
    mounted.current=true;
    return ()=>{mounted.current=false;};
  },[]);
  const updateFor=useCallback((target:string|null,change:(draft:Draft)=>Draft)=>{
    if(!mounted.current)return false;
    const key=scopeOf(target);
    const draft=change(latest.current[key]??emptyComposerDraft);
    const next={...latest.current};
    if(draft===emptyComposerDraft)delete next[key];else next[key]=draft;
    latest.current=next;
    setDrafts(next);
    try{
      if(Object.keys(next).length)sessionStorage.setItem(draftStorageKey,JSON.stringify(next));
      else clearComposerDrafts();
    }catch{/* Keep using the in-memory draft. */}
    return true;
  },[]);
  const update=useCallback((change:(draft:Draft)=>Draft)=>updateFor(project,change),[project,updateFor]);
  const read=()=>latest.current[scope]??emptyComposerDraft;
  return {value:drafts[scope]??emptyComposerDraft,read,update,updateFor};
}
