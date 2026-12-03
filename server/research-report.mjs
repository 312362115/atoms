import {Problem} from './problem.mjs';
import {redactDiagnostic} from './preview-diagnostics.mjs';

const reportError=()=>new Problem(422,'研究报告的内容或来源编号无效，请重试','RESEARCH_REPORT_INVALID');
const maxSources=24;
const supported=['resources','connector','web'];
const clean=(value,max)=>redactDiagnostic(value,max);
const object=value=>value&&typeof value==='object'&&!Array.isArray(value);

export function researchUrl(value){
  if(typeof value!=='string'||value.length>1600||/\s/.test(value))return null;
  try{
    const url=new URL(value);
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password||!url.hostname)return null;
    const sensitive=name=>/token|key|auth|signature|session|password|credential|secret/i.test(name);
    for(const name of [...url.searchParams.keys()])if(sensitive(name))url.searchParams.delete(name);
    if([...new URLSearchParams(url.hash.slice(1)).keys()].some(sensitive))url.hash='';
    return url.href;
  }catch{return null;}
}

function webRecords(payload){
  try{
    const parsed=JSON.parse(payload);
    const records=Array.isArray(parsed)?parsed:parsed?.results??parsed?.sources??parsed?.web?.results;
    return Array.isArray(records)?records.slice(0,8):null;
  }catch{return null;}
}

export function createResearchEvidence(resources=[]){
  const sources=[];
  const aliases=new Map();
  function include(key,source){
    const known=aliases.get(key);
    if(known)return known;
    if(sources.length>=maxSources)return null;
    const entry={id:'S'+(sources.length+1),...source};
    sources.push(entry);aliases.set(key,entry);
    return entry;
  }
  const references=resources.flatMap(item=>{
    const name=clean(item.name,180);
    const excerpt=clean(item.content,900)||(/^(?:image|video)\//.test(item.media_type??'')?'用户提供的媒体资料':'');
    if(!name||!excerpt)return [];
    const entry=include('resource:'+item.id,{kind:'resources',name,excerpt,resourceId:item.id});
    return entry?[{...entry,sections:item.import_info?.sections,characters:item.content?.length??0}]:[];
  });

  return {
    references,
    sources,
    collect(tool,text,parameters){
      if(tool.origin==='reference'){
        // A page read is attributed to its already registered reference.
        const entry=aliases.get('resource:'+parameters.id);
        return entry?[entry]:[];
      }
      if(!tool.researchInfo||typeof text!=='string')return [];
      const {connector,toolName,web}=tool.researchInfo;
      const publisher=clean(connector,100)+' / '+clean(toolName,64);
      const records=web?webRecords(text):null;
      if(records){
        return records.flatMap(result=>{
          const url=researchUrl(result?.url);
          const name=clean(result?.title??result?.name,180);
          const excerpt=clean(result?.snippet??result?.description??result?.text,900);
          if(!url||!name||!excerpt)return [];
          const entry=include('url:'+url,{kind:'web',name,url,excerpt,publisher});
          return entry?[entry]:[];
        });
      }
      const excerpt=clean(text,900);
      if(!excerpt)return [];
      const entry=include('connector:'+publisher+'\n'+excerpt,{kind:'connector',name:publisher,excerpt});
      return entry?[entry]:[];
    },
  };
}

export function validateResearchReport(input,evidence){
  const known=new Map(evidence.filter(source=>supported.includes(source.kind)).map(source=>[source.id,source]));
  const citations=new Set();
  const text=(value,max)=>{
    if(typeof value!=='string'||!value.trim()||value.length>max)throw reportError();
    const sanitized=clean(value,max).replace(/https?:\/\/[^\s<>]+/gi,'[见来源]');
    if(!sanitized)throw reportError();
    return sanitized;
  };
  const passage=value=>{
    if(!object(value)||!Array.isArray(value.sources)||!value.sources.length||value.sources.length>6||
      value.sources.some(id=>typeof id!=='string'||!known.has(id)))throw reportError();
    const ids=[...new Set(value.sources)];
    ids.forEach(id=>citations.add(id));
    return {text:text(value.text,1400),sources:ids};
  };
  if(!object(input)||!Array.isArray(input.sections)||!input.sections.length||input.sections.length>9||
    !Array.isArray(input.limitations)||input.limitations.length>6)throw reportError();
  const title=text(input.title,120),summary=passage(input.summary);
  const sections=input.sections.map(section=>{
    if(!object(section)||!Array.isArray(section.paragraphs)||!section.paragraphs.length||section.paragraphs.length>5)throw reportError();
    return {heading:text(section.heading,160),paragraphs:section.paragraphs.map(passage)};
  });
  const limitations=input.limitations.map(item=>text(item,500));
  if(Buffer.byteLength(JSON.stringify({title,summary,sections,limitations}))>42000)throw reportError();
  return {title,summary,sections,limitations,sources:evidence.filter(source=>citations.has(source.id))};
}

function markdownText(value){return value.replace(/[\\\\#*_<>{}\[\]()|\x60]/g,character=>'\\'+character).replace(/\r/g,'');}

export function researchMarkdown(report){
  const prose=section=>markdownText(section.text)+' '+section.sources.map(id=>'['+id+']').join(' ');
  return '# '+markdownText(report.title)+'\n\n'+prose(report.summary)+'\n\n'+report.sections.map(section=>
    '## '+markdownText(section.heading)+'\n\n'+section.paragraphs.map(prose).join('\n\n')).join('\n\n')+
    (report.limitations.length?'\n\n## 研究限制\n\n'+report.limitations.map(item=>'- '+markdownText(item)).join('\n'):'')+
    '\n\n## 来源\n\n'+report.sources.map(source=>'- ['+source.id+'] '+markdownText(source.name)+
      (source.url?' <'+source.url+'>':'')).join('\n')+'\n';
}
