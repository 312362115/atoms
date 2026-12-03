import {constants} from 'node:fs';
import {link,mkdir,open,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import argon2 from 'argon2';
import {transaction} from '../server/db.mjs';

async function readCredentials(file){
  let handle;
  try{
    handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  }catch(error){
    if(error?.code==='ENOENT')return null;
    throw error;
  }
  try{
    const stat=await handle.stat();
    const uid=process.getuid?.();
    if(!stat.isFile()||(stat.mode&0o077)||stat.size>4096||(uid!==undefined&&stat.uid!==uid)){
      throw new Error('验收凭据文件的权限或所有者无效');
    }
    const value=JSON.parse(await handle.readFile('utf8'));
    if(typeof value?.username!=='string'||typeof value.password!=='string'||!/^[A-Za-z0-9_-]{32}$/.test(value.password)){
      throw new Error('验收凭据文件格式无效');
    }
    return value;
  }finally{await handle.close();}
}

async function createCredentials(file,value){
  const temporary=file+'.'+randomBytes(12).toString('hex')+'.tmp';
  const handle=await open(temporary,'wx',0o600);
  try{
    try{
      await handle.writeFile(JSON.stringify(value)+'\n');
      await handle.sync();
    }finally{await handle.close();}
    await link(temporary,file);
  }finally{await unlink(temporary);}
}

export async function initializeAcceptanceAccount(pool,{directory,username}){
  return transaction(pool,async db=>{
    await db.query('SELECT pg_advisory_xact_lock(821074)');
    if((await db.query('SELECT id FROM accounts WHERE id=1')).rowCount)return false;
    if(!username.trim()||username.length>100)throw new Error('验收账号名称无效');
    await mkdir(directory,{recursive:true,mode:0o700});
    const file=join(directory,'acceptance.json');
    let credentials=await readCredentials(file);
    if(!credentials){
      credentials={username,password:randomBytes(24).toString('base64url')};
      try{await createCredentials(file,credentials);}
      catch(error){
        if(error?.code!=='EEXIST')throw error;
        credentials=await readCredentials(file);
      }
    }
    if(credentials?.username!==username)throw new Error('已有凭据文件的账号名称与配置不同');
    // Flush the directory entry before committing the database row. A later
    // attempt can reuse this file if the transaction is rolled back.
    const parent=await open(directory,'r');
    try{await parent.sync();}finally{await parent.close();}
    const hash=await argon2.hash(credentials.password);
    await db.query('INSERT INTO accounts VALUES(1,$1,$2)',[username,hash]);
    return true;
  });
}
