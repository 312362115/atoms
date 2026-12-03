import {Problem} from './problem.mjs';

export const modelQuotaLock=821073;
const maximumRate=1_000_000_000_000;
const maximumTokens=2_147_483_647;

export function modelBilling(value){
  if(value===undefined)return null;
  const input=value?.maxInputTokens;
  const inputPrice=value?.inputPriceMicrosPerMillion;
  const outputPrice=value?.outputPriceMicrosPerMillion;
  const priced=inputPrice!==undefined||outputPrice!==undefined;
  const validPrice=price=>Number.isSafeInteger(price)&&price>=0&&price<=maximumRate;
  if(!Number.isInteger(input)||input<1||input>maximumTokens||(priced&&(!validPrice(inputPrice)||!validPrice(outputPrice)))){
    throw new Problem(503,'模型预留上限或单价配置无效','MODEL_BUDGET_CONFIG_INVALID');
  }
  return {maxInputTokens:input,inputPriceMicrosPerMillion:inputPrice??null,outputPriceMicrosPerMillion:outputPrice??null};
}

export function modelBudgetLimits(env=process.env){
  function limit(name){
    const value=env[name]?.trim();
    if(!value)return null;
    if(!/^\d{1,16}$/.test(value)||!Number.isSafeInteger(Number(value)))throw new Error('模型额度配置无效 '+name);
    return BigInt(value);
  }
  const tokens=limit('ATOMS_MODEL_TOKENS_PER_HOUR');
  const cost=limit('ATOMS_MODEL_COST_MICROS_PER_HOUR');
  return {enabled:tokens!==null||cost!==null,tokens,cost};
}

export const modelTokenCount=value=>Number.isInteger(value)&&value>=0&&value<=maximumTokens?value:null;

function costMicros(input,output,inputPrice,outputPrice){
  if(inputPrice===null||outputPrice===null)return null;
  return (BigInt(input)*BigInt(inputPrice)+BigInt(output)*BigInt(outputPrice)+999_999n)/1_000_000n;
}

export async function reserveModelBudget(db,limits,id,config,{maxTokens,kind}){
  if(!limits.enabled)return;
  const billing=config.billing;
  if(!billing)throw new Problem(503,'该模型缺少请求的输入 token 预留上限','MODEL_BUDGET_CONFIG_REQUIRED');
  const {maxInputTokens,inputPriceMicrosPerMillion,outputPriceMicrosPerMillion}=billing;
  const tokens=BigInt(maxInputTokens)+BigInt(maxTokens);
  const cost=costMicros(maxInputTokens,maxTokens,inputPriceMicrosPerMillion,outputPriceMicrosPerMillion);
  if(limits.cost!==null&&cost===null)throw new Problem(503,'该模型缺少核算费用所需的单价','MODEL_BUDGET_CONFIG_REQUIRED');
  await db.query('SELECT pg_advisory_xact_lock($1::bigint)',[modelQuotaLock]);
  const {rows:[spent]}=await db.query("SELECT COALESCE(sum(COALESCE(settled_tokens,reserved_tokens)),0) AS tokens, "+
    "COALESCE(sum(COALESCE(settled_cost_micros,reserved_cost_micros)),0) AS cost, "+
    "COALESCE(bool_or(reserved_cost_micros IS NULL),false) AS unpriced "+
    "FROM model_reservations WHERE reserved_at>=statement_timestamp()-interval '1 hour'");
  if(limits.tokens!==null&&BigInt(spent.tokens)+tokens>limits.tokens){
    throw new Problem(429,'模型 token 已达到小时额度，请稍后重试','MODEL_TOKEN_BUDGET');
  }
  if(limits.cost!==null&&(spent.unpriced||BigInt(spent.cost)+cost>limits.cost)){
    throw new Problem(429,'模型请求已达到小时费用额度，请稍后重试','MODEL_COST_BUDGET');
  }
  await db.query('INSERT INTO model_reservations(id,kind,reserved_tokens,reserved_cost_micros,input_rate,output_rate) VALUES($1,$2,$3,$4,$5,$6)',
    [id,kind,tokens,cost,inputPriceMicrosPerMillion,outputPriceMicrosPerMillion]);
}

export async function settleModelBudget(db,limits,id,usage){
  if(!limits.enabled)return;
  const input=modelTokenCount(usage?.prompt_tokens);
  const output=modelTokenCount(usage?.completion_tokens);
  if(input===null||output===null)return;
  await db.query('SELECT pg_advisory_xact_lock($1::bigint)',[modelQuotaLock]);
  const {rows:[reserved]}=await db.query('SELECT input_rate,output_rate FROM model_reservations WHERE id=$1 AND settled_tokens IS NULL',[id]);
  if(!reserved)return;
  const cost=costMicros(input,output,reserved.input_rate,reserved.output_rate);
  await db.query('UPDATE model_reservations SET settled_tokens=$2,settled_cost_micros=$3,settled_at=clock_timestamp() WHERE id=$1',
    [id,BigInt(input)+BigInt(output),cost]);
}
