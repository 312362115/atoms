import {useCallback,useEffect,useRef,useState} from 'react';
import {diagnosticEntries,diagnosticLevels} from '../server/preview-diagnostics.mjs';
import type {DiagnosticEntry,DiagnosticLevel,DiagnosticReport} from '../server/preview-diagnostics.mjs';

export type ConsoleEntry=DiagnosticEntry & {page:string;id:number;at:number};
const storedLimit=120;
const batchLimit=36;
const empty:ConsoleEntry[]=[];
const clock=new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',second:'2-digit'});
const levelNames:Record<DiagnosticLevel,string>={debug:'调试',info:'信息',log:'日志',warn:'警告',error:'错误'};
const stages={compile:'编译',startup:'页面启动',interaction:'交互检查',appearance:'样式与媒体检查',runtime:'运行预览'};

type Pending={scope:string;entries:ConsoleEntry[];dropped:number;since:number;accepted:number;timer?:ReturnType<typeof setTimeout>};

export function usePreviewConsole(scope:string){
  const [archive,setArchive]=useState<{scope:string;entries:ConsoleEntry[];dropped:number}>({scope:'',entries:empty,dropped:0});
  const sequence=useRef(0);
  const pending=useRef<Pending|null>(null);
  const cleanup=useCallback((key:string)=>{
    if(pending.current?.scope!==key)return;
    clearTimeout(pending.current.timer);
    pending.current=null;
  },[]);
  useEffect(()=>()=>cleanup(scope),[scope,cleanup]);

  const receive=useCallback((page:string,value:unknown,missing=0)=>{
    if(!scope)return;
    const now=Date.now();
    if(pending.current?.scope!==scope){
      clearTimeout(pending.current?.timer);
      pending.current={scope,entries:[],dropped:0,since:now,accepted:0};
    }
    const buffer=pending.current;
    if(now-buffer.since>=1000){buffer.since=now;buffer.accepted=0;}
    const count=Array.isArray(value)?Math.min(value.length,100000):0;
    const limit=Math.min(batchLimit,60-buffer.accepted);
    const entries=limit>0?diagnosticEntries(value,limit):[];
    buffer.accepted+=Math.min(count,limit);
    buffer.dropped=Math.min(1000000,buffer.dropped+Math.max(0,count-limit)+Math.max(0,Math.min(100000,missing)));
    buffer.entries.push(...entries.map(entry=>({...entry,page,id:++sequence.current,at:now})));
    if(buffer.timer!==undefined||(!buffer.entries.length&&!buffer.dropped))return;
    buffer.timer=setTimeout(()=>{
      if(pending.current!==buffer)return;
      const batch=buffer.entries.splice(0),dropped=buffer.dropped;
      buffer.dropped=0;buffer.timer=undefined;
      setArchive(previous=>{
        const carried=previous.scope===scope?previous.entries:empty;
        const total=carried.length+batch.length;
        return {scope,entries:[...carried,...batch].slice(-storedLimit),
          dropped:(previous.scope===scope?previous.dropped:0)+dropped+Math.max(0,total-storedLimit)};
      });
    },90);
  },[scope]);

  const clear=useCallback(()=>{cleanup(scope);setArchive({scope,entries:empty,dropped:0});},[cleanup,scope]);
  return {entries:archive.scope===scope?archive.entries:empty,dropped:archive.scope===scope?archive.dropped:0,receive,clear};
}

export function PreviewConsole({entries,dropped,busy,editable,onClear,onRepair}:{
  entries:ConsoleEntry[];dropped:number;busy:boolean;editable:boolean;onClear:()=>void;
  onRepair:(page:string,entries:DiagnosticEntry[])=>void;
}){
  const [level,setLevel]=useState('all');
  const [page,setPage]=useState('all');
  const [notice,setNotice]=useState('');
  const pages=[...new Set(entries.map(entry=>entry.page))].sort();
  const selectedPage=pages.includes(page)?page:'all';
  const visible=entries.filter(entry=>(level==='all'||entry.level===level)&&(selectedPage==='all'||entry.page===selectedPage));
  const lastProblem=visible.filter(entry=>entry.level==='error').at(-1)??visible.filter(entry=>entry.level==='warn').at(-1);
  const issue=lastProblem?visible.filter(entry=>entry.page===lastProblem.page&&['error','warn'].includes(entry.level)).slice(-8):[];
  async function copy(){
    try{await navigator.clipboard.writeText(visible.map(entry=>
      '['+levelNames[entry.level]+'] '+entry.page+' '+entry.message).join('\n'));setNotice('已复制当前日志');}
    catch{setNotice('复制失败，请选中文字后复制。');}
  }
  return <section className="preview-console" aria-label="预览控制台">
    <div className="console-controls">
      <label className="sr-only" htmlFor="console-level">日志级别</label>
      <select id="console-level" value={level} onChange={event=>setLevel(event.target.value)}><option value="all">所有级别</option>
        {diagnosticLevels.map(item=><option key={item} value={item}>{levelNames[item]}</option>)}</select>
      <label className="sr-only" htmlFor="console-page">日志页面</label>
      <select id="console-page" value={selectedPage} onChange={event=>setPage(event.target.value)}><option value="all">全部页面</option>
        {pages.map(item=><option key={item}>{item}</option>)}</select>
      <div className="actions">
        <button type="button" disabled={!visible.length} onClick={()=>void copy()}>复制日志</button>
        <button type="button" disabled={!entries.length&&!dropped} onClick={()=>{onClear();setNotice('');}}>清空</button>
        {lastProblem&&<button type="button" className="primary" disabled={busy||!editable}
          onClick={()=>onRepair(lastProblem.page,issue)}>修复预览问题</button>}
      </div>
    </div>
    {notice&&<p role="status">{notice}</p>}
    {dropped>0&&<p className="console-notice">{dropped} 条较早或超频日志已省略。</p>}
    {visible.length?<ol className="console-lines" aria-label="预览日志" tabIndex={0}>{visible.map(entry=><li key={entry.id} data-level={entry.level}>
      <time dateTime={new Date(entry.at).toISOString()}>{clock.format(entry.at)}</time><span className="console-level">{levelNames[entry.level]}</span>
      <code title={entry.line?'预览脚本位置 '+entry.line+(entry.column?':'+entry.column:''):entry.page}>{entry.page}</code>
      <span>{entry.message}{entry.line&&<small> · {entry.line}{entry.column?':'+entry.column:''}</small>}</span>
    </li>)}</ol>:<p className="console-notice">{entries.length?'没有符合筛选条件的日志。':'还没有预览日志。'}</p>}
  </section>;
}

export function IssueDetails({issue,canResolve,onResolve}:{issue:DiagnosticReport;canResolve:boolean;onResolve?:()=>void}){
  return <details className="issue-details">
    <summary>问题详情 · {stages[issue.stage]} · {issue.path}</summary>
    <ul aria-label="检查日志">{issue.entries.map((entry,index)=><li key={index} data-level={entry.level}>
      <code>{entry.message}</code>{entry.line&&<small> · 预览脚本 {entry.line}{entry.column?':'+entry.column:''}</small>}
    </li>)}</ul>
    {onResolve&&<button type="button" disabled={!canResolve} onClick={onResolve}>修复构建问题</button>}
  </details>;
}
