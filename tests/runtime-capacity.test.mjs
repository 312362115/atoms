import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {readFlights} from '../server/read-flights.mjs';
import {runnerQueue} from '../server/runner-queue.mjs';

test('only identical in-flight authorized snapshots share a sandbox execution',async()=>{
  const join=readFlights();
  const scope={session:'session-a',project:'site-a',environment:'published',version:'v1',
    generation:3,artifactHash:'sha',revision:1,rows:[{id:'row-1'}]};
  let finish;
  let executions=0;
  const pending=new Promise(resolve=>{finish=resolve;});
  const first=join(scope,()=>{executions++;return pending;});
  const duplicate=join({...scope},()=>{throw new Error('duplicate execution');});
  assert.equal(duplicate.result,first.result);
  assert.equal(duplicate.coalesced,true);
  for(const change of [{session:'session-b'},{project:'site-b'},{environment:'preview'},
    {version:'v2'},{generation:4},{artifactHash:'another'},{revision:2},{rows:[{id:'row-2'}]}]){
    const isolated=join({...scope,...change},()=>{executions++;return 'isolated';});
    assert.equal(isolated.coalesced,false);
    assert.equal(await isolated.result,'isolated');
  }
  finish('sandbox response');
  assert.equal(await duplicate.result,'sandbox response');
  assert.equal(await join(scope,()=>{executions++;return 'fresh';}).result,'fresh');
  assert.equal(executions,10);
  await assert.rejects(join(scope,()=>{throw new Error('sandbox error');}).result,/sandbox error/);
  assert.equal(await join(scope,()=> 'retried').result,'retried');
});

test('Runner reserves a read slot and bounds queued requests without leaking slots',async()=>{
  const queue=runnerQueue();
  const response=()=>new EventEmitter();
  const active=await Promise.all(['check','check','save','save'].map(op=>queue.acquire(op,response())));
  const cancelled=response();
  const waiting=queue.acquire('check',cancelled);
  const read=await queue.acquire('read',response());
  assert.equal(read.kind,'granted');
  const backlog=Array.from({length:11},()=>queue.acquire('save',response()));
  assert.equal((await queue.acquire('read',response())).kind,'queue-full');
  cancelled.emit('close');
  assert.equal((await waiting).kind,'aborted');
  active[0].release();
  const next=await backlog[0];
  assert.equal(next.kind,'granted');
  queue.stop();
  assert.ok((await Promise.all(backlog.slice(1))).every(slot=>slot.kind==='stopping'));
  for(const slot of [...active.slice(1),read,next]) slot.release();
});

test('preparation occupies an ordinary read slot and never bypasses queued work',async()=>{
  const queue=runnerQueue();
  const warm=queue.tryPrepareRead();
  assert.ok(warm);
  const active=await Promise.all(Array.from({length:4},()=>queue.acquire('save',new EventEmitter())));
  const pending=queue.acquire('read',new EventEmitter());
  assert.equal(queue.tryPrepareRead(),null);
  warm.release();
  const next=await pending;
  assert.equal(next.kind,'granted');
  assert.equal(queue.tryPrepareRead(),null);
  next.release();
  const replacement=queue.tryPrepareRead();
  assert.ok(replacement);
  replacement.release();
  for(const slot of active) slot.release();
  queue.stop();
});
