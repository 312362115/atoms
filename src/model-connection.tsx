import {useEffect,useRef,useState} from 'react';
import type {FormEvent} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {ModelPicker,modelSelection} from './model-picker';
import type {ModelCatalog,ModelChoice} from './model-picker';
import {api,post,reason} from './requests';

type Mode='chat'|'tools';
type Check={id:string;mode:Mode;phase:'queued'|'running'|'succeeded'|'failed'|'unknown';
  requested_model:ModelChoice|null;checked_model:ModelChoice|null;error_code:string|null;http_status:number|null;
  protocol:'json'|'sse'|null;elapsed_ms:number|null;created_at:string;completed_at:string|null};

const path='/api/agent/model-checks';
const pending=(check:Check)=>check.phase==='queued'||check.phase==='running';
const phases={queued:'等待 Worker',running:'检测中',succeeded:'检测通过',failed:'检测失败',unknown:'结果未确认'};
const modes={chat:'文本回复',tools:'工具调用'};
const details:Record<string,string>={
  MODEL_NOT_CONFIGURED:'Worker 缺少模型或模型凭据配置。',
  MODEL_PROFILE_CHANGED:'API 与 Worker 的模型配置版本不一致。',
  MODEL_PROFILES_INVALID:'模型目录配置无效。',
  MODEL_CHECK_AUTH:'模型服务拒绝授权，请检查 Worker 凭据和模型权限。',
  MODEL_CHECK_NOT_FOUND:'模型服务找不到端点或模型。',
  MODEL_CHECK_RATE_LIMIT:'模型服务返回限流，请稍后检测。',
  MODEL_CHECK_UPSTREAM:'模型服务暂时不可用。',
  MODEL_CHECK_REJECTED:'模型服务拒绝请求，请检查模型与接口配置。',
  MODEL_CHECK_TIMEOUT:'等待模型响应超时。',
  MODEL_CHECK_NETWORK:'Worker 无法连接模型服务。',
  MODEL_CHECK_TRUNCATED:'模型响应在完成前被截断。',
  MODEL_CHECK_RESPONSE:'模型响应不符合预期格式。',
  MODEL_CHECK_TOOLS:'模型未返回有效的检测工具调用。',
  MODEL_CHECK_WORKER:'Worker 未能在规定时间内执行检测。',
  MODEL_CHECK_QUOTA:'工作区已达到模型调用小时配额。',
  MODEL_BUDGET_CONFIG_REQUIRED:'所选模型缺少用量预留上限或单价配置。',
  MODEL_CHECK_UNKNOWN:'检测执行中断，模型服务端的处理结果未确认。',
};
const dateFormat=new Intl.DateTimeFormat('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});

export default function ModelConnection({catalog,onClose,restoreFocus}:{catalog:ModelCatalog|null;onClose:()=>void;restoreFocus:()=>void}){
  const [mode,setMode]=useState<Mode>('chat');
  const [model,setModel]=useState<ModelChoice|null>(null);
  const [checks,setChecks]=useState<Check[]|null>(null);
  const [refresh,setRefresh]=useState(0);
  const [loadError,setLoadError]=useState('');
  const [submitError,setSubmitError]=useState('');
  const [submitting,setSubmitting]=useState(false);
  const submission=useRef<{signature:string;key:string}|null>(null);
  const latest=checks?.[0];
  const busy=submitting||Boolean(checks?.some(pending));
  const modelChanged=Boolean(model&&!catalog?.models.some(item=>item.id===model.id&&item.revision===model.revision));

  useEffect(()=>{
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>|undefined;
    async function load(){
      try{
        const result=await api<{checks:Check[]}>(path,{signal:controller.signal});
        if(controller.signal.aborted)return;
        setChecks(result.checks);
        setLoadError('');
        if(result.checks.some(pending))timer=setTimeout(load,1250);
      }catch(error){
        if(!controller.signal.aborted)setLoadError(reason(error));
      }
    }
    void load();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[refresh]);

  async function submit(event:FormEvent){
    event.preventDefault();
    if(busy||modelChanged)return;
    setSubmitting(true);
    setSubmitError('');
    const input={mode,model:modelSelection(model)};
    const signature=JSON.stringify(input);
    if(submission.current?.signature!==signature)submission.current={signature,key:crypto.randomUUID()};
    try{
      const result=await post<Check>(path,input,submission.current.key);
      setChecks(previous=>[result,...(previous??[]).filter(check=>check.id!==result.id)].slice(0,12));
      submission.current=null;
    }catch(error){setSubmitError(reason(error));}
    finally{setSubmitting(false);setRefresh(value=>value+1);}
  }

  return <Dialog.Root open onOpenChange={open=>{if(!open&&!submitting)onClose();}}>
    <Dialog.Portal><Dialog.Overlay className="dialog-overlay"/>
      <Dialog.Content className="agent-dialog model-connection-dialog" onCloseAutoFocus={event=>{event.preventDefault();restoreFocus();}}>
        <header><Dialog.Title>模型连接</Dialog.Title><Dialog.Close asChild><button disabled={submitting}>关闭</button></Dialog.Close></header>
        <Dialog.Description>发送一条检测请求到模型服务，计入工作区模型调用额度。</Dialog.Description>
        <form className="model-connection-form" onSubmit={submit}>
          <ModelPicker catalog={catalog} value={model} onChange={setModel} disabled={busy} ariaLabel="检测模型" showLabel/>
          <label>检测方式<select value={mode} disabled={busy} onChange={event=>setMode(event.target.value as Mode)}>
            <option value="chat">文本回复</option><option value="tools">工具调用</option>
          </select></label>
          <button className="primary" disabled={busy||modelChanged||catalog?.status==='invalid'} type="submit">检测连接</button>
        </form>
        {catalog?.status==='invalid'&&<p role="alert" className="error">模型目录配置无效。</p>}
        {modelChanged&&<p role="alert" className="error">模型配置已更新，请重新选择。</p>}
        {submitError&&<p role="alert" className="error">{submitError}</p>}
        {loadError&&<div className="actions"><p role="alert" className="error">{loadError}</p>
          <button onClick={()=>setRefresh(value=>value+1)}>刷新检测记录</button></div>}
        <p role="status">{latest?phases[latest.phase]:checks?'暂无检测记录':loadError?'检测记录暂不可用':'正在加载检测记录'}</p>
        {checks&&checks.length>0&&<ol className="model-connection-results" aria-label="检测记录">
          {checks.map(check=>{
            const model=check.checked_model??check.requested_model;
            const date=check.completed_at??check.created_at;
            return <li key={check.id}>
              <div><strong>{model?.label??'部署默认模型'}</strong><time dateTime={date}>{dateFormat.format(new Date(date))}</time></div>
              <div><span>{modes[check.mode]} · {phases[check.phase]}</span><span>{[
                check.http_status&&'HTTP '+check.http_status,check.protocol==='sse'?'流式':check.protocol==='json'?'JSON':null,
                check.elapsed_ms!==null?check.elapsed_ms+' ms':null,
              ].filter(Boolean).join(' · ')}</span></div>
              {model&&<code>{model.model}</code>}
              {check.error_code&&<p>{details[check.error_code]??'检测未完成，请重试。'}</p>}
            </li>;
          })}
        </ol>}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
