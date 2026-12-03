import {isId,Problem} from './db.mjs';
import {followupLifetime} from './followups.mjs';

const timelinePageSize=24;
export const conversationPageSize=50;
const nearbyPageSize=12;
const messageSources=`
  SELECT t.id,t.id AS task_id,'prompt' AS source,t.prompt AS body,COALESCE(q.created_at,t.created_at) AS created_at,
    t.phase AS status
  FROM tasks t LEFT JOIN agent_followups q ON q.id=t.id AND q.project_id=t.project_id AND q.status='admitted'
  WHERE t.project_id=$1 AND t.kind='build' AND t.prompt IS NOT NULL AND t.prompt<>''
  UNION ALL
  SELECT f.id,f.task_id,'feedback',f.body,f.created_at,'sent'
  FROM project_plan_feedback f WHERE f.project_id=$1
  UNION ALL
  SELECT q.id,NULL::uuid,'followup',q.prompt,q.created_at,
    CASE WHEN q.status='pending' AND q.created_at<=now()-${followupLifetime} THEN 'expired' ELSE q.status END
  FROM agent_followups q WHERE q.project_id=$1 AND q.status<>'admitted'
`;

export async function messageTimeline(db,project,query,before){
  if(typeof query!=='string'||query.length>160||query.includes('\0'))throw new Problem(422,'消息搜索词无效');
  if(before!==undefined&&!isId(before))throw new Problem(422,'消息游标无效');
  const q=query.trim();
  const {rows:[{total}]}=await db.query(`SELECT count(*)::integer AS total FROM (${messageSources}) AS messages
    WHERE strpos(lower(body),lower($2))>0`,[project,q]);
  let cursor=null;
  if(before){
    const {rows:[row]}=await db.query(`SELECT created_at::text AS cursor FROM (${messageSources}) AS messages WHERE id=$2`,[project,before]);
    if(!row)throw new Problem(404,'消息游标不可访问');
    cursor=row.cursor;
  }
  const {rows}=await db.query(`WITH matched AS (
    SELECT id,task_id,source,body,created_at,status,strpos(lower(body),lower($2)) AS position
    FROM (${messageSources}) AS messages
    WHERE ($3::timestamptz IS NULL OR (created_at,id)<($3,$4::uuid))
    ORDER BY created_at DESC,id DESC
  ) SELECT id,task_id,source,created_at,status,
      CASE WHEN position>37 THEN '…' ELSE '' END||substring(body FROM greatest(1,position-36) FOR 220)||
      CASE WHEN char_length(body)>greatest(1,position-36)+219 THEN '…' ELSE '' END AS preview
    FROM matched WHERE position>0 ORDER BY created_at DESC,id DESC LIMIT $5`,[project,q,cursor,before??null,timelinePageSize+1]);
  const messages=rows.slice(0,timelinePageSize);
  return {messages,total,nextBefore:rows.length>timelinePageSize?messages.at(-1).id:null};
}

async function threadSlice(db,project,taskFields,{before,after,anchor}={}){
  if(anchor){
    const {rows:[target]}=await db.query(`SELECT ${taskFields},t.created_at::text AS cursor FROM tasks t WHERE t.project_id=$1 AND t.id=$2`,[project,anchor]);
    if(!target)throw new Problem(404,'来源任务不可访问');
    const {cursor,...visible}=target;
    const before=await relativeSlice(db,project,taskFields,anchor,cursor,'before',nearbyPageSize);
    const after=await relativeSlice(db,project,taskFields,anchor,cursor,'after',nearbyPageSize);
    return {tasks:[...before.tasks,visible,...after.tasks],hasOlder:before.hasOlder,hasNewer:after.hasNewer};
  }
  const boundary=before??after;
  if(!boundary){
    const {rows}=await db.query(`SELECT ${taskFields} FROM tasks t WHERE t.project_id=$1
      ORDER BY t.created_at DESC,t.id DESC LIMIT $2`,[project,conversationPageSize+1]);
    return {tasks:rows.slice(0,conversationPageSize).reverse(),hasOlder:rows.length>conversationPageSize,hasNewer:false};
  }
  const {rows:[{cursor}={}]}=await db.query('SELECT created_at::text AS cursor FROM tasks WHERE project_id=$1 AND id=$2',[project,boundary]);
  if(!cursor)throw new Problem(404,'对话游标不可访问');
  return relativeSlice(db,project,taskFields,boundary,cursor,before?'before':'after',conversationPageSize);
}

async function relativeSlice(db,project,taskFields,boundary,cursor,direction,limit){
  const older=direction==='before';
  const comparison=older?'<':'>';
  const order=older?'DESC':'ASC';
  const {rows}=await db.query(`SELECT ${taskFields} FROM tasks t
    WHERE t.project_id=$1 AND (t.created_at,t.id)${comparison}($2::timestamptz,$3::uuid)
    ORDER BY t.created_at ${order},t.id ${order} LIMIT $4`,[project,cursor,boundary,limit+1]);
  const tasks=rows.slice(0,limit);
  return {tasks:older?tasks.reverse():tasks,hasOlder:older?rows.length>limit:true,hasNewer:older?true:rows.length>limit};
}

export async function conversationWindow(db,project,taskFields,{message,before,after}){
  const selectors=[message,before,after].filter(value=>value!==undefined);
  if(selectors.length>1||selectors.some(value=>!isId(value)))throw new Problem(422,'对话位置无效');
  if(!message)return {...await threadSlice(db,project,taskFields,{before,after}),focus:null};
  const {rows:[row]}=await db.query(`SELECT id,task_id,source,body,created_at,status FROM (${messageSources}) AS messages
    WHERE id=$2`,[project,message]);
  if(!row)throw new Problem(404,'消息不可访问');
  const focus={id:row.id,taskId:row.task_id,source:row.source};
  if(!row.task_id){
    return {tasks:[],hasOlder:false,hasNewer:false,focus:{...focus,body:row.body,created_at:row.created_at,status:row.status}};
  }
  return {...await threadSlice(db,project,taskFields,{anchor:row.task_id}),focus};
}
