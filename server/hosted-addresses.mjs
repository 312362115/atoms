import {randomUUID} from 'node:crypto';
import {Problem,transaction} from './db.mjs';

export const hostedLabel=value=>typeof value==='string'&&/^[a-z0-9][a-z0-9-]{4,28}[a-z0-9]$/.test(value)&&
  value!=='preview'&&!value.startsWith('xn--');
const unavailable=()=>new Problem(409,'这个平台地址已被其他项目使用','HOSTED_ADDRESS_TAKEN');
const stale=()=>new Problem(409,'项目的平台地址已变化，请刷新后重试','HOSTED_ADDRESS_CHANGED');

function suggestion(project){
  const stem=project.name.normalize('NFKD').toLowerCase().replace(/\p{Mark}/gu,'')
    .replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,21).replace(/-+$/,'')||'app';
  return stem+'-'+project.id.slice(0,8);
}

export function hostedAddresses({pool,workbench,preview,releaseOrigin,releaseUrl,hostedReleaseUrl,projectFor,requireStudio,throttle}){
  const hostSuffix=releaseOrigin?'':new URL(hostedReleaseUrl('sample')).host.slice('sample'.length);
  const allowed=label=>hostedLabel(label)&&(Boolean(releaseOrigin)||new URL(hostedReleaseUrl(label)).hostname!==workbench.hostname&&
    new URL(hostedReleaseUrl(label)).hostname!==preview.hostname);
  async function route(host,pathLabel){
    if(typeof host!=='string'||(releaseOrigin?host!==releaseOrigin.host:!host.endsWith(hostSuffix)))return null;
    const label=releaseOrigin?pathLabel:host.slice(0,-hostSuffix.length);
    if(!allowed(label))return null;
    const url=new URL(hostedReleaseUrl(label));
    if(url.host!==host)return null;
    const {rows:[row]}=await pool.query(`SELECT h.id,h.project_id FROM hosted_project_addresses h JOIN projects p ON p.id=h.project_id
      WHERE h.label=$1 AND h.issued_at IS NOT NULL AND p.deleted_at IS NULL`,[label]);
    return row?{key:row.project_id,audience:'hosted:'+row.id,origin:url.origin}:null;
  }

  async function preferredMany(db,projects){
    if(!projects.length)return new Map();
    const {rows}=await db.query(`SELECT project_id,label FROM hosted_project_addresses
      WHERE is_primary AND project_id=ANY($1::uuid[])`,[projects.map(project=>project.id)]);
    const named=new Map(rows.filter(row=>allowed(row.label)).map(row=>[row.project_id,hostedReleaseUrl(row.label)]));
    return new Map(projects.map(project=>[project.id,named.get(project.id)??releaseUrl(project.id)]));
  }

  async function preferred(db,project){return (await preferredMany(db,[project])).get(project.id);}

  async function settings(db,project){
    const {rows}=await db.query(`SELECT label,is_primary,issued_at FROM hosted_project_addresses WHERE project_id=$1
      ORDER BY is_primary DESC,created_at DESC`,[project.id]);
    const current=rows.find(row=>row.is_primary)?.label??null;
    return {current,suggestion:suggestion(project),hostSuffix,platformUrl:current?hostedReleaseUrl(current):releaseUrl(project.id),
      legacy:releaseUrl(project.id),issued:rows.filter(row=>row.issued_at).map(row=>({label:row.label,primary:row.is_primary,url:hostedReleaseUrl(row.label)}))};
  }

  function mount(site){
    const prefix='/api/projects/:id/hosted-address';
    site.get(prefix,requireStudio,async(req,res)=>res.json(await settings(pool,await projectFor(req,req.params.id))));
    site.patch(prefix,requireStudio,async(req,res)=>{
      throttle('hosted-address:'+req.account,14,60000);
      const {label,expected}=req.body??{};
      if(label!==null&&!allowed(label)||expected!==null&&!hostedLabel(expected)){
        throw new Problem(422,'请输入 6 至 30 个小写字母、数字或连字符，首尾使用字母或数字','HOSTED_ADDRESS_INVALID');
      }
      const changed=await transaction(pool,async db=>{
        const project=await projectFor(req,req.params.id,db,true);
        const {rows:[prior]}=await db.query(`SELECT label,issued_at FROM hosted_project_addresses WHERE project_id=$1 AND is_primary`,[project.id]);
        const active=prior?.label??null;
        if(label===active)return settings(db,project);
        if(expected!==active)throw stale();
        if(label){
          const {rows:[owned]}=await db.query('SELECT project_id FROM hosted_project_addresses WHERE label=$1 FOR UPDATE',[label]);
          if(owned&&owned.project_id!==project.id)throw unavailable();
        }
        if(prior?.issued_at)await db.query('UPDATE hosted_project_addresses SET is_primary=false WHERE project_id=$1 AND is_primary',[project.id]);
        else if(prior)await db.query('DELETE FROM hosted_project_addresses WHERE project_id=$1 AND is_primary',[project.id]);
        if(label){
          const issued=project.published_version?new Date():null;
          const {rowCount}=await db.query(`INSERT INTO hosted_project_addresses(id,project_id,label,issued_at) VALUES($1,$2,$3,$4)
            ON CONFLICT(label) DO UPDATE SET is_primary=true,issued_at=COALESCE(hosted_project_addresses.issued_at,excluded.issued_at)
            WHERE hosted_project_addresses.project_id=excluded.project_id`,[randomUUID(),project.id,label,issued]);
          if(!rowCount)throw unavailable();
        }
        return settings(db,project);
      });
      res.json(changed);
    });
  }

  return {route,preferred,preferredMany,mount};
}
