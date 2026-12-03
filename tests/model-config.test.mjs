import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {admitModel,checkModelResources,configuredModel,loadModelCatalog,modelReference,publicModels} from '../server/model-config.mjs';
import {postModelRequest} from '../server/model-provider.mjs';

test('registered model revisions bind routes and capabilities without exposing credentials',async()=>{
  const temp=await mkdtemp('/tmp/atoms-model-config-');
  try{
    const file=join(temp,'models.json');
    const item={id:'fast',label:'快速文本模型',model:'provider/fast',tier:'fast',vision:false,
      baseUrl:'https://model.example.invalid/v1',keyEnv:'ATOMS_MODEL_KEY_FAST'};
    const definition={default:'fast',profiles:[item]};
    const env={ATOMS_MODEL_PROFILES_FILE:file};
    await writeFile(file,JSON.stringify(definition));
    const api=loadModelCatalog(env);
    const saved=admitModel(api,undefined);
    assert.equal(saved.id,'fast');
    assert.throws(()=>configuredModel(api,saved),error=>error.reason==='MODEL_NOT_CONFIGURED');
    assert.throws(()=>checkModelResources(saved,[{media_type:'image/webp'}]),error=>error.reason==='MODEL_IMAGE_UNSUPPORTED');
    const worker=loadModelCatalog({...env,ATOMS_MODEL_KEY_FAST:'fixture-only-first'});
    assert.equal(configuredModel(worker,saved).key,'fixture-only-first');
    const rotated=loadModelCatalog({...env,ATOMS_MODEL_KEY_FAST:'fixture-only-rotated'});
    assert.equal(configuredModel(rotated,saved).key,'fixture-only-rotated');
    const serialized=JSON.stringify(publicModels(rotated));
    assert.doesNotMatch(serialized,/fixture-only|https:\/\/|ATOMS_MODEL_KEY/);
    item.baseUrl='https://other.example.invalid/v1';
    await writeFile(file,JSON.stringify(definition));
    const moved=loadModelCatalog({...env,ATOMS_MODEL_KEY_FAST:'fixture-only-rotated'});
    assert.throws(()=>configuredModel(moved,saved),error=>error.reason==='MODEL_PROFILE_CHANGED');
    assert.throws(()=>admitModel(moved,modelReference(saved)),error=>error.reason==='MODEL_PROFILE_CHANGED');
  }finally{await rm(temp,{recursive:true,force:true});}
});

test('a malformed registered catalog does not change the legacy model into a fallback',async()=>{
  const temp=await mkdtemp('/tmp/atoms-model-config-');
  try{
    const file=join(temp,'models.json');
    await writeFile(file,'{"default":"undefined","profiles":[]}');
    const legacy={OPENAI_MODEL:'old',OPENAI_BASE_URL:'http://localhost:9010/v1'};
    const original=loadModelCatalog(legacy);
    const saved=admitModel(original,undefined);
    const invalid=loadModelCatalog({...legacy,ATOMS_MODEL_PROFILES_FILE:file});
    assert.throws(()=>admitModel(invalid,undefined),error=>error.reason==='MODEL_PROFILES_INVALID');
    assert.equal(configuredModel(invalid,saved).model,'old');
  }finally{await rm(temp,{recursive:true,force:true});}
});

test('changing the token limit protocol invalidates pinned requests, and default configurations retain the same revision',async()=>{
  const env={OPENAI_MODEL:'fixture',OPENAI_BASE_URL:'http://127.0.0.1:9010/v1'};
  const defaultModel=loadModelCatalog(env);
  const explicit=loadModelCatalog({...env,ATOMS_MODEL_TOKEN_LIMIT_FIELD:'max_tokens'});
  const modern=loadModelCatalog({...env,ATOMS_MODEL_TOKEN_LIMIT_FIELD:'max_completion_tokens'});
  const invalid=loadModelCatalog({...env,ATOMS_MODEL_TOKEN_LIMIT_FIELD:'max_length'});
  const pinned=admitModel(defaultModel);
  assert.equal(admitModel(explicit).revision,pinned.revision);
  assert.equal(configuredModel(modern,null).tokenLimitField,'max_completion_tokens');
  assert.throws(()=>configuredModel(modern,pinned),error=>error.reason==='MODEL_PROFILE_CHANGED');
  assert.throws(()=>admitModel(invalid),error=>error.reason==='MODEL_PROFILES_INVALID');
});

test('DeepSeek uses non-thinking completions for tool round trips without changing other providers',async()=>{
  const received=[];
  const request=async (url,options)=>received.push(JSON.parse(options.body));
  const messages=[{role:'user',content:'Check the schedule.'}];
  const tools=[{type:'function',function:{name:'check_schedule'}}];
  for(const base of ['https://api.deepseek.com','https://api.example.com']){
    const catalog=loadModelCatalog({OPENAI_BASE_URL:base,OPENAI_MODEL:'sample',OPENAI_API_KEY:'test-only'});
    await postModelRequest(configuredModel(catalog,null),{messages,tools,maxTokens:200,stream:true},request);
  }
  assert.deepEqual(received[0].thinking,{type:'disabled'});
  assert.equal(received[1].thinking,undefined);
  assert.deepEqual(received[0].tools,tools);
  assert.equal(received[0].stream,true);
});
