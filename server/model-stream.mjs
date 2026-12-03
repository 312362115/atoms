import {createParser} from 'eventsource-parser';
import {Problem} from './problem.mjs';

export const maxReplyCharacters=12_000;
const invalidStream=()=>new Problem(422,'模型回复流格式无效，请重试','MODEL_STREAM_INVALID');
const incompleteStream=()=>new Problem(502,'模型回复流中断，结果未确认，请显式重试','MODEL_RESULT_UNKNOWN');

export async function readModelStream(body,{maxBytes,onPreview}){
  const reader=body.getReader();
  const decoder=new TextDecoder('utf-8',{fatal:true});
  const tools=new Map();
  let size=0,id,usage,finish,text='',done=false;
  let previewChanged=false,clearPreview=false;
  function merge(value,part,limit){
    if(part===undefined)return value;
    if(typeof part!=='string'||value.length+part.length>limit)throw invalidStream();
    return value+part;
  }
  const parser=createParser({onEvent(event){
    if(done)return;
    if(event.data.trim()==='[DONE]'){done=true;return;}
    let chunk;
    try{chunk=JSON.parse(event.data);}
    catch{throw invalidStream();}
    if(chunk?.error)throw incompleteStream();
    if(!Array.isArray(chunk?.choices))throw invalidStream();
    if(!id&&typeof chunk.id==='string')id=chunk.id;
    if(chunk.usage)usage=chunk.usage;
    for(const choice of chunk.choices){
      if((choice.index??0)!==0)continue;
      if(choice.finish_reason)finish=choice.finish_reason;
      const delta=choice.delta??{};
      const fragment=delta.content??delta.refusal;
      if(fragment!=null){
        if(typeof fragment!=='string')throw invalidStream();
        if(text.length+fragment.length>maxReplyCharacters){
          throw new Problem(422,'模型回复超长，请重试','MODEL_ANSWER_TOO_LONG');
        }
        text+=fragment;
        if(!tools.size)previewChanged=true;
      }
      if(delta.tool_calls===undefined||delta.tool_calls===null)continue;
      if(!Array.isArray(delta.tool_calls)||delta.tool_calls.length>20)throw invalidStream();
      if(!tools.size&&delta.tool_calls.length)clearPreview=true;
      for(const part of delta.tool_calls){
        const index=part?.index;
        if(!Number.isSafeInteger(index)||index<0||index>=20||part.type!==undefined&&part.type!=='function')throw invalidStream();
        const tool=tools.get(index)??{id:'',type:'function',function:{name:'',arguments:''}};
        tool.id=merge(tool.id,part.id,128);
        tool.function.name=merge(tool.function.name,part.function?.name,128);
        tool.function.arguments=merge(tool.function.arguments,part.function?.arguments,12000);
        tools.set(index,tool);
      }
    }
  }});
  try{
    while(!done){
      let chunk;
      try{chunk=await reader.read();}
      catch{throw incompleteStream();}
      if(chunk.done){
        parser.feed(decoder.decode());
        break;
      }
      size+=chunk.value.byteLength;
      if(size>maxBytes)throw new Problem(422,'模型响应超过大小限制');
      parser.feed(decoder.decode(chunk.value,{stream:true}));
      if(clearPreview)await onPreview(null,true);
      else if(previewChanged&&!tools.size)await onPreview(text,false);
      previewChanged=false;clearPreview=false;
    }
    if(!done&&!finish)throw incompleteStream();
    if(finish==='length')throw new Problem(422,'模型达到输出上限，回复未完成','MODEL_ANSWER_TRUNCATED');
    if(finish==='content_filter')throw new Problem(422,'模型服务未返回完整回复','MODEL_ANSWER_FILTERED');
    const calls=[...tools.entries()].sort(([a],[b])=>a-b).map(([,tool])=>tool);
    if((finish==='tool_calls'&&!calls.length)||calls.some(tool=>!tool.id||!tool.function.name))throw invalidStream();
    if(calls.length)await onPreview(null,true);
    else await onPreview(text,true);
    return {id,usage,choices:[{finish_reason:finish,message:{role:'assistant',content:text||null,...(calls.length?{tool_calls:calls}:{})}}]};
  }finally{
    await reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
}
