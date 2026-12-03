import {digest,Problem} from './db.mjs';
import {storedApplicationRows,visibleApplicationRows} from './application-data.mjs';
import {readProjectData,saveProjectData} from './project-data.mjs';
import {canonicalJson} from './workspace-contract.mjs';

const selectionKeys=['rows','files'];
const sourceChanged=()=>new Problem(409,'选中的开发数据已变化，请重新核对迁移内容','INITIAL_DATA_CHANGED');
const notAvailable=()=>new Problem(409,'当前发布无法迁移开发数据','INITIAL_DATA_UNAVAILABLE');
const has=(value,field)=>Object.hasOwn(value??{},field);

export function initialDataSelection(value){
  if(value===undefined||value===null)return null;
  if(typeof value!=='object'||Array.isArray(value)||!Object.keys(value).length||
    Object.entries(value).some(([key,token])=>!selectionKeys.includes(key)||typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token))){
    throw new Problem(422,'请选择已经核对的开发数据快照','INITIAL_DATA_SELECTION_INVALID');
  }
  return canonicalJson(value);
}

async function firstRelease(db,project,version){
  if(project.published_version||!version||version!==project.current_version)return false;
  const {rowCount}=await db.query('SELECT 1 FROM releases WHERE project_id=$1 AND version_id IS NOT NULL LIMIT 1',[project.id]);
  return !rowCount;
}

function token(project,version,type,value){
  return digest(JSON.stringify(canonicalJson([project.id,version,project.generation,type,value])));
}

async function rowSnapshot(db,project,version){
  const {rows:[target]}=await db.query(`SELECT artifact->>'kind' AS kind,artifact->'workspace'->'tables' AS tables
    FROM versions WHERE project_id=$1 AND id=$2`,[project.id,version]);
  if(!target)throw notAvailable();
  const preview=await readProjectData(db,project.id,'preview');
  const visible=target.kind==='static'?[]:visibleApplicationRows(target.kind,preview.rows,target.tables);
  const rows=storedApplicationRows(target.kind,visible,[],target.tables);
  const {rowCount}=await db.query("SELECT 1 FROM app_data WHERE project_id=$1 AND environment='published' AND (revision>0 OR rows<>'[]'::jsonb)",[project.id]);
  const blocked=Boolean(rowCount);
  return {rows,count:rows.length,blocked,revision:preview.revision,
    token:rows.length&&!blocked?token(project,version,'rows',[preview.revision,rows]):null};
}

async function fileSnapshot(db,project,version){
  const {rows}=await db.query(`SELECT e.id,e.bucket_id,e.kind,e.path,e.parent_path,e.size,e.sha256,e.media_type,
    extract(epoch FROM e.updated_at)::text AS updated_at
    FROM app_file_entries e JOIN app_file_buckets b ON b.id=e.bucket_id
    WHERE b.project_id=$1 AND e.environment='preview' AND e.preview_id IS NULL ORDER BY e.bucket_id,e.path,e.id`,[project.id]);
  const {rowCount}=await db.query(`SELECT 1 FROM app_file_entries e JOIN app_file_buckets b ON b.id=e.bucket_id
    WHERE b.project_id=$1 AND e.environment='published' LIMIT 1`,[project.id]);
  const blocked=Boolean(rowCount);
  const files=rows.reduce((count,entry)=>count+Number(entry.kind==='file'),0);
  return {entries:rows.length,folders:rows.length-files,files,bytes:rows.reduce((size,entry)=>size+entry.size,0),blocked,
    token:rows.length&&!blocked?token(project,version,'files',rows):null};
}

export async function releaseDataOptions(db,project,version){
  if(!await firstRelease(db,project,version))return {available:false};
  const [{rows:_rows,...data},files]=await Promise.all([rowSnapshot(db,project,version),fileSnapshot(db,project,version)]);
  return {available:true,data,files};
}

export async function verifyInitialData(db,project,version,selection){
  if(!await firstRelease(db,project,version))throw notAvailable();
  const [data,files]=await Promise.all([has(selection,'rows')?rowSnapshot(db,project,version):null,
    has(selection,'files')?fileSnapshot(db,project,version):null]);
  if(data&&data.token!==selection.rows||files&&files.token!==selection.files)throw sourceChanged();
  return {data,files};
}

async function copyFiles(db,project){
  await db.query(`WITH source AS MATERIALIZED (
      SELECT e.*,gen_random_uuid() AS new_id FROM app_file_entries e JOIN app_file_buckets b ON b.id=e.bucket_id
      WHERE b.project_id=$1 AND e.environment='preview' AND e.preview_id IS NULL
    ), created AS (
      INSERT INTO app_file_entries(id,bucket_id,environment,preview_id,path,parent_path,kind,size,sha256,media_type)
      SELECT new_id,bucket_id,'published',NULL,path,parent_path,kind,size,sha256,media_type FROM source RETURNING id
    ) INSERT INTO app_file_chunks(entry_id,part,bytes)
    SELECT created.id,c.part,c.bytes FROM created JOIN source ON source.new_id=created.id
    JOIN app_file_chunks c ON c.entry_id=source.id`,[project]);
}

export async function copyInitialReleaseData(db,project,version,selection){
  const {data,files}=await verifyInitialData(db,project,version,selection);
  if(data)await saveProjectData(db,project.id,'published',0,data.rows);
  if(files)await copyFiles(db,project.id);
  return {records:data?.count??0,files:files?.files??0,folders:files?.folders??0,bytes:files?.bytes??0};
}
