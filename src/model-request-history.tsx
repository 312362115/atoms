import {agentRoles} from '../server/agent-team.mjs';
import type {AgentId} from '../server/agent-team.mjs';

const stages={plan:'规划',build:'构建',repair:'修复',answer:'回答',research:'研究',consult:'团队咨询',
  'specialist-answer':'角色回答',race:'竞赛候选'};
const states={started:'等待模型',completed:'已响应',failed:'响应失败',unknown:'结果未确认',cancelled:'已停止'};
const formatter=new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',second:'2-digit'});
const tokenFormat=new Intl.NumberFormat('zh-CN');
type ModelRequest={id:string;model:string;stage:keyof typeof stages;state:keyof typeof states;agent:AgentId|null;
  started_at:string;finished_at:string|null;result_kind:'answer'|'tool_calls'|null;http_status:number|null;
  input_tokens:number|null;output_tokens:number|null;candidate_id:string|null};
export type ModelRequests={items:ModelRequest[];hasOlder:boolean};

export function ModelRequestHistory({history}:{history:ModelRequests}){
  return <section className="model-request-history" aria-label="模型调用">
    <h3>{history.hasOlder?'最近 50 次模型调用':'模型调用'}</h3>
    <ol className="events" aria-label="模型调用记录">
      {history.items.map(request=>{
        const started=new Date(request.started_at);
        const meta=[request.agent&&agentRoles[request.agent]?.name,stages[request.stage],
          request.candidate_id&&'候选 '+request.candidate_id.slice(0,8),
          request.result_kind==='tool_calls'&&'工具调用',states[request.state],
          request.http_status&&'HTTP '+request.http_status];
        const usage=[request.input_tokens!==null&&'输入 '+tokenFormat.format(request.input_tokens),
          request.output_tokens!==null&&'输出 '+tokenFormat.format(request.output_tokens)].filter(Boolean).join(' / ');
        return <li key={request.id}>
          <strong>{request.model}</strong> · {meta.filter(Boolean).join(' · ')}
          <span><time dateTime={request.started_at}>{formatter.format(started)}</time>
            {request.finished_at&&' · '+Math.max(0,+new Date(request.finished_at)-+started)+' ms'}
            {usage&&' · '+usage+' tokens'} · <code title={request.id}>{request.id.slice(0,8)}</code></span>
        </li>;
      })}
    </ol>
  </section>;
}
