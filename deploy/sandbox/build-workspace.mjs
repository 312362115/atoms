import {extname,dirname,join,normalize,basename} from 'node:path/posix';
import {createRequire} from 'node:module';
import {spawnSync} from 'node:child_process';
import {build,version} from 'esbuild';
import {MAX_BUILD_BYTES,PYTHON_ASGI_PROFILE,isPythonProfile,normalizeWorkspace,pythonBackendBundle,workspacePath} from './workspace-contract.mjs';

const require=createRequire(import.meta.url);
const approvedPackages=new Set(['react','react/jsx-runtime','react/jsx-dev-runtime','react-dom','react-dom/client']);
const sourceLoaders={'.mjs':'js','.js':'js','.jsx':'jsx','.ts':'ts','.tsx':'tsx','.css':'css','.json':'json',
  '.md':'text','.txt':'text','.yml':'text','.yaml':'text','.py':'text','.svg':'dataurl'};
const rasterPattern=/\.(?:png|jpe?g|webp|gif)$/;
const extensions=['.ts','.tsx','.mjs','.js','.jsx','.json','.css'];
const frontendEntry='atoms:frontend';

function resolveWorkspacePath(files,importer,path){
  const resolved=normalize(path.startsWith('/')?path.slice(1):join(dirname(importer),path));
  const possible=extname(resolved)?[resolved]:[resolved,...extensions.map(extension=>resolved+extension),
    ...extensions.map(extension=>join(resolved,'index'+extension))];
  return possible.find(candidate=>workspacePath(candidate)&&Object.hasOwn(files,candidate));
}

function projectModules(files,entries,entry,frontend){
  return {
    name:'atoms-workspace',
    setup(builder){
      builder.onResolve({filter:/.*/},args=>{
        if(args.kind==='entry-point')return {path:entry,namespace:'atoms-workspace'};
        return undefined;
      });
      builder.onResolve({filter:/.*/,namespace:'atoms-workspace'},args=>{
        // The entry is virtual. Relative imports can only resolve against this project's file map.
        if(args.importer===frontendEntry&&Object.hasOwn(files,args.path))return {path:args.path,namespace:'atoms-workspace'};
        if(args.path.startsWith('./')||args.path.startsWith('../')||args.path.startsWith('/')){
          const path=resolveWorkspacePath(files,args.importer,args.path);
          if(path&&extname(path)!=='.html')return {path,namespace:'atoms-workspace'};
          return {errors:[{text:'找不到工作区模块 '+args.path.slice(0,160)}]};
        }
        if(frontend&&approvedPackages.has(args.path))return {path:require.resolve(args.path),namespace:'file'};
        return {errors:[{text:'当前构建环境未允许导入 '+args.path.slice(0,160)}]};
      });
      builder.onLoad({filter:/.*/,namespace:'atoms-workspace'},args=>{
        if(args.path===frontendEntry){
          const imports=[entries.styles,entries.frontend].filter(Boolean).map(path=>'import '+JSON.stringify(path)+';');
          return {loader:'js',contents:imports.join('\n')};
        }
        const content=files[args.path];
        if(rasterPattern.test(args.path))return {contents:Buffer.from(content,'base64'),loader:'dataurl'};
        const video=args.path.match(/\.(webm|mp4)$/)?.[1];
        if(video)return {contents:'export default '+JSON.stringify('data:video/'+video+';base64,'+content),loader:'js'};
        return {contents:content,loader:sourceLoaders[extname(args.path)]};
      });
    },
  };
}

export async function compileWorkspace(kind,input){
  const sources=normalizeWorkspace(kind,input);
  const isPython=isPythonProfile(sources.profile);
  let pythonPackage,python,pythonDependencies;
  if(isPython){
    pythonPackage=pythonBackendBundle(sources);
    const flag=sources.profile===PYTHON_ASGI_PROFILE?'--compile-asgi':'--compile';
    const check=spawnSync('python3',['-I','-B','/opt/atoms/python-web.py',flag],
      {input:pythonPackage,encoding:'utf8',timeout:5000,maxBuffer:32000});
    if(check.status!==0)throw new Error('沙箱无法检查 Python 后端入口');
    const result=JSON.parse(check.stdout);
    if(result.error)throw new Error(result.error);
    python=result.python;
    pythonDependencies=result.pythonDependencies;
  }
  async function bundle(entry,frontend,entries=sources.entries){
    return build({
      entryPoints:[entry],
      outfile:frontend?'/tmp/main.js':'/tmp/server.mjs',
      write:false,bundle:true,logLevel:'silent',minify:true,legalComments:'none',metafile:true,
      platform:frontend?'browser':'neutral',
      target:frontend?'es2022':'node22',
      format:frontend?'iife':'esm',
      jsx:'automatic',
      logOverride:{'unsupported-dynamic-import':'error','unsupported-require-call':'error'},
      define:{'process.env.NODE_ENV':'"production"'},
      plugins:[projectModules(sources.files,entries,entry,frontend)],
    });
  }
  let total=0;
  async function browserPage(entries){
    const front=await bundle(frontendEntry,true,entries);
    const outputs=Object.fromEntries(front.outputFiles.map(file=>[basename(file.path),file.text]));
    total+=front.outputFiles.reduce((sum,file)=>sum+file.contents.byteLength,0);
    if(total>MAX_BUILD_BYTES)throw new Error('构建产物超过 20 MiB');
    if(!outputs['main.js']||Object.keys(outputs).some(file=>!['main.js','main.css'].includes(file))){
      throw new Error('构建未生成可运行的前端入口');
    }
    return {js:outputs['main.js'],css:outputs['main.css']??''};
  }
  const front=await browserPage(sources.entries);
  const pages={};
  for(const [path,entries] of Object.entries(sources.pages??{}))pages[path]=await browserPage(entries);
  const back=sources.entries.backend&&!isPython?await bundle(sources.entries.backend,false):null;
  const outputFiles=back?.outputFiles??[];
  total+=outputFiles.reduce((sum,file)=>sum+file.contents.byteLength,0);
  if(pythonPackage)total+=Buffer.byteLength(pythonPackage);
  if(total>MAX_BUILD_BYTES)throw new Error('构建产物超过 20 MiB');
  if(back){
    const names=new Set(Object.values(back.metafile.outputs).flatMap(output=>output.exports));
    for(const handler of ['handle',...(sources.routes??[]).map(route=>route.handler)]){
      if(!names.has(handler))throw new Error('后端入口必须导出 '+handler+' 函数');
    }
  }
  const outputs=Object.fromEntries(outputFiles.map(file=>[basename(file.path),file.text]));
  if(outputFiles.some(file=>basename(file.path)!=='server.mjs')){
    throw new Error('构建未生成可运行的入口');
  }
  return {...front,backend:pythonPackage??outputs['server.mjs']??'',...(python?{python}:{}),
    ...(pythonDependencies?{pythonDependencies}:{}),...(sources.pages?{pages}:{}),
    compiler:'esbuild@'+version,runtime:process.versions.node,react:require('react').version};
}
