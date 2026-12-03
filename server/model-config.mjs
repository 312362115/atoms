import {readFileSync,statSync} from 'node:fs';
import {digest,Problem} from './db.mjs';
import {modelBilling} from './model-budget.mjs';

const loopback=new Set(['localhost','127.0.0.1','[::1]']);
const tiers=new Set(['light','fast','balanced','intelligence']);
const tokenLimitFields=new Set(['max_tokens','max_completion_tokens']);
const profileId=value=>typeof value==='string'&&/^[a-z][a-z0-9-]{0,39}$/.test(value);
const revision=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);

function chatEndpoint(base,legacy=false){
  let endpoint;
  try {
    endpoint=new URL(base||'https://api.openai.com/v1');
    const validScheme=endpoint.protocol==='https:'||endpoint.protocol==='http:'&&(legacy||loopback.has(endpoint.hostname));
    if(!validScheme||endpoint.username||endpoint.password||endpoint.hash||endpoint.search){
      throw new Error('Invalid endpoint');
    }
  }catch{throw new Problem(422,'模型服务地址无效','MODEL_ENDPOINT_INVALID');}
  endpoint.pathname=endpoint.pathname.replace(/\/+$/,'')+'/chat/completions';
  return endpoint;
}

function profile({id,label,model,endpoint,key,vision,tier,stream=true,streamUsage=false,auth='legacy',tokenLimitField='max_tokens',billing,
  usable=Boolean(key||loopback.has(endpoint.hostname))}){
  if(!tokenLimitFields.has(tokenLimitField))throw new Problem(422,'模型令牌上限字段无效','MODEL_TOKEN_LIMIT_FIELD_INVALID');
  const change=tokenLimitField==='max_tokens'?[]:[tokenLimitField];
  if(streamUsage)change.push('stream-usage');
  const snapshot={id,label,model,vision,tier,revision:digest(JSON.stringify([id,model,endpoint.href,vision,auth,...change]))};
  return {snapshot,model,key,endpoint,usable,vision,streaming:stream,streamUsage,tokenLimitField,billing:modelBilling(billing)};
}

function legacyProfile(env){
  const model=env.OPENAI_MODEL?.trim();
  if(!model)return null;
  const number=name=>env[name]?.trim()?Number(env[name]):undefined;
  const maxInputTokens=number('ATOMS_MODEL_MAX_INPUT_TOKENS');
  const inputPriceMicrosPerMillion=number('ATOMS_MODEL_INPUT_PRICE_MICROS_PER_MILLION');
  const outputPriceMicrosPerMillion=number('ATOMS_MODEL_OUTPUT_PRICE_MICROS_PER_MILLION');
  const billing=[maxInputTokens,inputPriceMicrosPerMillion,outputPriceMicrosPerMillion].some(value=>value!==undefined)
    ?{maxInputTokens,inputPriceMicrosPerMillion,outputPriceMicrosPerMillion}:undefined;
  return profile({id:'legacy',label:'部署默认',model,key:env.OPENAI_API_KEY?.trim(),
    endpoint:chatEndpoint(env.OPENAI_BASE_URL?.trim(),true),vision:true,tier:'balanced',stream:env.ATOMS_MODEL_STREAM!=='0',
    tokenLimitField:env.ATOMS_MODEL_TOKEN_LIMIT_FIELD?.trim()||'max_tokens',streamUsage:env.ATOMS_MODEL_STREAM_USAGE==='1',billing});
}

export function loadModelCatalog(env=process.env){
  const profiles=new Map();
  const path=env.ATOMS_MODEL_PROFILES_FILE;
  let legacy;
  try{legacy=legacyProfile(env);}catch(error){
    if(!path)return {profiles,choices:[],defaultId:null,error:error.reason};
  }
  if(legacy)profiles.set('legacy',legacy);
  if(!path)return {profiles,choices:legacy?[legacy.snapshot]:[],defaultId:legacy?'legacy':null,error:null};
  try{
    const file=statSync(path);
    if(!file.isFile()||file.size>64*1024)throw new Error('Invalid model profile file');
    const {default:defaultId,profiles:definitions}=JSON.parse(readFileSync(path,'utf8'));
    if(!Array.isArray(definitions)||!definitions.length||definitions.length>16||!profileId(defaultId))throw new Error('Invalid profile list');
    const choices=definitions.map(item=>{
      const {id,label,model,baseUrl,keyEnv,vision=true,tier='balanced',stream=true,streamUsage=false,tokenLimitField='max_tokens',billing}=item;
      if(!profileId(id)||id==='legacy'||profiles.has(id)||typeof label!=='string'||!label.trim()||label.trim().length>56||
        /[\x00-\x1f\x7f]/.test(label)||typeof model!=='string'||!model.trim()||model.trim().length>160||/\s/.test(model.trim())||
        typeof baseUrl!=='string'||!baseUrl.trim()||typeof vision!=='boolean'||typeof stream!=='boolean'||typeof streamUsage!=='boolean'||!tiers.has(tier)||
        (keyEnv!==undefined&&(typeof keyEnv!=='string'||!/^ATOMS_MODEL_KEY_[A-Z0-9_]{1,48}$/.test(keyEnv)))){
        throw new Error('Invalid profile definition');
      }
      const key=keyEnv&&env[keyEnv]?.trim();
      const enabled=profile({id,label:label.trim(),model:model.trim(),endpoint:chatEndpoint(baseUrl.trim()),key,vision,tier,stream,
        auth:keyEnv??'no-token',usable:keyEnv===undefined||Boolean(key),tokenLimitField,streamUsage,billing});
      profiles.set(id,enabled);
      return enabled.snapshot;
    });
    if(!choices.some(item=>item.id===defaultId))throw new Error('Missing default profile');
    return {profiles,choices,defaultId,error:null};
  }catch{
    return {profiles:new Map(legacy?[['legacy',legacy]]:[]),choices:[],defaultId:null,error:'MODEL_PROFILES_INVALID'};
  }
}

function invalidCatalog(catalog){
  return new Problem(503,catalog.error==='MODEL_ENDPOINT_INVALID'?'模型服务地址无效':'部署的模型配置无效','MODEL_PROFILES_INVALID');
}

export function publicModels(catalog){
  return {models:catalog.choices,defaultId:catalog.defaultId,status:catalog.error?'invalid':catalog.choices.length?'configured':'deployment-default'};
}

export function modelReference(input){
  if(input===undefined||input===null)return input;
  if(typeof input!=='object'||Array.isArray(input)||!profileId(input.id)||!revision(input.revision)){
    throw new Problem(422,'请选择有效的模型','MODEL_PROFILE_INVALID');
  }
  return {id:input.id,revision:input.revision};
}

export function admitModel(catalog,requested,retained){
  if(requested===undefined&&retained)return retained;
  if(catalog.error)throw invalidCatalog(catalog);
  if(requested==null)return catalog.profiles.get(catalog.defaultId)?.snapshot??null;
  const selected=catalog.choices.find(item=>item.id===requested.id);
  if(!selected||selected.revision!==requested.revision){
    throw new Problem(409,'模型配置已更新，请重新选择模型','MODEL_PROFILE_CHANGED');
  }
  return selected;
}

export function configuredModel(catalog,snapshot){
  if(!snapshot&&catalog.error)throw invalidCatalog(catalog);
  const config=catalog.profiles.get(snapshot?.id??catalog.defaultId);
  if(snapshot&&(!config||config.snapshot.revision!==snapshot.revision)){
    throw new Problem(409,'原任务的模型配置已变化，请编辑需求并选择可用模型','MODEL_PROFILE_CHANGED');
  }
  if(!config?.usable)throw new Problem(503,'模型尚未配置，请检查部署凭据后重试','MODEL_NOT_CONFIGURED');
  return config;
}

export function checkModelResources(snapshot,resources){
  if(snapshot?.vision===false&&resources.some(item=>item.media_type==='image/webp')){
    throw new Problem(422,'所选模型不接收图片，请选择支持图片的模型或移除图片','MODEL_IMAGE_UNSUPPORTED');
  }
}

// The real acceptance command still supports the legacy environment variables.
export function modelConfig(env=process.env){
  const catalog=loadModelCatalog(env);
  if(catalog.error)throw invalidCatalog(catalog);
  const config=catalog.profiles.get(catalog.defaultId);
  return config?.usable?config:null;
}
