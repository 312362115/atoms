import {randomUUID} from 'node:crypto';
import {open} from 'node:fs/promises';
import {Problem,isId,transaction} from './db.mjs';
import {pausedApplication} from './problem.mjs';
import {dataEnvironment,dataVersion} from './project-data.mjs';
import {bucketName,checkEntryId,chunkSize,defaultBucket,directoryOf,entryFields,maxBuckets,maxEntries,maxEnvironmentBytes,
  maxFileBytes,objectKey,receiveUpload,streamObject,transfer} from './storage-io.mjs';

const scopeFilter='bucket_id=$1 AND environment=$2 AND preview_id IS NOT DISTINCT FROM $3::uuid';

async function readBucket(db,scope,name,createDefault=false){
  const {rows:[bucket]}=await db.query('SELECT id,name,created_at FROM app_file_buckets WHERE project_id=$1 AND name=$2',[scope.project,name]);
  if(bucket)return bucket;
  if(name!==defaultBucket)throw new Problem(404,'文件桶不存在');
  if(!createDefault)return {id:null,name,created_at:null};
  const id=randomUUID();
  const {rows:[created]}=await db.query(`INSERT INTO app_file_buckets(id,project_id,name) VALUES($1,$2,$3)
    ON CONFLICT(project_id,name) DO UPDATE SET name=excluded.name RETURNING id,name,created_at`,[id,scope.project,name]);
  return created;
}

const storageParams=(bucket,scope)=>[bucket.id,scope.environment,scope.preview];

async function readEntry(db,params,key,lock=false){
  const {rows:[entry]}=await db.query(`SELECT ${entryFields} FROM app_file_entries WHERE ${scopeFilter} AND path=$4${lock?' FOR SHARE':''}`,
    [...params,key]);
  return entry;
}

async function checkQuota(db,scope){
  const {rows:[usage]}=await db.query(`SELECT count(*)::integer AS entries,COALESCE(sum(e.size),0) AS bytes
    FROM app_file_entries e JOIN app_file_buckets b ON b.id=e.bucket_id
    WHERE b.project_id=$1 AND e.environment=$2 AND e.preview_id IS NOT DISTINCT FROM $3::uuid`,
    [scope.project,scope.environment,scope.preview]);
  if(usage.entries>maxEntries||Number(usage.bytes)>(scope.preview?maxFileBytes:maxEnvironmentBytes)){
    throw new Problem(413,'已达到该环境的存储容量或文件数量上限','STORAGE_QUOTA_REACHED');
  }
  return {entries:usage.entries,bytes:Number(usage.bytes)};
}

async function ensureFolder(db,params,key){
  const split=key.split('/');
  let parent='',entry;
  for(const piece of split){
    const path=parent?parent+'/'+piece:piece;
    entry=await readEntry(db,params,path);
    if(entry?.kind==='file')throw new Problem(409,'此路径已被文件占用');
    if(!entry){
      const result=await db.query(`INSERT INTO app_file_entries(id,bucket_id,environment,preview_id,path,parent_path,kind)
        VALUES($1,$2,$3,$4,$5,$6,'folder') RETURNING ${entryFields}`,[randomUUID(),...params,path,parent]);
      entry=result.rows[0];
    }
    parent=path;
  }
  return entry;
}

async function saveObject(db,scope,name,key,stage){
  const bucket=await readBucket(db,scope,name,true);
  const params=storageParams(bucket,scope);
  const existing=await readEntry(db,params,key);
  if(existing){
    if(existing.kind==='file'&&existing.sha256===stage.sha256&&existing.size===stage.size)return existing;
    throw new Problem(409,'该路径已存在，请使用其他文件名','STORAGE_FILE_EXISTS');
  }
  const folder=directoryOf(key);
  if(folder)await ensureFolder(db,params,folder);
  const id=randomUUID();
  const {rows:[entry]}=await db.query(`INSERT INTO app_file_entries(id,bucket_id,environment,preview_id,path,parent_path,kind,size,sha256,media_type)
    VALUES($1,$2,$3,$4,$5,$6,'file',$7,$8,$9) RETURNING ${entryFields}`,
    [id,...params,key,folder,stage.size,stage.sha256,stage.mediaType]);
  await checkQuota(db,scope);
  const file=await open(stage.file,'r');
  try{
    for(let offset=0;offset<stage.size;offset+=chunkSize){
      const bytes=Buffer.allocUnsafe(Math.min(chunkSize,stage.size-offset));
      const {bytesRead}=await file.read(bytes,0,bytes.length,offset);
      if(bytesRead!==bytes.length)throw new Problem(500,'暂存文件不完整');
      await db.query('INSERT INTO app_file_chunks(entry_id,part,bytes) VALUES($1,$2,$3)',[id,offset/chunkSize,bytes]);
    }
  }finally{await file.close();}
  return entry;
}

export function mountApplicationStorage(site,{pool,projectFor,requireStudio,throttle}){
  async function scopeFor(req,db,flavor,lock){
    if(flavor==='studio'){
      const project=await projectFor(req,req.params.id,db,lock);
      return {project:project.id,environment:dataEnvironment(req.query.environment),preview:null};
    }
    if(flavor==='live'){
      if(req.scope.key!==req.params.id)throw new Problem(404,'已发布应用不可访问');
      const project=await projectFor(req,req.params.id,db,lock);
      if(project.published_paused_at)throw pausedApplication();
      if(!project.published_version||dataVersion(project,'published')!==req.query.version||String(project.generation)!==req.query.generation){
        throw new Problem(409,'版本已变化，请刷新','RELEASE_CHANGED');
      }
      return {project:project.id,environment:'published',preview:null};
    }
    if(!isId(req.params.sessionId))throw new Problem(404,'预览不可访问');
    const bind=()=>db.query(`SELECT id,project_id,version_id,temporary FROM preview_sessions
      WHERE id=$1 AND session_digest=$2 AND expires_at>now()`,[req.params.sessionId,req.sessionDigest]);
    const {rows:[lease]}=await bind();
    if(!lease)throw new Problem(410,'预览已过期，请重载','PREVIEW_EXPIRED');
    const project=await projectFor(req,lease.project_id,db,lock);
    if(lock){
      const held=await db.query(`SELECT id FROM preview_sessions WHERE id=$1 AND session_digest=$2
        AND expires_at>now() FOR SHARE`,[lease.id,req.sessionDigest]);
      if(!held.rowCount)throw new Problem(410,'预览已过期，请重载','PREVIEW_EXPIRED');
    }
    if(!lease.temporary&&dataVersion(project,'preview')!==lease.version_id)throw new Problem(409,'版本已变化，请刷新','PREVIEW_CHANGED');
    return {project:project.id,environment:lease.temporary?'temporary':'preview',preview:lease.temporary?lease.id:null};
  }

  const admin='/api/projects/:id/storage';
  site.get(admin,requireStudio,async(req,res)=>{
    const scope=await scopeFor(req,pool,'studio',false);
    const {rows:buckets}=await pool.query(`SELECT name,created_at FROM app_file_buckets WHERE project_id=$1 ORDER BY name`,[scope.project]);
    if(!buckets.some(bucket=>bucket.name===defaultBucket))buckets.unshift({name:defaultBucket,created_at:null});
    res.json({buckets,usage:await checkQuota(pool,scope),limits:{maxBuckets,maxFileBytes,maxEnvironmentBytes,maxEntries}});
  });
  site.post(admin+'/buckets',requireStudio,async(req,res)=>{
    const name=bucketName(req.body?.name);
    const bucket=await transaction(pool,async db=>{
      const scope=await scopeFor(req,db,'studio',true);
      const {rows:[usage]}=await db.query('SELECT count(*)::integer AS count FROM app_file_buckets WHERE project_id=$1 AND name<>$2',[scope.project,defaultBucket]);
      if(name===defaultBucket||usage.count>=maxBuckets-1)throw new Problem(409,'默认文件桶已存在，或已达到文件桶数量上限');
      const {rows:[result]}=await db.query(`INSERT INTO app_file_buckets(id,project_id,name) VALUES($1,$2,$3)
        ON CONFLICT(project_id,name) DO NOTHING RETURNING name,created_at`,[randomUUID(),scope.project,name]);
      if(!result)throw new Problem(409,'文件桶已存在');
      return result;
    });
    res.status(201).json(bucket);
  });
  site.delete(admin+'/buckets/:bucket',requireStudio,async(req,res)=>{
    const name=bucketName(req.params.bucket);
    if(name===defaultBucket)throw new Problem(409,'默认文件桶必须保留');
    await transaction(pool,async db=>{
      const scope=await scopeFor(req,db,'studio',true);
      const bucket=await readBucket(db,scope,name);
      const {rowCount}=await db.query('DELETE FROM app_file_buckets b WHERE b.id=$1 AND NOT EXISTS (SELECT 1 FROM app_file_entries e WHERE e.bucket_id=b.id)',[bucket.id]);
      if(!rowCount)throw new Problem(409,'请先清空各环境的文件和文件夹');
    });
    res.status(204).end();
  });

  for(const [flavor,base] of [['studio',admin],['live','/api/runtime/:id/storage'],['preview','/api/previews/:sessionId/storage']]){
    const guard=flavor==='live'?[]:[requireStudio];
    const directory=base+'/buckets/:bucket';
    const object=directory+'/object';
    const scope=(req,db,lock=false)=>scopeFor(req,db,flavor,lock);
    const paramsFor=async(db,location,req)=>storageParams(await readBucket(db,location,bucketName(req.params.bucket)),location);
    site.get(directory,...guard,async(req,res)=>{
      const key=objectKey(req.query.folder,{root:true});
      const params=await paramsFor(pool,await scope(req,pool),req);
      if(key&&(await readEntry(pool,params,key))?.kind!=='folder')throw new Problem(404,'文件夹不存在');
      const {rows:entries}=await pool.query(`SELECT ${entryFields} FROM app_file_entries WHERE ${scopeFilter} AND parent_path=$4
        ORDER BY kind DESC,path LIMIT $5`,[...params,key,maxEntries]);
      res.json({entries});
    });
    site.post(directory+'/folders',...guard,async(req,res)=>{
      const key=objectKey(req.body?.key);
      const folder=await transaction(pool,async db=>{
        const location=await scope(req,db,true);
        const params=storageParams(await readBucket(db,location,bucketName(req.params.bucket),true),location);
        const entry=await ensureFolder(db,params,key);
        await checkQuota(db,location);
        return entry;
      });
      res.status(201).json(folder);
    });
    site.put(object,...guard,async(req,res)=>{
      throttle('object-upload:'+req.sessionDigest,32,60000);
      const name=bucketName(req.params.bucket);
      const key=objectKey(req.query.key);
      await readBucket(pool,await scope(req,pool),name);
      const stored=await receiveUpload(req,key,stage=>transaction(pool,async db=>saveObject(db,await scope(req,db,true),name,key,stage)));
      res.status(201).json(stored);
    });
    site.get(object,...guard,async(req,res)=>{
      throttle('object-download:'+req.sessionDigest,80,60000);
      const key=objectKey(req.query.key);
      await transfer(()=>transaction(pool,async db=>{
        const params=await paramsFor(db,await scope(req,db),req);
        const entry=await readEntry(db,params,key,true);
        if(entry?.kind!=='file')throw new Problem(404,'文件不存在');
        await streamObject(res,entry,async part=>{
          const {rows:[chunk]}=await db.query('SELECT bytes FROM app_file_chunks WHERE entry_id=$1 AND part=$2',[entry.id,part]);
          return chunk?.bytes;
        });
      }));
    });
    site.patch(object,...guard,async(req,res)=>{
      const key=objectKey(req.query.key);
      const target=objectKey(req.body?.key);
      const renamed=await transaction(pool,async db=>{
        const params=await paramsFor(db,await scope(req,db,true),req);
        const entry=await readEntry(db,params,key);
        if(entry?.kind!=='file')throw new Problem(404,'文件不存在');
        checkEntryId(entry,req.body?.entryId);
        if(target===key)return entry;
        const parent=directoryOf(target);
        if(parent&&(await readEntry(db,params,parent))?.kind!=='folder')throw new Problem(404,'目标文件夹不存在');
        if(await readEntry(db,params,target))throw new Problem(409,'目标文件名已存在');
        const {rows:[result]}=await db.query(`UPDATE app_file_entries SET path=$2,parent_path=$3,updated_at=now() WHERE id=$1
          RETURNING ${entryFields}`,[entry.id,target,parent]);
        return result;
      });
      res.json(renamed);
    });
    site.delete(object,...guard,async(req,res)=>{
      const key=objectKey(req.query.key);
      await transaction(pool,async db=>{
        const params=await paramsFor(db,await scope(req,db,true),req);
        const entry=await readEntry(db,params,key);
        if(!entry)throw new Problem(404,'文件或文件夹不存在');
        checkEntryId(entry,req.query.entryId);
        if(entry.kind==='folder'){
          const child=await db.query(`SELECT 1 FROM app_file_entries WHERE ${scopeFilter} AND parent_path=$4 LIMIT 1`,[...params,key]);
          if(child.rowCount)throw new Problem(409,'请先清空文件夹');
        }
        await db.query('DELETE FROM app_file_entries WHERE id=$1',[entry.id]);
      });
      res.status(204).end();
    });
  }
}
