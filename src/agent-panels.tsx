import {lazy,Suspense,useCallback,useEffect,useState} from 'react';
import type {FormEvent} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {CalendarClock, FileText, FolderOpen, Image as ImageIcon, Plug, Plus, Search, Video, X} from 'lucide-react';
import {api,post,reason,RequestError} from './requests';
import {ModelPicker,modelSelection} from './model-picker';
import type {ModelCatalog,ModelChoice} from './model-picker';
import {AgentTeamPicker} from './agent-team-picker';
import type {AgentTeam,TeamMode} from '../server/agent-team.mjs';
import {AttachmentSelection,isFolderResource,isImageResource,isVideoResource,resourceImageUrl,resourceVideoUrl,referenceLimit,UploadPicker,useAgentResources,useAttachmentUpload} from './agent-attachments';
import type {AgentResource,AgentResourceSelection} from './agent-attachments';
import {ConnectorDetails,connectorLabel} from './connector-details';
import type {Connector} from './connector-details';

type ProjectChoice={id:string;name:string};
const ScheduleProjectPicker=lazy(()=>import('./schedule-project-picker'));
type Schedule={
  id:string;name:string;project_id:string|null;project_name:string|null;prompt:string;workflow:'build'|'plan'|'ask'|'research'|'reminder';
  cron:string|null;time_zone:string;next_at:string|null;enabled:boolean;
  last_phase:string|null;last_error:string|null;
  connector_ids:string[];resource_ids:string[];
  model_profile:ModelChoice|null;
  agent_team:AgentTeam|null;
};
type Run={id:string;project_id:string|null;task_id:string|null;phase:string;scheduled_for:string;changed_at:string;error:string|null;model_profile:ModelChoice|null};
type Reminder={id:string;title:string;body:string;scheduled_for:string;delivered_at:string;read_at:string|null};
type Inbox={unread:number;reminders:Reminder[]};
type Frequency='once'|'daily'|'weekdays'|'cron';
const statuses:Record<string,string>={accepted:'已受理',planning:'规划中',awaiting_approval:'等待确认计划',generating:'生成中',
  building:'构建中',checking:'检查中',saving:'保存中',succeeded:'成功',failed:'失败',cancelled:'已停止',delivered:'已送达'};
const phase=(value:string|null)=>value?statuses[value]||value:'尚未运行';
const displayTime=(time:string)=>new Date(time).toLocaleString('zh-CN',{dateStyle:'medium',timeStyle:'short'});
const jsonPatch=(method:string,body:unknown):RequestInit=>({method,headers:{'content-type':'application/json'},body:JSON.stringify(body)});
const scheduleFrequencies:Record<Frequency,string>={once:'一次',daily:'每天',weekdays:'工作日',cron:'自定义 Cron'};

function scheduleFrequency(cron:string|null):{frequency:Frequency;time:string}{
  if(!cron)return {frequency:'once',time:'09:00'};
  const match=/^([0-5]?\d) ([01]?\d|2[0-3]) \* \* (\*|1-5)$/.exec(cron);
  if(!match)return {frequency:'cron',time:'09:00'};
  return {frequency:match[3]==='*'?'daily':'weekdays',time:match[2].padStart(2,'0')+':'+match[1].padStart(2,'0')};
}

export function AgentContext({connectors,selection,onConnectors,disabled=false}:{
  connectors:string[];selection:AgentResourceSelection;onConnectors:(ids:string[])=>void;disabled?:boolean;
}){
  const [open,setOpen]=useState(false);
  const [tab,setTab]=useState<'resources'|'connectors'>('resources');
  const count=connectors.length+selection.ids.length;
  return <><AttachmentSelection selection={selection}/><div className="agent-context-actions">
  <UploadPicker onFiles={selection.addFiles} disabled={disabled||selection.uploading||selection.ids.length>=referenceLimit}/>
  <UploadPicker folder label="上传文件夹" onFiles={items=>selection.addFiles(items,true)}
    disabled={disabled||selection.uploading||selection.ids.length>=referenceLimit}/>
  <Dialog.Root open={open} onOpenChange={setOpen}>
    <Dialog.Trigger asChild><button className="context-trigger" type="button" disabled={disabled||selection.uploading}>
      <Plug size={15}/>引用与连接器{count>0&&<span>{count}</span>}
    </button></Dialog.Trigger>
    <Dialog.Portal><Dialog.Overlay className="dialog-overlay"/>
      <Dialog.Content className="agent-dialog">
        <header><Dialog.Title>任务上下文</Dialog.Title><Dialog.Close asChild>
          <button type="button" className="icon-button" aria-label="关闭上下文"><X size={19}/></button>
        </Dialog.Close></header>
        <Dialog.Description>选择 Agent 在本次任务中可以读取的资料和工具。</Dialog.Description>
        <nav className="resource-tabs" aria-label="上下文类型">
          <button type="button" aria-pressed={tab==='resources'} onClick={()=>setTab('resources')}>资料</button>
          <button type="button" aria-pressed={tab==='connectors'} onClick={()=>setTab('connectors')}>连接器</button>
        </nav>
        {tab==='resources'?<AgentLibrary selected={selection.ids} onSelect={selection.setIds}/>:
          <Connectors selected={connectors} onSelect={onConnectors}/>}
        <footer><Dialog.Close asChild><button type="button" className="primary">完成</button></Dialog.Close></footer>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root></div></>;
}

export function Connectors({selected=[],onSelect}:{selected?:string[];onSelect?:(ids:string[])=>void}){
  const [items,setItems]=useState<Connector[]|null>(null);
  const [query,setQuery]=useState('');
  const [filter,setFilter]=useState<'all'|'connected'|'attention'>('all');
  const [detailId,setDetailId]=useState<string|null>(null);
  const [pending,setPending]=useState<string|null>(null);
  const [authorization,setAuthorization]=useState<{id:string;url:string}|null>(null);
  const [notice,setNotice]=useState('');
  const [error,setError]=useState('');
  const load=useCallback(async(signal?:AbortSignal)=>{
    try {
      const {connectors}=await api<{connectors:Connector[]}>('/api/agent/connectors',{signal});
      if(signal?.aborted)return;
      setItems(connectors);setError('');
      return connectors;
    }
    catch(e){if(!signal?.aborted)setError(reason(e));}
  },[]);
  useEffect(()=>{const controller=new AbortController();void load(controller.signal);return ()=>controller.abort();},[load]);
  useEffect(()=>{
    if(!authorization||typeof BroadcastChannel==='undefined')return;
    const channel=new BroadcastChannel('atoms-connector-authorization');
    channel.onmessage=event=>{
      if(event.data?.id!==authorization.id||!['connected','denied','failed'].includes(event.data?.status))return;
      setAuthorization(null);
      void load().then(items=>setNotice(items?.some(item=>item.id===authorization.id&&item.connected)?'连接器已连接。':
        event.data.status==='denied'?'已取消授权。':'授权未完成，可重新发起。'));
    };
    return ()=>channel.close();
  },[authorization,load]);
  async function update(item:Connector,connected:boolean){
    setPending(item.id);setError('');setNotice('');
    try {
      if(connected&&item.authorization==='oauth'){
        const {authorizationUrl}=await post<{authorizationUrl:string}>('/api/agent/connectors/'+item.id+'/authorization',{});
        setAuthorization({id:item.id,url:authorizationUrl});
        return;
      }
      const result=await api<{revocation?:string}>('/api/agent/connectors/'+item.id,jsonPatch('PUT',{connected}));
      if(!connected){
        onSelect?.(selected.filter(id=>id!==item.id));
        setAuthorization(current=>current?.id===item.id?null:current);
        setNotice(result.revocation==='unconfirmed'?'已在工作台断开。外部服务未确认撤销。':
          result.revocation==='not-configured'?'已在工作台断开。外部授权在提供方管理。':'连接器已断开。');
      }
      await load();
    }catch(e){setError(reason(e));}
    finally{setPending(null);}
  }
  const detail=items?.find(item=>item.id===detailId);
  const matches=items?.filter(item=>(item.name+' '+item.description).toLowerCase().includes(query.trim().toLowerCase())&&
    (filter==='all'||(filter==='connected'?item.connected:item.reauthorize||['unavailable','no_tools'].includes(item.health))));
  const authorizationActions=authorization&&<div className="actions" aria-label="连接器授权操作">
    <a href={authorization.url} target="_blank" rel="noreferrer">前往外部服务授权</a>
    <button type="button" onClick={()=>void load().then(items=>{
      if(items?.some(item=>item.id===authorization.id&&item.connected)){
        setAuthorization(null);setNotice('连接器已连接。');
      }
    })}>刷新连接状态</button>
  </div>;
  function connectionActions(item:Connector){
    if(!item.configured)return null;
    return <>
      <button type="button" disabled={pending!==null} onClick={()=>void update(item,!item.connected)}>
        {pending===item.id?'处理中…':item.connected?'断开':item.reauthorize?'重新授权':item.authorization==='oauth'?'授权连接':'连接'}</button>
      {item.reauthorize&&<button type="button" disabled={pending!==null} onClick={()=>void update(item,false)}>断开</button>}
    </>;
  }
  return <section className="connector-panel" aria-label="连接器">
    <div className="connector-filters">
      <label className="project-search"><Search size={15}/><span className="sr-only">搜索连接器</span>
        <input type="search" placeholder="搜索连接器" value={query} onChange={event=>setQuery(event.target.value)}/>
      </label>
      <select aria-label="筛选连接状态" value={filter} onChange={event=>setFilter(event.target.value as typeof filter)}>
        <option value="all">全部状态</option><option value="connected">已连接</option><option value="attention">需处理</option>
      </select>
    </div>
    {error&&<p className="error" role="alert">{error} <button type="button" onClick={()=>void load()}>重新加载</button></p>}
    {notice&&<p className="empty" role="status">{notice}</p>}
    {!detail&&authorizationActions}
    {!matches&&!error&&<p className="empty" role="status">正在读取连接器…</p>}
    {matches?.length===0&&<p className="empty">没有匹配的连接器</p>}
    <ul className="connector-grid">{matches?.map(item=><li key={item.id}>
      <div><span className="tile-icon"><Plug size={17}/></span><span><strong>{item.name}</strong><small>{item.description}</small>
        {item.allows_write&&<small>写入需逐次确认</small>}</span></div>
      <p className="connector-status" data-health={item.health}>{connectorLabel(item)}{item.toolCount>0&&' · '+item.toolCount+' 项工具'}</p>
      <footer>
        <button type="button" aria-label={'查看 '+item.name+' 详情'} onClick={()=>setDetailId(item.id)}>详情</button>
        {connectionActions(item)}
        {item.connected&&onSelect&&<label><input type="checkbox" checked={selected.includes(item.id)}
          disabled={selected.length>=3&&!selected.includes(item.id)} onChange={event=>onSelect(
            event.target.checked?[...selected,item.id]:selected.filter(id=>id!==item.id))}/>在任务中使用</label>}
      </footer>
    </li>)}</ul>
    {detail&&<ConnectorDetails key={detail.id} item={detail} pending={pending!==null} onClose={()=>setDetailId(null)} onChanged={()=>load()}
      actions={<>{connectionActions(detail)}{authorization?.id===detail.id&&authorizationActions}
        {error&&<p className="error" role="alert">{error}</p>}
        {notice&&<p className="empty" role="status">{notice}</p>}</>}/>}
  </section>;
}

export function AgentLibrary({selected=[],onSelect}:{selected?:string[];onSelect?:(ids:string[])=>void}){
  const [items,setItems]=useState<AgentResource[]|null>(null);
  const [search,setSearch]=useState('');
  const [adding,setAdding]=useState(false);
  const [saving,setSaving]=useState(false);
  const [name,setName]=useState('');
  const [content,setContent]=useState('');
  const [view,setView]=useState<(AgentResource&{content:string})|null>(null);
  const [error,setError]=useState('');
  const files=useAttachmentUpload();
  const endpoint='/api/agent/resources'+(search.trim()?'?q='+encodeURIComponent(search.trim()):'');
  const load=useCallback(async(signal?:AbortSignal)=>{
    try {
      const {resources}=await api<{resources:AgentResource[]}>(endpoint,{signal});
      if(!signal?.aborted){setItems(resources);setError('');}
    }
    catch(e){if(!signal?.aborted)setError(reason(e));}
  },[endpoint]);
  useEffect(()=>{
    const controller=new AbortController();
    const timer=setTimeout(()=>void load(controller.signal),endpoint.includes('?')?200:0);
    return ()=>{clearTimeout(timer);controller.abort();};
  },[load,endpoint]);
  function addToList(item:AgentResource){
    const matches=item.name.toLowerCase().includes(search.trim().toLowerCase());
    if(matches)setItems(rows=>[item,...(rows??[]).filter(row=>row.id!==item.id)].slice(0,100));
  }
  async function save(event:FormEvent<HTMLFormElement>){
    event.preventDefault();setSaving(true);
    try {
      const resource=await post<AgentResource>('/api/agent/resources',{name,content});
      addToList(resource);setName('');setContent('');setAdding(false);setError('');
    }catch(e){setError(reason(e));}
    finally{setSaving(false);}
  }
  async function read(id:string){
    if(view?.id===id){setView(null);return;}
    try {setView(await api('/api/agent/resources/'+id));setError('');}
    catch(e){setError(reason(e));}
  }
  return <section className="agent-library" aria-label="Agent 资料">
    {error&&<p className="error" role="alert">{error}</p>}
    {files.error&&<p className="error" role="alert">{files.error}</p>}
    {files.uploading&&<p role="status">正在上传附件…</p>}
    {files.notice&&<p role="status">{files.notice}</p>}
    <div className="agent-section-heading"><h2>资料</h2><div className="actions">
      {!onSelect&&<UploadPicker label="上传到资料库" disabled={files.uploading} onFiles={items=>void files.upload(items,referenceLimit,addToList)}/>}
      {!onSelect&&<UploadPicker folder label="上传文件夹到资料库" disabled={files.uploading}
        onFiles={items=>void files.upload(items,1,addToList,true)}/>}
      <button type="button" onClick={()=>setAdding(value=>!value)}><Plus size={15}/>{adding?'取消':'添加资料'}</button>
    </div></div>
    <label className="project-search"><Search size={15}/><span className="sr-only">搜索资料</span>
      <input type="search" placeholder="搜索资料" maxLength={100} value={search} onChange={event=>setSearch(event.target.value)}/>
    </label>
    {adding&&<form className="agent-form" onSubmit={save}>
      <label>资料名称<input required value={name} maxLength={100} onChange={event=>setName(event.target.value)}/></label>
      <label>文本内容<textarea required rows={5} value={content} maxLength={16000} onChange={event=>setContent(event.target.value)}/></label>
      <label className="file-upload">从文本文件导入<input type="file" accept=".txt,.md,.csv,.json" onChange={event=>{
        const file=event.target.files?.[0];
        if(!file)return;
        if(file.size>64000){setError('文件过大');return;}
        void file.text().then(value=>{
          if(value.length>16000||value.includes('\u0000')){setError('仅支持 16000 字以内的文本文件');return;}
          setContent(value);setName(file.name.slice(0,100));setError('');
        }).catch(()=>setError('无法读取文件'));
      }}/></label>
      <button className="primary" disabled={saving||!name.trim()||!content.trim()}>保存资料</button>
    </form>}
    {!items&&!error&&<p className="empty" role="status">正在读取资料…</p>}
    {items?.length===0&&<p className="empty">{search.trim()?'没有匹配的资料':'还没有资料'}</p>}
    <ul className="agent-resource-list">{items?.map(item=>{
      const image=isImageResource(item);
      const video=isVideoResource(item);
      const folder=isFolderResource(item);
      const Icon=image?ImageIcon:video?Video:folder?FolderOpen:FileText;
      return <li key={item.id}>
      <button type="button" aria-expanded={view?.id===item.id} onClick={()=>void read(item.id)}><Icon size={16}/>{item.name}</button>
      <span>{image?'截图':video?'视频':folder?`${item.import_info?.files??0} 份文件`:`${item.characters} 字`}</span>
      {onSelect&&<label><input type="checkbox" checked={selected.includes(item.id)}
        disabled={selected.length>=referenceLimit&&!selected.includes(item.id)} onChange={event=>onSelect(
          event.target.checked?[...selected,item.id]:selected.filter(id=>id!==item.id))}/>引用</label>}
      {view?.id===item.id&&(image?<figure className="resource-image"><img src={resourceImageUrl(item.id)} alt={item.name}/></figure>:
        video?<figure className="resource-image"><video controls playsInline preload="metadata" aria-label={item.name} src={resourceVideoUrl(item.id)}/>
          <figcaption><a href={'/api/agent/resources/'+item.id+'/download'} download>下载 WebM</a></figcaption></figure>:<>
        {view.import_info&&<div className="resource-preview-meta">
          <a href={'/api/agent/resources/'+item.id+'/download'} download>{folder?'下载目录 ZIP':'下载原文件'}</a>
          {view.import_info.truncated&&<small>提取内容已达到上限，原文件仍可下载。</small>}
        </div>}
        <pre>{view.content}</pre>
      </>)}
    </li>;})}</ul>
  </section>;
}

function ScheduleCard({item,onProject,onToggle,onEdit}:{item:Schedule;onProject:(id:string)=>void;onToggle:(item:Schedule)=>Promise<void>;onEdit:(item:Schedule)=>void}){
  const [runs,setRuns]=useState<Run[]|null>(null);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  async function history(){
    if(runs){setRuns(null);return;}
    try {setRuns((await api<{runs:Run[]}>('/api/agent/schedules/'+item.id+'/runs')).runs);setError('');}
    catch(e){setError(reason(e));}
  }
  async function toggle(){
    setBusy(true);
    try {await onToggle(item);setError('');}catch(e){setError(reason(e));}
    finally{setBusy(false);}
  }
  const {frequency,time}=scheduleFrequency(item.cron);
  return <article className="schedule-card">
    <header><div><h2>{item.name}</h2>{item.project_id&&<button type="button" onClick={()=>onProject(item.project_id!)}>{item.project_name}</button>}</div>
      <span>{item.enabled?'已启用':item.next_at?'已暂停':item.workflow==='reminder'&&item.last_phase==='delivered'?'已送达':'已触发'}</span></header>
    <p>{item.prompt}</p><p className="schedule-meta">
      {item.cron&&<span>{frequency==='cron'?item.cron:scheduleFrequencies[frequency]+' '+time} · {item.time_zone}</span>}
      {item.next_at&&<span>下次 {displayTime(item.next_at)}</span>}
      {item.model_profile&&<span title={item.model_profile.model}>模型 {item.model_profile.label}</span>}
      {item.agent_team&&<span>团队</span>}
      <span>上次结果 {phase(item.last_phase)}</span></p>
    {item.last_error&&<p className="error" role="status">{item.last_error}</p>}
    {error&&<p className="error" role="alert">{error}</p>}
    <div className="actions">
      <button type="button" onClick={()=>onEdit(item)}>编辑日程</button>
      {(item.next_at||item.cron)&&<button type="button" disabled={busy} onClick={()=>void toggle()}>{item.enabled?'暂停':'启用'}</button>}
      <button type="button" aria-expanded={runs!==null} onClick={()=>void history()}>运行记录</button>
    </div>
    {runs&&<ul className="schedule-runs">{runs.length===0?<li>暂无运行记录</li>:
      runs.map(run=><li key={run.id}>{displayTime(run.scheduled_for)} · {phase(run.phase)}
        {run.phase==='delivered'&&<span> · 送达于 {displayTime(run.changed_at)}</span>}
        {run.model_profile&&' · '+run.model_profile.label}{run.error&&' · '+run.error}
        {run.project_id&&run.task_id&&<a href={'/?project='+run.project_id+'&message='+run.task_id}>查看对话</a>}</li>)}</ul>}
  </article>;
}

function ReminderInbox({inbox,onRead}:{inbox:Inbox;onRead:(id:string)=>Promise<void>}){
  const [busy,setBusy]=useState<string|null>(null);
  const [error,setError]=useState('');
  async function read(id:string){
    setBusy(id);setError('');
    try{await onRead(id);}catch(error){setError(reason(error));}finally{setBusy(null);}
  }
  if(inbox.reminders.length===0)return null;
  return <section className="reminder-inbox" aria-label="提醒收件箱">
    <header><h2>提醒</h2><span role="status">{inbox.unread>0?inbox.unread+' 条未读':'已全部读完'}</span></header>
    {error&&<p role="alert" className="error">{error}</p>}
    <ul>{inbox.reminders.map(reminder=><li key={reminder.id} data-unread={!reminder.read_at}>
      <div><strong>{reminder.title}</strong><p>{reminder.body}</p>
        <small><time dateTime={reminder.delivered_at}>{displayTime(reminder.delivered_at)}</time></small></div>
      {reminder.read_at?<span>已读</span>:<button type="button" disabled={busy!==null} aria-label={'标为已读 '+reminder.title}
        onClick={()=>void read(reminder.id)}>标为已读</button>}
    </li>)}</ul>
  </section>;
}

export function SchedulePanel({projects,onProject,onUnread,models,reloadModels}:{
  projects:ProjectChoice[];onProject:(id:string)=>void;onUnread:(count:number)=>void;models:ModelCatalog|null;reloadModels:()=>void;
}){
  const [items,setItems]=useState<Schedule[]|null>(null);
  const [inbox,setInbox]=useState<Inbox|null>(null);
  const [show,setShow]=useState(false);
  const [frequency,setFrequency]=useState<Frequency>('once');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [connectors,setConnectors]=useState<string[]>([]);
  const resources=useAgentResources();
  const [editing,setEditing]=useState<Schedule|null>(null);
  const [model,setModel]=useState<ModelChoice|null>(null);
  const [modelChanged,setModelChanged]=useState(false);
  const [team,setTeam]=useState<TeamMode>('engineer');
  const [instruction,setInstruction]=useState('');
  const [workflow,setWorkflow]=useState<Schedule['workflow']>('build');
  const reminder=workflow==='reminder';
  const loadInbox=useCallback(async(signal?:AbortSignal)=>{
    const result=await api<Inbox>('/api/agent/reminders',{signal});
    if(signal?.aborted)return;
    setInbox(result);
    onUnread(result.unread);
  },[onUnread]);
  const load=useCallback(async(signal?:AbortSignal)=>{
    const {schedules}=await api<{schedules:Schedule[]}>('/api/agent/schedules',{signal});
    setItems(schedules);
  },[]);
  useEffect(()=>{
    const controller=new AbortController();
    const refresh=()=>void Promise.all([load(controller.signal),loadInbox(controller.signal)])
      .catch(error=>{if(!controller.signal.aborted)setError(reason(error));});
    refresh();
    const timer=setInterval(refresh,5000);
    return ()=>{clearInterval(timer);controller.abort();};
  },[load,loadInbox]);
  async function create(event:FormEvent<HTMLFormElement>){
    if(event.target!==event.currentTarget)return;
    event.preventDefault();
    if((!reminder&&resources.uploading)||busy)return;
    const data=new FormData(event.currentTarget);
    const projectId=data.get('projectId');
    if(!reminder&&(typeof projectId!=='string'||!projectId)){
      setError('请选择目标项目');
      return;
    }
    setBusy(true);setError('');
    try {
      const [hour,minute]=String(data.get('recurringTime')??'').split(':').map(Number);
      const cron=frequency==='once'?null:frequency==='cron'?data.get('cron'):
        [minute,hour,'*','*',frequency==='daily'?'*':'1-5'].join(' ');
      const body={name:data.get('name'),prompt:data.get('prompt'),workflow,cron,timeZone:String(data.get('timeZone')),
        runAt:frequency==='once'?new Date(String(data.get('runAt'))).toISOString():null,
        ...(reminder?{}:{projectId,teamMode:team,connectors,resources:resources.ids,
          ...(modelChanged?{model:modelSelection(model)}:{})})};
      if(editing)await api('/api/agent/schedules/'+editing.id,jsonPatch('PUT',body));else await post('/api/agent/schedules',body);
      await load();setShow(false);setEditing(null);setConnectors([]);resources.replace();
    }catch(e){setError(reason(e));if(e instanceof RequestError&&e.code==='MODEL_PROFILE_CHANGED')reloadModels();}
    finally{setBusy(false);}
  }
  async function toggle(item:Schedule){
    await api('/api/agent/schedules/'+item.id,jsonPatch('PATCH',{enabled:!item.enabled}));
    await load();
  }
  function edit(item:Schedule){
    setEditing(item);setFrequency(scheduleFrequency(item.cron).frequency);setConnectors(item.connector_ids);resources.replace(item.resource_ids);
    setModel(item.model_profile);setModelChanged(false);setShow(true);
    setInstruction(item.prompt);setTeam(item.agent_team?.mode??'engineer');
    setWorkflow(item.workflow);
  }
  function toggleForm(){
    setEditing(null);setFrequency('once');setConnectors([]);resources.replace();setModel(null);setModelChanged(false);setShow(value=>!value);
    setInstruction('');setTeam('engineer');
    setWorkflow(projects.length?'build':'reminder');
  }
  const localTime=editing?.next_at?new Date(editing.next_at):null;
  const localInput=localTime&&(+localTime>Date.now())?
    new Date(+localTime-localTime.getTimezoneOffset()*60_000).toISOString().slice(0,19):'';
  return <section className="dashboard-page">
    <header><h1>定时任务</h1><button className="primary" onClick={toggleForm}>
      <Plus size={16}/>{show?'关闭':'创建'}</button></header>
    {error&&<p className="error" role="alert">{error}</p>}
    {show&&<form key={editing?.id??'new'} className="agent-form schedule-form" onSubmit={create}>
      <label>任务名称<input name="name" required maxLength={80} defaultValue={editing?.name}/></label>
      <label>执行方式<select name="workflow" value={workflow} onChange={event=>setWorkflow(event.target.value as Schedule['workflow'])}>
        {(projects.length>0||editing?.project_id)&&<><option value="build">直接构建</option><option value="plan">先制定计划</option>
          <option value="ask">问答与查资料</option><option value="research">深度研究</option></>}
        <option value="reminder">站内提醒</option></select></label>
      {!reminder&&<Suspense fallback={<p role="status">正在读取项目选项…</p>}>
        <ScheduleProjectPicker initial={editing?.project_id?{id:editing.project_id,name:editing.project_name??'已选项目'}:projects[0]}
          disabled={busy}/></Suspense>}
      <label>{reminder?'提醒内容':'执行要求'}<textarea name="prompt" rows={3} required maxLength={8000} value={instruction}
        onChange={event=>setInstruction(event.target.value)} onPaste={reminder?undefined:resources.paste}/></label>
      {!reminder&&<><ModelPicker catalog={models} value={model} onChange={value=>{setModel(value);setModelChanged(true);}} disabled={busy} ariaLabel="定时任务模型"/>
        <AgentTeamPicker mode={team} prompt={instruction} onMode={setTeam} onPrompt={setInstruction} disabled={busy} research={workflow==='research'}/></>}
      <label>频率<select value={frequency} onChange={event=>setFrequency(event.target.value as Frequency)}>
        {Object.entries(scheduleFrequencies).map(([id,label])=><option value={id} key={id}>{label}</option>)}</select></label>
      {frequency!=='once'?<>
        {frequency==='cron'?<label>Cron 表达式<input name="cron" placeholder="0 9 * * 1-5" required maxLength={80} defaultValue={editing?.cron??''}/></label>:
          <label>执行时刻<input name="recurringTime" type="time" required defaultValue={scheduleFrequency(editing?.cron??null).time}/></label>}
        <label>时区<input name="timeZone" required maxLength={80} defaultValue={editing?.time_zone??Intl.DateTimeFormat().resolvedOptions().timeZone}/></label></>:
        <><input type="hidden" name="timeZone" value={Intl.DateTimeFormat().resolvedOptions().timeZone}/>
        <label>执行时间<input name="runAt" type="datetime-local" step={1} required defaultValue={localInput}/></label></>}
      {!reminder&&<div className="actions schedule-context"><AgentContext connectors={connectors} selection={resources} disabled={busy} onConnectors={setConnectors}/></div>}
      <button className="primary" disabled={busy||(!reminder&&resources.uploading)}>保存定时任务</button>
    </form>}
    {inbox&&<ReminderInbox inbox={inbox} onRead={async id=>{await post('/api/agent/reminders/'+id+'/read',{});await loadInbox();}}/>}
    {items?.length===0&&<div className="gallery-empty"><CalendarClock size={24}/><p>还没有定时任务</p></div>}
    {!items&&!error&&<p className="empty" role="status">正在读取定时任务…</p>}
    <div className="schedule-list">{items?.map(item=><ScheduleCard key={item.id} item={item} onProject={onProject} onToggle={toggle} onEdit={edit}/>)}</div>
  </section>;
}
