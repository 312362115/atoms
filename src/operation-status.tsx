import {useEffect,useState} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {api,reason} from './requests';

type Operations={
  workers:{online:number;outdated:number;schedules_ready:boolean;followups_ready:boolean};
  queue:{queued:number;running:number;approvals:number;followups:number;due_schedules:number;oldest_queued_seconds:number|null};
  runner:{active:number;limit:number;pending:number;pending_limit:number;checking:number;check_limit:number;warm_read:boolean}|null;
};

function duration(seconds:number|null){
  if(seconds===null)return '—';
  const rounded=Math.max(0,Math.floor(seconds));
  return rounded>=60?Math.floor(rounded/60)+' 分 '+(rounded%60)+' 秒':rounded+' 秒';
}

export default function OperationStatus({onClose,restoreFocus}:{onClose:()=>void;restoreFocus:()=>void}){
  const [data,setData]=useState<Operations|null>(null);
  const [error,setError]=useState('');
  useEffect(()=>{
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>|undefined;
    async function refresh(){
      try{
        const snapshot=await api<Operations>('/api/agent/operations',{signal:controller.signal});
        if(!controller.signal.aborted){setData(snapshot);setError('');}
      }catch(error){
        if(!controller.signal.aborted){setData(null);setError(reason(error));}
      }
      if(!controller.signal.aborted)timer=setTimeout(refresh,4000);
    }
    void refresh();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[]);

  return <Dialog.Root open onOpenChange={open=>{if(!open)onClose();}}>
    <Dialog.Portal><Dialog.Overlay className="dialog-overlay"/>
      <Dialog.Content className="agent-dialog operations-dialog" onCloseAutoFocus={event=>{event.preventDefault();restoreFocus();}}>
        <header><Dialog.Title>运行状态</Dialog.Title><Dialog.Close asChild><button>关闭</button></Dialog.Close></header>
        <Dialog.Description>查看 Worker 调度、任务等待和 Runner 执行位。</Dialog.Description>
        {error&&<p role="alert" className="error">{error}</p>}
        {!data&&!error&&<p role="status">正在读取运行状态…</p>}
        {data&&<>
          <section aria-label="Worker 调度">
            <h3>Worker 调度</h3>
            <p role="status">{data.workers.online>0?`可调度 Worker ${data.workers.online} 个`:'暂无可调度 Worker'}</p>
            {data.workers.outdated>0&&<p>另有 {data.workers.outdated} 个 Worker 使用其他版本。</p>}
            {data.workers.online>0&&!data.workers.schedules_ready&&<p>定时任务派发受阻。</p>}
            {data.workers.online>0&&!data.workers.followups_ready&&<p>后续任务入队受阻。</p>}
          </section>
          <section aria-label="工作区队列">
            <h3>工作区队列</h3>
            <dl className="runtime-metrics">
              <div><dt>等待执行</dt><dd>{data.queue.queued}</dd></div>
              <div><dt>执行中</dt><dd>{data.queue.running}</dd></div>
              <div><dt>待确认</dt><dd>{data.queue.approvals}</dd></div>
              <div><dt>后续任务</dt><dd>{data.queue.followups}</dd></div>
              <div><dt>到期待派发</dt><dd>{data.queue.due_schedules}</dd></div>
              <div><dt>最长等待</dt><dd>{duration(data.queue.oldest_queued_seconds)}</dd></div>
            </dl>
          </section>
          <section aria-label="Runner 容量">
            <h3>Runner 容量</h3>
            {data.runner?<dl className="runtime-metrics">
              <div><dt>已占执行位</dt><dd>{data.runner.active} / {data.runner.limit}</dd></div>
              <div><dt>已占检查位</dt><dd>{data.runner.checking} / {data.runner.check_limit}</dd></div>
              <div><dt>Runner 排队</dt><dd>{data.runner.pending} / {data.runner.pending_limit}</dd></div>
            </dl>:<p>暂无法读取 Runner 容量。</p>}
          </section>
        </>}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
