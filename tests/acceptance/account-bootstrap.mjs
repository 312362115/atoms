import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {chmod,mkdtemp,readFile,readdir,rm,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {promisify} from 'node:util';
import argon2 from 'argon2';
import pg from 'pg';
import {startDedicatedPostgres} from './isolated-postgres.mjs';

const run=promisify(execFile);
const username='bootstrap-fixture';
let database,directory,pool,step='准备专用 PostgreSQL';

try{
  database=await startDedicatedPostgres();
  directory=await mkdtemp('/tmp/atoms-account-bootstrap-');
  const file=join(directory,'acceptance.json');
  pool=new pg.Pool({connectionString:database.databaseUrl});
  const execute=(command,account=username)=>run(process.execPath,['scripts/setup.mjs',command],{timeout:15000,
    env:{...process.env,DATABASE_URL:database.databaseUrl,ATOMS_DATA_DIR:directory,ATOMS_ACCEPTANCE_USERNAME:account}});
  const accountRow=async()=>(await pool.query('SELECT username,password_hash FROM accounts WHERE id=1')).rows[0];
  await execute('migrate');

  step='凭据写入后在数据库提交时注入失败';
  await pool.query("CREATE FUNCTION fixture_fail_bootstrap_commit() RETURNS trigger LANGUAGE plpgsql AS $$ "+
    "BEGIN RAISE EXCEPTION 'fixture rejects commit'; END $$; "+
    "CREATE CONSTRAINT TRIGGER fixture_drop_bootstrap_insert AFTER INSERT ON accounts "+
    "DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fixture_fail_bootstrap_commit()");
  await assert.rejects(execute('account'),error=>error.code===1&&!error.stdout.includes('已初始化'));
  const original=await readFile(file,'utf8');
  const {password,username:stored}=JSON.parse(original);
  assert.equal(stored,username);
  assert.ok(/^[A-Za-z0-9_-]{32}$/.test(password));
  assert.equal((await stat(file)).mode&0o777,0o600);
  assert.equal(await accountRow(),undefined);
  await pool.query('DROP TRIGGER fixture_drop_bootstrap_insert ON accounts');

  step='拒绝读取权限过宽或指向不同账号的凭据';
  await chmod(file,0o644);
  await assert.rejects(execute('account'),{code:1});
  await chmod(file,0o600);
  await assert.rejects(execute('account','another-fixture-user'),{code:1});
  assert.equal(await accountRow(),undefined);
  assert.ok(await readFile(file,'utf8')===original);

  step='两个启动器并发重试并确认原密码有效';
  const attempts=await Promise.all([execute('account'),execute('account')]);
  assert.equal(attempts.filter(attempt=>attempt.stdout.includes('已初始化')).length,1);
  assert.equal(attempts.filter(attempt=>attempt.stdout.includes('已存在')).length,1);
  const account=await accountRow();
  assert.equal(account.username,username);
  assert.ok(await argon2.verify(account.password_hash,password),'应保留首次写入的凭据');
  assert.ok(await readFile(file,'utf8')===original);
  assert.deepEqual(await readdir(directory),['acceptance.json']);

  step='重复初始化保持原账号';
  const initialized=await execute('account');
  assert.match(initialized.stdout,/已存在/);
  assert.ok((await accountRow()).password_hash===account.password_hash);
  assert.ok(await readFile(file,'utf8')===original);
  console.log('验收账号初始化通过，覆盖提交失败、并发重试、文件权限和账号稳定性。');
}catch(error){
  console.error(step+' 未通过 '+error.name+' '+(error.stack?.match(/account-bootstrap\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  await pool?.end();
  await database?.cleanup();
  if(directory)await rm(directory,{recursive:true,force:true});
}
