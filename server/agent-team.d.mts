export type AgentId='mike'|'alex'|'emma'|'bob'|'david'|'iris';
export type TeamMode='engineer'|'team';
export type AgentTeam={mode:TeamMode;mentions:AgentId[]};
export const agentRoles:Record<AgentId,{name:string;role:string;focus:string}>;
export const advisoryRoles: readonly AgentId[];
export function agentMentions(prompt:unknown):AgentId[];
export function suggestedAgents(value:unknown):AgentId[];
