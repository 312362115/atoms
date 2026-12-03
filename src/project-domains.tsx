import {useEffect,useState} from 'react';
import {api,post,reason} from './requests';

type Method='cname'|'address';
type Domain={id:string;hostname:string;origin:string;state:'dns'|'tls'|'active';primary:boolean;
  failure:'ownership'|'routing'|'resolver'|'tls'|null;dns:{type:string;name:string;value:string}[]};
type DomainList={records:Domain[];methods:Method[];fallback:string};
const states={dns:'等待 DNS 验证',tls:'等待 HTTPS',active:'已连接'};
const failures={ownership:'尚未找到域名归属 TXT 记录。',routing:'域名还没有指向此发布入口。',
  resolver:'DNS 服务暂时无法查询。',tls:'DNS 已验证，等待入口提供受信任的证书。'};

export function ProjectDomains({project,published,onChange}:{project:string;published:boolean;onChange:()=>void}){
  const [records,setRecords]=useState<Domain[]>([]);
  const [methods,setMethods]=useState<Method[]>([]);
  const [routing,setRouting]=useState<Method>('cname');
  const [fallback,setFallback]=useState('');
  const [hostname,setHostname]=useState('');
  const [loading,setLoading]=useState(true);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const endpoint='/api/projects/'+project+'/domains';

  function show(data:DomainList){setRecords(data.records);setMethods(data.methods);setFallback(data.fallback);}
  useEffect(()=>{
    const controller=new AbortController();
    void api<DomainList>(endpoint,{signal:controller.signal}).then(data=>{
      if(controller.signal.aborted)return;
      show(data);if(data.methods[0])setRouting(data.methods[0]);
    }).catch(error=>{if(!controller.signal.aborted)setError(reason(error));}).finally(()=>{
      if(!controller.signal.aborted)setLoading(false);
    });
    return ()=>controller.abort();
  },[endpoint]);

  async function change(action:()=>Promise<unknown>,added=false){
    if(busy)return;
    setBusy(true);setError('');
    try{
      await action();show(await api<DomainList>(endpoint));
      if(added)setHostname('');
      onChange();
    }catch(error){setError(reason(error));}
    finally{setBusy(false);}
  }

  return <section className="release-domains" aria-label="自定义域名">
    <h2>自定义域名</h2>
    {fallback&&<p>平台地址 <a href={fallback} target="_blank" rel="noreferrer">{fallback}</a></p>}
    {loading&&<p role="status">正在读取域名…</p>}
    {error&&<p className="error" role="alert">{error}</p>}
    {published&&methods.length>0&&<form onSubmit={event=>{
      event.preventDefault();
      if(hostname.trim())void change(()=>post(endpoint,{hostname:hostname.trim(),routing}),true);
    }}>
      <label>域名<input value={hostname} disabled={busy} onChange={event=>setHostname(event.target.value)}
        placeholder="app.example.com" required maxLength={253} autoCapitalize="none"/></label>
      {methods.length>1&&<label>DNS 路由<select value={routing} disabled={busy}
        onChange={event=>setRouting(event.target.value as Method)}>
        {methods.map(method=><option key={method} value={method}>{method==='cname'?'CNAME':'A / AAAA'}</option>)}
      </select></label>}
      <button type="submit" disabled={busy||!hostname.trim()}>连接域名</button>
    </form>}
    {records.map(domain=><article key={domain.id} aria-label={domain.hostname}>
      <header>{domain.state==='active'&&published?<a href={domain.origin} target="_blank" rel="noreferrer">{domain.hostname}</a>:<strong>{domain.hostname}</strong>}
        <small>{domain.primary&&domain.state==='active'?'首选地址 · ':''}{states[domain.state]}</small></header>
      {domain.failure&&<p role="status">{failures[domain.failure]}</p>}
      <details open={domain.state!=='active'?true:undefined}>
        <summary>DNS 记录</summary>
        <dl>{domain.dns.map(item=><div key={item.type+item.value}><dt>{item.type} · {item.name}</dt><dd><code>{item.value}</code></dd></div>)}</dl>
      </details>
      <div className="actions">
        {published&&<button type="button" disabled={busy} onClick={()=>void change(()=>post(endpoint+'/'+domain.id+'/verify',{}))}>
          验证 DNS 与 HTTPS</button>}
        {published&&domain.state==='active'&&!domain.primary&&<button type="button" disabled={busy}
          onClick={()=>void change(()=>post(endpoint+'/'+domain.id+'/primary',{}))}>设为首选地址</button>}
        <button type="button" disabled={busy} onClick={()=>{
          if(window.confirm('断开 '+domain.hostname+' 与此项目的关联？'))void change(()=>api(endpoint+'/'+domain.id,{method:'DELETE'}));
        }}>断开域名</button>
      </div>
    </article>)}
    {!published&&records.length===0&&<p>首次发布后可连接域名。</p>}
  </section>;
}
