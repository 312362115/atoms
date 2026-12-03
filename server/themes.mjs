import {randomUUID} from 'node:crypto';
import {isId,Problem,transaction} from './db.mjs';
import {featuredThemes,themeName,themeReference,themeSnapshot,themeSpec} from './theme-contract.mjs';

const limit=50;
const fields='id,name,revision,spec';
const changed=()=>new Problem(409,'主题已有更改，请刷新主题库','THEME_CHANGED');
const missing=()=>new Problem(404,'找不到该主题','THEME_UNAVAILABLE');

function validated(input){
  try{return {name:themeName(input?.name),spec:themeSpec(input?.spec)};}
  catch(error){throw new Problem(422,error.message,'THEME_INVALID');}
}

export function requestedTheme(input){
  try{return input===null?null:themeReference(input);}
  catch(error){throw new Problem(422,error.message,'THEME_INVALID');}
}

export async function resolveTheme(db,account,reference){
  if(reference===null)return null;
  const preset=featuredThemes.find(theme=>theme.id===reference.id);
  if(preset){
    if(preset.revision!==reference.revision)throw changed();
    return themeSnapshot(preset);
  }
  if(!isId(reference.id))throw missing();
  const {rows:[row]}=await db.query(`SELECT ${fields} FROM design_themes WHERE account_id=$1 AND id=$2 FOR SHARE`,[account,reference.id]);
  if(!row)throw missing();
  if(row.revision!==reference.revision)throw changed();
  return themeSnapshot(row);
}

export async function listThemes(db,account){
  const {rows}=await db.query(`SELECT ${fields} FROM design_themes WHERE account_id=$1 ORDER BY updated_at DESC,id LIMIT $2`,[account,limit]);
  return {featured:featuredThemes,custom:rows};
}

export async function createTheme(pool,account,input){
  const {name,spec}=validated(input);
  return transaction(pool,async db=>{
    await db.query('SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE',[account]);
    const {rows:[row]}=await db.query(`INSERT INTO design_themes(id,account_id,name,spec)
      SELECT $1::uuid,$2::integer,$3::text,$4::jsonb WHERE (SELECT count(*) FROM design_themes WHERE account_id=$2)<$5 RETURNING ${fields}`,
    [randomUUID(),account,name,spec,limit]);
    if(!row)throw new Problem(409,'主题库已满，请先移除一个自定义主题','THEME_LIMIT');
    return row;
  });
}

export async function updateTheme(db,account,id,input){
  if(!isId(id))throw missing();
  const {revision}=requestedTheme({id,revision:input?.revision});
  const {name,spec}=validated(input);
  const {rows:[row]}=await db.query(`UPDATE design_themes SET name=$4,spec=$5,revision=revision+1,updated_at=now()
    WHERE account_id=$1 AND id=$2 AND revision=$3 RETURNING ${fields}`,[account,id,revision,name,spec]);
  if(!row)throw changed();
  return row;
}

export async function deleteTheme(db,account,id,input){
  if(!isId(id))throw missing();
  const {revision}=requestedTheme({id,revision:input?.revision});
  const {rowCount}=await db.query('DELETE FROM design_themes WHERE account_id=$1 AND id=$2 AND revision=$3',[account,id,revision]);
  if(!rowCount)throw changed();
}
