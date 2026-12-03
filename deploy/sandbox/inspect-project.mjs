import {createHash} from 'node:crypto';
import {dirname,join,normalize} from 'node:path/posix';
import {unzipSync} from 'fflate';
import {parse} from 'parse5';
import {applicationPath,MAX_WORKSPACE_BYTES,MAX_WORKSPACE_FILES,MAX_WORKSPACE_PAGES,PYTHON_ASGI_PROFILE,workspacePath,workspaceProfile}
  from './workspace-contract.mjs';
import {MAX_PROJECT_IMPORT_BYTES,MAX_PROJECT_IMPORT_INFLATED_BYTES,MAX_PROJECT_IMPORT_WIRE_BYTES,MAX_SOURCE_IMPORT_BYTES,projectBundleFormat,projectKinds}
  from './project-import-contract.mjs';
import {bindVisualAssets,visualAssetPath,visualHash,visualMediaEntries} from './visual-assets.mjs';
import {checkVideoAsset} from './video-media.mjs';

const decoder=new TextDecoder('utf-8',{fatal:true});
const binary=/\.(?:png|jpe?g|webp|gif|webm|mp4)$/;
const modulePath=/\.(?:mjs|js|jsx|ts|tsx)$/;
const archiveManifest='atoms-project.json';
const workspaceManifest='atoms.workspace.json';
const skippedDirectories=new Set(['node_modules','__MACOSX','dist','build','coverage']);
const frontendChoices=['src/index.tsx','src/main.tsx','src/index.jsx','src/main.jsx','src/index.ts','src/main.ts','src/index.js','src/main.js',
  'index.tsx','main.tsx','index.ts','main.ts','app.js','index.js','main.js'];
const styleChoices=['src/index.css','src/style.css','src/styles.css','style.css','styles.css','index.css'];
const backendChoices=['server/index.ts','server/index.mjs','server/index.js','server.ts','server.mjs','backend.ts','backend.mjs','backend.js',
  'server/wsgi.py','server/app.py','server/main.py','wsgi.py','server.py','backend.py','app.py','main.py'];
const object=value=>value&&typeof value==='object'&&!Array.isArray(value);
const sha256=value=>createHash('sha256').update(value).digest('hex');
const firstFile=(files,paths)=>paths.find(path=>Object.hasOwn(files,path))??null;

class ImportError extends Error {
  constructor(code){super(code);this.code=code;}
}
const invalid=()=>new ImportError('IMPORT_ARCHIVE_INVALID');
const large=()=>new ImportError('IMPORT_ARCHIVE_LIMIT');
const metadata=()=>new ImportError('IMPORT_MANIFEST_INVALID');

function safeArchivePath(name){
  const path=name.endsWith('/')?name.slice(0,-1):name;
  if(!path||path.length>380||/[\\:\u0000-\u001f\u007f]/.test(path))return false;
  const parts=path.split('/');
  return parts.length<=16&&parts.every(part=>part&&part!=='.'&&part!=='..');
}

function unzipArchive(data){
  let size=0;
  const names=new Set();
  return unzipSync(data,{filter:entry=>{
    if(!safeArchivePath(entry.name))throw new ImportError('IMPORT_ARCHIVE_PATH');
    const folded=entry.name.normalize('NFC').toLowerCase();
    if(names.has(folded))throw new ImportError('IMPORT_ARCHIVE_PATH');
    names.add(folded);
    if(names.size>1400||!Number.isSafeInteger(entry.originalSize)||entry.originalSize<0)throw large();
    size+=entry.originalSize;
    if(size>MAX_PROJECT_IMPORT_INFLATED_BYTES)throw large();
    return !entry.name.endsWith('/');
  }});
}

function readJson(file){
  if(!file||file.byteLength>192*1024)throw metadata();
  try{
    const value=JSON.parse(decoder.decode(file));
    if(!object(value))throw metadata();
    return value;
  }catch{throw metadata();}
}

function stripWrapper(input){
  if(input[archiveManifest]||input[workspaceManifest]||input['index.html']||input['package.json'])return input;
  const paths=Object.keys(input).filter(path=>!path.startsWith('__MACOSX/')&&path!=='.DS_Store');
  const prefix=paths[0]?.split('/')[0];
  if(!prefix||!paths.every(path=>path.startsWith(prefix+'/')))return input;
  if(![archiveManifest,workspaceManifest,'index.html','package.json'].some(entry=>input[prefix+'/'+entry]))return input;
  return Object.fromEntries(paths.map(path=>[path.slice(prefix.length+1),input[path]]));
}

function sourceFiles(input,{bundle=false,mediaPaths=new Set()}={}){
  const files=Object.create(null);
  let skipped=0;
  for(const [path,data] of Object.entries(input)){
    if(bundle&&!path.startsWith('source/'))continue;
    if(mediaPaths.has(path))continue;
    const key=bundle?path.slice(7):path;
    const included=workspacePath(key)&&(bundle||!key.split('/').some(part=>skippedDirectories.has(part))&&key!==workspaceManifest);
    if(!included){
      if(bundle)throw metadata();
      skipped++;
      continue;
    }
    try{
      const content=binary.test(key)?Buffer.from(data).toString('base64'):decoder.decode(data);
      if(content.includes('\0'))throw invalid();
      files[key]=content;
    }catch{throw new ImportError('IMPORT_SOURCE_ENCODING');}
  }
  return {files,skipped};
}

function sourceLimits(files){
  const paths=Object.keys(files);
  if(!paths.length)throw new ImportError('IMPORT_EMPTY_SOURCE');
  if(paths.length>MAX_WORKSPACE_FILES||Buffer.byteLength(JSON.stringify(files))>MAX_WORKSPACE_BYTES)throw large();
  const names=new Set(paths.map(path=>path.toLowerCase()));
  if(names.size!==paths.length||paths.some(path=>path.split('/').some((_,i,segments)=>i>0&&names.has(segments.slice(0,i).join('/').toLowerCase())))){
    throw new ImportError('IMPORT_ARCHIVE_PATH');
  }
}

function verifyBundle(input,manifest){
  if(manifest.format!==projectBundleFormat||manifest.sourceRoot!=='source'||!projectKinds.has(manifest.kind)||
    typeof manifest.artifactHash!=='string'||!/^[a-f0-9]{64}$/.test(manifest.artifactHash)||!object(manifest.sha256)||
    !object(manifest.entries)||!Array.isArray(manifest.pages)||manifest.pages[0]!=='/'||
    manifest.pages.length>MAX_WORKSPACE_PAGES||new Set(manifest.pages).size!==manifest.pages.length||
    manifest.pages.some(path=>!applicationPath(path))){
    throw metadata();
  }
  const covered=Object.keys(input).filter(path=>path!==archiveManifest);
  if(covered.length!==Object.keys(manifest.sha256).length||covered.some(path=>sha256(input[path])!==manifest.sha256[path])){
    throw new ImportError('IMPORT_INTEGRITY');
  }
}

function pageEntry(value,files){
  if(!object(value))return {html:null,frontend:null,styles:null};
  return {html:firstFile(files,[value.html]),frontend:firstFile(files,[value.frontend]),styles:firstFile(files,[value.styles])};
}

async function archiveVisualAssets(archive,manifest){
  const hashes=manifest.visualAssets??[];
  if(!Array.isArray(hashes)||hashes.length>80||new Set(hashes).size!==hashes.length||!hashes.every(visualHash))throw metadata();
  try{
    const kinds=visualMediaEntries(manifest.visualEdits);
    const media=Object.fromEntries(hashes.map(hash=>[hash,Buffer.from(archive[visualAssetPath(hash,kinds.get(hash))])]));
    const assets=bindVisualAssets(manifest.visualEdits,Object.fromEntries(Object.entries(media).map(([hash,bytes])=>[hash,bytes.toString('base64')])));
    if(Object.keys(assets).length!==hashes.length)throw metadata();
    for(const [hash,kind] of kinds)if(kind==='video')await checkVideoAsset(media[hash]);
    return assets;
  }catch{throw new ImportError('IMPORT_INTEGRITY');}
}

function workspaceDescription(files,manifest,versioned){
  const kind=manifest.kind;
  if(!projectKinds.has(kind)||!object(manifest.entries)||(manifest.routes!==undefined&&!Array.isArray(manifest.routes))||
    (manifest.visualEdits!==undefined&&!Array.isArray(manifest.visualEdits)))throw metadata();
  const mapping=versioned?manifest.pageEntries:manifest.pages;
  if(mapping!==undefined&&!object(mapping))throw metadata();
  const routes=versioned?manifest.pages.slice(1):Object.keys(mapping??{});
  if(routes.length>=MAX_WORKSPACE_PAGES||routes.some(path=>path==='/'||!applicationPath(path))||
    (versioned&&mapping&&Object.keys(mapping).some(path=>!routes.includes(path)))){
    throw metadata();
  }
  const pages=Object.fromEntries(routes.map(path=>[path,pageEntry(mapping?.[path],files)]));
  const profile=workspaceProfile(kind,manifest.entries.backend,manifest.profile);
  if(manifest.profile!==undefined&&manifest.profile!==profile)throw metadata();
  return {kind,profile,entries:{...pageEntry(manifest.entries,files),backend:firstFile(files,[manifest.entries.backend])},
    pages,requiredRoutes:versioned?routes:[],routes:manifest.routes??[],visualEdits:manifest.visualEdits??[],
    ...(manifest.storageBuckets!==undefined?{storageBuckets:manifest.storageBuckets}:{}),
    ...(manifest.tables!==undefined?{tables:manifest.tables}:{}),
    ...(manifest.jobs!==undefined?{jobs:manifest.jobs}:{}),
    ...(manifest.theme!==undefined?{theme:manifest.theme}:{})};
}

function localReference(html,path,files){
  if(!path||/^(?:[a-z][a-z0-9+.-]*:|\/\/|\#)|[?#]/i.test(path))return null;
  const resolved=normalize(path.startsWith('/')?path.slice(1):join(dirname(html),path));
  return Object.hasOwn(files,resolved)?resolved:null;
}

function inferHtml(html,files){
  const linkedScripts=[],linkedStyles=[],inlineScripts=[],inlineStyles=[];
  let unresolved=0;
  if(html){
    const nodes=[parse(files[html])];
    while(nodes.length){
      const node=nodes.pop();
      const attributes=Object.fromEntries((node.attrs??[]).map(({name,value})=>[name,value]));
      if(node.tagName==='script'&&['','module','text/javascript','application/javascript'].includes(attributes.type??'')){
        if(attributes.src){
          const path=localReference(html,attributes.src,files);
          if(path&&modulePath.test(path))linkedScripts.push(path);else unresolved++;
        }else inlineScripts.push((node.childNodes??[]).map(child=>child.value??'').join(''));
      }else if(node.tagName==='link'&&attributes.rel?.toLowerCase().split(/\s+/).includes('stylesheet')){
        const path=localReference(html,attributes.href,files);
        if(path?.endsWith('.css'))linkedStyles.push(path);else unresolved++;
      }else if(node.tagName==='style')inlineStyles.push((node.childNodes??[]).map(child=>child.value??'').join(''));
      for(const child of (node.childNodes??[]).slice().reverse())nodes.push(child);
    }
  }
  return {linkedScripts,linkedStyles,inlineScripts:inlineScripts.filter(Boolean),inlineStyles:inlineStyles.filter(Boolean),unresolved};
}

function newFile(files,extension,content){
  let name='atoms-entry.'+extension;
  while(Object.hasOwn(files,name))name='_'+name;
  files[name]=content;
  return name;
}

function inferWorkspace(files){
  const html=firstFile(files,['index.html','public/index.html'])??Object.keys(files).find(path=>path.endsWith('.html'))??null;
  const tags=inferHtml(html,files);
  const frontend=tags.linkedScripts[0]??firstFile(files,frontendChoices);
  const scripts=tags.linkedScripts.length?tags.linkedScripts:frontend?[frontend]:[];
  const needsWrapper=scripts.length!==1||tags.inlineScripts.length>0;
  const frontendEntry=needsWrapper?newFile(files,'mjs',[
    ...scripts.map(path=>'import '+JSON.stringify('/'+path)+';'),...tags.inlineScripts,'export {};',
  ].join('\n')):scripts[0];
  const style=tags.linkedStyles[0]??firstFile(files,styleChoices);
  const styles=tags.linkedStyles.length?tags.linkedStyles:style?[style]:[];
  const styleEntry=styles.length>1||tags.inlineStyles.length?newFile(files,'css',[
    ...styles.map(path=>'@import '+JSON.stringify('/'+path)+';'),...tags.inlineStyles,
  ].join('\n')):styles[0]??null;
  const backend=firstFile(files,backendChoices);
  const kind=backend?'data':'static';
  const fastapi=backend?.endsWith('.py')&&/^\s*(?:from\s+fastapi\s+import\b|import\s+fastapi\b)/m.test(files[backend]);
  return {kind,profile:workspaceProfile(kind,backend,fastapi?PYTHON_ASGI_PROFILE:undefined),entries:{html,frontend:frontendEntry,styles:styleEntry,backend},
    pages:{},requiredRoutes:[],routes:[],unresolved:tags.unresolved};
}

export async function inspectProject(input){
  try{
    const {base64}=input??{};
    if(typeof base64!=='string'||base64.length>MAX_PROJECT_IMPORT_WIRE_BYTES)throw invalid();
    const data=Buffer.from(base64,'base64');
    if(data.length<22||data.length>MAX_PROJECT_IMPORT_BYTES||data.toString('base64')!==base64)throw invalid();
    const archive=stripWrapper(unzipArchive(data));
    if(archive[archiveManifest]){
      const manifest=readJson(archive[archiveManifest]);
      verifyBundle(archive,manifest);
      const {files}=sourceFiles(archive,{bundle:true});
      sourceLimits(files);
      const projectName=typeof manifest.project?.name==='string'?manifest.project.name.replace(/[\u0000-\u001f]/g,' ').slice(0,80).trim():'';
      const versionNumber=Number.isInteger(manifest.version?.number)&&manifest.version.number>0?manifest.version.number:null;
      return {files,...workspaceDescription(files,manifest,true),visualAssets:await archiveVisualAssets(archive,manifest),format:'bundle',projectName,versionNumber,
        sourceHash:manifest.artifactHash,skipped:0,unresolved:0};
    }
    if(data.length>MAX_SOURCE_IMPORT_BYTES)throw large();
    const manifest=archive[workspaceManifest]?readJson(archive[workspaceManifest]):null;
    const visualAssets=manifest?await archiveVisualAssets(archive,manifest):undefined;
    const mediaPaths=new Set([...visualMediaEntries(manifest?.visualEdits)].map(([hash,kind])=>visualAssetPath(hash,kind)));
    const {files,skipped}=sourceFiles(archive,{mediaPaths});
    sourceLimits(files);
    const config=manifest?workspaceDescription(files,manifest,false):inferWorkspace(files);
    sourceLimits(files);
    return {files,...config,...(visualAssets?{visualAssets}:{}),format:'source',skipped,projectName:'',versionNumber:null,sourceHash:null};
  }catch(error){
    return {error:error instanceof ImportError?error.code:'IMPORT_ARCHIVE_INVALID'};
  }
}
