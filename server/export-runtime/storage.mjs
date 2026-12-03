import {randomUUID} from 'node:crypto';
import {closeSync,constants,fsyncSync,lstatSync,mkdirSync,openSync,readdirSync,renameSync,rmSync,unlinkSync} from 'node:fs';
import {open} from 'node:fs/promises';
import {join} from 'node:path';
import {Problem} from './problem.mjs';
import {bucketName,checkEntryId,chunkSize,defaultBucket,directoryOf,entryFields,maxEntries,maxEnvironmentBytes,
  objectKey,receiveUpload,storageBucketNames,streamObject,transfer} from './storage-io.mjs';

function ensureDirectory(path){
  mkdirSync(path,{recursive:true,mode:0o700});
  if(!lstatSync(path).isDirectory())throw new Error('本机文件存储目录无效');
}

function syncDirectory(path){
  const fd=openSync(path,'r');
  try{fsyncSync(fd);} finally{closeSync(fd);}
}

export function localStorage(db,root,buckets=[]){
  const configured=new Set([defaultBucket,...storageBucketNames(buckets)]);
  const objects=join(root,'objects');
  const staging=join(root,'staging');
  ensureDirectory(objects);
  ensureDirectory(staging);
  db.exec(`CREATE TABLE IF NOT EXISTS storage_buckets(name TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS storage_entries(
      id TEXT PRIMARY KEY,bucket TEXT NOT NULL REFERENCES storage_buckets(name),
      path TEXT NOT NULL,parent_path TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('file','folder')),
      size INTEGER NOT NULL DEFAULT 0,sha256 TEXT,media_type TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
      UNIQUE(bucket,path)
    );
    CREATE INDEX IF NOT EXISTS storage_entries_directory ON storage_entries(bucket,parent_path,path);`);

  const addBucket=db.prepare('INSERT OR IGNORE INTO storage_buckets VALUES(?)');
  const knownBucket=db.prepare('SELECT 1 FROM storage_buckets WHERE name=?');
  const get=db.prepare(`SELECT ${entryFields} FROM storage_entries WHERE bucket=? AND path=?`);
  const children=db.prepare(`SELECT ${entryFields} FROM storage_entries WHERE bucket=? AND parent_path=? ORDER BY kind DESC,path`);
  const quota=db.prepare('SELECT COUNT(*) AS entries,COALESCE(SUM(size),0) AS bytes FROM storage_entries');
  const create=db.prepare(`INSERT INTO storage_entries(id,bucket,path,parent_path,kind,size,sha256,media_type,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?) RETURNING ${entryFields}`);
  const update=db.prepare(`UPDATE storage_entries SET path=?,parent_path=?,updated_at=? WHERE id=? RETURNING ${entryFields}`);
  const remove=db.prepare('DELETE FROM storage_entries WHERE id=?');
  const hasChild=db.prepare('SELECT 1 FROM storage_entries WHERE bucket=? AND parent_path=? LIMIT 1');

  function transaction(work){
    db.exec('BEGIN IMMEDIATE');
    try{
      const result=work();
      db.exec('COMMIT');
      return result;
    }catch(error){db.exec('ROLLBACK');throw error;}
  }

  function unlink(path){
    try{unlinkSync(path);}
    catch(error){if(error.code!=='ENOENT')console.warn('本机文件暂未释放，下次启动会清理');}
  }

  transaction(()=>{
    for(const bucket of configured)addBucket.run(bucket);
    // A process can stop after placing bytes and before committing the entry.
    // Serialize the sweep with writers using this same SQLite state directory.
    const linked=new Set(db.prepare("SELECT id FROM storage_entries WHERE kind='file'").all().map(entry=>entry.id));
    for(const entry of readdirSync(objects,{withFileTypes:true})){
      if(/^[0-9a-f-]{36}$/i.test(entry.name)&&!linked.has(entry.name)&&(entry.isFile()||entry.isSymbolicLink())){
        unlink(join(objects,entry.name));
      }
    }
  });
  for(const entry of readdirSync(staging,{withFileTypes:true})){
    if(entry.isDirectory()&&entry.name.startsWith('atoms-object-')){
      const path=join(staging,entry.name);
      try{if(Date.now()-lstatSync(path).mtimeMs>2*60*60*1000)rmSync(path,{recursive:true,force:true});}
      catch(error){if(error.code!=='ENOENT')console.warn('本机上传暂存目录尚未清理');}
    }
  }

  function checkQuota(additional=0){
    const usage=quota.get();
    if(usage.entries+1>maxEntries||usage.bytes+additional>maxEnvironmentBytes){
      throw new Problem(413,'已达到该环境的存储容量或文件数量上限','STORAGE_QUOTA_REACHED');
    }
  }

  function ensureFolder(bucket,key){
    const pieces=key.split('/');
    let parent='',entry;
    for(const piece of pieces){
      const path=parent?parent+'/'+piece:piece;
      entry=get.get(bucket,path);
      if(entry?.kind==='file')throw new Problem(409,'此路径已被文件占用');
      if(!entry){
        checkQuota();
        const now=new Date().toISOString();
        entry=create.get(randomUUID(),bucket,path,parent,'folder',0,null,null,now,now);
      }
      parent=path;
    }
    return entry;
  }

  async function saveUpload(req,bucket,key){
    return receiveUpload(req,key,async stage=>{
      const file=await open(stage.file,'r');
      try{await file.sync();}finally{await file.close();}
      return transaction(()=>{
        const existing=get.get(bucket,key);
        if(existing){
          if(existing.kind==='file'&&existing.sha256===stage.sha256&&existing.size===stage.size)return existing;
          throw new Problem(409,'该路径已存在，请使用其他文件名','STORAGE_FILE_EXISTS');
        }
        const parent=directoryOf(key);
        if(parent)ensureFolder(bucket,parent);
        checkQuota(stage.size);
        const id=randomUUID();
        const now=new Date().toISOString();
        renameSync(stage.file,join(objects,id));
        syncDirectory(objects);
        return create.get(id,bucket,key,parent,'file',stage.size,stage.sha256,stage.mediaType,now,now);
      });
    },staging);
  }

  function renameFile(bucket,key,target,entryId){
    return transaction(()=>{
      const entry=get.get(bucket,key);
      if(entry?.kind!=='file')throw new Problem(404,'文件不存在');
      checkEntryId(entry,entryId);
      if(target===key)return entry;
      const parent=directoryOf(target);
      if(parent&&get.get(bucket,parent)?.kind!=='folder')throw new Problem(404,'目标文件夹不存在');
      if(get.get(bucket,target))throw new Problem(409,'目标文件名已存在');
      return update.get(target,parent,new Date().toISOString(),entry.id);
    });
  }

  function deleteEntry(bucket,key,entryId){
    const entry=transaction(()=>{
      const existing=get.get(bucket,key);
      if(!existing)throw new Problem(404,'文件或文件夹不存在');
      checkEntryId(existing,entryId);
      if(existing.kind==='folder'&&hasChild.get(bucket,key))throw new Problem(409,'请先清空文件夹');
      remove.run(existing.id);
      return existing;
    });
    if(entry.kind==='file')unlink(join(objects,entry.id));
  }

  async function sendFile(res,bucket,key){
    await transfer(async()=>{
      const entry=get.get(bucket,key);
      if(entry?.kind!=='file')throw new Problem(404,'文件不存在');
      const payload=await open(join(objects,entry.id),constants.O_RDONLY|constants.O_NOFOLLOW).catch(error=>{
        if(error.code==='ENOENT')throw new Problem(404,'文件不存在');
        throw error;
      });
      try{
        const stat=await payload.stat();
        if(!stat.isFile()||stat.size!==entry.size)throw new Problem(500,'已保存文件不完整');
        await streamObject(res,entry,async(part,length)=>{
          const buffer=Buffer.allocUnsafe(length);
          const {bytesRead}=await payload.read(buffer,0,length,part*chunkSize);
          return buffer.subarray(0,bytesRead);
        });
      }finally{await payload.close();}
    });
  }

  return async function handleStorage(req,res,url,reply,jsonBody){
    const match=/^\/storage\/buckets\/([a-z0-9-]+)(?:\/(object|folders))?$/.exec(url.pathname);
    if(!match)throw new Problem(404,'本机文件存储路由不可用');
    const bucket=bucketName(match[1]);
    if(!knownBucket.get(bucket))throw new Problem(404,'文件桶不存在');
    const resource=match[2];
    if(req.method==='GET'&&!resource){
      const folder=objectKey(url.searchParams.get('folder')??undefined,{root:true});
      if(folder&&get.get(bucket,folder)?.kind!=='folder')throw new Problem(404,'文件夹不存在');
      reply(200,{entries:children.all(bucket,folder)});
      return;
    }
    if(req.method==='POST'&&resource==='folders'){
      const key=objectKey((await jsonBody(req))?.key);
      reply(201,transaction(()=>ensureFolder(bucket,key)));
      return;
    }
    if(resource==='object'){
      const key=objectKey(url.searchParams.get('key'));
      if(req.method==='PUT'){reply(201,await saveUpload(req,bucket,key));return;}
      if(req.method==='GET'){await sendFile(res,bucket,key);return;}
      if(req.method==='PATCH'){
        const change=await jsonBody(req);
        reply(200,renameFile(bucket,key,objectKey(change?.key),change?.entryId));
        return;
      }
      if(req.method==='DELETE'){
        deleteEntry(bucket,key,url.searchParams.get('entryId')??undefined);
        res.writeHead(204).end();
        return;
      }
    }
    throw new Problem(404,'本机文件存储路由不可用');
  };
}
