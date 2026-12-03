export async function measureReads(read, {requests=20,limitMs=1000}={}) {
  const results=await Promise.all(Array.from({length:requests},async()=>{
    const start=performance.now();
    try {
      const answer=await read();
      return {...(typeof answer==='number'?{status:answer}:answer),ms:performance.now()-start};
    }
    catch { return {status:0,ms:performance.now()-start}; }
  }));
  function percentile(samples, key='ms') {
    const sorted=samples.map(result=>result[key]).filter(Number.isFinite).sort((a,b)=>a-b);
    if (!sorted.length) return null;
    return Math.round(sorted[Math.ceil(0.95*sorted.length)-1]);
  }
  const p95Ms=percentile(results);
  const successes=results.filter(result=>result.status===200);
  const histogram=Object.groupBy(results,result=>String(result.status));
  const timings=results.filter(result=>result.timing).map(result=>result.timing);
  const execution=successes.map(result=>result.timing).filter(Boolean);
  const stageNames=['authQueryMs','dataQueryMs','runnerMs','queueMs','guestStartMs','guestPreparationMs','executionMs'];
  const outcomes=Object.groupBy(timings,item=>item.outcome ?? 'unknown');
  return {
    ...(timings.length?{stages:{
      successfulRequestP95Ms:Object.fromEntries(stageNames.map(key=>[key,percentile(execution,key)])),
      outcomes:Object.fromEntries(Object.entries(outcomes).map(([name,items])=>[name,items.length])),
      preparedExecutions:timings.filter(item=>item.outcome==='executed'&&item.prepared).length,
      warmReadyExecutions:timings.filter(item=>item.outcome==='executed'&&item.warmReady).length,
      queueP95MsByOutcome:Object.fromEntries(Object.entries(outcomes).map(([name,items])=>[name,percentile(items,'queueMs')])),
    }}:{}),
    check:'published-budget-read-capacity',
    status:successes.length===requests&&p95Ms<=limitMs?'passed':'not-met',
    requests,
    successful:successes.length,
    limitMs,
    p95Ms,
    successfulP95Ms:percentile(successes),
    statuses:Object.fromEntries(Object.entries(histogram).map(([code,items])=>[code,items.length])),
  };
}

export async function measureSessionReads(read,cookies) {
  if (cookies.length<2 || new Set(cookies).size!==cookies.length) {
    throw new Error('多会话容量测试需要至少两个不同的会话');
  }
  let next=0;
  const result=await measureReads(()=>read(cookies[next++%cookies.length]));
  return {...result,sessions:cookies.length,scope:'multi-session-published-reads'};
}
