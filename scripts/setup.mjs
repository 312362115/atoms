import { mkdir, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import argon2 from 'argon2';
import { database, transaction } from '../server/db.mjs';
import { initializeAcceptanceAccount } from './acceptance-account.mjs';
import {readSchema} from '../server/deployment-readiness.mjs';

const pool = database();
const mode = process.argv[2];
try {
  if (mode === 'migrate') {
    const {sql,revision}=await readSchema();
    await transaction(pool, async (db) => {
      await db.query('SELECT pg_advisory_xact_lock(821072)');
      await db.query(sql);
      await db.query('INSERT INTO atoms_schema_revisions(revision) VALUES($1) ON CONFLICT DO NOTHING',[revision]);
    });
    console.log('PostgreSQL 结构已初始化。');
  } else if (mode === 'account') {
    const username = process.env.ATOMS_ACCEPTANCE_USERNAME || 'acceptance';
    const directory = process.env.ATOMS_DATA_DIR || '.data';
    const created=await initializeAcceptanceAccount(pool,{directory,username});
    console.log(created?'验收账号已初始化，凭据保存在本机受限文件。':'验收账号已存在。');
  } else if (mode==='rotate-account') {
    const password=randomBytes(24).toString('base64url');
    const directory=process.env.ATOMS_DATA_DIR||'.data';
    await mkdir(directory,{recursive:true,mode:0o700});
    const file=directory+'/acceptance-rotated-'+randomBytes(6).toString('hex')+'.json';
    await transaction(pool,async db=>{
      const {rows:[account]}=await db.query('SELECT username FROM accounts WHERE id=1 FOR UPDATE');
      if (!account) throw new Error('尚未初始化验收账号');
      const hash=await argon2.hash(password);
      await writeFile(file,JSON.stringify({username:account.username,password})+'\n',{mode:0o600,flag:'wx'});
      await db.query('UPDATE accounts SET password_hash=$1 WHERE id=1',[hash]);
      await db.query('DELETE FROM sessions WHERE account_id=1');
    });
    console.log('验收凭据已轮换，会话已撤销。新凭据文件：'+file);
  } else {
    throw new Error('请选择 migrate、account 或 rotate-account');
  }
} catch {
  console.error('初始化失败。请检查数据库、迁移和凭据文件状态。');
  process.exitCode = 1;
} finally {
  await pool.end();
}
