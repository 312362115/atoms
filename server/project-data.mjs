import {randomUUID} from 'node:crypto';
import {parse} from 'csv-parse/sync';
import {stringify} from 'csv-stringify/sync';
import {applicationRows} from './application-data.mjs';
import {Problem} from './problem.mjs';
import {canonicalJson} from './workspace-contract.mjs';

const maxCsvBytes=210_000;
const budgetColumns=['id','name','category','quantity','unitPrice'];
const recordColumns=['id','data'];
const safeRecordId=/^[\w-]{1,64}$/;
const safeCollection=/^[\w-]{1,48}$/;

export function dataEnvironment(value){
  if(value!=='preview'&&value!=='published')throw new Problem(422,'请选择开发或线上数据环境');
  return value;
}

export function dataVersion(project,environment){
  return environment==='preview'?project.current_version:project.published_version;
}

export async function readProjectData(db,project,environment){
  const {rows:[record]}=await db.query('SELECT revision,rows FROM app_data WHERE project_id=$1 AND environment=$2',[project,environment]);
  return record??{revision:0,rows:[]};
}

export async function saveProjectData(db,project,environment,revision,rows){
  const {rows:[updated]}=await db.query(`WITH updated AS (
    UPDATE app_data SET revision=revision+1,rows=$3 WHERE project_id=$1 AND environment=$2 AND revision=$4
    RETURNING revision,rows
  ), inserted AS (
    INSERT INTO app_data(project_id,environment,revision,rows)
    SELECT $1,$2,1,$3 WHERE $4=0 AND NOT EXISTS (SELECT 1 FROM updated)
    ON CONFLICT(project_id,environment) DO NOTHING RETURNING revision,rows
  )
  SELECT * FROM updated UNION ALL SELECT * FROM inserted`,[project,environment,JSON.stringify(rows),revision]);
  if(!updated)throw new Problem(409,'已有新数据，请刷新后再保存','DATA_REVISION_CHANGED');
  return updated;
}

export function dataCollection(kind,collection){
  if(typeof collection!=='string'||(kind==='budget'?collection!=='budget':!safeCollection.test(collection))){
    throw new Problem(422,'请输入有效的数据表名称');
  }
  return collection;
}

const collectionOf=(kind,row)=>kind==='budget'?'budget':row.collection;
const identity=(kind,row)=>collectionOf(kind,row)+'/'+row.id;
const jsonRecord=(text)=>{
  try{return JSON.parse(text);}
  catch{throw new Problem(422,'CSV 的 data 列必须包含 JSON 对象','DATA_CSV_RECORD_INVALID');}
};

function csvRows(kind,collection,source){
  if(typeof source!=='string'||Buffer.byteLength(source)>maxCsvBytes)throw new Problem(422,'CSV 文件超过大小限制');
  let entries;
  try{entries=parse(source,{bom:true,skip_empty_lines:true,max_record_size:18_000,to:252});}
  catch{throw new Problem(422,'CSV 格式无效，请检查逗号、列标题和引号','DATA_CSV_INVALID');}
  const columns=kind==='budget'?budgetColumns:recordColumns;
  const [header,...data]=entries;
  if(!header||header.length!==columns.length||!columns.every(column=>header.includes(column))){
    throw new Problem(422,'CSV 列标题应为 '+columns.join('、'),'DATA_CSV_HEADERS');
  }
  if(!data.length||data.length>250)throw new Problem(422,'CSV 应包含 1 到 250 条记录');
  return data.map(values=>{
    const fields=Object.fromEntries(header.map((column,index)=>[column,values[index]]));
    const id=fields.id?.replace(/^'(?=-)/,'')||randomUUID();
    return kind==='budget'?{...fields,id}:{id,collection,data:jsonRecord(fields.data)};
  });
}

function safeCsvCell(value){
  const text=String(value);
  return /^[\s\u200b\ufeff]*[=+\-@\uff1d\uff0b\uff0d\uff20]/u.test(text)?"'"+text:text;
}

export function projectDataCsv(kind,collection,rows){
  dataCollection(kind,collection);
  const columns=kind==='budget'?budgetColumns:recordColumns;
  const entries=rows.filter(row=>collectionOf(kind,row)===collection).map(row=>kind==='budget'
    ?columns.map(key=>safeCsvCell(row[key]))
    :[safeCsvCell(row.id),JSON.stringify(row.data)]);
  return stringify([columns,...entries],{bom:true,record_delimiter:'windows',escape_formulas:true});
}

export function planDataChange(kind,current,{action,collection,record,id,csv}){
  dataCollection(kind,collection);
  let rows;
  let changed=[];
  if(action==='import'){
    const imported=csvRows(kind,collection,csv);
    rows=[...current,...imported];
    changed=imported;
  }else if(action==='create'||action==='edit'){
    if(!record||typeof record!=='object'||Array.isArray(record))throw new Problem(422,'请输入记录字段');
    const rowId=action==='edit'?id:randomUUID();
    const row=kind==='budget'?{...record,id:rowId}:{id:rowId,collection,data:record};
    if(action==='edit'){
      const index=current.findIndex(item=>collectionOf(kind,item)===collection&&item.id===id);
      if(index<0)throw new Problem(404,'记录已不存在');
      rows=current.with(index,row);
    }else rows=[...current,row];
    changed=[row];
  }else if(action==='delete'){
    if(typeof id!=='string'||!safeRecordId.test(id))throw new Problem(422,'请选择有效的记录');
    rows=current.filter(item=>collectionOf(kind,item)!==collection||item.id!==id);
    if(rows.length===current.length)throw new Problem(404,'记录已不存在');
  }else throw new Problem(422,'请选择有效的数据操作');
  return {rows:applicationRows(kind,rows),changed:new Set(changed.map(row=>identity(kind,row)))};
}

export function validateDataChange(kind,plan,reply){
  const rows=applicationRows(kind,reply?.rows);
  const expected=new Map(plan.rows.map(row=>[identity(kind,row),row]));
  if(rows.length!==expected.size||rows.some(row=>{
    const key=identity(kind,row);
    return !expected.has(key)||!plan.changed.has(key)&&
      JSON.stringify(canonicalJson(expected.get(key)))!==JSON.stringify(canonicalJson(row));
  }))throw new Problem(422,'应用后端尝试更改本次操作之外的记录','DATA_UNEXPECTED_CHANGES');
  return rows;
}
