import {agentMentions} from './agent-team.mjs';
import {Problem} from './problem.mjs';

export function taskTeam(requested,prompt,previous){
  if(requested!==undefined&&!['engineer','team'].includes(requested))throw new Problem(422,'请选择有效的协作模式','TEAM_MODE_INVALID');
  const mentions=agentMentions(prompt);
  const mode=requested??previous?.mode??(mentions.length?'team':'engineer');
  if(mode==='engineer'&&mentions.length)throw new Problem(422,'请开启团队模式以指派 Agent','TEAM_MODE_REQUIRED');
  return mode==='team'?{mode,mentions}:null;
}

export function workflowTeam(workflow,requested,prompt,previous){
  if(workflow!=='research')return taskTeam(requested,prompt,previous);
  if(agentMentions(prompt).length)throw new Problem(422,'深度研究由 Iris 执行，请移除其他角色的指派','RESEARCH_AGENT_INVALID');
  return null;
}
