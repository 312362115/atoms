export const agentRoles={
  mike:{name:'Mike',role:'团队负责人',focus:'拆解需求、安排交接并确认验收条件'},
  alex:{name:'Alex',role:'工程师',focus:'构建、检查和修复应用'},
  emma:{name:'Emma',role:'产品经理',focus:'澄清用户、范围、交互和验收条件'},
  bob:{name:'Bob',role:'架构师',focus:'检查数据模型、接口和运行约束'},
  david:{name:'David',role:'数据分析师',focus:'核对资料、指标和数据口径'},
  iris:{name:'Iris',role:'深度研究员',focus:'检索来源、交叉核对并整理研究报告'},
};
export const advisoryRoles=['emma','bob','david'];

export function agentMentions(prompt){
  if(typeof prompt!=='string')return [];
  const recognized=Array.from(prompt.matchAll(/(?:^|[\s，、；：])@(Mike|Alex|Emma|Bob|David)(?=$|[\s，、。；：,.:!?！？])/gi),
    match=>match[1].toLowerCase());
  return [...new Set(recognized)];
}

export function suggestedAgents(value){
  if(!Array.isArray(value))return [];
  return [...new Set(value.filter(name=>typeof name==='string'&&advisoryRoles.includes(name)))].slice(0,3);
}
