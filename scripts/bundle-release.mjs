import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {chmod,cp,link,lstat,mkdir,mkdtemp,readFile,readdir,rm,symlink,writeFile} from 'node:fs/promises';
import {basename,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const execute=promisify(execFile);
const project=fileURLToPath(new URL('../',import.meta.url));
const runtimeInputs=['server','deploy','Dockerfile.sandbox','.dockerignore','.env.example','package.json','pnpm-lock.yaml',
  'scripts/setup.mjs','scripts/acceptance-account.mjs','scripts/verify-restored.mjs'];
const webInputs=['src','public','index.html','tsconfig.json','vite.config.ts'];
const excluded=new Set(['node_modules','.data','.git']);
const sha=input=>createHash('sha256').update(input).digest('hex');

async function digestTree(root,directory=''){
  const files=[];
  for(const entry of (await readdir(join(root,directory),{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name,'en'))){
    const path=directory?directory+'/'+entry.name:entry.name;
    if(!/^[A-Za-z0-9._/-]+$/.test(path))throw new Error('发布文件包含不支持的路径');
    if(entry.isDirectory())files.push(...await digestTree(root,path));
    else if(entry.isFile())files.push({path,sha256:sha(await readFile(join(root,path)))});
    else throw new Error('发布包需要普通文件或目录');
  }
  return files;
}

let staging;
let step='检查已安装的锁定依赖';
try{
  const target=resolve(process.argv[2]??join(project,'.data/releases'));
  const lock=await readFile(join(project,'pnpm-lock.yaml'));
  const installed=await readFile(join(project,'node_modules/.pnpm/lock.yaml'));
  if(!lock.equals(installed))throw new Error('已安装依赖与 pnpm-lock.yaml 不一致');

  step='解析目标沙箱镜像';
  const imageRef=process.env.ATOMS_SANDBOX_IMAGE||'atoms-sandbox:local';
  const {stdout}=await execute('docker',['image','inspect','--format','{{.Id}} {{.Os}} {{.Architecture}}',imageRef],{timeout:10000});
  const image=stdout.trim().match(/^(sha256:[a-f0-9]{64}) linux ([a-z0-9_]+)$/);
  if(!image)throw new Error('沙箱镜像需要明确的 Linux 镜像 ID 与架构');
  const sandbox={id:image[1],platform:'linux/'+image[2]};

  step='在独立目录构建同一份 Web 和服务源码';
  await mkdir(target,{recursive:true,mode:0o700});
  staging=await mkdtemp(join(target,'.atoms-release-'));
  const payload=join(staging,'release');
  await mkdir(payload);
  for(const path of [...runtimeInputs,...webInputs]){
    const source=join(project,path);
    await cp(source,join(payload,path),{recursive:true,filter:async file=>{
      if(file!==source&&(excluded.has(basename(file))||basename(file).startsWith('.')))return false;
      const item=await lstat(file);
      return item.isFile()||item.isDirectory();
    }});
  }
  const stagedModules=join(payload,'node_modules');
  await symlink(join(project,'node_modules'),stagedModules,'dir');
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('VITE_')));
  await execute('pnpm',['build'],{cwd:payload,env,timeout:120000,maxBuffer:4*1024*1024});
  await rm(stagedModules);
  await rm(join(payload,'tsconfig.tsbuildinfo'),{force:true});

  step='写入版本清单和校验和';
  const pkg=JSON.parse(await readFile(join(payload,'package.json'),'utf8'));
  if(!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(pkg.version))throw new Error('package.json 版本格式无效');
  const files=await digestTree(payload);
  const manifest={version:pkg.version,source:'working-tree',nodeEngine:pkg.engines.node,
    schemaRevision:files.find(file=>file.path==='server/schema.sql').sha256,sandbox,files};
  const encoded=JSON.stringify(manifest,null,2)+'\n';
  const manifestId=sha(encoded);
  await writeFile(join(payload,'release-manifest.json'),encoded);
  const checksums=[...files,{path:'release-manifest.json',sha256:manifestId}];
  await writeFile(join(payload,'SHA256SUMS'),checksums.map(file=>file.sha256+'  '+file.path).join('\n')+'\n');
  const name='atoms-'+pkg.version+'-'+manifestId.slice(0,12)+'.tar.gz';
  const archive=join(staging,name);
  await execute('tar',['-czf',archive,'-C',payload,'.'],{timeout:45000});
  await chmod(archive,0o600);
  await link(archive,join(target,name));
  console.log(join(target,name));
}catch(error){
  console.error(step+'失败'+(error?.code==='EEXIST'?'，同名发布包已存在。':'。'));
  process.exitCode=1;
}finally{
  if(staging)await rm(staging,{recursive:true,force:true});
}
