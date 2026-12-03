import {Problem} from './problem.mjs';

export function postModelRequest(config,{messages,maxTokens,tools=[],stream=false,signal},request=fetch){
  const {endpoint,key,model,tokenLimitField='max_tokens',streamUsage}=config;
  // DeepSeek thinking mode requires replaying reasoning content during tool calls.
  const deepseek=endpoint.origin==='https://api.deepseek.com';
  return request(endpoint,{method:'POST',redirect:'error',
    headers:{...(key?{authorization:'Bearer '+key}:{}),'content-type':'application/json'},
    body:JSON.stringify({model,messages,[tokenLimitField]:maxTokens,...(tools.length?{tools}:{}),
      ...(deepseek?{thinking:{type:'disabled'}}:{}),
      ...(stream?{stream:true,...(streamUsage?{stream_options:{include_usage:true}}:{})}:{})}),signal});
}

export async function readProviderJson(body,maxBytes){
  if(!body)throw new Problem(422,'模型响应未包含可读取的内容','MODEL_RESPONSE_INVALID');
  const reader=body.getReader();
  const chunks=[];
  let size=0;
  try{
    for(;;){
      const {value,done}=await reader.read();
      if(done)break;
      size+=value.length;
      if(size>maxBytes){await reader.cancel();throw new Problem(422,'模型响应超过大小限制','MODEL_RESPONSE_LIMIT');}
      chunks.push(value);
    }
  }finally{reader.releaseLock();}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
