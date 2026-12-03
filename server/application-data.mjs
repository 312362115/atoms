import {Problem} from './problem.mjs';
import {createBudgetSdk} from './budget-sdk.mjs';
import {dataFieldMatches,isRecordValue} from './workspace-contract.mjs';

const budgetNumbers=createBudgetSdk();

export function budgetRows(rows) {
  if (!Array.isArray(rows) || rows.length > 250) throw new Problem(422,'预算行格式不正确');
  const seen = new Set();
  return rows.map((value) => {
    if (!value || typeof value !== 'object') throw new Problem(422,'预算行必须是对象');
    const { id, name, category, quantity, unitPrice } = value;
    if (typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id) || seen.has(id) ||
        ![name,category].every((v) => typeof v === 'string' && v.length <= 120) ||
        ![quantity,unitPrice].every(budgetNumbers.isDecimal)) {
      throw new Problem(422,'预算行字段不符合数据契约');
    }
    seen.add(id);
    return {id, name, category, quantity, unitPrice};
  });
}

export function records(rows){
  if(!Array.isArray(rows)||rows.length>250)throw new Problem(422,'业务记录格式不正确');
  const used=new Set();
  return rows.map(record=>{
    const {id,collection,data}=record??{};
    const key=collection+'/'+id;
    if(typeof id!=='string'||!/^[\w-]{1,64}$/.test(id)||typeof collection!=='string'||!/^[\w-]{1,48}$/.test(collection)||
      used.has(key)||!data||Array.isArray(data)||typeof data!=='object'||!isRecordValue(data)||Buffer.byteLength(JSON.stringify(data))>8192){
      throw new Problem(422,'业务记录字段不符合数据契约');
    }
    used.add(key);
    return {id,collection,data};
  });
}

export function applicationRows(kind,rows){
  if(kind==='budget')return budgetRows(rows);
  if(kind==='data'){
    const parsed=records(rows);
    if(Buffer.byteLength(JSON.stringify(parsed))>96_000)throw new Problem(422,'记录快照超过大小限制');
    return parsed;
  }
  if(Array.isArray(rows)&&rows.length===0)return rows;
  throw new Problem(422,'该应用没有业务数据');
}

function tableFields(tables,name){
  return tables&&Object.hasOwn(tables,name)?tables[name]:null;
}

function enforceFields(rows,tables,stored){
  const uniqueValues=new Map();
  return rows.map(row=>{
    const fields=tableFields(tables,row.collection);
    if(!fields)return row;
    if(!stored){
      const names=new Set(fields.map(field=>field.name));
      const unknown=Object.keys(row.data).find(key=>!names.has(key));
      if(unknown!==undefined)throw new Problem(422,'数据表 '+row.collection+' 包含未声明字段 '+unknown,'DATA_TABLE_FIELD_UNKNOWN');
    }
    const data={};
    for(const field of fields){
      const source=stored?field.key:field.name;
      const value=Object.hasOwn(row.data,source)?row.data[source]:field.default;
      if(value===undefined||value===null){
        if(field.required)throw new Problem(422,'数据表 '+row.collection+' 缺少必填字段 '+field.name,'DATA_TABLE_FIELD_REQUIRED');
        if(value===null)data[field.name]=null;
        continue;
      }
      if(!dataFieldMatches(field.type,value)){
        throw new Problem(422,'数据表 '+row.collection+' 的字段 '+field.name+' 类型不匹配','DATA_TABLE_FIELD_TYPE');
      }
      if(field.unique){
        const index=row.collection+'/'+field.key;
        if(!uniqueValues.has(index))uniqueValues.set(index,new Set());
        const values=uniqueValues.get(index);
        if(values.has(value))throw new Problem(422,'数据表 '+row.collection+' 的字段 '+field.name+' 必须唯一','DATA_TABLE_FIELD_UNIQUE');
        values.add(value);
      }
      data[field.name]=value;
    }
    return {...row,data};
  });
}

export function visibleApplicationRows(kind,raw,tables){
  const rows=applicationRows(kind,raw);
  return kind==='data'&&tables?applicationRows(kind,enforceFields(rows,tables,true)):rows;
}

export function checkedApplicationRows(kind,input,tables){
  const rows=applicationRows(kind,input);
  return kind==='data'&&tables?applicationRows(kind,enforceFields(rows,tables,false)):rows;
}

export function storedApplicationRows(kind,input,previous,tables){
  const rows=checkedApplicationRows(kind,input,tables);
  if(kind!=='data'||!tables)return rows;
  const known=new Map(previous.map(row=>[row.collection+'/'+row.id,row]));
  return applicationRows(kind,rows.map(row=>{
    const fields=tableFields(tables,row.collection);
    if(!fields)return row;
    const data={...known.get(row.collection+'/'+row.id)?.data};
    for(const field of fields){
      if(Object.hasOwn(row.data,field.name))data[field.key]=row.data[field.name];
      else delete data[field.key];
    }
    return {...row,data};
  }));
}
