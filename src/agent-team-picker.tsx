import {useState} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {AtSign,UsersRound,X} from 'lucide-react';
import {agentMentions,agentRoles} from '../server/agent-team.mjs';
import type {AgentId,TeamMode} from '../server/agent-team.mjs';

const teamPreference='atoms-team-mode-v1';
const known=Object.entries(agentRoles).filter(([id])=>id!=='iris') as [AgentId,(typeof agentRoles)[AgentId]][];

export function savedTeamMode():TeamMode{
  try{return localStorage.getItem(teamPreference)==='team'?'team':'engineer';}
  catch{return 'engineer';}
}

export function saveTeamMode(mode:TeamMode){
  try{localStorage.setItem(teamPreference,mode);}catch{/* The current choice works without storage. */}
}

export function AgentTeamPicker({mode,prompt,onMode,onPrompt,disabled=false,research=false}:{
  mode:TeamMode;prompt:string;onMode:(mode:TeamMode)=>void;onPrompt:(prompt:string)=>void;disabled?:boolean;research?:boolean;
}){
  const [open,setOpen]=useState(false);
  const [dismissed,setDismissed]=useState('');
  const at=prompt.match(/(?:^|[\s，、；：])@([a-z]*)$/i);
  const typed=at?.[1].toLowerCase();
  const suggestions=typed!==undefined&&dismissed!==prompt?known.filter(([,agent])=>agent.name.toLowerCase().startsWith(typed)):[];
  const mentions=agentMentions(prompt);
  const team=mode==='team';
  function pick(id:AgentId,complete:boolean){
    if(disabled)return;
    const prefix=complete&&typed!==undefined?prompt.slice(0,prompt.length-typed.length-1):prompt.trimEnd()+(prompt.trim()?' ':'');
    const updated=prefix+'@'+agentRoles[id].name+' ';
    if(updated.length>8000)return;
    if(!team&&!research)onMode('team');
    onPrompt(updated);setOpen(false);
  }
  if(research)return <div className="agent-team-controls" aria-label="深度研究角色">
    <span className="team-addressed">Iris · 深度研究员</span>
    {!disabled&&typed!==undefined&&'iris'.startsWith(typed)&&<button type="button" onClick={()=>pick('iris',true)}>指派 Iris</button>}
  </div>;
  return <div className="agent-team-controls">
    <button type="button" className="context-trigger" aria-label="团队模式" aria-pressed={team} disabled={disabled} onClick={()=>onMode(team?'engineer':'team')}>
      <UsersRound size={15}/>{team?'团队':'工程师'}
    </button>
    {team&&<Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild><button type="button" className="icon-button" title="指派 Agent" aria-label="指派 Agent" disabled={disabled}><AtSign size={16}/></button></Dialog.Trigger>
      <Dialog.Portal><Dialog.Overlay className="dialog-overlay"/>
        <Dialog.Content className="agent-dialog team-directory">
          <header><Dialog.Title>团队角色</Dialog.Title><Dialog.Close asChild><button type="button" className="icon-button" aria-label="关闭角色列表"><X size={17}/></button></Dialog.Close></header>
          <Dialog.Description>选择要指派的 Agent，或将需求直接交给 Mike 协调。</Dialog.Description>
          <ul>{known.map(([id,agent])=><li key={id}>
            <button type="button" aria-label={'指派 '+agent.name} disabled={disabled} onClick={()=>pick(id,typed!==undefined)}>
              <strong>{agent.name} · {agent.role}</strong><span>{agent.focus}</span>
            </button>
          </li>)}</ul>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>}
    {team&&mentions.length>0&&<span className="team-addressed" aria-label="已指派">{mentions.map(id=>'@'+agentRoles[id].name).join(' ')}</span>}
    {!open&&!disabled&&suggestions.length>0&&<div className="team-suggestions" role="group" aria-label="指派建议"
      onKeyDown={event=>{if(event.key==='Escape'){event.stopPropagation();setDismissed(prompt);}}}>
      <div className="actions">
        {team?suggestions.map(([id,agent])=><button key={id} type="button" onClick={()=>pick(id,true)}>{agent.name} · {agent.role}</button>):
          <button type="button" onClick={()=>onMode('team')}>开启团队模式以指派</button>}
        <button type="button" className="icon-button" aria-label="关闭指派建议" onClick={()=>setDismissed(prompt)}><X size={14}/></button>
      </div>
    </div>}
  </div>;
}
