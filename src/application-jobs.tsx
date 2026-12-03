import {useEffect,useRef,useState} from 'react';
import {CalendarClock,History,Play,RefreshCw} from 'lucide-react';
import {api,post,reason} from './requests';

type JobPhase='queued'|'running'|'succeeded'|'failed'|'skipped';
type JobRun={
  id:string;phase:JobPhase;trigger:'scheduled'|'manual';scheduled_at:string|null;requested_at:string;started_at:string|null;
  finished_at:string|null;version_number?:number;attempts:number;error:string|null;result?:unknown;
};
type Job={job_key:string;name:string;cron:string;time_zone:string;method:string;path:string;enabled:boolean;next_at:string|null;active:boolean;latest:JobRun|null};
type DraftJob={id:string;name:string;cron:string;timeZone:string;method:string;path:string};
type Inventory={jobs:Job[];published:boolean;paused:boolean;draftJobs:{version:number;jobs:DraftJob[]}|null};
const phases:Record<JobPhase,string>={queued:'已排队',running:'运行中',succeeded:'成功',failed:'失败',skipped:'已跳过'};
const busy=(run:JobRun|null)=>run?.phase==='running'||run?.phase==='queued';

function jobTime(value:string|null,zone:string){
  return value?new Intl.DateTimeFormat('zh-CN',{dateStyle:'short',timeStyle:'medium',timeZone:zone}).format(new Date(value)):'—';
}

export function ApplicationJobs({project,onCompose}:{project:string;onCompose:()=>void}){
  const endpoint='/api/projects/'+project+'/app-jobs';
  const [inventory,setInventory]=useState<Inventory|null>(null);
  const [selected,setSelected]=useState<string|null>(null);
  const [runs,setRuns]=useState<JobRun[]|null>(null);
  const [cursors,setCursors]=useState<string[]>([]);
  const [nextBefore,setNextBefore]=useState<string|null>(null);
  const [pending,setPending]=useState<string|null>(null);
  const [error,setError]=useState('');
  const [historyError,setHistoryError]=useState('');
  const [notice,setNotice]=useState('');
  const [revision,setRevision]=useState(0);
  const request=useRef<{job:string;key:string}|null>(null);
  const detail=inventory?.jobs.find(job=>job.job_key===selected);
  const before=cursors.at(-1);

  useEffect(()=>{
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>|undefined;
    async function load(){
      let interval=4000;
      try{
        const next=await api<Inventory>(endpoint,{signal:controller.signal});
        if(controller.signal.aborted)return;
        interval=next.jobs.some(job=>busy(job.latest))?1300:4000;
        setInventory(next);setError('');
      }catch(error){if(!controller.signal.aborted)setError(reason(error));}
      if(!controller.signal.aborted)timer=setTimeout(load,interval);
    }
    void load();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[endpoint,revision]);

  useEffect(()=>{
    if(!selected)return;
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>|undefined;
    async function load(){
      try{
        const result=await api<{runs:JobRun[];nextBefore:string|null}>(endpoint+'/'+selected+'/runs'+(before?'?before='+before:''),
          {signal:controller.signal});
        if(controller.signal.aborted)return;
        setRuns(result.runs);setNextBefore(result.nextBefore);setHistoryError('');
      }catch(error){if(!controller.signal.aborted)setHistoryError(reason(error));}
      if(!controller.signal.aborted&&!before)timer=setTimeout(load,2400);
    }
    void load();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[endpoint,selected,before,revision,detail?.latest?.phase]);

  function openHistory(job:Job){
    setRuns(null);setCursors([]);setNextBefore(null);setHistoryError('');setSelected(selected===job.job_key?null:job.job_key);
  }
  async function change(job:Job,action:'toggle'|'run'){
    setPending(job.job_key);setNotice('');setError('');
    const url=endpoint+'/'+job.job_key;
    try{
      if(action==='toggle'){
        await api(url,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled:!job.enabled})});
        setNotice(job.enabled?'已暂停后续执行':'已启用后台任务');
      }else{
        if(request.current?.job!==job.job_key)request.current={job:job.job_key,key:crypto.randomUUID()};
        await post(url+'/runs',{},request.current.key);
        request.current=null;
        setRuns(null);setCursors([]);setNextBefore(null);setSelected(job.job_key);setNotice('任务已入队');
      }
      setRevision(value=>value+1);
    }catch(error){setError(reason(error));}
    finally{setPending(null);}
  }

  const hasActive=inventory?.jobs.some(job=>busy(job.latest));
  return <section className="project-jobs-panel" aria-label="应用后台任务">
    <header className="data-panel-heading"><h2><CalendarClock size={17}/> 应用后台任务</h2>
      <button type="button" className="icon-button" aria-label="刷新后台任务" onClick={()=>setRevision(value=>value+1)}><RefreshCw size={16}/></button></header>
    {error&&<p className="error" role="alert">{error}</p>}
    {notice&&<p role="status" className="data-panel-notice">{notice}</p>}
    {inventory?.paused&&<p role="status" className="data-panel-notice">线上应用已暂停。恢复运行后，已启用的任务将从下一次计划时间继续。</p>}
    {!inventory&&!error&&<p className="empty" role="status">正在读取后台任务…</p>}
    {inventory?.draftJobs&&<div className="job-draft-list">
      <strong>工作台 V{inventory.draftJobs.version} 的计划</strong>
      <ul>{inventory.draftJobs.jobs.map(job=><li key={job.id}>
        <span>{job.name}</span><small>{job.cron} · {job.timeZone}</small>
      </li>)}</ul>
    </div>}
    {inventory?.jobs.length===0&&<div className="job-draft-list">
      <p>{inventory.draftJobs?'发布此版本后，后台任务会按计划运行。':'当前应用没有已发布的后台任务。'}</p>
      {!inventory.draftJobs&&<button type="button" onClick={onCompose}>在对话中创建</button>}
    </div>}
    {inventory?.jobs.map(job=><article className="app-job-card" key={job.job_key}>
      <header><h3>{job.name}</h3><span>{!job.active?'当前版本未启用':job.enabled?'已启用':'已暂停'}</span></header>
      <dl>
        <div><dt>计划</dt><dd>{job.cron} · {job.time_zone}</dd></div>
        <div><dt>下一次</dt><dd>{jobTime(job.next_at,job.time_zone)}</dd></div>
        <div><dt>最近一次</dt><dd>{job.latest?phases[job.latest.phase]+' · '+jobTime(job.latest.finished_at??job.latest.requested_at,job.time_zone):'暂无运行'}</dd></div>
      </dl>
      <div className="actions">
        <button type="button" aria-expanded={selected===job.job_key} onClick={()=>openHistory(job)}><History size={15}/>运行记录</button>
        {job.active&&<>
          <button type="button" disabled={pending!==null} onClick={()=>void change(job,'toggle')}>{job.enabled?'暂停':'启用'}</button>
          <button type="button" disabled={pending!==null||hasActive||inventory.paused} onClick={()=>void change(job,'run')}><Play size={15}/>手动运行</button>
        </>}
      </div>
      {selected===job.job_key&&<div className="app-job-history" aria-label="任务运行记录">
        {historyError&&<p role="alert" className="error">{historyError}</p>}
        {!runs&&!historyError&&<p role="status">正在读取运行记录…</p>}
        {runs?.length===0&&<p>还没有运行记录</p>}
        {runs&&runs.length>0&&<ol>{runs.map(run=><li key={run.id}>
          <div><strong>{phases[run.phase]}</strong><small>V{run.version_number} · {run.trigger==='manual'?'手动':'计划'}</small></div>
          <small>计划 {jobTime(run.scheduled_at,job.time_zone)} · 开始 {jobTime(run.started_at,job.time_zone)} · 结束 {jobTime(run.finished_at,job.time_zone)}</small>
          {run.error&&<p className="error">{run.error}</p>}
          {run.result!==undefined&&run.result!==null&&<details><summary>查看结果</summary><pre>{JSON.stringify(run.result,null,2)}</pre></details>}
        </li>)}</ol>}
        {runs&&((cursors.length>0)||nextBefore)&&<nav className="actions" aria-label="运行记录分页">
          <button type="button" disabled={!cursors.length} onClick={()=>{setRuns(null);setCursors(previous=>previous.slice(0,-1));}}>较新记录</button>
          <button type="button" disabled={!nextBefore} onClick={()=>{if(nextBefore){setRuns(null);setCursors(previous=>[...previous,nextBefore]);}}}>更早记录</button>
        </nav>}
      </div>}
    </article>)}
  </section>;
}
