export const diagnosticLevels=['debug','info','log','warn','error'];
const diagnosticSources=['console','exception','rejection','resource','runtime','compile','check'];
const issueStages=['compile','startup','interaction','appearance','runtime'];

// Also serialized into the isolated preview frame. Keep this function self-contained.
export function redactDiagnostic(value,limit=720){
  if(typeof value!=='string')return '';
  return value.slice(0,12000)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,' ')
    .replace(/data:[^\s;,)]+;base64,[A-Za-z0-9+/=_-]+/gi,'[媒体数据]')
    .replace(/(?:https?|wss?):\/\/[^\s<>"'`]+/gi,match=>{
      try{
        const link=new URL(match);
        return link.origin+link.pathname.replace(/\/frames\/[a-f0-9-]{36}(?=\/|$)/gi,'/frames/[预览]');
      }catch{return '[地址]';}
    })
    .replace(/(\b(?:cookie|set-cookie)["']?\s*[:=]\s*)[^\r\n]+/gi,'$1[已隐藏]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi,'$1 [已隐藏]')
    .replace(/((?:\b(?:authorization|api[_ -]?key|x-api-key|access[_ -]?token|refresh[_ -]?token|session(?:_id)?|token|password|passwd|secret)\b|密码|密钥)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&}]+)/gi,'$1[已隐藏]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|AKIA[A-Z0-9]{16})\b/g,'[已隐藏]')
    .replace(/\b[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{8,}\b/g,'[已隐藏]')
    .replace(/\b[A-Za-z0-9.%+_-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,'[邮箱]')
    .replace(/[\r\n\t]+/g,' ').replace(/ {2,}/g,' ').trim().slice(0,limit);
}

function position(value,maximum){return Number.isInteger(value)&&value>0&&value<=maximum?value:undefined;}

export function diagnosticEntry(input){
  if(!input||!diagnosticLevels.includes(input.level)||!diagnosticSources.includes(input.source))return null;
  const message=redactDiagnostic(input.message);
  if(!message)return null;
  const line=position(input.line,1000000);
  const column=position(input.column,1000000);
  return {level:input.level,source:input.source,message,...(line?{line}:{}),...(column?{column}:{})};
}

export function diagnosticEntries(value,limit=8){
  if(!Array.isArray(value))return [];
  return value.slice(0,limit).map(diagnosticEntry).filter(Boolean);
}

export function diagnosticReport(input,path){
  if(!input||!issueStages.includes(input.stage))return null;
  const entries=diagnosticEntries(input.entries);
  if(!entries.length)return null;
  return {path,stage:input.stage,entries};
}
