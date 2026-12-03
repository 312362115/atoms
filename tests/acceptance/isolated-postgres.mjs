import {execFile} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {promisify} from 'node:util';
import pg from 'pg';
import {waitFor} from './harness.mjs';

const docker=promisify(execFile);
export const postgresImage='postgres:17-bookworm';
export const postgresUser='atoms_drill';

export async function startDedicatedPostgres({wal=false}={}) {
  const context=(await docker('docker',['context','show'])).stdout.trim();
  const endpoint=process.env.DOCKER_HOST || (await docker('docker',['context','inspect',context,'--format','{{.Endpoints.docker.Host}}'])).stdout.trim();
  if (!endpoint.startsWith('unix://')) throw new Error('本机验收只允许本机 Docker Unix 套接字');
  await docker('docker',['image','inspect','--format','{{.Id}}',postgresImage]).catch(()=>{
    throw new Error('本机缺少 PostgreSQL 17 测试镜像，演练不会自动拉取');
  });
  const tag=randomBytes(8).toString('hex');
  const name='atoms-drill-'+tag;
  const network=name+'-net';
  const archive=name+'-archive';
  const password=randomBytes(24).toString('hex');
  let containerCreated=false;
  let networkCreated=false;
  let archiveCreated=false;
  async function cleanup() {
    if (containerCreated) await docker('docker',['rm','-f',name],{timeout:20000});
    if (networkCreated) await docker('docker',['network','rm',network],{timeout:10000});
    if (archiveCreated) await docker('docker',['volume','rm',archive],{timeout:10000});
  }
  try {
    await docker('docker',['network','create','--label','atoms.acceptance=backup-drill',network],{timeout:15000});
    networkCreated=true;
    if(wal){
      await docker('docker',['volume','create','--label','atoms.acceptance=backup-drill',archive],{timeout:10000});
      archiveCreated=true;
    }
    const options=wal?['--mount','type=volume,source='+archive+',target=/atoms-pitr','--entrypoint','/bin/sh']:[];
    const command=wal?['-ec','mkdir -p /atoms-pitr/archive /atoms-pitr/base && chown postgres:postgres /atoms-pitr/archive /atoms-pitr/base && '+
      'exec docker-entrypoint.sh postgres -c archive_mode=on -c \'archive_command=cp "%p" "/atoms-pitr/archive/%f"\'']:[];
    await docker('docker',['run','--detach','--rm','--pull=never','--name',name,
      '--label','atoms.acceptance=backup-drill','--network',network,'--publish','127.0.0.1::5432',
      '--tmpfs','/var/lib/postgresql/data:rw,size=512m','--env','POSTGRES_USER='+postgresUser,
      '--env','POSTGRES_PASSWORD',...options,postgresImage,...command],{env:{...process.env,POSTGRES_PASSWORD:password},timeout:20000});
    containerCreated=true;
    const {stdout}=await docker('docker',['port',name,'5432/tcp'],{timeout:10000});
    const port=/^127\.0\.0\.1:(\d+)$/m.exec(stdout)?.[1];
    if (!port) throw new Error('一次性 PostgreSQL 未绑定回环端口');
    const databaseUrl='postgresql://'+postgresUser+':'+password+'@127.0.0.1:'+port+'/postgres';
    await waitFor(async()=>{
      const connection=new pg.Client({connectionString:databaseUrl,connectionTimeoutMillis:800});
      try {
        await connection.connect();
        const {rows:[info]}=await connection.query("SELECT current_database() AS database, current_setting('server_version_num') AS version");
        return info.database==='postgres' && info.version.startsWith('17');
      } catch { return false; }
      finally { await connection.end().catch(()=>{}); }
    },'一次性 PostgreSQL');
    return {name,databaseUrl,cleanup,...(wal?{archive,network}:{})};
  } catch {
    await cleanup().catch(()=>{});
    throw new Error('无法启动本机独立 PostgreSQL 演练实例');
  }
}
