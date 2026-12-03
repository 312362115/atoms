import {digest,isId,Problem} from './db.mjs';
import {followupLifetime} from './followups.mjs';

const pageSize=24;
const groupNames=new Set(['all','favorites','archive','published']);
const invalidCursor=()=>new Problem(422,'项目列表已变化，请重新加载','PROJECT_INDEX_CURSOR_INVALID');
const isoMicroseconds=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export const projectListFields=`p.id,p.name,p.current_version,p.published_version,p.published_paused_at,
  p.generation,p.updated_at,p.folder_id,p.favorite,p.archived_at,
  EXISTS(SELECT 1 FROM versions v WHERE v.id=p.current_version AND v.project_id=p.id AND v.thumbnail IS NOT NULL) AS current_thumbnail,
  EXISTS(SELECT 1 FROM versions v WHERE v.id=p.published_version AND v.project_id=p.id AND v.thumbnail IS NOT NULL) AS published_thumbnail,
  COALESCE((SELECT CASE WHEN t.cancel_requested_at IS NOT NULL THEN 'cancelling' ELSE t.phase END
    FROM tasks t WHERE t.project_id=p.id AND t.phase NOT IN ('succeeded','failed','cancelled') LIMIT 1),
    CASE WHEN EXISTS(SELECT 1 FROM agent_followups q WHERE q.project_id=p.id AND q.status='pending'
      AND q.created_at>now()-${followupLifetime}) THEN 'queued' END,
    (SELECT t.phase FROM tasks t WHERE t.project_id=p.id ORDER BY t.created_at DESC LIMIT 1)) AS latest_phase`;

export function projectIndexFilter({view='all',folder,search='',cursor},account){
  if(!groupNames.has(view)||folder!==undefined&&(!isId(folder)||view==='archive')||typeof search!=='string'||search.length>80||search.includes('\0')){
    throw new Problem(422,'项目筛选条件无效','PROJECT_INDEX_FILTER_INVALID');
  }
  const filter={view,folder:folder?.toLowerCase()??null,search:search.trim()};
  const key=digest(JSON.stringify([account,filter]));
  if(cursor===undefined)return {...filter,key,before:null};
  if(typeof cursor!=='string'||cursor.length>240||!/^[a-zA-Z0-9_-]+$/.test(cursor))throw invalidCursor();
  let state;
  try{state=JSON.parse(Buffer.from(cursor,'base64url').toString('utf8'));}
  catch{throw invalidCursor();}
  if(!Array.isArray(state)||state.length!==3||state[0]!==key||typeof state[1]!=='string'||!isoMicroseconds.test(state[1])||
    !isId(state[2]))throw invalidCursor();
  const time=new Date(state[1]);
  if(!Number.isFinite(+time)||time.toISOString().slice(0,23)!==state[1].slice(0,23))throw invalidCursor();
  return {...filter,key,before:{time:state[1],id:state[2]}};
}

export function projectIndexCursor(key,row){
  return Buffer.from(JSON.stringify([key,row.cursor_time,row.id])).toString('base64url');
}

export async function readProjectIndex(pool,account,query,preferredList,limit=pageSize){
  const filter=projectIndexFilter(query,account);
  const archive=filter.view==='archive';
  const order=archive?'p.archived_at':'p.updated_at';
  const {rows}=await pool.query(`WITH projects_page AS (
      SELECT p.* FROM projects p WHERE p.account_id=$1 AND p.deleted_at IS NULL AND p.archived_at IS ${archive?'NOT NULL':'NULL'}
        ${filter.view==='favorites'?'AND p.favorite':''}
        ${filter.view==='published'?'AND p.published_version IS NOT NULL':''}
        AND ($2::uuid IS NULL OR p.folder_id=$2) AND ($3='' OR strpos(lower(p.name),lower($3))>0)
        AND ($4::timestamptz IS NULL OR (${order},p.id)<($4::timestamptz,$5::uuid))
      ORDER BY ${order} DESC,p.id DESC LIMIT $6
    ) SELECT ${projectListFields},to_char(${order} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time
    FROM projects_page p ORDER BY ${order} DESC,p.id DESC`,
  [account,filter.folder,filter.search,filter.before?.time??null,filter.before?.id??null,limit+1]);
  const page=rows.slice(0,limit);
  const nextCursor=rows.length>limit?projectIndexCursor(filter.key,page.at(-1)):null;
  const projects=await preferredList(pool,page.map(({cursor_time:_cursor,...project})=>project));
  return {projects,nextCursor};
}
