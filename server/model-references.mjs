const inlineLimit=6500;
const readLimit=8000;

function excerpt(text,offset,count){
  let end=Math.min(offset+count,text.length);
  if(end<text.length&&/[\ud800-\udbff]/.test(text[end-1])&&/[\udc00-\udfff]/.test(text[end]))end++;
  return {content:text.slice(offset,end),nextOffset:end<text.length?end:null};
}

export function modelReferences(resources=[]){
  const lengthy=new Map();
  const items=resources.map(item=>{
    if(!item.import_info||item.content.length<=inlineLimit)return item;
    lengthy.set(item.id,item);
    return {...item,...excerpt(item.content,0,inlineLimit),characters:item.content.length};
  });
  if(!lengthy.size)return {items,source:null};
  return {items,source:{
    definition:{type:'function',function:{name:'read_reference_text',description:
      '按 referenceResources 中已引用文档的 ID 和 import_info.sections 中的 offset 读取原始提取文本片段。',
    parameters:{type:'object',additionalProperties:false,required:['id'],properties:{id:{type:'string'},
      offset:{type:'integer',minimum:0},length:{type:'integer',minimum:1,maximum:readLimit}}}}},
    invoke({id,offset=0,length=readLimit,...extra}){
      const item=lengthy.get(id);
      if(!item||Object.keys(extra).length)return {error:'本次任务没有可分段读取的这份资料'};
      if(!Number.isSafeInteger(offset)||offset<0||offset>item.content.length||!Number.isSafeInteger(length)||length<1||length>readLimit){
        return {name:item.name,error:'资料读取范围无效'};
      }
      return {id,name:item.name,offset,...excerpt(item.content,offset,length)};
    },
  }};
}
