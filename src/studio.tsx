import { lazy,Suspense,useCallback,useEffect,useMemo,useRef,useState } from 'react';
import type { FormEvent,SetStateAction } from 'react';
import { Activity as ActivityIcon, ArrowLeft, ArrowUp, ArrowUpRight, Box, Calculator, CalendarClock, Code2, Compass, Copy, Cpu, Database, Download, Eye, FileCode2, GitFork,
  FolderOpen, History, House, Layers3, LogOut, Monitor, PanelLeftClose, PanelLeftOpen,
  MousePointer2, Palette, Plus, RefreshCw, Smartphone, Star, Terminal, Thermometer, Workflow } from 'lucide-react';
import {api,post,reason,RequestError,validId} from './requests';
import {closePreview,Preview,requestPreview} from './app-preview';
import type {Artifact} from './app-preview';
import {Logo} from './workbench-logo';
import {emptyComposerDraft,useComposerDraft} from './composer-draft';
import type {ComposerExample,ComposerMode} from './composer-draft';
import {AgentContext, AgentLibrary, Connectors, SchedulePanel} from './agent-panels';
import {referenceLimit,useAgentResources} from './agent-attachments';
import type {AgentResource} from './agent-attachments';
import {ProjectFollowups} from './project-followups';
import type {Followup} from './project-followups';
import {ProjectRemixDialog} from './project-remix';
import type {RemixOrigin,RemixSelection,RemixTarget} from './project-remix';
import {githubUrl,ProjectImportDialog} from './project-import';
import type {PublishedProject} from './published-app';
import type {OrganizedProject,OrganizationChange} from './project-organization';
import type {InitialDataSelection} from './initial-release-data';
import type {Release,ReleaseOperation} from './release-history';
import type {ImportOrigin,ImportSelection,RepositoryUpdate} from './project-import';
import {ProjectDataPanel} from './project-data';
import {VersionComparison} from './version-comparison';
import type {CompareSelection} from './version-comparison';
import {StarterGallery} from './template-library';
import type {TemplateTrial} from './template-library';
import {ApplicationJobs} from './application-jobs';
import {ProjectStoragePanel} from './project-storage';
import {ProjectMessages,followupMessageStatus} from './project-messages';
import type {ConversationFocus} from './project-messages';
import {groupEdits,sameVisualTarget,targetLimit,validVisualDraft,visualKind,VisualEditorPanel,withinDraftLimits} from './visual-editor';
import type {VisualChanges,VisualDraftGroup,VisualSelection} from './visual-editor';
import {VisualMediaPicker} from './visual-media';
import type {VisualMedia} from './visual-media';
import {VisualIconPicker} from './visual-icon-picker';
import {MediaRemakeDialog} from './media-remake';
import type {MediaCapture,MediaSource} from './media-remake';
import {IssueDetails,PreviewConsole,usePreviewConsole} from './preview-console';
import type {DiagnosticEntry,DiagnosticReport} from '../server/preview-diagnostics.mjs';
import {ModelPicker,modelSelection,savedModelChoice,saveModelChoice,useModelCatalog} from './model-picker';
import {ModelRequestHistory} from './model-request-history';
import type {ModelRequests} from './model-request-history';
import {RaceModeButton,RacePanel,RaceSettings} from './race-mode';
import type {RaceOptions} from './race-mode';
import type {ModelChoice} from './model-picker';
import {AgentTeamPicker,savedTeamMode,saveTeamMode} from './agent-team-picker';
import {agentRoles} from '../server/agent-team.mjs';
import type {AgentId,AgentTeam,TeamMode} from '../server/agent-team.mjs';
import {ResearchReportPanel} from './research-report';
import type {ResearchReport} from './research-report';
import {ThemeLibrary} from './theme-library';
import type {ThemeSnapshot} from '../server/theme-contract.mjs';

const GitHubPush=lazy(()=>import('./github-push').then(module=>({default:module.GitHubPush})));
const GitHubRepository=lazy(()=>import('./github-repository').then(module=>({default:module.GitHubRepository})));
const ProjectDomains=lazy(()=>import('./project-domains').then(module=>({default:module.ProjectDomains})));
const HostedAddressControl=lazy(()=>import('./hosted-address'));
const RuntimeObservation=lazy(()=>import('./runtime-observation').then(module=>({default:module.RuntimeObservation})));
const InitialReleaseData=lazy(()=>import('./initial-release-data'));
const ReleaseHistoryList=lazy(()=>import('./release-history'));
const ProjectOrganization=lazy(()=>import('./project-organization'));
const ModelConnection=lazy(()=>import('./model-connection'));
const OperationStatus=lazy(()=>import('./operation-status'));
const PublishedDiscovery=lazy(()=>import('./published-discovery'));

type ProjectRow=OrganizedProject;
type Folder={id:string;name:string};
type Example=ComposerExample;
type WorkflowMode=ComposerMode;
type TaskPlan={title:string;summary:string;steps:string[];questions:string[];consult?:AgentId[]};
type Version = { id: string; number: number; artifact_hash: string; restored_from: string | null;
  restored_from_number:number|null; source_task:string; was_published:boolean;created_at:string;prompt:string|null;
  has_thumbnail:boolean;kind:string;github_revision:string|null };
type TaskEvent = { seq:string; phase:string; created_at:string;agent:AgentId|null;detail:string|null };
type SpecialistReply={agent:AgentId;purpose:'consult'|'answer';answer:string};
type ToolEvent={id:string;connector_id:string;tool:string;status:'running'|'completed'|'failed'};
type ConnectorDecision='approve'|'decline';
type ConnectorApproval={id:string;name:string;tool:string;destination:string;arguments:Record<string,unknown>;expires_at:string};
type ConnectorAction={id:string;connector_name:string;tool:string;status:string};
type PlanFeedback={id:string;body:string;created_at:string};
type Task = { id: string; kind: string; phase: string; prompt: string | null; target_version:string|null;
  error: string | null; error_code:string|null;failed_phase:string|null; retry_of:string|null; output_version:string|null;
  base_version:string|null;diagnostic:DiagnosticReport|null;issue_repair:boolean;
  model_profile:ModelChoice|null;
  agent_team:AgentTeam|null;active_agent:AgentId|null;specialist_replies:SpecialistReply[];
  research_report:ResearchReport|null;research_resource_id:string|null;
  workflow:WorkflowMode;plan:TaskPlan|null;plan_approved_at:string|null;connector_ids:string[];resources:{id:string;name:string}[];answer:string|null;
  answer_preview:{agent:AgentId|null;text:string}|null;
  pending_action:ConnectorApproval|null;retry_blocked:boolean;feedbacks:PlanFeedback[];visual_edit:boolean;theme_edit:boolean };
type ConversationWindow={tasks:Task[];hasOlder:boolean;hasNewer:boolean;focus:ConversationFocus|null};
type ReleaseHistory = {releases:Release[]; nextReleaseBefore:number|null};
type ReleaseTask = Task & {kind:ReleaseOperation;target_version_number:number|null};
type Project = ProjectRow & ReleaseHistory & {tasks:Task[];versions:Version[];releaseUrl:string;platformUrl:string;releaseTask:ReleaseTask|null;
  followups:Followup[];remixOrigin:RemixOrigin|null;importOrigin:ImportOrigin|null;
  templateOrigin:{template_id:string;template_name:string}|null;hasOlderTasks:boolean;githubOrigin:ImportOrigin['github'];
  githubPushEnabled:boolean;githubCreateEnabled:boolean;domainsEnabled:boolean};
export type Bootstrap = {mode: 'studio'; projects: ProjectRow[]; folders:Folder[]} |
  {mode:'published'; project:PublishedProject};
const phases: Record<string,string> = {queued:'排队中',accepted:'已受理',planning:'规划中',awaiting_approval:'等待确认计划',approved:'计划已确认',
  tool_approval_required:'等待确认写入',tool_approved:'已同意写入',tool_declined:'已拒绝写入',tool_executing:'正在写入',tool_completed:'外部写入已确认',
  plan_revision:'已反馈计划',consulting:'提供专业意见',answering:'回答问题',handoff:'已交接',researching:'检索和整理来源',generating:'生成中',building:'构建中',checking:'检查中',repairing:'修复候选',saving:'保存中',cancelling:'正在停止',succeeded:'成功',failed:'失败',cancelled:'已停止'};
const terminal = new Set(['succeeded','failed','cancelled']);
const examples:Record<Example,string> = {
  budget:'做一个中文活动预算台。每行有名称、分类、数量、单价和小计，支持新增、编辑、删除。人民币先逐行舍入到分，再汇总。空值按零，无效输入提示并沿用上次有效值。编辑自动保存，刷新后读回，手机使用卡片布局。',
  temperature:'做一个中文摄氏转华氏换算器。提供温度输入框、换算按钮和华氏结果。0 ℃ 应得到 32 ℉，支持负数和小数，提示无效输入。使用纯前端运行。',
};
const templates = [
  {id:'budget',title:'活动预算台',description:'计算明细和总价，自动保存预算。',icon:Calculator},
  {id:'temperature',title:'温度换算器',description:'将摄氏温度换算为华氏温度。',icon:Thermometer},
] as const;
const files = [
  {key:'html',name:'index.html'}, {key:'css',name:'style.css'},
  {key:'js',name:'app.js'}, {key:'backend',name:'backend.mjs'},
] as const;
type SourceChanges=Record<string,string|null>;
type SourceNode={name:string;path:string;file?:string;children:SourceNode[]};
type DashboardView = 'home'|'projects'|'resources'|'schedule';
const dashboardLocation=(url:URL):DashboardView=>{
  const view=url.searchParams.get('view');
  return view==='projects'||view==='resources'||view==='schedule'?view:'home';
};
const operations:Record<string,string>={build:'构建',edit:'代码改动',restore:'工作台恢复',remix:'Remix',import:'导入项目',publish:'发布',rollback:'线上回滚',unpublish:'下线',race:'多模型竞赛','race-apply':'采用竞赛方案'};
const dateTime=new Intl.DateTimeFormat('zh-CN',{dateStyle:'short',timeStyle:'medium'});
const timestamp=(value:string)=>dateTime.format(new Date(value));
const projectExport=(project:string,version:string)=>'/api/projects/'+project+'/versions/'+version+'/export.zip';

function ProjectGallery({projects,onOpen,onCreate,folders=[],onUpdate,onManage,showPublished=false,onRemix,remixDisabled=false}:{
  projects:ProjectRow[];onOpen:(id:string)=>void;onCreate:()=>void;folders?:Folder[];
  onUpdate?:(id:string,change:{favorite?:boolean;folderId?:string|null})=>void;showPublished?:boolean;
  onManage?:(row:ProjectRow)=>void;
  onRemix?:(selection:RemixSelection)=>void;remixDisabled?:boolean;
}) {
  return <section className="project-gallery" aria-label="项目列表">
    {!projects.length?<div className="gallery-empty"><FolderOpen size={22}/><p>还没有项目</p>
      <button onClick={onCreate}>写下第一个需求 <ArrowUpRight size={14}/></button></div>:
      <ul className="project-list">{projects.map(row=>{
        const publishedVersion=row.published_version;
        const thumb=showPublished?(row.published_thumbnail&&publishedVersion):(row.current_thumbnail&&row.current_version);
        return <li key={row.id}>
        <button className="project-tile" onClick={()=>onOpen(row.id)} title={row.name}>
          <span aria-hidden="true" className="project-thumbnail">{thumb?<img loading="lazy" alt=""
            src={'/api/projects/'+row.id+'/versions/'+thumb+'/thumbnail'}/>:<Layers3 size={32}/>}</span>
          <span className="project-caption"><span className="project-text"><strong>{row.name}</strong>
            {row.updated_at&&<time dateTime={row.updated_at}>{timestamp(row.updated_at)}</time>}</span>
          <span className="project-state" data-live={Boolean(row.published_version&&!row.published_paused_at)}>{row.published_version?
            (row.published_paused_at?'已暂停':'已发布'):
            row.latest_phase?phases[row.latest_phase]||row.latest_phase:row.current_version?'可预览':'未发布'}</span>
          <ArrowUpRight size={15} className="tile-arrow"/></span>
        </button>
        {showPublished&&publishedVersion&&onRemix&&<div className="project-tile-actions">
          {row.releaseUrl&&<a href={row.releaseUrl} target="_blank" rel="noreferrer">打开线上应用 <ArrowUpRight size={14}/></a>}
          <button type="button" disabled={remixDisabled} aria-label={'Remix '+row.name} onClick={()=>onRemix({projectId:row.id,
            versionId:publishedVersion,selection:'published'})}><GitFork size={14}/> Remix</button>
        </div>}
        {(onUpdate||onManage)&&<div className="project-tile-actions">{onUpdate&&<><button className="icon-button" aria-pressed={row.favorite}
          aria-label={row.favorite?'取消收藏':'收藏项目'} onClick={()=>onUpdate(row.id,{favorite:!row.favorite})}>
          <Star size={16} fill={row.favorite?'currentColor':'none'}/></button>
          {folders.length>0&&<select aria-label="移动到文件夹" value={row.folder_id||''}
            onChange={event=>onUpdate(row.id,{folderId:event.target.value||null})}>
            <option value="">无文件夹</option>{folders.map(folder=><option key={folder.id} value={folder.id}>{folder.name}</option>)}
          </select>}</>}
          {onManage&&<button className="icon-button project-manage-button" type="button"
            title="项目操作" aria-label={'项目操作 '+row.name} onClick={()=>onManage(row)}>…</button>}
        </div>}
      </li>;})}</ul>}
  </section>;
}

function sourceTree(paths:{key:string;name:string}[]){
  const root:SourceNode={name:'',path:'',children:[]};
  for(const {key,name} of paths){
    let parent=root;
    const parts=name.split('/');
    for(const [index,part] of parts.entries()){
      const path=parts.slice(0,index+1).join('/');
      const existing=parent.children.find(node=>node.path===path);
      if(existing){parent=existing;continue;}
      const node:SourceNode={name:part,path,children:[],...(index===parts.length-1?{file:key}:{})};
      parent.children.push(node);
      parent=node;
    }
  }
  return root.children;
}

function SourcePanel({artifact,source,onSelect,locked,onSave,exportUrl}:{artifact:Artifact;source:string;onSelect:(file:string)=>void;
  locked:boolean;onSave:(source:SourceChanges)=>Promise<boolean>;exportUrl:string}) {
  const [feedback,setFeedback]=useState('');
  const [editing,setEditing]=useState(false);
  const [drafts,setDrafts]=useState<SourceChanges>({});
  const [newPath,setNewPath]=useState('');
  const workspace=artifact.artifact.workspace;
  const entrypoints=workspace?new Set([workspace.entries,...Object.values(workspace.pages??{})].flatMap(page=>Object.values(page))):null;
  const original:Record<string,string>=workspace?.files??Object.fromEntries(files.filter(file=>file.key!=='backend'||artifact.artifact.backend)
    .map(file=>[file.key,artifact.artifact[file.key]??'']));
  const labels:Record<string,string>=workspace?{}:Object.fromEntries(files.map(file=>[file.key,file.name]));
  const visible={...original,...drafts};
  const paths=Object.keys(visible).filter(path=>visible[path]!==null).sort();
  const selected=paths.includes(source)?source:workspace?.entries.html??'html';
  const name=labels[selected]??selected;
  const code=original[selected]??'';
  const content=visible[selected]??'';
  const image=/\.(?:png|jpe?g|gif|webp)$/.test(selected);
  const video=selected.match(/\.(webm|mp4)$/)?.[1];
  const changes=Object.fromEntries(Object.entries(drafts).filter(([path,value])=>value===null?Object.hasOwn(original,path):value!==original[path]));
  function choose(path:string){setFeedback('');onSelect(path);}
  function renderTree(nodes:SourceNode[]){
    return nodes.map(node=>node.file?<button key={node.path} title={node.path} aria-pressed={node.file===selected}
      onClick={()=>choose(node.file!)}><FileCode2 size={15}/><span>{node.name}</span></button>:
      <details open key={node.path}><summary title={node.path}><FolderOpen size={15}/><span>{node.name}</span>
        {Object.keys(original).some(path=>path.startsWith(node.path+'/'))&&
          <a className="source-folder-download" href={exportUrl+'?folder='+encodeURIComponent(node.path)} download
            aria-label={'下载文件夹 '+node.path} title="下载文件夹" onClick={event=>event.stopPropagation()}><Download size={14}/></a>}
        </summary>
        <div>{renderTree(node.children)}</div></details>);
  }
  function addFile(){
    const path=newPath.trim();
    if(path.length>160||!path.split('/').every(part=>/^[\w-][\w.-]{0,63}$/.test(part))||
      !/\.(?:html|mjs|js|jsx|ts|tsx|py|css|json|md|txt|ya?ml|svg|png|jpe?g|webp|gif|webm|mp4)$/.test(path)||
      paths.some(item=>item.toLowerCase()===path.toLowerCase())){
      setFeedback('输入可用且未重复的项目相对路径');return;
    }
    setDrafts(previous=>({...previous,[path]:''}));
    setNewPath('');
    choose(path);
  }
  async function copy(){
    try {await navigator.clipboard.writeText(content);setFeedback('已复制');}
    catch {setFeedback('复制失败，请选中文本后手动复制');}
  }
  function download(){
    let blob:Blob;
    try {blob=new Blob([image||video?Uint8Array.from(atob(content),character=>character.charCodeAt(0)):content]);}
    catch {setFeedback('媒体内容不是有效的 Base64');return;}
    const url=URL.createObjectURL(blob);
    const anchor=document.createElement('a');anchor.href=url;anchor.download=name.split('/').pop()??name;anchor.click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  async function save(){
    setFeedback('');
    if(await onSave(changes)){setEditing(false);setDrafts({});setNewPath('');setFeedback('已提交构建检查');}
  }
  return <section className="source-panel" aria-label="项目源码">
    <nav className="file-list" aria-label="版本文件"><h2>文件</h2>
      {renderTree(sourceTree(paths.map(key=>({key,name:labels[key]??key}))))}
      {editing&&workspace&&<div className="source-add"><input aria-label="新文件路径" value={newPath} maxLength={160}
        placeholder="src/feature.ts" onChange={event=>setNewPath(event.target.value)} onKeyDown={event=>{
          if(event.key==='Enter'){event.preventDefault();addFile();}
        }}/><button onClick={addFile} disabled={!newPath.trim()}>新建文件</button></div>}
      <a className="source-project-download" href={exportUrl} download><Download size={15}/>下载项目</a>
    </nav>
    <div className="source-file"><header><span>{name}</span>
      <span className="source-version" title={artifact.artifact.toolchain?.image}>V{artifact.number}
        {artifact.artifact.toolchain?' · '+artifact.artifact.toolchain.compiler:''}
        {artifact.artifact.toolchain?.python?' · Python '+artifact.artifact.toolchain.python:''}
        {artifact.artifact.workspace?.profile==='python-asgi-v1'?' · ASGI':''}{locked?' · 只读':''}</span>
      <button onClick={()=>void copy()}><Copy size={14}/>复制代码</button>
      <button className="icon-button" onClick={download} title="下载文件" aria-label="下载文件"><Download size={15}/></button>
      {!editing&&<button disabled={locked} onClick={()=>setEditing(true)}>编辑源码</button>}
      {editing&&<>{workspace&&!entrypoints?.has(selected)&&<button disabled={locked}
        onClick={()=>setDrafts(previous=>({...previous,[selected]:null}))}>移除文件</button>}
        <button onClick={()=>{setEditing(false);setDrafts({});setNewPath('');}}>取消编辑</button>
        <button className="primary" disabled={locked||!Object.keys(changes).length}
          onClick={()=>void save()}>保存为新版本</button></>}
    </header><span className="copy-feedback" role="status">{feedback}</span>
      {editing?<textarea className="source-editor" spellCheck={false} aria-label={'编辑 '+name}
        value={content} onChange={event=>setDrafts(previous=>({...previous,[selected]:event.target.value}))}/>:
        video&&code?<video className="source-video" controls preload="metadata" aria-label={name} src={'data:video/'+video+';base64,'+code}/>:
          <pre tabIndex={0} aria-label={name}><code>{code||'空文件'}</code></pre>}</div>
  </section>;
}

function WorkflowPicker({mode,onChange}:{mode:WorkflowMode;onChange:(next:WorkflowMode)=>void}) {
  return <label className="workflow-picker"><Workflow size={15}/><span className="sr-only">构建方式</span>
    <select value={mode} onChange={event=>onChange(event.target.value as WorkflowMode)}>
      <option value="build">直接构建</option><option value="plan">先制定计划</option><option value="ask">问答与查资料</option><option value="research">深度研究</option>
    </select></label>;
}

const externalActionLabels:Record<string,string>={pending:'等待确认',approved:'已同意',declined:'已拒绝',running:'写入中',completed:'写入已确认',
  unknown:'结果待核对',cancelled:'已取消',expired:'已过期',rejected:'授权或工具已变化'};
function ConnectorApprovalCard({action,onDecision}:{action:ConnectorApproval;onDecision:(decision:ConnectorDecision)=>Promise<boolean>}){
  const [decision,setDecision]=useState<ConnectorDecision|null>(null);
  async function decide(chosen:ConnectorDecision){
    setDecision(chosen);
    if(!await onDecision(chosen))setDecision(null);
  }
  return <section className="plan-card connector-approval" aria-label="连接器写入确认">
    <h3>确认外部写入</h3>
    <dl>
      <dt>连接器</dt><dd>{action.name}</dd>
      <dt>工具</dt><dd>{action.tool}</dd>
      <dt>目标服务</dt><dd>{action.destination}</dd>
      <dt>有效期至</dt><dd><time dateTime={action.expires_at}>{timestamp(action.expires_at)}</time></dd>
    </dl>
    <h4>写入参数</h4><pre tabIndex={0} aria-label="写入参数">{JSON.stringify(action.arguments,null,2)}</pre>
    <div className="actions">
      <button type="button" className="primary" disabled={!!decision} onClick={()=>void decide('approve')}>同意本次写入</button>
      <button type="button" disabled={!!decision} onClick={()=>void decide('decline')}>拒绝本次写入</button>
    </div>
  </section>;
}

function Activity({project,task,versions,busy,highlight,onVersion,onStop,onRetry,onEdit,onResolve,canResolve,onPlan,onConnectorAction,onRace,
  reportAttached,referencesFull,onAttachReport}:{
  project:string;task:Task;versions:Version[];busy:boolean;onVersion:(id:string)=>void;
  highlight?:string;
  onStop:()=>void;onRetry:()=>void;onEdit:()=>void;
  onResolve?:()=>void;canResolve:boolean;
  onRace?:()=>void;
  reportAttached:boolean;referencesFull:boolean;onAttachReport:()=>void;
  onPlan:(action:'approve'|'revise',feedback:string)=>Promise<boolean>;
  onConnectorAction:(id:string,decision:ConnectorDecision)=>Promise<boolean>;
}) {
  const [expanded,setExpanded]=useState(false);
  const [events,setEvents]=useState<TaskEvent[]>([]);
  const [tools,setTools]=useState<ToolEvent[]>([]);
  const [actions,setActions]=useState<ConnectorAction[]>([]);
  const [modelRequests,setModelRequests]=useState<ModelRequests|null>(null);
  const [error,setError]=useState('');
  const [planFeedback,setPlanFeedback]=useState('');
  const [deciding,setDeciding]=useState(false);
  useEffect(()=>{
    if(!expanded)return;
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    async function pull(){
      try {
        const result=await api<{events:TaskEvent[];tools:ToolEvent[];actions:ConnectorAction[];modelRequests?:ModelRequests}>(
          '/api/projects/'+project+'/tasks/'+task.id,{signal:controller.signal});
        if(!controller.signal.aborted){
          setEvents(result.events);setTools(result.tools??[]);setActions(result.actions??[]);
          setModelRequests(result.modelRequests??null);setError('');
        }
      }catch(error){if(!controller.signal.aborted)setError(reason(error));}
      if(!controller.signal.aborted&&!terminal.has(task.phase)&&task.phase!=='awaiting_approval')timer=setTimeout(pull,1700);
    }
    void pull();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[project,task.id,task.phase,expanded]);
  const output=versions.find(version=>version.id===task.output_version);
  const target=versions.find(version=>version.id===task.target_version);
  const interrupted=['failed','cancelled'].includes(task.phase);
  const role=task.active_agent?agentRoles[task.active_agent]:null;
  const teamReplies=task.specialist_replies??[];
  const research=task.workflow==='research';
  const retryable=interrupted&&!task.retry_blocked;
  async function review(action:'approve'|'revise'){
    setDeciding(true);
    try {if(await onPlan(action,planFeedback))setPlanFeedback('');}
    finally {setDeciding(false);}
  }
  return <article className="chat-turn">
    {task.prompt && <p id={'message-'+task.id} tabIndex={-1} className="message-user" data-highlighted={highlight===task.id}>{task.prompt}</p>}
    <div className="agent-heading"><span className="agent-icon"><Workflow size={15}/></span>
      <div><strong>{role?role.name+' · '+role.role:research?'Iris · 深度研究员':task.workflow==='ask'?'项目助手':'构建助手'}</strong><small>{research?'深度研究':task.issue_repair?'问题修复':task.theme_edit?'应用主题':task.visual_edit?'可视化编辑':task.workflow==='ask'?'问答':operations[task.kind]}
        {target?' V'+target.number:''} · {task.pending_action?phases.tool_approval_required:(phases[task.phase]||task.phase)}</small></div></div>
    {task.answer&&!task.research_report&&!teamReplies.some(item=>item.purpose==='answer')&&<p className="agent-answer">{task.answer}</p>}
    {task.answer_preview?.text&&!task.answer&&<section className="agent-reply-preview" aria-label="回复进度" data-interrupted={interrupted}>
      <small>{task.answer_preview.agent?agentRoles[task.answer_preview.agent]?.name+' · ':''}
        {task.phase==='cancelled'?'已停止，以下为部分回复':task.phase==='failed'?'回复未完成':'正在回复'}</small>
      <p className="agent-answer" aria-live="off">{task.answer_preview.text}</p>
    </section>}
    {task.research_report&&<ResearchReportPanel report={task.research_report} download={'/api/projects/'+project+'/tasks/'+task.id+'/research.md'}
      busy={busy} full={referencesFull} attached={reportAttached} onAttach={onAttachReport}/>}
    {task.feedbacks?.map(item=><div key={item.id} id={'message-'+item.id} tabIndex={-1} className="message-user plan-feedback-message"
      data-highlighted={highlight===item.id}><small>计划反馈 · <time dateTime={item.created_at}>{timestamp(item.created_at)}</time></small>
      <p>{item.body}</p></div>)}
    {task.plan&&<section className="plan-card" aria-label="构建计划">
      {task.agent_team&&<small>Mike · 交付简报</small>}
      <h3>{task.plan.title}</h3><p>{task.plan.summary}</p><ol>{task.plan.steps.map((item,index)=><li key={index}>{item}</li>)}</ol>
      {task.phase==='awaiting_approval'&&!task.pending_action&&<>
        {task.plan.questions.length>0&&<><h4>需要确认</h4><ul>{task.plan.questions.map((item,index)=><li key={index}>{item}</li>)}</ul></>}
        <label>补充或修改计划<textarea rows={2} maxLength={2400} value={planFeedback}
          onChange={event=>setPlanFeedback(event.target.value)}/></label>
        <div className="actions"><button className="primary" disabled={deciding||!!task.plan.questions.length&&!planFeedback.trim()}
          onClick={()=>void review('approve')}>确认并构建</button>
          <button disabled={deciding||!planFeedback.trim()} onClick={()=>void review('revise')}>修改计划</button></div>
      </>}
    </section>}
    {teamReplies.length>0&&<section className="team-replies" aria-label="团队回复">
      {teamReplies.map(item=><article key={item.purpose+item.agent}>
        <strong>{agentRoles[item.agent].name} · {agentRoles[item.agent].role}</strong><p className="agent-answer">{item.answer}</p>
      </article>)}
    </section>}
    {task.pending_action&&<ConnectorApprovalCard key={task.pending_action.id} action={task.pending_action}
      onDecision={decision=>onConnectorAction(task.pending_action!.id,decision)}/>}
    {task.error && <p role="alert" className="error">{task.failed_phase&&task.error_code!=='CONNECTOR_APPROVAL_EXPIRED'?phases[task.failed_phase]+'：':''}{task.error}</p>}
    {task.diagnostic&&<IssueDetails issue={task.diagnostic} canResolve={canResolve} onResolve={onResolve}/>}
    {interrupted&&task.retry_blocked&&<p className="activity-context">此任务的外部写入可能已执行。请先核对外部记录，再发起新任务。</p>}
    {task.resources?.length>0&&<p className="activity-context">引用资料 {task.resources.map(item=>item.name).join('、')}</p>}
    {task.model_profile&&<p className="activity-context" title={task.model_profile.model}>模型 {task.model_profile.label}</p>}
    {task.retry_of && <small>重试自 {task.retry_of.slice(0,8)}</small>}
    <div className="activity-actions">
      <button aria-expanded={expanded} onClick={()=>setExpanded(value=>!value)}>{expanded?'收起活动':'查看活动'}</button>
      {onRace&&<button type="button" onClick={onRace}>查看竞赛</button>}
      {!terminal.has(task.phase) && <button disabled={task.phase==='cancelling'} onClick={onStop}>停止</button>}
      {retryable && <button disabled={busy} onClick={onRetry}>重试</button>}
      {retryable && task.kind==='build' && task.prompt && <button onClick={onEdit}>编辑并重试</button>}
    </div>
    {expanded && (error?<p role="alert">{error}</p>:<ol className="events" aria-label="任务活动">{events.map(event=>
      <li key={event.seq}>{event.agent&&agentRoles[event.agent]&&agentRoles[event.agent].name+' · '}
        {phases[event.phase]||event.phase}{event.detail&&' · '+event.detail} · {timestamp(event.created_at)}</li>
    )}</ol>)}
    {expanded&&modelRequests&&modelRequests.items.length>0&&<ModelRequestHistory history={modelRequests}/>}
    {expanded&&tools.length>0&&<ul className="events" aria-label="工具活动">{tools.map(tool=><li key={tool.id}>
      {tool.connector_id==='@workspace'?'项目源码':tool.connector_id==='@reference'?'参考资料':tool.connector_id} / {tool.tool} · {tool.status==='completed'?'读取完成':tool.status==='running'?'读取中':'读取失败'}
    </li>)}</ul>}
    {expanded&&actions.length>0&&<ul className="events" aria-label="连接器写入记录">{actions.map(action=><li key={action.id}>
      {action.connector_name} / {action.tool} · {externalActionLabels[action.status]??action.status}
    </li>)}</ul>}
    {output&&<button className="version-card" aria-label={'查看 V'+output.number} onClick={()=>onVersion(output.id)}>
      <span className="version-icon"><Layers3 size={19}/></span><span><strong>版本 {output.number}</strong>
        <small>{output.restored_from_number!==null?'恢复自 V'+output.restored_from_number:'查看预览与源码'}</small></span>
      <ArrowUpRight size={16} className="tile-arrow"/>
    </button>}
  </article>;
}

function ReleasePanel({project,selectedVersion,disabled,onAction,onRetry,onCompare,onDomainsChange,onInvestigate,onAvailability,
  changingAvailability,onPublishData,onReviewData}:{
  project:Project;selectedVersion:Version|undefined;disabled:boolean;
  onAction:(operation:ReleaseOperation,version?:string)=>void;onRetry:(task:Task)=>void;
  onCompare:(base:string,target:string)=>void;
  onDomainsChange:()=>void;
  onInvestigate:(draft:string)=>void;
  onAvailability:(paused:boolean)=>void;
  changingAvailability:boolean;
  onPublishData:(version:string,selection:InitialDataSelection)=>Promise<boolean>;
  onReviewData:(kind:'data'|'storage')=>void;
}) {
  const [older,setOlder]=useState<ReleaseHistory|null>(null);
  const [loading,setLoading]=useState(false);
  const [loadError,setLoadError]=useState('');
  const [runtimeOpen,setRuntimeOpen]=useState(false);
  const online=project.versions.find(version=>version.id===project.published_version);
  const releaseTask=project.releaseTask;
  const pending=releaseTask&&!terminal.has(releaseTask.phase);
  const changesLocked=disabled||Boolean(pending);
  const failed=releaseTask?.phase==='failed';
  const cancelled=releaseTask?.phase==='cancelled';
  const reviewInitial=releaseTask?.error_code==='INITIAL_DATA_CHANGED'||releaseTask?.error_code==='INITIAL_DATA_UNAVAILABLE';
  const earlierRelease=project.releases.length>0;
  const publishable=selectedVersion&&selectedVersion.id!==project.published_version?selectedVersion:null;
  const records=older?Array.from(new Map(
    [...older.releases,...project.releases].map(record=>[record.generation,record]),
  ).values()).sort((left,right)=>right.generation-left.generation):project.releases;
  const before=older?older.nextReleaseBefore:project.nextReleaseBefore;

  async function more() {
    if (before===null || loading) return;
    setLoading(true);setLoadError('');
    try {
      const page=await api<ReleaseHistory>('/api/projects/'+project.id+'/releases?before='+before);
      setOlder({releases:[...records,...page.releases],nextReleaseBefore:page.nextReleaseBefore});
    } catch(error) {setLoadError(reason(error));}
    finally {setLoading(false);}
  }

  return <section className="release-panel" aria-label="发布">
    <dl className="release-summary">
      <div><dt>当前线上版本</dt><dd>{project.published_version?
        ((project.published_paused_at?'已暂停':'已发布')+(online?' · V'+online.number:'')):
        earlierRelease?'已下线':'未发布'}</dd></div>
      <div><dt>稳定地址</dt><dd>{project.published_version?
        <a href={project.releaseUrl} target="_blank" rel="noreferrer">{project.releaseUrl}</a>:
        project.platformUrl}</dd><dd><Suspense fallback={null}><HostedAddressControl project={project.id}
          published={Boolean(project.published_version)} onChange={onDomainsChange}/></Suspense></dd></div>
      {project.published_version&&<div><dt>版本交付</dt><dd>
        <a href={projectExport(project.id,project.published_version)} download>下载线上版本</a></dd></div>}
    </dl>
    {releaseTask&&(pending||failed||cancelled)&&<div className={failed?'error':'release-status'}
      role={failed?'alert':'status'}>
      <strong>{operations[releaseTask.kind]}{releaseTask.target_version_number!==null?' V'+releaseTask.target_version_number:''}
        {' · '}{phases[releaseTask.phase]||releaseTask.phase}</strong>
      {failed&&releaseTask.error&&<p>{releaseTask.failed_phase?phases[releaseTask.failed_phase]+'：':''}{releaseTask.error}</p>}
      {failed&&releaseTask.diagnostic&&<IssueDetails issue={releaseTask.diagnostic} canResolve={false}/>}
      {(failed||cancelled)&&!reviewInitial&&<button disabled={changesLocked} onClick={()=>onRetry(releaseTask)}>重试此操作</button>}
    </div>}
    {(publishable||project.published_version)&&<div className="actions release-controls">
      {publishable&&online&&<button type="button" onClick={()=>onCompare(online.id,publishable.id)}>查看上线差异</button>}
      {publishable&&
        <button className="primary" disabled={changesLocked} onClick={()=>onAction('publish',publishable.id)}>
          {project.published_version?'更新至':'发布'} V{publishable.number}
        </button>}
      {publishable?.id===project.current_version&&!project.published_version&&!project.versions.some(version=>version.was_published)&&
        <Suspense fallback={null}><InitialReleaseData project={project.id} version={publishable.id} disabled={changesLocked}
          onReview={onReviewData} onPublish={selection=>onPublishData(publishable.id,selection)}/></Suspense>}
      {project.published_version&&<button type="button" disabled={changingAvailability}
        onClick={()=>onAvailability(!project.published_paused_at)}>{project.published_paused_at?'恢复运行':'暂停应用'}</button>}
      {project.published_version&&<button disabled={changesLocked} onClick={()=>onAction('unpublish')}>下线应用</button>}
    </div>}
    {earlierRelease&&<button type="button" aria-expanded={runtimeOpen} onClick={()=>setRuntimeOpen(value=>!value)}>线上运行诊断</button>}
    {runtimeOpen&&<Suspense fallback={<p role="status">正在加载线上运行诊断…</p>}>
      <RuntimeObservation project={project.id} published={Boolean(project.published_version)} onInvestigate={onInvestigate}/>
    </Suspense>}
    {project.domainsEnabled&&<Suspense fallback={<p role="status">正在加载域名设置…</p>}>
      <ProjectDomains key={project.platformUrl} project={project.id} published={Boolean(project.published_version)} onChange={onDomainsChange}/>
    </Suspense>}
    <h2>发布记录</h2>
    <Suspense fallback={null}><ReleaseHistoryList records={records} live={project.published_version} locked={changesLocked}
      onRollback={target=>onAction('rollback',target)}/></Suspense>
    {loadError&&<p className="error" role="alert">{loadError}</p>}
    {before!==null&&<button disabled={loading} onClick={()=>void more()}>{loading?'读取中…':'加载更早记录'}</button>}
  </section>;
}

export default function Studio({initial,initialFolders,onExit}:{initial:ProjectRow[];initialFolders:Folder[];onExit:()=>void}) {
  const [projects,setProjects]=useState(initial);
  const [folders,setFolders]=useState(initialFolders);
  const syncOrganization=useCallback((rows:ProjectRow[],groups:Folder[])=>{setProjects(rows);setFolders(groups);},[]);
  const [folderFilter,setFolderFilter]=useState<string|null>(null);
  const [folderName,setFolderName]=useState('');
  const [addingFolder,setAddingFolder]=useState(false);
  const [id,setId]=useState<string|null>(()=>new URL(window.location.href).searchParams.get('project'));
  const [dashboardView,setDashboardView]=useState<DashboardView>(()=>dashboardLocation(new URL(window.location.href)));
  const [unreadReminders,setUnreadReminders]=useState(0);
  useEffect(()=>{
    if(id||dashboardView==='schedule')return;
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>|undefined;
    async function refreshReminders(){
      try{
        const {unread}=await api<{unread:number}>('/api/agent/reminders?summary=1',{signal:controller.signal});
        if(!controller.signal.aborted)setUnreadReminders(unread);
      }catch{}
      if(!controller.signal.aborted)timer=setTimeout(refreshReminders,5000);
    }
    void refreshReminders();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[id,dashboardView]);
  const [project,setProject]=useState<Project|null>(null);
  const composer=useComposerDraft(id);
  const {update:updateComposer}=composer;
  const {text:draft,mode,example,connectorIds,resourceIds,retry:retryDraft,race}=composer.value;
  const raceOptions=race??null;
  function setDraft(value:SetStateAction<string>){updateComposer(previous=>({...previous,text:typeof value==='function'?value(previous.text):value}));}
  function setMode(value:WorkflowMode){updateComposer(previous=>({...previous,mode:value}));}
  function setConnectorIds(value:string[]){updateComposer(previous=>({...previous,connectorIds:value}));}
  function clearRetry(){updateComposer(previous=>({...previous,retry:undefined}));}
  function setRaceOptions(value:RaceOptions|null){updateComposer(previous=>({...previous,race:value??undefined}));}
  const setResourceIds=useCallback((value:SetStateAction<string[]>)=>{
    updateComposer(previous=>({...previous,resourceIds:typeof value==='function'?value(previous.resourceIds):value}));
  },[updateComposer]);
  const [team,setTeam]=useState<TeamMode>(savedTeamMode);
  const [modelChoice,setModelChoice]=useState<ModelChoice|null>(savedModelChoice);
  const {catalog:models,reload:reloadModels}=useModelCatalog();
  const [modelCheckOpen,setModelCheckOpen]=useState(false);
  const modelCheckTrigger=useRef<HTMLButtonElement>(null);
  const [operationsOpen,setOperationsOpen]=useState(false);
  const operationsTrigger=useRef<HTMLButtonElement>(null);
  const resources=useAgentResources({ids:resourceIds,setIds:setResourceIds});
  const replaceResources=resources.replace;
  const resetResourceUpload=resources.resetUpload;
  const editingRetry=retryDraft?.taskId??null;
  const activeTeam=retryDraft?.team??team;
  const submitting=useRef(false);
  const intent=useRef<{signature:string;key:string}|null>(null);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [selected,setSelected]=useState<string|null>(null);
  const [loaded,setArtifact]=useState<{version:string; refresh:number; data:Artifact}|null>(null);
  const [raceId,setRaceId]=useState<string|null>(()=>new URL(window.location.href).searchParams.get('race'));
  const [raceSettingsOpen,setRaceSettingsOpen]=useState(false);
  const [pane,setPane]=useState<'preview'|'source'|'history'|'release'|'race'|'data'|'storage'|'jobs'>(()=>validId(raceId)?'race':'preview');
  const [historyTab,setHistoryTab]=useState<'versions'|'messages'|'compare'>('versions');
  const [comparison,setComparison]=useState<CompareSelection>({base:null,target:null});
  const beforeHistory=useRef<'preview'|'source'|'release'|'race'|'data'|'storage'|'jobs'>('preview');
  const [chatWindow,setChatWindow]=useState<ConversationWindow|null>(null);
  const [chatLoading,setChatLoading]=useState(false);
  const chatRequest=useRef<AbortController|null>(null);
  const chatList=useRef<HTMLDivElement>(null);
  const keepChatEnd=useRef(true);
  const linkedConversation=useRef<string|null>(null);
  const scrollTarget=useRef<string|'latest'|'start'|null>(null);
  useEffect(()=>()=>{chatRequest.current?.abort();chatRequest.current=null;linkedConversation.current=null;},[]);
  const [source,setSource]=useState('html');
  const [mobile,setMobile]=useState(false);
  const [section,setSection]=useState<'conversation'|'result'>(()=>validId(raceId)?'result':'conversation');
  const [connected,setConnected]=useState(true);
  const [refresh,setRefresh]=useState(0);
  const [previewReload,setPreviewReload]=useState(0);
  const [consoleOpen,setConsoleOpen]=useState(false);
  const [showConversation,setShowConversation]=useState(true);
  const [projectTab,setProjectTab]=useState<'discover'|'recent'|'templates'>('discover');
  const [discoverRevision,setDiscoverRevision]=useState(0);
  const [resourceTab,setResourceTab]=useState<'discover'|'templates'|'library'|'connectors'>('discover');
  const [design,setDesign]=useState(false);
  const [designSelection,setDesignSelection]=useState<VisualSelection[]>([]);
  const [multiSelect,setMultiSelect]=useState(false);
  const [designSlot,setDesignSlot]=useState<string|null>(null);
  const [designDraft,setDesignDraft]=useState<VisualChanges>({});
  const [designInstruction,setDesignInstruction]=useState('');
  const [pinnedDesign,setPinnedDesign]=useState<VisualDraftGroup[]>([]);
  const [mediaOpen,setMediaOpen]=useState(false);
  const [iconOpen,setIconOpen]=useState(false);
  const [mediaCapture,setMediaCapture]=useState<MediaCapture|null>(null);
  const [remakeSource,setRemakeSource]=useState<MediaSource|null>(null);
  const [designMedia,setDesignMedia]=useState<Record<string,VisualMedia>>({});
  const [designPlayback,setDesignPlayback]=useState<VisualSelection|null>(null);
  const [themeDialog,setThemeDialog]=useState<'home'|'project'|null>(null);
  const [homeTheme,setHomeTheme]=useState<ThemeSnapshot|null>(null);
  const [restoringDesign,setRestoringDesign]=useState(false);
  const [nameDraft,setNameDraft]=useState<string|null>(null);
  const [remixTarget,setRemixTarget]=useState<RemixTarget|null>(null);
  const [importOpen,setImportOpen]=useState(false);
  const [repositoryUpdate,setRepositoryUpdate]=useState<RepositoryUpdate|null>(null);
  const [githubPushOpen,setGithubPushOpen]=useState(false);
  const [githubRepositoryOpen,setGithubRepositoryOpen]=useState(false);
  const [changingAvailability,setChangingAvailability]=useState(false);
  const [remixLoading,setRemixLoading]=useState(false);
  const remixRequest=useRef<AbortController|null>(null);
  useEffect(()=>()=>remixRequest.current?.abort(),[]);
  const requestInput=useRef<HTMLTextAreaElement>(null);
  const current=project?.id===id ? project : null;
  const versionId=selected || current?.current_version || null;
  const previewConsole=usePreviewConsole(id&&versionId?id+'/'+versionId:'');
  const previewErrors=previewConsole.entries.filter(entry=>entry.level==='error').length;
  const artifact=loaded?.version===versionId&&loaded.refresh===previewReload ? loaded.data : undefined;
  const active=current?.tasks.find(task=>!terminal.has(task.phase));
  const newestRace=current?.tasks.find(task=>task.kind==='race');
  const followups=current?.followups??[];
  const waiting=followups.some(task=>task.status==='pending');
  const workInProgress=Boolean(active)||waiting;
  const chatTasks=chatWindow?chatWindow.tasks.map(task=>current?.tasks.find(live=>live.id===task.id)??task):
    current?.tasks.slice().reverse()??[];
  const chatFocus=chatWindow?.focus;
  const canSeeOlder=chatWindow?.hasOlder??current?.hasOlderTasks;
  const liveReply=active?.answer_preview?.text;
  useEffect(()=>{
    if(!liveReply||!keepChatEnd.current||chatWindow||!showConversation||section!=='conversation'||!chatList.current)return;
    chatList.current.scrollTop=chatList.current.scrollHeight;
  },[liveReply,chatWindow,showConversation,section]);
  useEffect(()=>{
    if(!scrollTarget.current||!chatList.current||!showConversation||section!=='conversation')return;
    const target=scrollTarget.current;
    const frame=requestAnimationFrame(()=>{
      if(scrollTarget.current!==target||!chatList.current)return;
      scrollTarget.current=null;
      if(target==='latest')chatList.current.scrollTop=chatList.current.scrollHeight;
      else if(target==='start')chatList.current.scrollTop=0;
      else{
        const node=document.getElementById('message-'+target);
        node?.scrollIntoView({block:'center',inline:'nearest'});
        node?.focus({preventScroll:true});
      }
    });
    return ()=>cancelAnimationFrame(frame);
  },[chatWindow,section,showConversation]);
  const clearActiveDesign=useCallback(()=>{
    setDesignSelection([]);setDesignSlot(null);setDesignDraft({});setDesignInstruction('');setRestoringDesign(false);
    setMediaOpen(false);setIconOpen(false);setMediaCapture(null);setRemakeSource(null);setDesignPlayback(null);
  },[]);
  const resetDesign=useCallback(()=>{
    clearActiveDesign();setDesign(false);setMultiSelect(false);setPinnedDesign([]);setDesignMedia({});
  },[clearActiveDesign]);
  useEffect(resetDesign,[versionId,resetDesign]);
  const element=designSelection[0];
  const acceptMediaSource=useCallback((source:MediaSource)=>{
    if(!mediaCapture||source.id!==mediaCapture.id)return;
    if('error' in source&&typeof source.error==='string')setRemakeSource({id:source.id,error:source.error.slice(0,200)});
    if('base64' in source&&typeof source.base64==='string'&&source.base64.length<=27962028&&typeof source.mediaType==='string'){
      setRemakeSource(source);
    }
  },[mediaCapture]);
  useEffect(()=>{
    if(!mediaCapture)return;
    const timeout=setTimeout(()=>setRemakeSource(previous=>previous??{id:mediaCapture.id,error:'未能读取原素材，请关闭后重新选择。'}),4500);
    return ()=>clearTimeout(timeout);
  },[mediaCapture]);
  const activeDesign=useMemo<VisualDraftGroup|null>(()=>{
    const changes=Object.fromEntries(Object.entries(designDraft).filter(([,value])=>value!==undefined));
    const instruction=designInstruction.trim();
    if(!designSelection.length||(!restoringDesign&&!Object.keys(changes).length&&!instruction))return null;
    return {id:designSlot??'active',targets:designSelection,changes:restoringDesign?null:changes,instruction};
  },[designDraft,designInstruction,designSelection,designSlot,restoringDesign]);
  const visualGroups=useMemo(()=>{
    if(designSlot)return pinnedDesign.flatMap(group=>group.id===designSlot?(activeDesign?[activeDesign]:[]):[group]);
    return activeDesign?[...pinnedDesign,activeDesign]:pinnedDesign;
  },[activeDesign,pinnedDesign,designSlot]);
  const visualDrafts=useMemo(()=>visualGroups.flatMap(groupEdits),[visualGroups]);
  const designTargets=useMemo(()=>({active:designSelection,pinned:pinnedDesign.filter(group=>group.id!==designSlot).flatMap(group=>group.targets)}),
    [designSelection,pinnedDesign,designSlot]);
  const draftMedia=useMemo(()=>[...new Set(visualDrafts.map(edit=>edit.changes?.video??edit.changes?.image))].flatMap(hash=>
    hash&&designMedia[hash]?[designMedia[hash]]:[]),[visualDrafts,designMedia]);
  const previewMedia=useMemo(()=>Object.fromEntries(draftMedia.map(item=>[item.hash,item.url])),[draftMedia]);
  const selectedMedia=designDraft.video??designDraft.image;
  const editedPin=pinnedDesign.find(group=>group.id===designSlot);
  const unsaved=Boolean(activeDesign?JSON.stringify(activeDesign)!==JSON.stringify(editedPin):editedPin);
  const openSelection=useCallback((targets:VisualSelection[],group?:VisualDraftGroup)=>{
    setDesignPlayback(null);setDesignSelection(targets);setDesignSlot(group?.id??null);
    setDesignDraft(group?.changes??{});setDesignInstruction(group?.instruction??'');setRestoringDesign(group?.changes===null);
  },[]);
  const selectElement=useCallback((selection:VisualSelection,append:boolean)=>{
    const owner=pinnedDesign.find(group=>group.targets.some(item=>sameVisualTarget(item,selection)));
    const selected=designSelection.some(item=>sameVisualTarget(item,selection));
    if(!(append||multiSelect)||!designSelection.length){
      if(selected)return;
      if(unsaved){setError('请先暂存或撤销当前草稿。');return;}
      setError('');openSelection(owner?.targets??[selection],owner);return;
    }
    if(owner&&owner.id!==designSlot){setError('该元素已在暂存组中，请打开对应草稿。');return;}
    const proposed=selected?designSelection.filter(item=>!sameVisualTarget(item,selection)):[...designSelection,selection];
    if(!proposed.length){
      if(unsaved){setError('请先暂存或撤销当前草稿。');return;}
      setError('');clearActiveDesign();return;
    }
    const total=pinnedDesign.filter(group=>group.id!==designSlot).reduce((count,group)=>count+group.targets.length,proposed.length);
    if(total>targetLimit){setError('一次最多选择二十个元素。');return;}
    if((restoringDesign||Object.values(designDraft).some(value=>value!==undefined))&&proposed.some(item=>visualKind(item)!==visualKind(proposed[0]))){
      setError('请先暂存或撤销当前样式，再混合选择不同类型的元素。');return;
    }
    if(restoringDesign&&proposed.some(item=>!item.saved)){setError('清除改动时只能选择已保存的元素。');return;}
    setError('');setDesignPlayback(null);setDesignSelection(proposed);
  },[pinnedDesign,designSelection,multiSelect,unsaved,openSelection,designSlot,clearActiveDesign,restoringDesign,designDraft]);
  function pinDesign(){
    if(!activeDesign||!withinDraftLimits(visualGroups)||!visualDrafts.every(validVisualDraft))return;
    setPinnedDesign(visualGroups.map(group=>group.id==='active'?{...group,id:crypto.randomUUID()}:group));
    setError('');clearActiveDesign();
  }
  function selectPinned(groupId:string){
    if(designSlot===groupId)return;
    if(unsaved){setError('请先暂存或撤销当前草稿。');return;}
    const group=pinnedDesign.find(item=>item.id===groupId);
    if(group){setError('');openSelection(group.targets,group);}
  }
  function removePin(groupId:string){
    setPinnedDesign(previous=>previous.filter(item=>item.id!==groupId));
    if(designSlot===groupId)clearActiveDesign();
    setError('');
  }
  function discardDesign(){
    setError('');openSelection(editedPin?.targets??designSelection,editedPin);
  }
  function toggleDesign(){
    if(!design){setDesign(true);return;}
    if(visualGroups.length&&!window.confirm('舍弃未保存的可视化草稿？'))return;
    resetDesign();
  }
  function addDesignRequest(){
    if(!visualGroups.length||!withinDraftLimits(visualGroups)||!visualDrafts.every(validVisualDraft))return;
    const attachments=[...new Set([...resources.ids,...draftMedia.map(item=>item.id)])];
    if(attachments.length>referenceLimit){setError('Agent 需求最多可引用三份资料。可调整附件，或直接保存可视化改动。');return;}
    const request=visualGroups.map(group=>{
      const target='在以下选区修改：'+group.targets.map(item=>'页面 '+item.path+' 的 '+item.selector).join('，')+'。';
      if(group.changes===null)return target+'清除已有的可视化改动。';
      const {image,video,...changes}=group.changes;
      const hash=video??image;
      const media=hash&&designMedia[hash];
      return target+(media?'用附件「'+media.name+'」替换'+(video?'视频':'图片')+'。':'')+
        (Object.keys(changes).length?JSON.stringify(changes)+'。':'')+group.instruction;
    }).join('\n')+'\n保留其他交互和已保存数据。';
    const combined=(draft?draft+'\n\n':'')+request;
    if(combined.length>8000){setError('选区和修改说明超过 8000 字，请拆成两次提交。');return;}
    if(draftMedia.length)resources.replace(attachments);
    setDraft(combined);setError('');
    resetDesign();setSection('conversation');
  }
  async function saveVisualDesign(){
    if(!current?.current_version||selected||busy||workInProgress||!visualDrafts.length||!visualDrafts.every(validVisualDraft)||
      !withinDraftLimits(visualGroups)||visualGroups.some(group=>group.instruction))return;
    const visualMedia=Object.fromEntries(draftMedia.map(item=>[item.hash,item.id]));
    const result=await send('/api/projects/'+id+'/edits',{baseVersion:current.current_version,visualEdits:visualDrafts,
      ...(draftMedia.length?{visualMedia}:{}),prompt:'保存可视化改动'});
    if(result)resetDesign();
  }
  function pickVisualMedia(item:VisualMedia){
    const pinnedHashes=new Set(pinnedDesign.map(group=>group.changes?.video??group.changes?.image));
    setDesignMedia(previous=>({...Object.fromEntries(Object.entries(previous).filter(([hash])=>pinnedHashes.has(hash))),
      [item.hash]:item}));
    setDesignPlayback(null);
    setDesignDraft(previous=>({...previous,[item.kind]:item.hash}));
    setMediaOpen(false);
  }
  function openRemake(){
    if(!id||!versionId||!element||!['img','video'].includes(element.tag))return;
    setRemakeSource(null);
    setMediaCapture({id:crypto.randomUUID(),path:element.path,selector:element.selector});
  }
  function closeRemake(){setMediaCapture(null);setRemakeSource(null);}
  async function applyTheme(theme:ThemeSnapshot|null){
    if(themeDialog==='home'){setHomeTheme(theme);return true;}
    if(!id||!current?.current_version||!artifact||selected||busy||workInProgress)throw new Error('请在可编辑的当前版本中应用主题。');
    if(visualGroups.length&&!window.confirm('应用主题前舍弃未保存的可视化草稿？'))return false;
    const result=await send('/api/projects/'+id+'/edits',{baseVersion:current.current_version,
      theme:theme?{id:theme.id,revision:theme.revision}:null,prompt:theme?'应用主题「'+theme.name+'」':'移除当前主题'},true);
    if(result)resetDesign();
    return Boolean(result);
  }
  useEffect(()=>{
    if (!id) return;
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    async function pull() {
      let delay=4000;
      try {
        const result=await api<Project>('/api/projects/'+id,{signal:controller.signal});
        if (controller.signal.aborted) return;
        setProject(result);
        setConnected(true);
        const running=result.tasks.find(task=>!terminal.has(task.phase));
        const pending=result.followups?.some(task=>task.status==='pending');
        const published=result.versions.find(version=>version.id===result.published_version);
        setProjects(previous=>[...(result.archived_at?[]:[{
          id:result.id,name:result.name,current_version:result.current_version,published_version:result.published_version,
          published_paused_at:result.published_paused_at,
          generation:result.generation,updated_at:result.updated_at,latest_phase:running?.phase||(pending?'queued':result.tasks[0]?.phase),
          favorite:result.favorite,folder_id:result.folder_id,
          current_thumbnail:Boolean(result.versions.find(version=>version.id===result.current_version)?.has_thumbnail),
          published_thumbnail:Boolean(published?.has_thumbnail),releaseUrl:result.published_version?result.releaseUrl:null,
        }]),...previous.filter(row=>row.id!==result.id)].sort((a,b)=>(b.updated_at||'').localeCompare(a.updated_at||'')));
        delay=running||pending?1000:4000;
      } catch(e) {
        if (!controller.signal.aborted) {
          if(e instanceof RequestError&&e.status===404){
            setProjects(previous=>previous.filter(row=>row.id!==id));setProject(null);setArtifact(null);setConnected(true);setError(reason(e));return;
          }
          setConnected(false);
          if(e instanceof RequestError&&e.status===401)setError(reason(e));
        }
      }
      if (!controller.signal.aborted) timer=setTimeout(pull,delay);
    }
    void pull();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[id,refresh]);
  useEffect(()=>{
    if (!id || !versionId) return;
    const controller=new AbortController();
    let lease:string|undefined;
    requestPreview(id,versionId)
      .then(data=>{
        if(controller.signal.aborted){closePreview(data.previewId);return;}
        lease=data.previewId;
        setArtifact({version:versionId,refresh:previewReload,data});
      })
      .catch(e=>{if(!controller.signal.aborted) setError(reason(e));});
    return ()=>{controller.abort();if(lease)closePreview(lease);};
  },[id,versionId,previewReload]);

  const resetProject=useCallback((nextId:string|null)=>{
    setId(nextId);setProject(null);setSelected(null);setArtifact(null);setError('');setPane('preview');
    setSection('conversation');setShowConversation(true);setSource('html');intent.current=null;
    resetResourceUpload();
    setNameDraft(null);setRemixTarget(null);setImportOpen(false);setRepositoryUpdate(null);setGithubPushOpen(false);
    setGithubRepositoryOpen(false);setThemeDialog(null);setConsoleOpen(false);
    setRaceSettingsOpen(false);
    const race=nextId?new URL(window.location.href).searchParams.get('race'):null;
    setRaceId(race);
    if(validId(race)){setPane('race');setSection('result');}
    remixRequest.current?.abort();remixRequest.current=null;setRemixLoading(false);
    chatRequest.current?.abort();chatRequest.current=null;scrollTarget.current=null;keepChatEnd.current=true;setChatWindow(null);setChatLoading(false);
    setHistoryTab('versions');setComparison({base:null,target:null});beforeHistory.current='preview';
  },[resetResourceUpload]);
  function open(nextId:string|null,view:DashboardView='home') {
    const url=new URL(window.location.href);
    if(nextId)url.searchParams.set('project',nextId);else url.searchParams.delete('project');
    if(nextId!==id){url.searchParams.delete('race');url.searchParams.delete('message');}
    if(!nextId&&view!=='home')url.searchParams.set('view',view);else url.searchParams.delete('view');
    if(url.href!==window.location.href)window.history.pushState(null,'',url);
    if(nextId!==id)resetProject(nextId);
    setDashboardView(view);
  }
  useEffect(()=>{
    function navigateBack(){
      const url=new URL(window.location.href);
      const nextId=url.searchParams.get('project');
      setDashboardView(dashboardLocation(url));
      if(nextId!==id)resetProject(nextId);
      else if(validId(url.searchParams.get('race'))){setRaceId(url.searchParams.get('race'));setPane('race');setSection('result');}
    }
    window.addEventListener('popstate',navigateBack);
    return ()=>window.removeEventListener('popstate',navigateBack);
  },[id,resetProject]);
  function showVersion(version:string) {
    setSelected(version===current?.current_version?null:version);showPane('preview');
  }
  function openRace(taskId:string){
    const url=new URL(window.location.href);
    url.searchParams.set('race',taskId);window.history.replaceState(null,'',url);
    setRaceId(taskId);setPane('race');setSection('result');
  }
  async function adoptRaceCandidate(candidateId:string){
    if(!id||!raceId||busy||workInProgress)return;
    const result=await send('/api/projects/'+id+'/races/'+raceId+'/candidates/'+candidateId+'/apply',{});
    if(result){setSelected(null);showPane('preview');}
  }
  function openHistory(tab:'versions'|'messages'|'compare'){
    if(pane!=='history')beforeHistory.current=pane;
    setHistoryTab(tab);showPane('history');
  }
  function compareVersion(targetId?:string,baseId?:string){
    const versions=current?.versions??[];
    const target=versions.find(item=>item.id===(targetId??current?.current_version))??versions[0];
    const prior=versions.find(item=>item.id===baseId&&item.id!==target?.id)??
      versions.find(item=>item.id!==target?.id&&item.id===current?.published_version)??
      versions.find(item=>item.number<(target?.number??0))??versions.find(item=>item.id!==target?.id);
    setComparison({base:prior?.id??null,target:target?.id??null});
    openHistory('compare');
  }
  function showComparedSource(version:string,path:string){
    setSelected(version===current?.current_version?null:version);
    setSource(path);
    showPane('source');
  }
  const openConversation=useCallback(async(location:{message:string}|{before:string}|{after:string})=>{
    if(!id||chatRequest.current)return;
    const controller=new AbortController();
    chatRequest.current=controller;setChatLoading(true);setError('');
    try{
      const selection=await api<ConversationWindow>('/api/projects/'+id+'/conversation?'+new URLSearchParams(location),{signal:controller.signal});
      if(controller.signal.aborted)return;
      scrollTarget.current=selection.focus?.id??'start';
      setChatWindow(selection);setShowConversation(true);setSection('conversation');
      if('message' in location&&pane==='history')setPane(beforeHistory.current);
    }catch(e){if(!controller.signal.aborted)setError(reason(e));}
    finally{if(chatRequest.current===controller){chatRequest.current=null;setChatLoading(false);}}
  },[id,pane]);
  useEffect(()=>{
    const message=new URL(window.location.href).searchParams.get('message');
    if(!validId(id)||!validId(message))return;
    const key=id+'/'+message;
    if(linkedConversation.current===key)return;
    linkedConversation.current=key;
    void openConversation({message});
  },[id,openConversation]);
  function latestConversation(){
    if(!chatWindow)return;
    scrollTarget.current='latest';setChatWindow(null);setSection('conversation');
  }
  async function refreshDiscover(signal?:AbortSignal){
    if(signal?.aborted)return;
    setDiscoverRevision(value=>value+1);
    try{
      const result=await api<Bootstrap>('/api/bootstrap',{signal});
      if(!signal?.aborted&&result.mode==='studio')setProjects(result.projects);
    }catch{ /* The original conflict remains visible if the listing cannot refresh. */ }
  }
  async function send(path:string,data:unknown,throwOnError=false,requestKey?:string) {
    if(submitting.current) return;
    submitting.current=true;setBusy(true);setError('');
    const signature=JSON.stringify([path,data]);
    if(!requestKey&&intent.current?.signature!==signature)intent.current={signature,key:crypto.randomUUID()};
    try {
      const result=await post<{projectId:string;taskId:string;queued?:boolean}>(path,data,requestKey??intent.current?.key);
      if(!requestKey)intent.current=null;
      setRefresh(value=>value+1);
      return result;
    } catch(e) {
      setError(reason(e));
      if(e instanceof RequestError && e.status===409){
        setRefresh(value=>value+1);
        if(e.code==='MODEL_PROFILE_CHANGED')reloadModels();
        if(e.code==='REMIX_RELEASE_CHANGED'){
          setRemixTarget(null);
          await refreshDiscover();
        }
      }
      if(throwOnError)throw e;
    } finally {submitting.current=false;setBusy(false);}
  }
  async function sendComposer(path:string,data:Record<string,unknown>,submitted:string){
    const signature=JSON.stringify([path,data]);
    const previous=composer.read().submission;
    let outgoing=data;
    if(previous&&previous.signature!==signature){
      try{
        const [previousPath,previousBody]=JSON.parse(previous.signature);
        if(previousPath===path&&previousBody&&typeof previousBody==='object'&&
          JSON.stringify([path,{...previousBody,baseVersion:data.baseVersion}])===signature)outgoing=previousBody;
      }catch{/* Ignore a stale request snapshot. */}
    }
    const outgoingSignature=JSON.stringify([path,outgoing]);
    const key=previous?.signature===outgoingSignature?previous.key:crypto.randomUUID();
    if(!updateComposer(value=>({...value,submission:{signature:outgoingSignature,key}})))return;
    let result;
    try{result=await send(path,outgoing,true,key);}
    catch(error){
      if(outgoing!==data&&error instanceof RequestError&&error.status===409){
        updateComposer(value=>value.submission?.key===key?{...value,submission:undefined}:value);
      }
      return;
    }
    if(result&&!updateComposer(value=>{
      if(value.submission?.key!==key)return value;
      if(value.text!==submitted)return {...value,submission:undefined,retry:undefined,race:undefined};
      return id?{...value,text:'',resourceIds:[],submission:undefined,retry:undefined,race:undefined}:emptyComposerDraft;
    }))return;
    return result;
  }
  function chooseModel(model:ModelChoice|null){
    if(retryDraft){updateComposer(value=>({...value,retry:{...retryDraft,model,modelChanged:true}}));return;}
    setModelChoice(model);saveModelChoice(model);
  }
  function chooseTeam(choice:TeamMode){
    if(retryDraft){updateComposer(value=>({...value,retry:{...retryDraft,team:choice}}));return;}
    setTeam(choice);saveTeamMode(choice);
  }
  async function attachResearchReport(task:Task){
    if(!id||busy||resources.ids.length>=referenceLimit)return;
    setBusy(true);setError('');
    try{
      const resource=await post<AgentResource>('/api/projects/'+id+'/tasks/'+task.id+'/research-resource',{});
      resources.setIds(current=>current.includes(resource.id)||current.length>=referenceLimit?current:[...current,resource.id]);
      setMode('build');clearRetry();setSection('conversation');setRefresh(value=>value+1);
    }catch(error){setError(reason(error));}
    finally{setBusy(false);}
  }
  async function repairPreview(path:string,entries:DiagnosticEntry[]){
    if(!current?.current_version||!artifact||artifact.mode!=='current'||selected||busy||workInProgress)return;
    await send('/api/projects/'+current.id+'/repairs',{previewId:artifact.previewId,path,entries,
      ...(modelChoice?{model:modelSelection(modelChoice)}:{})});
  }
  async function repairTask(task:Task){
    if(!current||task.base_version!==current.current_version||selected||busy||workInProgress)return;
    const result=await send('/api/projects/'+current.id+'/repairs',{sourceTask:task.id,
      ...(modelChoice?{model:modelSelection(modelChoice)}:{})});
    if(result)setPane('preview');
  }
  async function chooseRemix({projectId,versionId,selection}:RemixSelection){
    if(remixRequest.current)return;
    const controller=new AbortController();
    remixRequest.current=controller;setRemixLoading(true);setError('');
    try{
      const query=new URLSearchParams({version:versionId,selection});
      const target=await api<RemixTarget>('/api/projects/'+projectId+'/remix-options?'+query,{signal:controller.signal});
      if(!controller.signal.aborted)setRemixTarget(target);
    }catch(e){
      if(!controller.signal.aborted){
        setError(reason(e));
        if(e instanceof RequestError&&e.code==='REMIX_RELEASE_CHANGED')await refreshDiscover(controller.signal);
      }
    }
    finally{if(remixRequest.current===controller){remixRequest.current=null;setRemixLoading(false);}}
  }
  function remixVersion(version:Version){
    if(!current)return;
    void chooseRemix({projectId:current.id,versionId:version.id,selection:'version'});
  }
  async function submitRemix(name:string,copyData:boolean){
    if(!remixTarget)return;
    const {projectId,versionId,selection}=remixTarget;
    const result=await send('/api/projects/'+projectId+'/remixes',{name,copyData,version:versionId,selection});
    if(result){setRemixTarget(null);open(result.projectId);}
  }
  function openImport(){setError('');setRepositoryUpdate(null);setImportOpen(true);}
  function openRepositoryUpdate(){
    if(!id||!current?.current_version||selected||busy||workInProgress)return;
    setError('');setRepositoryUpdate({project:id,baseVersion:current.current_version});setImportOpen(true);
  }
  async function submitImport(draftId:string,values:ImportSelection){
    const result=await send('/api/project-imports/'+draftId+'/confirm',values);
    if(result){setImportOpen(false);setRepositoryUpdate(null);open(result.projectId);if(repositoryUpdate)showPane('preview');}
  }
  function chooseExample(next:Example) {open(null);updateComposer(value=>({...value,example:next,text:examples[next]}));}
  useEffect(()=>{if(!id&&dashboardView==='home'&&example)requestInput.current?.focus();},[id,dashboardView,example]);
  async function submit(event:FormEvent) {
    if(event.target!==event.currentTarget)return;
    event.preventDefault();
    if (submitting.current||!draft.trim()||resources.uploading||selected||(editingRetry&&workInProgress)||(id&&!current))return;
    const inSameComposer=()=>new URL(window.location.href).searchParams.get('project')===id;
    if(raceOptions&&!editingRetry){
      if(mode!=='build'||workInProgress)return;
      const submitted=draft;
      const result=await sendComposer(id?'/api/projects/'+id+'/races':'/api/projects/races',{prompt:submitted,example,
        baseVersion:current?.current_version??null,preset:raceOptions.preset,creativity:raceOptions.creativity,
        models:raceOptions.models.map(item=>modelSelection(item)),connectors:connectorIds,resources:resources.ids,
        ...(!id&&homeTheme?{theme:{id:homeTheme.id,revision:homeTheme.revision}}:{})},submitted);
      if(result&&inSameComposer()){
        if(!id){setHomeTheme(null);open(result.projectId);}
        else latestConversation();
        openRace(result.taskId);
      }
      return;
    }
    const path=id?(editingRetry?'/api/projects/'+id+'/tasks/'+editingRetry+'/retry':'/api/projects/'+id+'/builds'):'/api/projects';
    const submitted=draft;
    const model=retryDraft?(retryDraft.modelChanged?modelSelection(retryDraft.model):undefined):modelChoice?modelSelection(modelChoice):undefined;
    const result=await sendComposer(path,{prompt:submitted,example,baseVersion:current?.current_version || null,workflow:mode,teamMode:activeTeam,
      connectors:connectorIds,resources:resources.ids,...(id&&!editingRetry?{queueIfBusy:true}:{}),
      ...(model!==undefined?{model}:{}),
      ...(!id&&homeTheme&&!['ask','research'].includes(mode)?{theme:{id:homeTheme.id,revision:homeTheme.revision}}:{})},submitted);
    if (!result||!inSameComposer()) return;
    if (!id) {
      setHomeTheme(null);
      if(mode==='research')composer.updateFor(result.projectId,value=>({...value,mode:'research'}));
      open(result.projectId);
    }else latestConversation();
    setSelected(null);if(!result.queued)setPane('preview');
  }
  async function versionAction(operation:'restore'|ReleaseOperation,targetVersion?:string,initialData?:InitialDataSelection) {
    if (!current || workInProgress || submitting.current) return false;
    const number=current.versions.find(version=>version.id===targetVersion)?.number;
    const message=operation==='restore'?'将 V'+number+' 应用为新的工作台版本？预算保存在原项目。':
      operation==='unpublish'?'下线这个应用？':'确认将 V'+number+' 设为线上版本？';
    if (!initialData&&!window.confirm(message)) return false;
    const result=await send('/api/projects/'+current.id+(operation==='restore'?'/restores':'/releases'),
      {operation,targetVersion,baseVersion:current.current_version,generation:current.generation,...(initialData?{initialData}:{})},Boolean(initialData));
    if(result&&pane!=='release') {setSelected(null);setPane('preview');}
    return Boolean(result);
  }
  async function changeAvailability(paused:boolean){
    if(!current?.published_version||changingAvailability)return;
    if(!window.confirm(paused?'确认暂停线上应用？访问和后台任务将在恢复运行后继续。':'确认恢复线上应用和已启用的后台任务？'))return;
    setChangingAvailability(true);setError('');
    try{
      const result=await api<{generation:number;published_paused_at:string|null}>('/api/projects/'+current.id+'/availability',{
        method:'PATCH',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({paused,version:current.published_version,generation:current.generation})});
      setProject(project=>project?.id===current.id&&project.generation<=result.generation?{...project,...result}:project);
    }catch(error){setError(reason(error));}
    finally{setChangingAvailability(false);setRefresh(value=>value+1);}
  }
  async function retry(task:Task) {
    if (!current || workInProgress) return;
    const result=await send('/api/projects/'+current.id+'/tasks/'+task.id+'/retry',
      {baseVersion:current.current_version,generation:current.generation});
    if(result&&task.kind==='race'){setSelected(null);openRace(result.taskId);}
    else if(result&&pane!=='release'){setSelected(null);showPane('preview');}
  }
  async function stop(task:string) {
    try { await post('/api/projects/'+id+'/tasks/'+task+'/cancel',{});setRefresh(value=>value+1); }
    catch(e) {setError(reason(e));}
  }
  async function decide(task:string,action:'approve'|'revise',feedback:string) {
    try {
      await post('/api/projects/'+id+'/tasks/'+task+'/plan',{action,feedback});
      setRefresh(value=>value+1);
      return true;
    } catch(e) {setError(reason(e));return false;}
  }
  async function decideConnectorAction(task:string,action:string,decision:ConnectorDecision){
    try{
      await post('/api/projects/'+id+'/tasks/'+task+'/connector-actions/'+action,{decision});
      setError('');setRefresh(value=>value+1);
      return true;
    }catch(e){setError(reason(e));setRefresh(value=>value+1);return false;}
  }
  async function createFolder(event:FormEvent) {
    event.preventDefault();
    try {
      const folder=await post<Folder>('/api/project-folders',{name:folderName});
      setFolders(previous=>[...previous,folder]);setFolderName('');setAddingFolder(false);setError('');
      open(null,'projects');setFolderFilter(folder.id);
    } catch(e) {setError(reason(e));}
  }
  async function updateProject(projectId:string,change:{favorite?:boolean;folderId?:string|null;name?:string}) {
    try {
      const patch=await api<Omit<ProjectRow,'releaseUrl'>>('/api/projects/'+projectId,{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify(change)});
      setProjects(previous=>previous.map(row=>row.id===projectId?{...row,...patch}:row));
      setProject(previous=>previous?.id===projectId?{...previous,...patch}:previous);
      setError('');return true;
    } catch(e) {setError(reason(e));return false;}
  }
  function organizeProject(row:ProjectRow,change:OrganizationChange){
    setProjects(previous=>{
      const others=previous.filter(item=>item.id!==row.id);
      if(change.kind==='delete'||change.kind==='archive'&&change.at)return others;
      if(change.kind==='archive')return [{...row,archived_at:null},...others].sort((a,b)=>(b.updated_at||'').localeCompare(a.updated_at||''));
      return previous.map(item=>item.id!==row.id?item:change.kind==='rename'?{...item,name:change.name}:
        {...item,published_version:null,published_paused_at:null,releaseUrl:null,generation:change.generation});
    });
  }
  function organizeFolder(folderId:string,folder:Folder|null){
    setFolders(previous=>folder?previous.map(item=>item.id===folderId?folder:item):previous.filter(item=>item.id!==folderId));
    if(!folder){setFolderFilter(null);setProjects(previous=>previous.map(row=>row.folder_id===folderId?{...row,folder_id:null}:row));}
  }
  async function applyCode(filesToChange:SourceChanges) {
    if(!current?.current_version||selected||workInProgress)return false;
    return Boolean(await send('/api/projects/'+id+'/edits',{baseVersion:current.current_version,files:filesToChange,prompt:'手动编辑源码'}));
  }
  const restoredOrigin=current?.versions.find(version=>version.id===current.versions.find(v=>v.id===current.current_version)?.restored_from);
  const restoreTask=current?.tasks.find(task=>task.kind==='restore');

  function showPane(next:typeof pane) {
    if(next!=='race'){
      const url=new URL(window.location.href);
      if(url.searchParams.has('race')){url.searchParams.delete('race');window.history.replaceState(null,'',url);}
    }
    setPane(next);setSection('result');
  }
  function newProject() {open(null);updateComposer(()=>emptyComposerDraft);resetResourceUpload();requestInput.current?.focus();}
  const renderPublished=(rows:ProjectRow[])=><ProjectGallery projects={rows} onOpen={open} onCreate={newProject}
    showPublished onRemix={chooseRemix} remixDisabled={busy||remixLoading}/>;
  const inspectedVersion=current?.versions.find(version=>version.id===versionId);
  const origin=current?.remixOrigin;
  const importOrigin=current?.importOrigin;
  const githubOrigin=current?.githubOrigin;
  const templateOrigin=current?.templateOrigin;
  const renderStarter=(trial:TemplateTrial,onReload:()=>void)=><Preview key={trial.trialId} frame={trial}
    project="" version="" templateTrial={trial.trialId} onReload={onReload}/>;
  const remixDialog=remixTarget&&<ProjectRemixDialog key={remixTarget.projectId+remixTarget.versionId} target={remixTarget}
    busy={busy} error={error} onClose={()=>{setError('');setRemixTarget(null);}} onSubmit={submitRemix}/>;
  const importDialog=importOpen&&<ProjectImportDialog busy={busy} error={error} onInspect={()=>setError('')} onSubmit={submitImport}
    update={repositoryUpdate} onClose={()=>{setError('');setImportOpen(false);setRepositoryUpdate(null);}}/>;
  if(!id)return <div className="dashboard">
    {modelCheckOpen&&<Suspense fallback={null}><ModelConnection catalog={models} onClose={()=>setModelCheckOpen(false)}
      restoreFocus={()=>modelCheckTrigger.current?.focus()}/></Suspense>}
    {operationsOpen&&<Suspense fallback={null}><OperationStatus onClose={()=>setOperationsOpen(false)}
      restoreFocus={()=>operationsTrigger.current?.focus()}/></Suspense>}
    {raceSettingsOpen&&<RaceSettings catalog={models} current={raceOptions} onClose={()=>setRaceSettingsOpen(false)}
      onSave={value=>{setRaceOptions(value);setRaceSettingsOpen(false);}}/>}
    {themeDialog==='home'&&<ThemeLibrary current={homeTheme} project={false} onChoose={applyTheme} onClose={()=>setThemeDialog(null)}/>}
    {remixDialog}
    {importDialog}
    <aside className="dashboard-sidebar" aria-label="工作区导航">
      <div className="sidebar-heading"><Logo/></div>
      <nav className="dashboard-nav">
        <button aria-current={dashboardView==='home'?'page':undefined} onClick={()=>open(null)}><House size={17}/>首页</button>
        <button aria-current={dashboardView==='resources'?'page':undefined} onClick={()=>open(null,'resources')}><Compass size={17}/>资源</button>
        <button aria-current={dashboardView==='projects'?'page':undefined} onClick={()=>{setFolderFilter(null);open(null,'projects');}}><FolderOpen size={17}/>项目</button>
        <button aria-current={dashboardView==='schedule'?'page':undefined} aria-label="定时任务"
          aria-description={unreadReminders>0?unreadReminders+' 条未读提醒':undefined} onClick={()=>open(null,'schedule')}>
          <CalendarClock size={17}/>定时任务
          {unreadReminders>0&&<span className="reminder-count" aria-hidden="true">{unreadReminders>99?'99+':unreadReminders}</span>}
        </button>
      </nav>
      <button className="new-project" onClick={newProject}><Plus size={16}/>新建项目</button>
      <div className="sidebar-folders"><h2>文件夹</h2>
        {folders.map(folder=><button key={folder.id} aria-pressed={dashboardView==='projects'&&folderFilter===folder.id}
          onClick={()=>{open(null,'projects');setFolderFilter(folder.id);}}><FolderOpen size={14}/>{folder.name}</button>)}
        {addingFolder?<form onSubmit={createFolder}><input aria-label="文件夹名称" value={folderName} maxLength={60}
          onChange={event=>setFolderName(event.target.value)} autoFocus placeholder="文件夹名称"/>
          <div className="actions"><button type="submit" disabled={!folderName.trim()}>保存</button>
            <button type="button" onClick={()=>setAddingFolder(false)}>取消</button></div></form>:
          <button onClick={()=>setAddingFolder(true)}><Plus size={14}/>创建文件夹</button>}
      </div>
      {projects.length>0&&<div className="sidebar-recent"><h2>最近项目</h2>
        {projects.slice(0,8).map(row=><button className="project" key={row.id} onClick={()=>open(row.id)} title={row.name}>
          <Layers3 size={15}/><span>{row.name}</span></button>)}
      </div>}
      <div className="sidebar-footer">
        <button ref={modelCheckTrigger} aria-haspopup="dialog" onClick={()=>{reloadModels();setModelCheckOpen(true);}}><Cpu size={16}/>模型连接</button>
        <button ref={operationsTrigger} aria-haspopup="dialog" onClick={()=>setOperationsOpen(true)}><ActivityIcon size={16}/>运行状态</button>
        <button onClick={onExit}><LogOut size={16}/>退出</button>
      </div>
    </aside>
    <main className="dashboard-main">
      {error&&<p role="alert" className="error dashboard-error">{error}</p>}
      {dashboardView==='home'&&<>
        <section className="welcome">
          <div className="welcome-heading"><h1>你想做什么应用？</h1></div>
          <form className="composer home-composer" onSubmit={submit}>
            <label className="sr-only" htmlFor="request">描述你的应用</label>
            <textarea ref={requestInput} id="request" rows={4} maxLength={8000} placeholder="描述想做的应用、用户和需要完成的操作"
              value={draft} onChange={event=>setDraft(event.target.value)} onPaste={event=>{if(!busy)resources.paste(event);}}/>
            <div className="composer-controls"><AgentContext connectors={connectorIds} selection={resources} disabled={busy}
              onConnectors={setConnectorIds}/>{!['ask','research'].includes(mode)&&<button type="button" className="context-trigger theme-trigger" disabled={busy}
                onClick={()=>setThemeDialog('home')} aria-label="为构建选择主题"><Palette size={15}/><span>{homeTheme?.name??'主题'}</span></button>}
              <span className="composer-spacer"/>
              {!raceOptions&&<><AgentTeamPicker mode={team} prompt={draft} onMode={chooseTeam} onPrompt={setDraft} disabled={busy} research={mode==='research'}/>
                <WorkflowPicker mode={mode} onChange={setMode}/><ModelPicker catalog={models} value={modelChoice} onChange={chooseModel} disabled={busy}/></>}
              <RaceModeButton current={raceOptions} disabled={busy||mode!=='build'} onClick={()=>setRaceSettingsOpen(true)}/>
              <button className="primary" disabled={busy||resources.uploading||!draft.trim()}>{busy?'提交中…':raceOptions?'开始竞赛':mode==='research'?'开始研究':mode==='ask'?'发送问题':'开始构建'} <ArrowUp size={16}/></button>
            </div>
          </form>
          <div className="quick-examples" aria-label="试用示例">
            {templates.map(({id:templateId,title,icon:Icon})=><button key={templateId} onClick={()=>chooseExample(templateId)}
              aria-label={'试试'+title} id={'example-'+templateId}><Icon size={15}/>{title}</button>)}
            <button type="button" onClick={openImport}><FileCode2 size={15}/>导入项目</button>
          </div>
        </section>
        <section className="dashboard-library">
          <header className="library-header"><nav aria-label="首页资源">
            <button aria-pressed={projectTab==='discover'} onClick={()=>setProjectTab('discover')}>发现</button>
            <button aria-pressed={projectTab==='recent'} onClick={()=>setProjectTab('recent')}>最近项目</button>
            <button aria-pressed={projectTab==='templates'} onClick={()=>setProjectTab('templates')}>模板</button>
          </nav><button onClick={()=>{
            if(projectTab==='recent'){setFolderFilter(null);open(null,'projects');}
            else{setResourceTab(projectTab);open(null,'resources');}
          }}>查看全部 <ArrowUpRight size={14}/></button></header>
          {projectTab==='recent'?<ProjectGallery projects={projects.slice(0,6)} onOpen={open} onCreate={newProject}/>:
            projectTab==='discover'?<div className="resource-discover">
              <Suspense fallback={null}><PublishedDiscovery compact revision={discoverRevision} render={renderPublished}/></Suspense>
              <div><h2>精选模板</h2><StarterGallery compact renderTrial={renderStarter} onCreated={open}/></div>
            </div>:
            <StarterGallery compact renderTrial={renderStarter} onCreated={open}/>}
        </section>
      </>}
      {dashboardView==='projects'&&<Suspense fallback={<p role="status">正在加载项目列表…</p>}>
        <ProjectOrganization key={folderFilter??'all'} folder={folders.find(folder=>folder.id===folderFilter)}
          onCreate={newProject} onImport={openImport} onFolderChange={organizeFolder} onProjectChange={organizeProject} onSync={syncOrganization}
          render={(rows,archived,onManage,onUpdated)=><ProjectGallery projects={rows} onOpen={open}
            onCreate={newProject} folders={folders} onManage={onManage}
            onUpdate={archived?undefined:(id,patch)=>void updateProject(id,patch).then(ok=>{if(ok)onUpdated();})}/>}/>
      </Suspense>}
      {dashboardView==='resources'&&<section className="dashboard-page"><header><h1>资源</h1></header>
        <nav className="resource-tabs" aria-label="资源类型">
          <button aria-pressed={resourceTab==='discover'} onClick={()=>setResourceTab('discover')}>发现</button>
          <button aria-pressed={resourceTab==='templates'} onClick={()=>setResourceTab('templates')}>模板</button>
          <button aria-pressed={resourceTab==='library'} onClick={()=>setResourceTab('library')}>资料</button>
          <button aria-pressed={resourceTab==='connectors'} onClick={()=>setResourceTab('connectors')}>连接器</button>
        </nav>
        {resourceTab==='templates'&&<StarterGallery renderTrial={renderStarter} onCreated={open}/>}
        {resourceTab==='discover'&&<div className="resource-discover">
          <Suspense fallback={<p role="status">正在读取已发布应用…</p>}>
            <PublishedDiscovery revision={discoverRevision} render={renderPublished}/>
          </Suspense>
          <div><header><h2>精选模板</h2><button type="button" onClick={()=>setResourceTab('templates')}>浏览全部模板</button></header>
            <StarterGallery compact renderTrial={renderStarter} onCreated={open}/></div>
        </div>}
        {resourceTab==='library'&&<AgentLibrary/>}
        {resourceTab==='connectors'&&<Connectors/>}
      </section>}
      {dashboardView==='schedule'&&<SchedulePanel projects={projects} onProject={open} onUnread={setUnreadReminders} models={models} reloadModels={reloadModels}/>}
    </main>
  </div>;

  return <main className="workspace">
    {raceSettingsOpen&&<RaceSettings catalog={models} current={raceOptions} onClose={()=>setRaceSettingsOpen(false)}
      onSave={value=>{setRaceOptions(value);setRaceSettingsOpen(false);}}/>}
    {themeDialog==='project'&&artifact&&<ThemeLibrary current={artifact.artifact.theme??null} project
      onChoose={applyTheme} onClose={()=>setThemeDialog(null)}/>}
    {remixDialog}
    {importDialog}
    {githubPushOpen&&current?.current_version&&githubOrigin&&<Suspense fallback={<p role="status">正在加载 GitHub 推送…</p>}><GitHubPush project={id} version={current.current_version}
      repository={githubOrigin.owner+'/'+githubOrigin.name} branch={githubOrigin.ref} url={githubUrl(githubOrigin)}
      locked={busy||workInProgress||Boolean(selected)} onClose={()=>setGithubPushOpen(false)} onChange={()=>setRefresh(value=>value+1)}/></Suspense>}
    {githubRepositoryOpen&&current?.current_version&&<Suspense fallback={<p role="status">正在加载 GitHub 连接…</p>}>
      <GitHubRepository project={id} version={current.current_version} linked={Boolean(githubOrigin&&current.githubPushEnabled)}
        onClose={()=>setGithubRepositoryOpen(false)} onChange={()=>setRefresh(value=>value+1)}
        onPush={()=>{setGithubRepositoryOpen(false);setGithubPushOpen(true);}}/>
    </Suspense>}
    <header className="workspace-header">
      <div className="titlebar">
        <button className="icon-button" onClick={()=>open(null)} aria-label="返回首页" title="返回首页"><ArrowLeft size={18}/></button>
        {current&&nameDraft!==null?<form className="rename-project" onSubmit={event=>{
          event.preventDefault();if(nameDraft.trim())void updateProject(id,{name:nameDraft}).then(success=>{if(success)setNameDraft(null);});
        }}><input autoFocus aria-label="项目名称" required maxLength={80} value={nameDraft}
          onKeyDown={event=>{if(event.key==='Escape'){event.preventDefault();setNameDraft(null);}}}
          onChange={event=>setNameDraft(event.target.value)}/><button className="primary" type="submit" disabled={!nameDraft.trim()}>保存</button></form>:
          <h1 title={current?.name}>{current?<button className="project-name" title="重命名项目" onClick={()=>setNameDraft(current.name)}>{current.name}</button>:'项目'}</h1>}
        <button className="icon-button conversation-toggle" aria-expanded={showConversation}
          aria-label={showConversation?'隐藏对话':'展开对话'} onClick={()=>setShowConversation(value=>!value)}>
          {showConversation?<PanelLeftClose size={17}/>:<PanelLeftOpen size={17}/>}
        </button>
      </div>
      <nav className="toolbar" aria-label="项目工具">
        <button aria-pressed={pane==='preview'} onClick={()=>showPane('preview')}><Eye size={16}/>预览</button>
        <button aria-pressed={pane==='source'} onClick={()=>showPane('source')}><Code2 size={16}/>源码</button>
        <button aria-pressed={pane==='data'} onClick={()=>showPane('data')}><Database size={16}/>数据</button>
        <button aria-pressed={pane==='storage'} onClick={()=>showPane('storage')}><Box size={16}/>存储</button>
        <button aria-pressed={pane==='jobs'} onClick={()=>showPane('jobs')}><CalendarClock size={16}/>后台任务</button>
        <button aria-pressed={pane==='history'} onClick={()=>openHistory('versions')}><History size={16}/>历史</button>
        {newestRace&&<button aria-pressed={pane==='race'} onClick={()=>openRace(newestRace.id)}>竞赛</button>}
      </nav>
      <div className="workspace-actions">
        {current?.published_version&&<a href={current.releaseUrl} target="_blank" rel="noreferrer">打开线上应用 <ArrowUpRight size={15}/></a>}
        <button className="primary" aria-pressed={pane==='release'} onClick={()=>showPane('release')}>发布</button>
        <button className="icon-button" aria-label="退出" title="退出" onClick={onExit}><LogOut size={16}/></button>
      </div>
    </header>
    {origin&&<aside className="workspace-origin" aria-label="Remix 来源"><GitFork size={15}/><span>Remix 自</span>
      <a href={'/?preview='+origin.source_project_id+'&version='+origin.source_version_id} target="_blank" rel="noreferrer">
        {origin.source_name} · V{origin.source_version_number}</a>
      {origin.copied_data&&<small>已复制{origin.source_environment==='published'?'线上':'开发'}数据到开发预览</small>}
    </aside>}
    {githubOrigin?<aside className="workspace-origin" aria-label="GitHub 来源"><GitFork size={15}/>
      <a href={githubUrl(githubOrigin)} target="_blank" rel="noreferrer">{githubOrigin.owner}/{githubOrigin.name}</a>
      {githubOrigin.tracking&&<small>{githubOrigin.ref}</small>}
      {githubOrigin.unseeded?<small>待首次推送</small>:githubOrigin.revision&&<a href={githubUrl(githubOrigin)+'/commit/'+githubOrigin.revision} target="_blank"
        rel="noreferrer">已同步 {githubOrigin.revision.slice(0,8)}</a>}
      {githubOrigin.tracking&&<button type="button" disabled={busy||workInProgress||Boolean(selected)||!current?.current_version}
        onClick={openRepositoryUpdate}>获取 GitHub 更新</button>}
      {current?.githubPushEnabled&&<button type="button" onClick={()=>setGithubPushOpen(true)}>推送到 GitHub</button>}
    </aside>:importOrigin&&<aside className="workspace-origin" aria-label="导入来源"><FileCode2 size={15}/><span>导入自 {importOrigin.filename}</span>
      {importOrigin.source_project_name&&<small>{importOrigin.source_project_name}{importOrigin.source_version_number!==null&&` · V${importOrigin.source_version_number}`}</small>}
    </aside>}
    {templateOrigin&&<aside className="workspace-origin" aria-label="模板来源"><Layers3 size={15}/><span>模板 {templateOrigin.template_name}</span></aside>}
    {current?.githubCreateEnabled&&current.current_version&&<aside className="workspace-origin" aria-label="GitHub 连接">
      <GitFork size={15}/><button type="button" disabled={busy||workInProgress||Boolean(selected)}
        onClick={()=>setGithubRepositoryOpen(true)}>连接 GitHub</button>
    </aside>}
    {error&&<p role="alert" className="error workspace-error">{error}</p>}
    {!connected&&<p role="status" className="workspace-status">正在重新连接工作台…</p>}
    <nav className="mobile-workspace-tabs" aria-label="工作台视图">
      <button aria-pressed={section==='conversation'} onClick={()=>setSection('conversation')}>对话</button>
      <button aria-pressed={section==='result'} onClick={()=>setSection('result')}>应用与源码</button>
    </nav>
    <div className="columns" data-section={section} data-collapsed={!showConversation}>
      <section className="conversation" aria-label="项目对话">
        <div className="conversation-header"><h2>项目对话</h2><div className="conversation-tools">
          {active&&<span className="working" role="status"><span/>{active.pending_action?phases.tool_approval_required:(phases[active.phase]||active.phase)}</span>}
          <button type="button" className="icon-button" title="对话历史" aria-label="对话历史" onClick={()=>openHistory('messages')}><History size={16}/></button>
        </div></div>
        {(canSeeOlder||chatWindow)&&<nav className="conversation-pagination" aria-label="对话分页">
          {canSeeOlder&&chatTasks[0]&&<button type="button" disabled={chatLoading}
            onClick={()=>void openConversation({before:chatTasks[0].id})}>查看更早对话</button>}
          {chatWindow?.hasNewer&&chatTasks.length>0&&<button type="button" disabled={chatLoading}
            onClick={()=>void openConversation({after:chatTasks.at(-1)!.id})}>查看较新对话</button>}
          {chatWindow&&<button type="button" disabled={chatLoading} onClick={latestConversation}>返回最新对话</button>}
        </nav>}
        <div ref={chatList} className="tasks" aria-live="polite" onScroll={event=>{
          const node=event.currentTarget;
          keepChatEnd.current=node.scrollHeight-node.scrollTop-node.clientHeight<80;
        }}>
          {chatFocus?.source==='followup'&&<article className="chat-turn" aria-label="历史队列需求">
            <div className="message-user plan-feedback-message" id={'message-'+chatFocus.id} tabIndex={-1} data-highlighted={true}>
              <small>{followupMessageStatus(chatFocus.status)}{chatFocus.created_at&&<> · <time dateTime={chatFocus.created_at}>{timestamp(chatFocus.created_at)}</time></>}</small>
              <p>{chatFocus.body}</p>
            </div>
          </article>}
          {chatTasks.map(task=><Activity key={task.id} project={id} task={task} highlight={chatFocus?.id}
            versions={current?.versions??[]} busy={busy||workInProgress} onStop={()=>void stop(task.id)}
            onRetry={()=>void retry(task)} onVersion={showVersion} onPlan={(action,feedback)=>decide(task.id,action,feedback)}
            canResolve={Boolean(current)&&!busy&&!workInProgress&&!selected&&task.base_version===current?.current_version}
            onResolve={task.kind==='build'&&task.phase==='failed'&&task.diagnostic?()=>void repairTask(task):undefined}
            reportAttached={Boolean(task.research_resource_id&&resources.ids.includes(task.research_resource_id))}
            referencesFull={resources.ids.length>=referenceLimit} onAttachReport={()=>void attachResearchReport(task)}
            onRace={task.kind==='race'?()=>openRace(task.id):undefined}
            onConnectorAction={(action,decision)=>decideConnectorAction(task.id,action,decision)}
            onEdit={()=>{resetResourceUpload();updateComposer(value=>({...value,text:task.prompt??'',mode:task.workflow||'build',
              retry:{taskId:task.id,team:task.agent_team?.mode??'engineer',model:task.model_profile,modelChanged:false},race:undefined,
              connectorIds:task.connector_ids??[],resourceIds:task.resources?.map(item=>item.id)??[]}));}}/>)}
          {!chatTasks.length&&!chatFocus&&<p className="empty">{current?'项目还没有对话':'正在打开项目…'}</p>}
          {current&&!chatWindow&&<ProjectFollowups key={id} project={id} followups={followups} onRefresh={()=>setRefresh(value=>value+1)}
            onReuse={item=>{clearRetry();setDraft(item.prompt);setMode(item.workflow);
              setTeam(item.agent_team?.mode??'engineer');
              setModelChoice(item.model_profile);
              setConnectorIds(item.connector_ids);replaceResources(item.resources.map(resource=>resource.id));}}/>}
        </div>
        <form className="composer chat-composer" onSubmit={submit}>
          <label htmlFor="change" className="sr-only">{editingRetry?'编辑重试需求':mode==='ask'?'输入问题':'描述修改'}</label>
          {selected&&<p className="composer-note">返回当前版本后可提交修改。</p>}
          <textarea id="change" rows={3} maxLength={8000} placeholder={editingRetry?'修改需求后重试':mode==='ask'?'想了解什么？':'这次想改什么？'}
            value={draft} onChange={e=>setDraft(e.target.value)} onPaste={event=>{if(!busy&&!selected)resources.paste(event);}}/>
          <div className="composer-controls">
            <AgentContext connectors={connectorIds} selection={resources} disabled={busy||!!selected} onConnectors={setConnectorIds}/>
            {!raceOptions&&<>{editingRetry?<button type="button" onClick={clearRetry}>取消重试关联</button>:
              <WorkflowPicker mode={mode} onChange={setMode}/>}
              <AgentTeamPicker mode={activeTeam} prompt={draft} onMode={chooseTeam} onPrompt={setDraft} disabled={busy||!!selected} research={mode==='research'}/>
              <ModelPicker catalog={models} value={retryDraft?retryDraft.model:modelChoice} onChange={chooseModel} disabled={busy||!!selected}/></>}
            <RaceModeButton current={raceOptions} disabled={busy||!!selected||!!editingRetry||mode!=='build'} onClick={()=>setRaceSettingsOpen(true)}/>
            <button className="primary" disabled={busy||resources.uploading||Boolean((editingRetry||raceOptions)&&workInProgress)||!!selected||!current||!draft.trim()}>
              {raceOptions?'开始竞赛':workInProgress&&!editingRetry?'加入队列':mode==='research'?'开始研究':mode==='ask'?'发送问题':'提交需求'} <ArrowUp size={15}/></button>
          </div>
        </form>
      </section>
      <section className="result" aria-label="项目结果">
        {pane==='race'&&validId(raceId)&&<RacePanel key={raceId} project={id} taskId={raceId} currentVersion={current?.current_version??null}
          busy={busy||workInProgress} onApply={candidate=>void adoptRaceCandidate(candidate)} onReturn={()=>showPane('preview')}
          render={frame=><Preview key={frame.channel} frame={frame} project={id} version={frame.id} previewId={frame.previewId}/>}/>}
        <div hidden={pane!=='preview'} className="preview-panel" data-device={mobile?'mobile':'desktop'}>
          <div className="preview-toolbar">
            <div className="preview-devices" role="group" aria-label="预览设备">
              <button className="icon-button" title="桌面预览" aria-label="桌面预览" aria-pressed={!mobile} onClick={()=>setMobile(false)}><Monitor size={17}/></button>
              <button className="icon-button" title="手机预览" aria-label="手机预览" aria-pressed={mobile} onClick={()=>setMobile(true)}><Smartphone size={17}/></button>
              <button className="icon-button" aria-label="刷新预览" title="刷新预览" disabled={!versionId}
                onClick={()=>{setDesignPlayback(null);setPreviewReload(value=>value+1);}}><RefreshCw size={16}/></button>
              <button className="icon-button preview-console-toggle" aria-label="预览控制台" title="预览控制台" aria-expanded={consoleOpen}
                disabled={!versionId} onClick={()=>setConsoleOpen(open=>!open)}><Terminal size={16}/>
                {previewErrors>0&&<small aria-hidden="true">{Math.min(previewErrors,99)}</small>}</button>
              <button className="icon-button" aria-label="选择页面元素" title="选择页面元素" disabled={!artifact||!!selected||busy||workInProgress}
                aria-pressed={design} onClick={toggleDesign}><MousePointer2 size={16}/></button>
              {design&&<button className="icon-button" aria-label="多选元素" title="多选元素" aria-pressed={multiSelect}
                disabled={busy||workInProgress} onClick={()=>setMultiSelect(value=>!value)}><Layers3 size={16}/></button>}
              <button className="icon-button" aria-label="项目主题" title={artifact?.artifact.theme?.name??'项目主题'}
                disabled={!artifact||!!selected||busy||workInProgress} onClick={()=>setThemeDialog('project')}><Palette size={16}/></button>
            </div>
            <span className="preview-location">{selected?'历史预览':'应用首页'}{artifact&&<strong>V{artifact.number}</strong>}</span>
            <div className="preview-actions">
              {selected&&<button onClick={()=>setSelected(null)}>返回当前版本</button>}
              {artifact&&versionId&&<a title="在新标签打开预览" aria-label="在新标签打开预览"
                href={'/?preview='+id+'&version='+versionId} target="_blank" rel="noreferrer"><ArrowUpRight size={16}/></a>}
              {inspectedVersion&&<button type="button" disabled={busy||remixLoading} aria-label="Remix 当前预览版本"
                onClick={()=>remixVersion(inspectedVersion)}><GitFork size={15}/> Remix</button>}
              {artifact&&versionId&&<button disabled={busy||workInProgress} onClick={()=>void versionAction('publish',versionId)}>发布此版本</button>}
            </div>
          </div>
          {design&&<VisualEditorPanel targets={designSelection} changes={designDraft} instruction={designInstruction} restoring={restoringDesign}
            groups={visualGroups} edits={visualDrafts}
            pinned={pinnedDesign} busy={busy||workInProgress} onChange={setDesignDraft} onPin={pinDesign} onMedia={()=>setMediaOpen(true)} onRemake={openRemake}
            mediaName={selectedMedia?designMedia[selectedMedia]?.name:undefined} onPlayback={()=>setDesignPlayback(element?{...element}:null)}
            onInstruction={setDesignInstruction} onIcon={()=>setIconOpen(true)} onDiscard={discardDesign} onSelectPin={selectPinned} onRemovePin={removePin}
            onRestore={()=>{setDesignInstruction('');setRestoringDesign(true);}} onAgent={addDesignRequest} onCommit={()=>void saveVisualDesign()}/>}
          {mediaOpen&&design&&(element?.tag==='img'||element?.tag==='video')&&
            <VisualMediaPicker kind={element.tag==='video'?'video':'image'} onPick={pickVisualMedia} onClose={()=>setMediaOpen(false)}/>}
          {iconOpen&&design&&element?.tag==='svg'&&<VisualIconPicker onPick={icon=>{
            setDesignDraft(previous=>({...previous,icon}));setIconOpen(false);
          }} onClose={()=>setIconOpen(false)}/>}
          {mediaCapture&&versionId&&element&&(element.tag==='img'||element.tag==='video')&&<MediaRemakeDialog
            project={id} version={versionId} kind={element.tag==='img'?'image':'video'} target={mediaCapture}
            source={remakeSource} selectionCount={designSelection.length} onClose={closeRemake}
            onPick={media=>{pickVisualMedia(media);closeRemake();}}/>}
          {consoleOpen&&versionId&&<PreviewConsole entries={previewConsole.entries} dropped={previewConsole.dropped}
            editable={!selected&&artifact?.mode==='current'} busy={busy||workInProgress} onClear={previewConsole.clear}
            onRepair={(path,entries)=>void repairPreview(path,entries)}/>}
          <div className="preview-content">
            {artifact&&versionId?<Preview key={artifact.channel} frame={artifact} project={id} version={versionId} previewId={artifact.previewId}
              mobile={mobile} onReload={()=>{setDesignPlayback(null);setPreviewReload(value=>value+1);}}
              designMode={design} designDrafts={visualDrafts} designMedia={previewMedia} designTargets={designTargets} designPlayback={designPlayback}
              mediaCapture={mediaCapture} onMediaSource={acceptMediaSource} onConsole={previewConsole.receive} onSelectElement={selectElement}/>:
              <div className="preview-empty"><span><Monitor size={30}/></span><strong>{versionId?'正在加载预览…':
                active?.kind==='remix'?'正在准备 Remix…':active?.kind==='import'?'正在构建导入项目…':active?'正在构建应用…':'暂无可预览版本'}</strong>
                {!active&&!versionId&&<p>完成首次构建后，应用会出现在这里。</p>}</div>}
          </div>
        </div>
        {artifact&&versionId&&<div className="source-content" hidden={pane!=='source'}>
          <SourcePanel key={artifact.channel} artifact={artifact} source={source} onSelect={setSource}
            locked={Boolean(selected||workInProgress||busy)} onSave={applyCode} exportUrl={projectExport(id,versionId)}/></div>}
        {pane==='source'&&!artifact&&<p className="empty" role="status">{versionId?'正在读取源码…':'完成构建后可查看源码'}</p>}
      {pane==='history' && <><nav className="resource-tabs history-tabs" aria-label="历史类型">
        <button type="button" aria-pressed={historyTab==='versions'} onClick={()=>setHistoryTab('versions')}>版本</button>
        <button type="button" aria-pressed={historyTab==='messages'} onClick={()=>setHistoryTab('messages')}>消息</button>
        <button type="button" aria-pressed={historyTab==='compare'} onClick={()=>comparison.target?setHistoryTab('compare'):compareVersion()}>比较版本</button>
        {historyTab==='compare'&&beforeHistory.current==='release'&&<button type="button" onClick={()=>showPane('release')}>返回发布</button>}
      </nav>{historyTab==='messages'?<ProjectMessages key={id} project={id} jumping={chatLoading}
        onJump={message=>void openConversation({message})}/>:historyTab==='compare'?<VersionComparison key={id}
          project={id} versions={current?.versions??[]} selection={comparison} onSelection={setComparison} onSource={showComparedSource}
          exportUrl={version=>projectExport(id,version)}/>:
          <div className="versions">
        {!current?.versions.length&&<p className="empty">{current?'暂无版本':'正在读取版本…'}</p>}
        {restoreTask&&!terminal.has(restoreTask.phase)&&<p className="release-status" role="status">恢复版本 · {phases[restoreTask.phase]||restoreTask.phase}</p>}
        {restoreTask?.phase==='failed'&&<p className="error" role="alert">恢复失败{restoreTask.error?'：'+restoreTask.error:''}</p>}
        {current?.versions.map(version=><article key={version.id}>
        <b>V{version.number}</b> {version.id===current.current_version?'工作台当前':''} {version.id===current.published_version?'线上':''}
        <p><time dateTime={version.created_at}>{timestamp(version.created_at)}</time></p>
        {version.kind==='remix'&&origin?<p className="version-origin">Remix 自 {origin.source_name} · V{origin.source_version_number}</p>:
        version.github_revision&&githubOrigin?<p className="version-origin">GitHub 提交 <a href={githubUrl(githubOrigin)+'/commit/'+version.github_revision}
          target="_blank" rel="noreferrer"><code>{version.github_revision.slice(0,8)}</code></a></p>:
        version.kind==='import'&&importOrigin?<p className="version-origin">导入自 {importOrigin.filename}</p>:
        version.restored_from?<p className="version-origin">恢复自 {version.restored_from_number!==null?'V'+version.restored_from_number:
          <code>{version.restored_from}</code>}</p>:
          <p className="version-origin">来源构建任务 <code>{version.source_task}</code></p>}
        <div><button onClick={()=>showVersion(version.id)}>预览</button>
          {current.versions.length>1&&<button type="button" aria-label={'比较 V'+version.number} onClick={()=>compareVersion(version.id)}>比较</button>}
          <button type="button" disabled={busy||remixLoading} aria-label={'Remix V'+version.number} onClick={()=>remixVersion(version)}>Remix</button>
          {version.id!==current.current_version && <button disabled={busy||workInProgress} onClick={()=>void versionAction('restore',version.id)}>{restoredOrigin && version.number>restoredOrigin.number?'再次应用':'恢复'}</button>}
          {version.id!==current.published_version && version.was_published &&
            <button disabled={busy||workInProgress} onClick={()=>void versionAction('rollback',version.id)}>回滚线上</button>}</div>
      </article>)}{current?.published_version && <button disabled={busy||workInProgress} onClick={()=>void versionAction('unpublish')}>下线应用</button>}</div>}</>}
      {pane==='data'&&<ProjectDataPanel key={id} project={id} onPreviewDataChange={()=>setPreviewReload(value=>value+1)}/>}
      {pane==='storage'&&<ProjectStoragePanel key={id} project={id}/>}
      {pane==='jobs'&&<ApplicationJobs key={id} project={id} onCompose={()=>{
        setSelected(null);setMode('build');
        setDraft(value=>value.trim()?value:'为当前应用添加一个后台任务，请先明确执行时间、时区、使用的数据和结果。');
        setShowConversation(true);showPane('preview');setSection('conversation');
        requestAnimationFrame(()=>document.getElementById('change')?.focus());
      }}/>}
      {pane==='release'&&(current?<ReleasePanel key={current.id} project={current} onDomainsChange={()=>setRefresh(value=>value+1)}
        onAvailability={paused=>void changeAvailability(paused)} changingAvailability={changingAvailability}
        onReviewData={kind=>showPane(kind)} onPublishData={(version,selection)=>versionAction('publish',version,selection)}
        onInvestigate={request=>{
          const next=[draft,request].filter(Boolean).join('\n\n');
          if(next.length>8000){setError('输入框剩余空间不足，可先精简草稿。');return;}
          setDraft(next);setMode('build');clearRetry();setSelected(null);setShowConversation(true);setSection('conversation');
          requestAnimationFrame(()=>document.getElementById('change')?.focus());
        }}
        selectedVersion={current.versions.find(version=>version.id===versionId)} disabled={busy||workInProgress}
        onAction={(operation,version)=>void versionAction(operation,version)} onRetry={task=>void retry(task)}
        onCompare={(base,target)=>compareVersion(target,base)}/>:
        <p className="empty" role="status">正在读取发布信息…</p>)}
      </section>
    </div>
  </main>;
}
