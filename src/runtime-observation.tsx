import {useEffect,useState} from 'react';
import {api,reason} from './requests';

type Failure={id:string;number:number;generation:number;happened_at:string;operation:'read'|'save'|'page'|'route';
  status:number;code:string;method:string|null;path:string|null;duration_ms:number};
type Observation={summary:{requests:number;failures:number;rejected:number;average_ms:number|null};failures:Failure[];synchronized:boolean};
const names={page:'打开应用',route:'业务路由',read:'读取数据',save:'保存数据'};
const diagnoses:Record<string,string>={APP_ROUTE_RESULT_INVALID:'业务接口返回格式错误',APP_RUNTIME_OUTPUT:'应用返回数据无效',
  APP_RUNNER_UNAVAILABLE:'运行器暂不可用',APP_EXECUTION_FAILED:'隔离后端执行失败',APP_RUNTIME_CAPACITY:'运行请求暂时过多'};
const timestamp=new Intl.DateTimeFormat('zh-CN',{dateStyle:'short',timeStyle:'medium'});
const displayTarget=(item:Failure)=>item.method&&item.path?`${item.method} ${item.path}`:names[item.operation];

export function RuntimeObservation({project,published,onInvestigate}:{project:string;published:boolean;onInvestigate:(draft:string)=>void}){
  const [scope,setScope]=useState<'all'|'current'>(published?'current':'all');
  const [refresh,setRefresh]=useState(0);
  const [data,setData]=useState<Observation|null>(null);
  const [error,setError]=useState('');
  const filter=published?scope:'all';
  useEffect(()=>{
    const controller=new AbortController();
    setData(null);setError('');
    void api<Observation>('/api/projects/'+project+'/runtime-observation?scope='+filter,{signal:controller.signal}).then(result=>{
      if(!controller.signal.aborted)setData(result);
    }).catch(error=>{if(!controller.signal.aborted)setError(reason(error));});
    return ()=>controller.abort();
  },[project,filter,refresh]);

  return <section className="release-runtime" aria-label="线上运行诊断">
    <div className="runtime-controls">
      <label>发布范围<select value={filter} onChange={event=>setScope(event.target.value as typeof scope)}>
        {published&&<option value="current">当前发布代次</option>}
        <option value="all">全部发布代次</option>
      </select></label>
      <button type="button" disabled={!data&&!error} onClick={()=>setRefresh(number=>number+1)}>刷新运行诊断</button>
    </div>
    {error&&<p className="error" role="alert">{error}</p>}
    {!data&&!error&&<p role="status">正在读取线上请求…</p>}
    {data&&<>
      {!data.synchronized&&<p role="status">部分最新记录正在等待写入。</p>}
      <h2>最近 60 分钟</h2>
      <dl className="runtime-metrics">
        <div><dt>已完成请求</dt><dd>{data.summary.requests}</dd></div>
        <div><dt>应用故障</dt><dd>{data.summary.failures}</dd></div>
        <div><dt>已拒请求</dt><dd>{data.summary.rejected}</dd></div>
        <div><dt>平均耗时</dt><dd>{data.summary.average_ms===null?'—':`${data.summary.average_ms} ms`}</dd></div>
      </dl>
      <h2>最近故障样本</h2>
      {data.failures.length?data.failures.map(item=><article className="runtime-failure" key={item.id} aria-label={`请求 ${item.id}`}>
        <div><strong>{diagnoses[item.code]??'线上请求失败'}</strong><small>{displayTarget(item)} · HTTP {item.status} · {item.duration_ms} ms</small></div>
        <small>V{item.number} · 发布代次 {item.generation} · <time dateTime={item.happened_at}>{timestamp.format(new Date(item.happened_at))}</time></small>
        <code>{item.id}</code>
        <button type="button" onClick={()=>onInvestigate(`排查线上 V${item.number}（发布代次 ${item.generation}）的${displayTarget(item)}。`+
          `故障代码 ${item.code}，HTTP ${item.status}，请求 ID ${item.id}。请检查业务处理和返回格式，保持已有应用数据。`)}>起草修复需求</button>
      </article>):<p className="empty">最近 7 天暂无该范围的故障样本。</p>}
    </>}
  </section>;
}
