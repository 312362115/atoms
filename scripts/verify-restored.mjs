import {readFile,writeFile} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';
import {artifactDigest,restoreArtifact} from '../server/artifact.mjs';
import {database,digest,isId} from '../server/db.mjs';
import {canonicalJson} from '../server/workspace-contract.mjs';

const [mode='verify',path]=process.argv.slice(2);
const {ATOMS_RESTORE_PROJECT:projectId,ATOMS_RESTORE_VERSION:version,
  ATOMS_RESTORE_GENERATION:generation,ATOMS_RESTORE_REVISION:revision}=process.env;
let pool;
let stage='核对恢复参数';

try {
  if (!['capture','verify'].includes(mode) || (mode==='capture'&&!path)) throw new Error('恢复命令参数无效');
  const expected=mode==='verify'&&path?JSON.parse(await readFile(path,'utf8')):null;
  const project=expected?.project??projectId;
  if(!isId(project)||(path&&mode==='verify'&&expected?.format!=='atoms-restore-snapshot-v1'))throw new Error('恢复项目或快照无效');
  if(mode==='verify'&&!path&&(!isId(version)||!/^\d+$/.test(generation??'')||!/^\d+$/.test(revision??''))){
    throw new Error('缺少预期发布版本、代次或 revision');
  }
  stage='读取发布版本和业务数据';
  pool=database();
  const {rows:[row]}=await pool.query(`SELECT p.current_version,p.published_version,p.generation,v.artifact,v.artifact_hash,
    COALESCE(d.revision,0) AS revision,COALESCE(d.rows,'[]'::jsonb) AS records,
    CASE WHEN pg_is_in_recovery() THEN pg_get_wal_replay_pause_state() ELSE 'primary' END AS recovery_state
    FROM projects p JOIN versions v ON v.id=p.published_version AND v.project_id=p.id
    LEFT JOIN app_data d ON d.project_id=p.id AND d.environment='published' WHERE p.id=$1`,[project]);
  stage='校验封存产物和数据结构';
  if(!row||artifactDigest(restoreArtifact(row.artifact))!==row.artifact_hash||!Array.isArray(row.records)){
    throw new Error('发布记录、封存产物与数据不一致');
  }
  const snapshot={format:'atoms-restore-snapshot-v1',project,currentVersion:row.current_version,version:row.published_version,
    generation:row.generation,revision:row.revision,rowCount:row.records.length,artifactHash:row.artifact_hash,
    rowsSha256:digest(JSON.stringify(canonicalJson(row.records)))};
  if(mode==='capture'){
    stage='写入预期快照';
    await writeFile(path,JSON.stringify(snapshot,null,2)+'\n',{flag:'wx',mode:0o600});
  }else{
    stage='比对目标库和预期快照';
    if (path ? !isDeepStrictEqual(snapshot,expected) :
      snapshot.version!==version || String(snapshot.generation)!==generation || String(snapshot.revision)!==revision){
      throw new Error('恢复结果与预期快照不一致');
    }
    if(process.env.ATOMS_RESTORE_EXPECT_PAUSED==='1'&&row.recovery_state!=='paused')throw new Error('恢复库尚未在目标点暂停');
  }
  console.log(JSON.stringify({check:mode==='capture'?'source-project':'restored-project',...snapshot,recoveryState:row.recovery_state}));
}catch(error){
  const code=/^(?:[A-Z0-9]{5}|E[A-Z0-9_]{1,30})$/.test(error?.code??'')?' '+error.code:'';
  console.error(stage+'失败'+code+'。');
  process.exitCode=1;
}finally{await pool?.end();}
