import assert from 'node:assert/strict';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';

const onceTitle='采购对账提醒';
const onceBody='核对本周采购单与预算。\n完成后记录差异。';
const recurringTitle='工作日核对库存';
const recurringText='检查库存台账。';
const nav=page=>page.getByRole('button',{name:'定时任务',exact:true});
const card=(page,title)=>page.getByRole('article').filter({has:page.getByRole('heading',{name:title,exact:true})});
const inbox=page=>page.getByRole('region',{name:'提醒收件箱'});
const form=page=>page.locator('.schedule-form');
const withoutModel={OPENAI_BASE_URL:'',OPENAI_API_KEY:'',OPENAI_MODEL:'',ATOMS_MODEL_PROFILES_FILE:''};

async function browser(h,viewport){
  const page=await h.browser.newPage({viewport});
  page.setDefaultTimeout(18000);
  await page.goto(h.origin);
  await login(page,h.credential);
  return page;
}

function localInput(date){
  return new Date(+date-date.getTimezoneOffset()*60000).toISOString().slice(0,19);
}

async function save(page,method,status){
  const [response]=await Promise.all([
    page.waitForResponse(reply=>reply.request().method()===method&&new URL(reply.url()).pathname.startsWith('/api/agent/schedules')),
    form(page).getByRole('button',{name:'保存定时任务'}).click(),
  ]);
  const body=await response.json();
  assert.equal(response.status(),status,body.code);
  await form(page).waitFor({state:'hidden'});
  return body.id;
}

async function schedule(h,id){
  const {rows:[item]}=await h.pool.query(`SELECT project_id,workflow,cron,time_zone,next_at,enabled,model_profile,agent_team,resource_context,connector_ids
    FROM agent_schedules WHERE id=$1`,[id]);
  return item;
}

async function deliveries(h,id){
  const {rows}=await h.pool.query(`SELECT id,scheduled_for,delivered_at,read_at,title,body
    FROM agent_reminder_deliveries WHERE schedule_id=$1 ORDER BY scheduled_for`,[id]);
  return rows;
}

let database,h,worker,step='在无项目、无模型的工作台创建两条提醒';
const checked=[],evidence={};
try{
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const first=await browser(h,{width:1440,height:900});
  const second=await browser(h,{width:390,height:820});
  const anonymous=await h.requestLocalHttps(h.origin,'/api/agent/reminders');
  assert.equal(anonymous.status,401);
  await nav(first).click();
  await first.getByText('还没有定时任务',{exact:true}).waitFor();
  await first.getByRole('button',{name:'创建',exact:true}).click();
  assert.equal(await form(first).getByLabel('执行方式').inputValue(),'reminder');
  assert.equal(await form(first).getByLabel('目标项目').count(),0);
  await form(first).getByLabel('任务名称').fill(recurringTitle);
  await form(first).getByLabel('提醒内容').fill(recurringText);
  await form(first).getByLabel('频率').selectOption('weekdays');
  await form(first).getByLabel('执行时刻').fill('09:15');
  await form(first).getByLabel('时区').fill('America/New_York');
  evidence.recurring=await save(first,'POST',201);
  const recurring=await schedule(h,evidence.recurring);
  assert.equal(recurring.cron,'15 9 * * 1-5');
  assert.equal(recurring.time_zone,'America/New_York');
  const parts=new Intl.DateTimeFormat('en-US',{timeZone:recurring.time_zone,hour:'2-digit',minute:'2-digit',weekday:'short',
    hourCycle:'h23'}).formatToParts(recurring.next_at);
  const local=Object.fromEntries(parts.map(part=>[part.type,part.value]));
  assert.equal(local.hour+':'+local.minute,'09:15');
  assert.ok(['Mon','Tue','Wed','Thu','Fri'].includes(local.weekday));
  const repeatingCard=card(first,recurringTitle);
  await repeatingCard.getByRole('button',{name:'暂停',exact:true}).click();
  await repeatingCard.getByText('已暂停',{exact:true}).waitFor();
  await h.pool.query("UPDATE agent_schedules SET next_at=now()-interval '2 seconds' WHERE id=$1",[evidence.recurring]);

  await first.getByRole('button',{name:'创建',exact:true}).click();
  await form(first).getByLabel('任务名称').fill(onceTitle);
  await form(first).getByLabel('提醒内容').fill(onceBody);
  const due=new Date(Date.now()+6500);
  await form(first).getByLabel('执行时间').fill(localInput(due));
  evidence.once=await save(first,'POST',201);
  const once=await schedule(h,evidence.once);
  assert.equal(once.workflow,'reminder');
  assert.equal(once.project_id,null);
  assert.equal(once.model_profile,null);
  assert.equal(once.agent_team,null);
  assert.deepEqual(once.resource_context,[]);
  assert.deepEqual(once.connector_ids,[]);
  assert.equal((await h.pool.query('SELECT count(*)::int AS count FROM projects')).rows[0].count,0);
  checked.push('notification-inbox-requires-a-studio-session','reminders-work-without-a-project-or-model',
    'weekday-preset-calculates-the-selected-local-time-in-an-iana-zone');

  step='Worker 恢复后补送已到期的提醒，保持暂停项';
  await delay(Math.max(0,+due-Date.now()+350));
  assert.equal((await deliveries(h,evidence.once)).length,0);
  worker=await h.worker(withoutModel);
  const delivery=await waitFor(async()=>(await deliveries(h,evidence.once))[0], '补送一次性提醒',18000);
  evidence.delivery=delivery.id;
  assert.ok(+delivery.delivered_at>=+once.next_at);
  assert.equal(delivery.body,onceBody);
  assert.equal((await deliveries(h,evidence.recurring)).length,0);
  const consumed=await schedule(h,evidence.once);
  assert.equal(consumed.enabled,false);
  assert.equal(consumed.next_at,null);
  assert.equal((await h.pool.query('SELECT count(*)::int AS count FROM tasks')).rows[0].count,0);
  await card(first,onceTitle).getByRole('button',{name:'运行记录'}).click();
  await card(first,onceTitle).locator('.schedule-runs').getByText(/已送达/).waitFor();
  checked.push('missed-once-reminder-is-delivered-on-worker-start','paused-reminder-does-not-deliver-when-overdue',
    'delivery-consumes-the-once-schedule-and-records-history-with-no-model-task');

  step='在独立移动会话打开未读提醒并标记已读';
  await nav(second).locator('.reminder-count').filter({hasText:/^1$/}).waitFor();
  await nav(second).click();
  await inbox(second).getByText(onceBody,{exact:true}).waitFor();
  assert.equal(await second.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true);
  await second.screenshot({path:join(h.evidence,'reminder-inbox-mobile.png')});
  await inbox(second).getByRole('button',{name:'标为已读 '+onceTitle,exact:true}).click();
  await inbox(second).getByText('已全部读完',{exact:true}).waitFor();
  await second.reload();
  await inbox(second).getByText('已读',{exact:true}).waitFor();
  await inbox(first).getByText('已全部读完',{exact:true}).waitFor();
  await nav(first).locator('.reminder-count').waitFor({state:'detached'});
  assert.ok((await deliveries(h,evidence.once))[0].read_at);
  checked.push('unread-badge-and-mobile-inbox-show-real-delivery','read-receipt-persists-across-refresh-and-browser-sessions');

  step='修改暂停的周期提醒，恢复后只送达一次并保留抄本';
  await repeatingCard.getByRole('button',{name:'编辑日程'}).click();
  const editedBody='更新库存与缺货数量。';
  await form(first).getByLabel('提醒内容').fill(editedBody);
  await form(first).getByLabel('频率').selectOption('daily');
  await form(first).getByLabel('执行时刻').fill('16:40');
  assert.equal(await save(first,'PUT',200),evidence.recurring);
  assert.equal((await schedule(h,evidence.recurring)).enabled,false);
  await repeatingCard.getByRole('button',{name:'启用',exact:true}).click();
  await repeatingCard.getByText('已启用',{exact:true}).waitFor();
  const dueAt=(await h.pool.query("UPDATE agent_schedules SET next_at=date_trunc('second',now())-interval '2 seconds' WHERE id=$1 RETURNING next_at",
    [evidence.recurring])).rows[0].next_at;
  const delivered=await waitFor(async()=>(await deliveries(h,evidence.recurring))[0], '工作日任务改为每日后送达',18000);
  assert.equal(+delivered.scheduled_for,+dueAt);
  assert.equal(delivered.body,editedBody);
  const advanced=await schedule(h,evidence.recurring);
  assert.equal(advanced.cron,'40 16 * * *');
  assert.equal(advanced.enabled,true);
  assert.ok(+advanced.next_at>Date.now());
  await stop(worker);
  worker=null;
  await h.pool.query('UPDATE agent_schedules SET next_at=$2 WHERE id=$1',[evidence.recurring,dueAt]);
  worker=await h.worker(withoutModel);
  await waitFor(async()=>+(await schedule(h,evidence.recurring)).next_at>+dueAt,'重启后推进已经送达的同一周期',18000);
  assert.equal((await deliveries(h,evidence.recurring)).length,1);
  await repeatingCard.getByRole('button',{name:'编辑日程'}).click();
  await form(first).getByLabel('提醒内容').fill('将来生效的新说明。');
  await save(first,'PUT',200);
  await inbox(first).getByText(editedBody,{exact:true}).waitFor();
  assert.equal((await deliveries(h,evidence.recurring))[0].body,editedBody);
  checked.push('recurring-edit-and-toggle-preserve-timezone-and-advance-next-run','same-recurring-slot-never-delivers-twice-after-restart',
    'editing-the-schedule-preserves-already-delivered-content');

  const report=await h.record({status:'passed',target:'scheduled-reminders',checked,evidence,notCovered:['production-runsc']});
  console.log('定时提醒验收通过 '+report);
}catch(error){
  const reason=/^[A-Z0-9_]{3,75}$/.test(error.message)?error.message:error.name;
  await h?.record({status:'failed',target:'scheduled-reminders',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+' '+(error.stack?.match(/scheduled-reminders\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
}
