import {useEffect,useState} from 'react';
import {ArrowLeftRight,FileCode2,Search} from 'lucide-react';
import {api,reason} from './requests';

export type CompareSelection={base:string|null;target:string|null};
type Version={id:string;number:number;created_at:string;restored_from:string|null};
type ComparedVersion=Version&{workspace:boolean};
type Side={path:string;binary:boolean;bytes:number};
type Change={
  key:string;name:string;group:'source'|'config';before:Side|null;after:Side|null;
  change:'added'|'removed'|'modified'|'renamed';
};
type Line={operation:string;old:number|null;new:number|null;text:string;shortened:boolean};
type Hunk={oldStart:number;oldLines:number;newStart:number;newLines:number;lines:Line[]};
type Detail=Change&{status:'binary'|'renamed'|'large'|'text';hunks:Hunk[];truncated:boolean};
type Comparison={base:ComparedVersion;target:ComparedVersion;changes:Change[]};
const labels={added:'新增',removed:'删除',modified:'修改',renamed:'重命名'};
const legacyKeys:Record<string,string>={'index.html':'html','style.css':'css','app.js':'js','backend.mjs':'backend'};
const versionDate=new Intl.DateTimeFormat('zh-CN',{dateStyle:'short',timeStyle:'short'});
const byteSize=(bytes:number)=>bytes<1024?bytes+' B':(bytes/1024).toFixed(1)+' KiB';

function DiffTable({hunks}:{hunks:Hunk[]}){
  return <div className="comparison-diff" role="region" aria-label="逐行差异" tabIndex={0}>
    <table>
      <thead><tr><th scope="col">原行</th><th scope="col">新行</th><th scope="col" aria-label="差异标识"></th><th scope="col">内容</th></tr></thead>
      {hunks.map(hunk=><tbody key={hunk.oldStart+':'+hunk.newStart}>
        <tr className="comparison-hunk"><th colSpan={4} scope="rowgroup">
          @@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@
        </th></tr>
        {hunk.lines.map((line,index)=><tr key={index} data-operation={line.operation}>
          <td>{line.old}</td><td>{line.new}</td><td>{line.operation==='+'?'+':line.operation==='-'?'−':''}</td>
          <td><code>{line.text||' '}{line.shortened?'…':''}</code></td>
        </tr>)}
      </tbody>)}
    </table>
  </div>;
}

export function VersionComparison({project,versions,selection,onSelection,onSource,exportUrl}:{
  project:string;versions:Version[];selection:CompareSelection;onSelection:(value:CompareSelection)=>void;
  onSource:(version:string,path:string)=>void;exportUrl:(version:string)=>string;
}){
  const [summary,setSummary]=useState<Comparison|null>(null);
  const [detail,setDetail]=useState<Detail|null>(null);
  const [error,setError]=useState('');
  const [detailError,setDetailError]=useState('');
  const [find,setFind]=useState('');
  const [group,setGroup]=useState<'all'|'source'|'config'>('all');
  const [selected,setSelected]=useState<string|null>(null);
  const [refresh,setRefresh]=useState(0);
  const {base,target}=selection;
  const endpoint='/api/projects/'+project+'/compare';
  const validPair=Boolean(base&&target&&base!==target);
  const query=validPair?new URLSearchParams({base:base!,target:target!}).toString():'';

  useEffect(()=>{
    setSummary(null);setDetail(null);setSelected(null);setError('');
    if(!query)return;
    const controller=new AbortController();
    void api<Comparison>(endpoint+'?'+query,{signal:controller.signal}).then(result=>{
      if(!controller.signal.aborted)setSummary(result);
    }).catch(error=>{if(!controller.signal.aborted)setError(reason(error));});
    return ()=>controller.abort();
  },[endpoint,query,refresh]);

  const search=find.trim().toLocaleLowerCase();
  const matches=summary?.changes.filter(item=>(group==='all'||item.group===group)&&
    (!search||[item.name,item.before?.path,item.after?.path].some(value=>value?.toLocaleLowerCase().includes(search))))??[];
  const change=matches.find(item=>item.key===selected)??matches[0];
  const activeKey=change?.key;

  useEffect(()=>{
    setDetail(null);setDetailError('');
    if(!query||!activeKey)return;
    const controller=new AbortController();
    void api<Detail>(endpoint+'/file?'+query+'&file='+encodeURIComponent(activeKey),{signal:controller.signal}).then(result=>{
      if(!controller.signal.aborted)setDetail(result);
    }).catch(error=>{if(!controller.signal.aborted)setDetailError(reason(error));});
    return ()=>controller.abort();
  },[endpoint,query,activeKey,refresh]);

  function showSource(version:ComparedVersion,file:string){
    onSource(version.id,version.workspace?file:legacyKeys[file]??file);
  }
  function select(which:'base'|'target',id:string){
    onSelection({...selection,[which]:id||null});
  }

  return <section className="version-comparison" aria-label="版本比较">
    <header className="version-comparison-header">
      <label>基准版本<select aria-label="基准版本" value={base??''} onChange={event=>select('base',event.target.value)}>
        <option value="">选择版本</option>{versions.map(item=><option key={item.id} value={item.id}>
          V{item.number} · {versionDate.format(new Date(item.created_at))}
        </option>)}</select></label>
      <button type="button" className="icon-button compare-swap" aria-label="交换版本" title="交换版本" disabled={!validPair}
        onClick={()=>onSelection({base:target,target:base})}><ArrowLeftRight size={17}/></button>
      <label>目标版本<select aria-label="目标版本" value={target??''} onChange={event=>select('target',event.target.value)}>
        <option value="">选择版本</option>{versions.map(item=><option key={item.id} value={item.id}>
          V{item.number} · {versionDate.format(new Date(item.created_at))}
        </option>)}</select></label>
    </header>
    {!validPair&&<p className="empty">{versions.length<2?'应用有两个版本后可比较。':'请选择两个不同的版本。'}</p>}
    {validPair&&!summary&&!error&&<p className="empty" role="status">正在比较版本…</p>}
    {error&&<p role="alert" className="error">{error} <button type="button" onClick={()=>setRefresh(value=>value+1)}>重试</button></p>}
    {summary&&summary.changes.length===0&&<p className="empty">这两个版本的源码和应用配置相同。</p>}
    {summary&&summary.changes.length>0&&<>
      <div className="comparison-filters">
        <label className="project-search"><Search size={15}/><span className="sr-only">搜索变更文件</span>
          <input type="search" placeholder="搜索变更文件" value={find} onChange={event=>setFind(event.target.value)}/></label>
        <select aria-label="变更类型" value={group} onChange={event=>setGroup(event.target.value as typeof group)}>
          <option value="all">全部变更</option><option value="source">源码</option><option value="config">应用配置</option></select>
        <span>{matches.length} 项变更</span>
      </div>
      {!matches.length&&<p className="empty">没有匹配的变更。</p>}
      {matches.length>0&&<div className="comparison-body">
        <nav className="comparison-files" aria-label="变更文件">
          {matches.map(item=><button type="button" key={item.key} aria-pressed={activeKey===item.key}
            onClick={()=>setSelected(item.key)}>
            <FileCode2 size={15}/><span><strong>{item.name}</strong>
              {item.change==='renamed'&&item.before&&<small>原路径 {item.before.path}</small>}</span>
            <small data-change={item.change}>{labels[item.change]}</small>
          </button>)}
        </nav>
        <section className="comparison-detail" aria-label="文件变更详情">
          {change&&<header><h2>{change.name}</h2>
            {change.group==='source'&&<div className="actions">
              {change.before&&<button type="button" onClick={()=>showSource(summary.base,change.before!.path)}>查看原文件</button>}
              {change.after&&<button type="button" onClick={()=>showSource(summary.target,change.after!.path)}>查看目标文件</button>}
            </div>}
            {detail?.group==='config'&&(detail.status==='large'||detail.truncated)&&<div className="actions">
              {detail.before&&<a href={exportUrl(summary.base.id)} download>下载基准版本</a>}
              {detail.after&&<a href={exportUrl(summary.target.id)} download>下载目标版本</a>}
            </div>}
          </header>}
          {detailError&&<p role="alert" className="error">{detailError}</p>}
          {!detail&&!detailError&&<p className="empty" role="status">正在读取文件差异…</p>}
          {detail?.status==='binary'&&<p className="empty">媒体文件 · {detail.before?byteSize(detail.before.bytes):'—'} → {detail.after?byteSize(detail.after.bytes):'—'}</p>}
          {detail?.status==='renamed'&&<p className="empty">从 {detail.before?.path} 移到 {detail.after?.path}，文件内容相同。</p>}
          {detail?.status==='large'&&<p className="empty">{detail.group==='source'?'此文件的差异超过预览范围，可打开对应版本的完整文件。':'差异超过预览范围，可下载对应版本查看完整配置。'}</p>}
          {detail?.status==='text'&&<><DiffTable hunks={detail.hunks}/>
            {detail.truncated&&<p className="comparison-notice" role="status">差异预览已截断。可打开对应版本查看完整内容。</p>}</>}
        </section>
      </div>}
    </>}
  </section>;
}
