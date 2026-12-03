import { parseFragment, serialize } from 'parse5';
import { randomBytes } from 'node:crypto';
import { digest, Problem } from './db.mjs';
import { createBudgetSdk } from './budget-sdk.mjs';
import { mergeVisualEdits,normalizeVisualEdits,visualTargetLimit } from './visual-edits.mjs';
import { svgGeometry,svgNumber,svgShapeAttributes } from './visual-icon-contract.mjs';
import { visualBrowser } from './visual-browser.mjs';
import {installPreviewConsole} from './preview-console.mjs';
import {redactDiagnostic} from './preview-diagnostics.mjs';
import { bindVisualAssets,visualMediaEntries } from './visual-assets.mjs';
import { themeSnapshot,themeSpec,themeStyles } from './theme-contract.mjs';
import { canonicalJson, MAX_BUILD_BYTES, PYTHON_ASGI_PROFILE,PYTHON_WEB_PROFILE,isPythonProfile,normalizeWorkspace,pythonBackendBundle }
  from './workspace-contract.mjs';

export {applicationRows,budgetRows,records} from './application-data.mjs';

const elements = new Set('main header footer nav aside section article div span strong em p h1 h2 h3 h4 h5 h6 form fieldset legend label input button select option textarea table caption thead tbody tr th td ul ol li output small br details summary a img video source figure figcaption blockquote code pre meter progress'.split(' '));
const attributes = new Set('id class role name type for title value placeholder min max step checked selected disabled required tabindex autocomplete inputmode scope colspan rowspan alt width height'.split(' '));
const videoAttributes=new Set(['controls','muted','loop','playsinline','autoplay']);
const imageSource=value=>/^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/i.test(value);
const videoSource=value=>/^data:video\/(webm|mp4);base64,[A-Za-z0-9+/=]+$/i.test(value);
const mediaTypes={png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp',webm:'video/webm',mp4:'video/mp4'};
const workspaceAssetOrigin='https://workspace.invalid';
const svgNamespace='http://www.w3.org/2000/svg';
const svgElements=new Set(['svg','g','title','desc',...Object.keys(svgShapeAttributes)]);
const svgLabels=new Set(['id','class','width','height','role','focusable','preserveAspectRatio']);
const paints=new Set(['fill','stroke','color']);
const strokeMetrics=new Set(['stroke-width','stroke-opacity','fill-opacity','opacity','stroke-miterlimit']);
function svgAttribute(tag,{name,value,namespace}){
  if(namespace)return false;
  if(svgLabels.has(name)||/^aria-[a-z-]+$/.test(name)||/^data-[\w-]+$/.test(name))return true;
  if(svgGeometry(tag,name,value)||strokeMetrics.has(name)&&svgNumber(value))return true;
  if(name==='viewBox')return value.trim().split(/[\s,]+/).length===4&&value.trim().split(/[\s,]+/).every(svgNumber);
  if(paints.has(name))return /^#[a-f0-9]{3,8}$/i.test(value)||/^[a-z]{1,24}$/i.test(value)||/^(?:rgb|rgba|hsl|hsla)\([\d. %,/+\-]+\)$/i.test(value);
  if(name==='stroke-linecap')return ['butt','round','square'].includes(value);
  if(name==='stroke-linejoin')return ['miter','round','bevel'].includes(value);
  if(name==='fill-rule'||name==='clip-rule')return ['nonzero','evenodd'].includes(value);
  if(name==='transform')return /^(?:(?:matrix|translate|scale|rotate|skewX|skewY)\([\d.eE ,+\-]+\)\s*)+$/.test(value)&&value.length<=160;
  return false;
}

function visualFields(input){
  try{
    const edits=normalizeVisualEdits(input.visualEdits);
    const assets=bindVisualAssets(edits,input.visualAssets);
    return {...(edits.length?{visualEdits:edits}:{}),...(Object.keys(assets).length?{visualAssets:assets}:{})};
  }catch(error){throw new Problem(422,error.message,'VISUAL_EDITS_INVALID');}
}

function themeFields(input){
  if(input.theme==null)return {};
  try{return {theme:themeSnapshot(input.theme)};}
  catch(error){throw new Problem(422,error.message,'THEME_INVALID');}
}

export function pack(input) {
  if (!input || !['budget','data','static'].includes(input.kind)) throw new Problem(422,'产物类型不受支持');
  if(Object.hasOwn(input,'workspace')){
    let workspace;
    try{workspace=normalizeWorkspace(input.kind,input.workspace);}
    catch(error){throw new Problem(422,error.message,'WORKSPACE_SOURCE_INVALID');}
    return {kind:input.kind,workspace,...visualFields(input),...themeFields(input)};
  }
  const {visualAssets:_images,...application}=input;
  if (Buffer.byteLength(JSON.stringify(application)) > 160_000) throw new Problem(422,'产物超过文件大小限制');
  return {...runtimeArtifact(input),...visualFields(input),...themeFields(input)};
}

function workspaceMedia(files,htmlPath,reserve){
  const entry=new URL(htmlPath,workspaceAssetOrigin+'/');
  return (value,expected)=>{
    if(!value||/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value)||value.includes('\\'))return value;
    let path;
    try{
      const url=new URL(value,entry);
      if(url.origin!==workspaceAssetOrigin)return value;
      path=decodeURIComponent(url.pathname.slice(1));
    }catch{return value;}
    if(!Object.hasOwn(files,path))return value;
    const type=mediaTypes[path.split('.').at(-1)];
    if(typeof type!=='string'||!type.startsWith(expected+'/'))return value;
    const prefix=`data:${type};base64,`;
    reserve(prefix.length+files[path].length);
    return prefix+files[path];
  };
}

function runtimeArtifact(input,paths=['/'],resolveMedia) {
  const { kind, html, css, js, backend } = input;
  if (![html, css, js].every((part) => typeof part === 'string') || !html.trim() ||
      (kind !== 'static' && (typeof backend !== 'string' || !backend.trim()))) {
    throw new Problem(422,'产物缺少所需的 HTML、CSS、JS 或后端');
  }
  if (/<\/script/i.test(js) || /<\/style/i.test(css)) throw new Problem(422,'产物包含非法文档边界');
  const fragment = parseFragment(html);
  function clean(node) {
    if (node.attrs) {
      if(resolveMedia){
        for(const attribute of node.attrs){
          if(attribute.namespace)continue;
          const tag=node.tagName;
          if(tag==='img'&&attribute.name==='src'||tag==='video'&&attribute.name==='poster'){
            attribute.value=resolveMedia(attribute.value,'image');
          }else if((tag==='video'||tag==='source'&&node.parentNode?.tagName==='video')&&attribute.name==='src'){
            attribute.value=resolveMedia(attribute.value,'video');
          }
        }
      }
      node.attrs = node.namespaceURI===svgNamespace?node.attrs.filter(attribute=>svgAttribute(node.tagName,attribute)):
        node.attrs.filter(({name,value}) => attributes.has(name) || /^aria-/.test(name) || /^data-/.test(name) ||
        (node.tagName==='a'&&name==='href'&&(/^#[\w-]{0,128}$/.test(value)||paths.includes(value))) ||
        (node.tagName==='img'&&name==='src'&&imageSource(value))||
        (node.tagName==='video'&&(videoAttributes.has(name)||(name==='poster'&&imageSource(value))||
          (name==='preload'&&['auto','metadata','none'].includes(value))))||
        ((node.tagName==='video'||(node.tagName==='source'&&node.parentNode?.tagName==='video'))&&name==='src'&&videoSource(value)));
    }
    if (node.childNodes) {
      node.childNodes = node.childNodes.filter(child=>child.nodeName==='#text'||
        (child.namespaceURI===svgNamespace?svgElements.has(child.tagName):elements.has(child.tagName)));
      node.childNodes.forEach(clean);
    }
  }
  clean(fragment);
  const body = serialize(fragment);
  if (!body.trim()) throw new Problem(422,'产物没有可运行的页面内容');
  return { kind, html: body, css, js, backend: kind === 'static' ? '' : backend };
}

export function sealWorkspace(source,output,toolchain,{restoring=false}={}){
  const {kind,workspace,...presentation}=pack(source);
  const python=isPythonProfile(workspace.profile);
  const asgi=workspace.profile===PYTHON_ASGI_PROFILE;
  if(!toolchain||!/^sha256:[0-9a-f]{64}$/.test(toolchain.image)||!/^esbuild@\d+\.\d+\.\d+$/.test(toolchain.compiler)||
    !/^\d+\.\d+\.\d+$/.test(toolchain.runtime)||!/^\d+\.\d+\.\d+$/.test(toolchain.react)||
    (python&&!/^\d+\.\d+\.\d+$/.test(toolchain.python))||(asgi&&!/^[a-f0-9]{64}$/.test(toolchain.pythonDependencies))){
    throw new Problem(422,'构建产物缺少工具链来源','WORKSPACE_BUILD_INVALID');
  }
  const {js,css,backend}=output;
  if(python&&backend!==pythonBackendBundle(workspace))throw new Problem(422,'Python 封存产物与工作区不一致','WORKSPACE_BUILD_INVALID');
  const routes=Object.keys(workspace.pages??{});
  const paths=['/',...routes];
  let mediaBytes=0;
  function reserveMedia(bytes){
    mediaBytes+=bytes;
    if(mediaBytes>MAX_BUILD_BYTES)throw new Problem(422,'构建产物超过 20 MiB','WORKSPACE_BUILD_INVALID');
  }
  const resolveMedia=htmlPath=>restoring?undefined:workspaceMedia(workspace.files,htmlPath,reserveMedia);
  const sealed=runtimeArtifact({kind,html:restoring?source.html:workspace.files[workspace.entries.html],js,css,backend},
    paths,resolveMedia(workspace.entries.html));
  const pages=Object.fromEntries(routes.map(path=>{
    if(!Object.hasOwn(output.pages??{},path)||!output.pages[path])throw new Problem(422,'构建缺少页面 '+path,'WORKSPACE_BUILD_INVALID');
    const page=output.pages[path];
    const htmlPath=workspace.pages[path].html;
    const result=runtimeArtifact({kind,html:restoring?page.html:workspace.files[htmlPath],js:page.js,css:page.css,backend},paths,resolveMedia(htmlPath));
    return [path,{html:result.html,js:result.js,css:result.css}];
  }));
  const bytes=[sealed.html,sealed.js,sealed.css,sealed.backend,...Object.values(pages).flatMap(page=>[page.html,page.js,page.css])]
    .reduce((total,part)=>total+Buffer.byteLength(part),0);
  if(bytes>MAX_BUILD_BYTES)throw new Problem(422,'构建产物超过 20 MiB','WORKSPACE_BUILD_INVALID');
  return {...sealed,workspace,...(routes.length?{pages}:{}),...presentation,
    toolchain:{image:toolchain.image,compiler:toolchain.compiler,runtime:toolchain.runtime,react:toolchain.react,
      ...(python?{python:toolchain.python}:{}),...(asgi?{pythonDependencies:toolchain.pythonDependencies}:{})}};
}

export function restoreArtifact(source){
  return Object.hasOwn(source,'workspace')?sealWorkspace(source,source,source.toolchain,{restoring:true}):pack(source);
}

export function artifactDigest(artifact){
  const fields=[artifact.kind,artifact.html,artifact.css,artifact.js,artifact.backend];
  if(artifact.workspace){
    const {profile,entries,files}=artifact.workspace;
    const {image,compiler,runtime,react}=artifact.toolchain;
    fields.push(profile,[entries.html,entries.frontend,entries.styles,entries.backend],
      Object.entries(files).sort(([left],[right])=>left<right?-1:left>right?1:0),[image,compiler,runtime,react]);
    if(artifact.workspace.pages)fields.push(Object.keys(artifact.workspace.pages).sort().map(path=>{
      const source=artifact.workspace.pages[path];
      const built=artifact.pages[path];
      return [path,source.html,source.frontend,source.styles,built.html,built.css,built.js];
    }));
    if(artifact.workspace.routes?.length)fields.push(['routes-v1',canonicalJson(artifact.workspace.routes)]);
    if(artifact.workspace.tables)fields.push(['tables-v1',canonicalJson(artifact.workspace.tables)]);
    if(artifact.workspace.jobs?.length)fields.push(['jobs-v1',canonicalJson(artifact.workspace.jobs)]);
    if(profile===PYTHON_WEB_PROFILE)fields.push(['python-wsgi-v1',artifact.toolchain.python]);
    if(profile===PYTHON_ASGI_PROFILE)fields.push(['python-asgi-v1',artifact.toolchain.python,artifact.toolchain.pythonDependencies]);
  }
  if(artifact.visualEdits?.length)fields.push(['visual-v1',canonicalJson(artifact.visualEdits)]);
  if(artifact.visualAssets)fields.push(['visual-assets-v1',Object.keys(artifact.visualAssets).sort()]);
  if(artifact.theme)fields.push(['theme-v1',canonicalJson(artifact.theme)]);
  return digest(JSON.stringify(fields));
}

export const pagePaths=artifact=>['/',...Object.keys(artifact.pages??{}).sort()];
export function applicationPage(artifact,path){
  if(path==='/')return artifact;
  if(Object.hasOwn(artifact.pages??{},path))return artifact.pages[path];
  throw new Problem(404,'当前版本没有这个页面','APP_PAGE_NOT_FOUND');
}

export function artifactSource(artifact,{includeVisualAssets=false}={}){
  const {visualAssets,...source}=artifact;
  const files=artifact.workspace?{kind:artifact.kind,workspace:artifact.workspace,toolchain:artifact.toolchain,
    ...(artifact.visualEdits?{visualEdits:artifact.visualEdits}:{}),...(artifact.theme?{theme:artifact.theme}:{})}:source;
  return includeVisualAssets&&visualAssets?{...files,visualAssets}:files;
}

export function projectSourceFiles(artifact){
  if(artifact.workspace)return artifact.workspace.files;
  return {'index.html':artifact.html,'style.css':artifact.css,'app.js':artifact.js,
    ...(artifact.backend?{'backend.mjs':artifact.backend}:{})};
}

export function executionArtifact(artifact){
  const profile=artifact.workspace?.profile??artifact.profile;
  return {kind:artifact.kind,backend:artifact.backend,...(isPythonProfile(profile)?{profile}:{}),
    ...(profile===PYTHON_ASGI_PROFILE?{pythonDependencies:artifact.toolchain?.pythonDependencies??artifact.pythonDependencies}:{})};
}

export function patchArtifactSource(artifact,patch,manifest={},visualEdits=artifact.visualEdits,theme=artifact.theme){
  if(!artifact.workspace){
    if(Object.entries(patch).some(([key,value])=>!['html','css','js','backend'].includes(key)||typeof value!=='string')){
      throw new Problem(422,'当前版本使用单页格式，只能更改已有入口文件');
    }
    return {...artifact,...patch,...(visualEdits!==undefined?{visualEdits}:{}),...(theme!==undefined?{theme}:{})};
  }
  const files=new Map(Object.entries(artifact.workspace.files));
  for(const [path,value] of Object.entries(patch)){
    if(value===null)files.delete(path);else files.set(path,value);
  }
  return pack({kind:artifact.kind,workspace:{...artifact.workspace,...manifest,files:Object.fromEntries(files)},visualEdits,
    visualAssets:artifact.visualAssets,theme});
}

export function patchVisualVersion(source,patch,assets){
  const base=restoreArtifact(source);
  let visualEdits;
  try{visualEdits=mergeVisualEdits(base.visualEdits,patch,pagePaths(base));}
  catch(error){throw new Problem(422,error.message,'VISUAL_EDITS_INVALID');}
  return restoreArtifact({...base,visualEdits,visualAssets:{...base.visualAssets,...assets}});
}

export function documentFor(artifact,channel,{path='/',staticExport=false,previewConsole=false}={}) {
  const page=applicationPage(artifact,path);
  const nonce = randomBytes(18).toString('base64');
  const safeChannel = JSON.stringify(channel);
  const committed=artifact.visualEdits?.filter(edit=>edit.path===path)??[];
  const mediaData=Object.fromEntries([...visualMediaEntries(committed)].map(([hash,kind])=>[
    hash,(kind==='video'?'data:video/webm;base64,':'data:image/webp;base64,')+artifact.visualAssets?.[hash],
  ]));
  const editorSettings=JSON.stringify({committed,mediaData,page:path,nonce,channel,iconAttributes:svgShapeAttributes,targetLimit:visualTargetLimit})
    .replaceAll('<','\\u003c');
  const policy = "default-src 'none'; script-src 'nonce-" + nonce + "'; style-src 'nonce-" + nonce +
    "'; img-src data: blob:; media-src data: blob:; form-action 'none'; base-uri 'none'; connect-src 'none'; object-src 'none'";
  const bridge = `
    (() => {
    const pending = new Map();
    const request = (operation, input = {}, key = crypto.randomUUID(), route, revision) => new Promise((resolve,reject) => {
      if(operation==='storage'&&parent===window){reject(new Error('请使用本机运行器访问文件存储'));return;}
      const id = crypto.randomUUID();
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('请求超时')); }, operation==='storage'?120000:15000);
      pending.set(id, {resolve,reject,timer});
      parent.postMessage({ atoms: ${safeChannel}, page, id, key, operation, input, route, revision }, '*');
    });
    const page=${JSON.stringify(path)};
    const pages=Object.freeze(${JSON.stringify(pagePaths(artifact))});
    ${previewConsole?'('+installPreviewConsole.toString()+')('+safeChannel+',page,('+redactDiagnostic.toString()+'));':''}
    const navigate=(next)=>{
      if(typeof next!=='string'||!pages.includes(next))return false;
      if(${staticExport}&&parent===window){
        const depth=page==='/'?0:page.slice(1).split('/').length;
        location.assign('../'.repeat(depth)+(next==='/'?'':next.slice(1)+'/')+'index.html');
      }else parent.postMessage({atoms:${safeChannel},page,navigate:next},'*');
      return true;
    };
    const call=(method,path,input={},options={})=>request('route',input,options.key,{method,path},options.revision);
    const object=(action,bucket,key,options={})=>request('storage',{action,bucket,key,...options});
    const storage=Object.freeze({
      list:(bucket,folder='')=>object('list',bucket,folder),
      mkdir:(bucket,key)=>object('mkdir',bucket,key),
      put:(bucket,key,file)=>object('put',bucket,key,{file}),
      get:(bucket,key)=>object('get',bucket,key),
      rename:(bucket,key,target,entryId)=>object('rename',bucket,key,{target,entryId}),
      remove:(bucket,key,entryId)=>object('remove',bucket,key,{entryId}),
      download:(bucket,key)=>object('download',bucket,key),
    });
    window.Atoms = Object.freeze({request,call,navigate,page,pages,storage,budget:(${createBudgetSdk.toString()})(request)});
    const signal=(state)=>parent.postMessage({atoms:${safeChannel},page,preview:state},'*');
    const editor=(${visualBrowser.toString()})(${editorSettings});
    document.addEventListener('click',event=>{
      if(editor.click(event))return;
      const link=event.target instanceof Element?event.target.closest('a[href]'):null;
      const target=link?.getAttribute('href');
      if(!target||target.startsWith('#'))return;
      event.preventDefault();
      event.stopImmediatePropagation();
      navigate(target);
    },true);
    addEventListener('error',()=>signal('failed'));
    addEventListener('unhandledrejection',()=>signal('failed'));
    addEventListener('load',()=>signal('ready'),{once:true});
    addEventListener('message', (event) => {
      const message = event.data;
      if (event.source !== parent || message?.atoms !== ${safeChannel}) return;
      if(editor.receive(message))return;
      const entry = pending.get(message.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(message.id);
      if (message.error) entry.reject(Object.assign(new Error(message.error),{status:message.status})); else entry.resolve(message.result);
    });
    document.addEventListener('submit', (event) => event.preventDefault());
    })();
  `;
  const theme=artifact.theme?' <style nonce="'+nonce+'">'+themeStyles(themeSpec(artifact.theme.spec))+'</style>':'';
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="Content-Security-Policy" content="' +
    policy + '"><style nonce="' + nonce + '">' + page.css + '</style>'+theme+'</head><body>' + page.html +
    '<script nonce="' + nonce + '">' + bridge + '</script><script nonce="' + nonce + '">' + page.js + '</script></body></html>';
}
