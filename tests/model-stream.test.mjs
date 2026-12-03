import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readModelStream} from '../server/model-stream.mjs';

const event=value=>'data: '+(value==='[DONE]'?value:JSON.stringify(value))+'\r\n\r\n';
const delta=(fields,finish_reason=null)=>({id:'fixture',choices:[{index:0,delta:fields,finish_reason}]});
function packets(events){
  const data=Buffer.from(events.map(event).join(''));
  return new ReadableStream({start(controller){
    for(let offset=0;offset<data.length;offset+=3)controller.enqueue(data.subarray(offset,offset+3));
    controller.close();
  }});
}

test('model stream decodes split Unicode and forwards visible answer content only',async()=>{
  const drafts=[];
  const result=await readModelStream(packets([
    delta({role:'assistant',reasoning_content:'hidden'}),
    delta({content:'库存'}),delta({content:' 🧾\n已核对'},'stop'),
    {choices:[],usage:{prompt_tokens:10,completion_tokens:4}},'[DONE]',
  ]),{maxBytes:10000,onPreview:value=>drafts.push(value)});
  assert.equal(result.choices[0].message.content,'库存 🧾\n已核对');
  assert.deepEqual(result.usage,{prompt_tokens:10,completion_tokens:4});
  assert.ok(drafts.includes('库存'));
  assert.ok(!JSON.stringify(drafts).includes('hidden'));
});

test('model stream assembles a tool call from pieces and clears its provisional introduction',async()=>{
  const drafts=[];
  const result=await readModelStream(packets([
    delta({content:'先检查文件'}),
    delta({tool_calls:[{index:0,id:'call-',function:{name:'work',arguments:'{"path"'}}]}),
    delta({tool_calls:[{index:0,id:'one',function:{name:'space',arguments:':"index.js"}'}}]},'tool_calls'),
    '[DONE]',
  ]),{maxBytes:10000,onPreview:value=>drafts.push(value)});
  assert.ok(drafts.includes('先检查文件'));
  assert.equal(drafts.at(-1),null);
  assert.deepEqual(result.choices[0].message.tool_calls,[{
    id:'call-one',type:'function',function:{name:'workspace',arguments:'{"path":"index.js"}'},
  }]);
});

test('model stream treats early EOF and token limits as incomplete',async()=>{
  const options={maxBytes:10000,onPreview:()=>{}};
  await assert.rejects(readModelStream(packets([delta({content:'尚未完成'})]),options),{reason:'MODEL_RESULT_UNKNOWN'});
  await assert.rejects(readModelStream(packets([delta({content:'尚未完成'},'length'),'[DONE]']),options),
    {reason:'MODEL_ANSWER_TRUNCATED'});
});
