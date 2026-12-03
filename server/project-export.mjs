import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {zip} from 'fflate';
import {artifactDigest,documentFor,pagePaths,projectSourceFiles,restoreArtifact} from './artifact.mjs';
import {digest,Problem} from './db.mjs';
import {projectBundleFormat} from './project-import-contract.mjs';
import {visualAssetPath,visualMediaEntries} from './visual-assets.mjs';
import {isPythonProfile,PYTHON_ASGI_PROFILE} from './workspace-contract.mjs';

const archiveDate=new Date(2000,0,1);
const binary=/\.(?:png|jpe?g|webp|gif|webm|mp4)$/;
const runtimeFiles={
  'run.mjs':'./export-runtime/run.mjs',
  'runtime/storage.mjs':'./export-runtime/storage.mjs',
  'runtime/storage-io.mjs':'./storage-io.mjs',
  'runtime/storage-browser.mjs':'./storage-browser.mjs',
  'runtime/application-data.mjs':'./application-data.mjs',
  'runtime/application-routes.mjs':'./application-routes.mjs',
  'runtime/budget-sdk.mjs':'./budget-sdk.mjs',
  'runtime/problem.mjs':'./problem.mjs',
  'runtime/sandbox-policy.mjs':'./sandbox-policy.mjs',
  'runtime/workspace-contract.mjs':'./workspace-contract.mjs',
};

function compress(files){
  return new Promise((resolve,reject)=>zip(files,{level:3,mtime:archiveDate},(error,archive)=>{
    if(error){reject(error);return;}
    resolve(archive);
  }));
}
function encoded(path,value){
  return Buffer.from(value,binary.test(path)?'base64':'utf8');
}
function instructions(kind,profile){
  const header='# Atoms 项目导出\n\n项目清单记录了来源版本、构建工具链及 SHA-256 文件摘要。原始源码在 source 目录，已封存的产物在 dist 目录。运行 `node verify.mjs` 校验导出文件。\n\n';
  const files='业务文件保存于当前目录的 `.atoms-data/objects`，业务数据和文件目录使用同目录的 SQLite。保留整个 `.atoms-data` 可在重启后继续使用。项目 ZIP 只包含文件桶定义、源码和运行文件。\n';
  if(kind==='static')return header+'直接打开 `dist/index.html`，也可把它放入静态站点。需要上传或读回业务附件时，用 Node.js 22.13 或以上版本执行 `node run.mjs` 并打开终端所示地址。\n\n'+files;
  const backend=profile===PYTHON_ASGI_PROFILE?'使用 Node.js 22.13 或以上版本和本机 Unix Docker 上下文。默认使用导出时记录的沙箱镜像 ID，也可用 `ATOMS_EXPORT_IMAGE` 指定含相同 FastAPI 依赖锁的沙箱镜像。\n\n':
    isPythonProfile(profile)?'使用 Node.js 22.13 或以上版本、本机 Unix Docker 上下文和已缓存的 Python 3.12 镜像。默认镜像为 `python:3.12-slim`，也可用 `ATOMS_EXPORT_IMAGE` 指定 Atoms 沙箱镜像。\n\n':
    '使用 Node.js 22.13 或以上版本、本机 Unix Docker 上下文和已缓存的 Node.js 22 镜像。默认镜像为 `node:22-bookworm-slim`，也可用 `ATOMS_EXPORT_IMAGE` 指定兼容镜像。\n\n';
  return header+'## 本机运行\n\n'+
    backend+
    '运行 `node run.mjs`，打开终端显示的回环地址。可通过 `ATOMS_EXPORT_PORT` 选择端口，通过 `ATOMS_EXPORT_DOCKER_CONTEXT` 选择本机 Docker 上下文。\n\n'+
    '应用从空白的本地 SQLite 数据库开始，后端在断网容器中执行。工作台账号、连接器令牌、聊天记录及业务数据由原工作区管理。生产访问继续由 Atoms 发布服务负责。\n\n'+files;
}

export async function exportProjectVersion(project,version,folder,storageBuckets=[]){
  const artifact=restoreArtifact(version.artifact);
  if(artifactDigest(artifact)!==version.artifact_hash)throw new Problem(409,'版本内容与封存摘要不一致');
  const files=Object.create(null);
  const source=projectSourceFiles(artifact);
  if(folder!==undefined){
    if(typeof folder!=='string'||folder.length>160||!folder.split('/').every(part=>/^[\w-][\w.-]{0,63}$/.test(part))){
      throw new Problem(422,'文件夹路径无效');
    }
    const prefix=folder+'/';
    for(const [path,value] of Object.entries(source)){
      if(path.startsWith(prefix))files[path.slice(prefix.length)]=encoded(path,value);
    }
    if(!Object.keys(files).length)throw new Problem(404,'版本中没有这个文件夹');
    return compress(files);
  }

  for(const [path,value] of Object.entries(source))files['source/'+path]=encoded(path,value);
  const visualAssets=Object.keys(artifact.visualAssets??{}).sort();
  const kinds=visualMediaEntries(artifact.visualEdits);
  for(const hash of visualAssets)files[visualAssetPath(hash,kinds.get(hash))]=Buffer.from(artifact.visualAssets[hash],'base64');
  const channel=randomUUID();
  const staticOnly=artifact.kind==='static';
  const profile=artifact.workspace?.profile;
  const python=isPythonProfile(profile);
  const pages=pagePaths(artifact);
  for(const path of pages){
    const entry=staticOnly?(path==='/'?'dist/index.html':'dist'+path+'/index.html'):
      (path==='/'?'dist/application.html':'dist/pages'+path+'/index.html');
    files[entry]=Buffer.from(documentFor(artifact,channel,{path,staticExport:staticOnly}));
  }
  if(!staticOnly){
    files[python?'dist/backend.python.json':'dist/backend.mjs']=Buffer.from(artifact.backend);
    const guest=python?'python-web.py':'sandbox-guest.mjs';
    files['runtime/'+guest]=await readFile(new URL('./'+guest,import.meta.url));
  }
  await Promise.all(Object.entries(runtimeFiles).map(async([path,origin])=>{
    files[path]=await readFile(new URL(origin,import.meta.url));
  }));
  files['README.md']=Buffer.from(instructions(artifact.kind,profile));
  if(artifact.workspace)files['notices/react-runtime-LICENSE.txt']=await readFile(new URL('../deploy/sandbox/react-runtime-LICENSE.txt',import.meta.url));
  files['verify.mjs']=await readFile(new URL('./export-runtime/verify.mjs',import.meta.url));
  const sha256=Object.fromEntries(Object.keys(files).sort().map(path=>[path,digest(files[path])]));
  files['atoms-project.json']=Buffer.from(JSON.stringify({
    format:projectBundleFormat,
    project:{id:project.id,name:project.name},version:{id:version.id,number:version.number,createdAt:version.created_at},
    kind:artifact.kind,artifactHash:version.artifact_hash,toolchain:artifact.toolchain??null,
    sourceRoot:'source',profile:artifact.workspace?.profile??(staticOnly?'static-web-v1':'node-web-v1'),
    entries:artifact.workspace?.entries??{html:'index.html',frontend:'app.js',styles:'style.css',backend:staticOnly?null:'backend.mjs'},
    channel,pages,pageEntries:artifact.workspace?.pages??{},routes:artifact.workspace?.routes??[],
    ...(artifact.workspace?.tables?{tables:artifact.workspace.tables}:{}),
    ...(artifact.workspace?.jobs?{jobs:artifact.workspace.jobs}:{}),
    ...(storageBuckets.length?{storageBuckets}:{}),
    ...(artifact.visualEdits?.length?{visualEdits:artifact.visualEdits}:{}),...(visualAssets.length?{visualAssets}:{}),
    ...(artifact.theme?{theme:artifact.theme}:{}),sha256,
  },null,2)+'\n');
  return compress(files);
}
