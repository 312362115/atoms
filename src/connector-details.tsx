import {useEffect,useState} from 'react';
import type {ReactNode} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {RefreshCw,X} from 'lucide-react';
import {api,post,reason} from './requests';

export type ConnectorHealth='unchecked'|'healthy'|'unavailable'|'no_tools'|'reauthorize';
export type Connector={
  id:string;name:string;description:string;configured:boolean;connected:boolean;authorization:'service'|'oauth';
  reauthorize:boolean;allows_write:boolean;health:ConnectorHealth;toolCount:number;
};
type ConnectorDetail={
  id:string;configured:boolean;connection:'connected'|'disconnected'|'reauthorize';status:ConnectorHealth;connectedAt:string|null;
  checkedAt:string|null;tools:{name:string;access:'read'|'write';research:boolean}[];
};
const healthLabels:Record<ConnectorHealth,string>={
  unchecked:'尚未检查',healthy:'连接正常',unavailable:'暂时无法连接',no_tools:'没有可用工具',reauthorize:'需要重新授权',
};
const dateTime=(time:string)=>new Date(time).toLocaleString('zh-CN',{dateStyle:'short',timeStyle:'short'});

export function connectorLabel(item:Connector){
  if(!item.configured)return '待配置';
  if(item.reauthorize)return healthLabels.reauthorize;
  if(!item.connected)return '未连接';
  return item.health==='unchecked'?'已连接':healthLabels[item.health];
}

export function ConnectorDetails({item,pending,actions,onClose,onChanged}:{
  item:Connector;pending:boolean;actions:ReactNode;onClose:()=>void;onChanged:()=>Promise<unknown>;
}){
  const [detail,setDetail]=useState<ConnectorDetail|null>(null);
  const [checking,setChecking]=useState(false);
  const [error,setError]=useState('');
  const endpoint='/api/agent/connectors/'+encodeURIComponent(item.id);
  useEffect(()=>{
    const controller=new AbortController();
    void api<ConnectorDetail>(endpoint,{signal:controller.signal}).then(result=>{
      if(!controller.signal.aborted){setDetail(result);setError('');}
    }).catch(error=>{if(!controller.signal.aborted)setError(reason(error));});
    return ()=>controller.abort();
  },[endpoint,item.connected,item.reauthorize]);

  async function check(){
    if(checking||pending)return;
    setChecking(true);setError('');
    try{
      setDetail(await post<ConnectorDetail>(endpoint+'/check',{}));
      await onChanged();
    }catch(error){setError(reason(error));}
    finally{setChecking(false);}
  }
  const state=detail?.connection??(item.connected?'connected':item.reauthorize?'reauthorize':'disconnected');
  const currentStatus=detail?.status??item.health;
  const status=item.configured?(state==='disconnected'?'未连接':healthLabels[currentStatus]):'待配置';
  return <Dialog.Root open onOpenChange={open=>{if(!open)onClose();}}>
    <Dialog.Portal><Dialog.Overlay className="dialog-overlay"/>
      <Dialog.Content className="agent-dialog connector-detail">
        <header><Dialog.Title>{item.name}</Dialog.Title><Dialog.Close asChild>
          <button type="button" className="icon-button" aria-label="关闭连接器详情"><X size={17}/></button>
        </Dialog.Close></header>
        <Dialog.Description>{item.description}</Dialog.Description>
        <dl className="connector-detail-meta">
          <div><dt>连接状态</dt><dd role="status">{checking?'正在检查…':status}</dd></div>
          <div><dt>授权方式</dt><dd>{item.authorization==='oauth'?'OAuth 账号授权':'工作区服务配置'}</dd></div>
          {detail?.connectedAt&&<div><dt>连接时间</dt><dd><time dateTime={detail.connectedAt}>{dateTime(detail.connectedAt)}</time></dd></div>}
          {detail?.checkedAt&&<div><dt>最近检查</dt><dd><time dateTime={detail.checkedAt}>{dateTime(detail.checkedAt)}</time></dd></div>}
        </dl>
        {!item.configured&&<p>由部署方配置此服务的 MCP 端点和允许的工具。</p>}
        {currentStatus==='unavailable'&&state==='connected'&&<p>暂时无法读取工具目录，可以稍后重新检查。</p>}
        {currentStatus==='no_tools'&&state==='connected'&&<p>上游工具目录中没有与当前配置匹配的工具。</p>}
        {error&&<p className="error" role="alert">{error}</p>}
        {detail?.tools&&detail.tools.length>0&&<section aria-label="可用工具">
          <h3>可用工具</h3><ul className="connector-tool-list">{detail.tools.map(tool=><li key={tool.name}>
            <code>{tool.name}</code><span>{tool.access==='write'?'写入需确认':tool.research?'只读 · 可用于研究':'只读'}</span></li>)}</ul>
        </section>}
        <div className="actions connector-detail-actions">
          {item.connected&&<button type="button" disabled={checking||pending} onClick={()=>void check()}>
            <RefreshCw size={15}/>{checking?'检查中…':'检查连接'}</button>}
          {actions}
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
