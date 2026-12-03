import {buildOperation} from './workspace-contract.mjs';

const maxActive = 5;
const maxChecks = 2;
const maxPending = 12;
const usesParseSlot=operation=>operation==='extract'||operation==='inspect-project'||operation==='normalize-video';
const usesHeavySlot=operation=>buildOperation(operation)||usesParseSlot(operation);

export function runnerQueue() {
  const queue = [];
  let active = 0;
  let reads = 0;
  let checks = 0;
  let extraction = false;
  let shutdown = false;

  function fits(operation) {
    return active < maxActive &&
      (!usesHeavySlot(operation) || checks < maxChecks) &&
      (!usesParseSlot(operation)||!extraction) &&
      (operation === 'read' || active-reads < maxActive-1);
  }
  function grant(operation) {
    active++;
    if (operation==='read') reads++;
    if (usesHeavySlot(operation)) checks++;
    if (usesParseSlot(operation)) extraction=true;
    return {kind:'granted',release(){
      active--;
      if (operation==='read') reads--;
      if (usesHeavySlot(operation)) checks--;
      if (usesParseSlot(operation)) extraction=false;
      drain();
    }};
  }
  function drain() {
    if (shutdown) return;
    while (true) {
      const index=queue.findIndex(job=>fits(job.operation));
      if (index<0) return;
      const [job]=queue.splice(index,1);
      job.finish(grant(job.operation));
    }
  }
  return {
    capacity() {
      return {active,limit:maxActive,pending:queue.length,pending_limit:maxPending,checking:checks,check_limit:maxChecks};
    },
    tryPrepareRead() {
      return !shutdown && queue.length===0 && fits('read') ? grant('read') : null;
    },
    acquire(operation, response, signal) {
      if (shutdown) return Promise.resolve({kind:'stopping',queueMs:0});
      if (response.destroyed || signal?.aborted) return Promise.resolve({kind:'aborted',queueMs:0});
      if (queue.length>=maxPending && !fits(operation)) return Promise.resolve({kind:'queue-full',queueMs:0});
      const entered=performance.now();
      return new Promise(resolve=>{
        const remove=(kind)=>{
          const index=queue.indexOf(job);
          if (index<0) return;
          queue.splice(index,1);
          job.finish({kind});
        };
        const timer=setTimeout(()=>remove('queue-timeout'),usesHeavySlot(operation)?3500:1200);
        const abort=()=>remove('aborted');
        const job={operation,finish(slot){
          clearTimeout(timer);
          response.off('close',abort);
          signal?.removeEventListener('abort',abort);
          resolve({...slot,queueMs:performance.now()-entered});
        }};
        response.once('close',abort);
        signal?.addEventListener('abort',abort,{once:true});
        queue.push(job);
        drain();
      });
    },
    stop() {
      shutdown=true;
      for(const job of queue.splice(0)) job.finish({kind:'stopping'});
    },
  };
}
