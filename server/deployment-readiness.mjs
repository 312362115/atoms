import {readFile,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {digest} from './db.mjs';

export async function readSchema(){
  const sql=await readFile(new URL('./schema.sql',import.meta.url),'utf8');
  return {sql,revision:digest(sql)};
}

export async function databaseReady(db,revision){
  const {rows:[state]}=await db.query({text:`SELECT EXISTS(SELECT 1 FROM accounts WHERE id=1) AS account,
    EXISTS(SELECT 1 FROM atoms_schema_revisions WHERE revision=$1) AS migrated`,values:[revision],query_timeout:1000});
  return state.account&&state.migrated;
}

export async function webBuildReady(directory){
  try{
    const html=await readFile(join(directory,'index.html'),'utf8');
    const assets=[...new Set(Array.from(html.matchAll(/(?:src|href)="\/assets\/([A-Za-z0-9_.-]+)"/g),match=>match[1]))];
    if(!assets.some(asset=>asset.endsWith('.js')))return false;
    const entries=await Promise.all(assets.map(asset=>stat(join(directory,'assets',asset))));
    return entries.every(entry=>entry.isFile()&&entry.size>0);
  }catch{return false;}
}
