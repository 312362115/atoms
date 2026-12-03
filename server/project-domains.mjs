import {randomBytes,randomUUID} from 'node:crypto';
import {Resolver} from 'node:dns/promises';
import https from 'node:https';
import {isIP} from 'node:net';
import {domainToASCII} from 'node:url';
import {Problem,isId,transaction} from './db.mjs';

const proofPath='/.well-known/atoms-domain-check';
const tlsPath='/internal/custom-domain-tls';
const loopback=new Set(['127.0.0.1','::1','::ffff:127.0.0.1']);
const dnsMissing=new Set(['ENODATA','ENOTFOUND','NXDOMAIN']);
const notFound=()=>new Problem(404,'没有找到此域名');
const unpublished=()=>new Problem(409,'请先发布一个可用版本','DOMAIN_PROJECT_UNPUBLISHED');
const domainAudience=id=>'domain:'+id;

export function domainName(value){
  if(typeof value!=='string')return null;
  const input=value.trim();
  if(input.length>254||/[\s/:\\@?#%*]/.test(input))return null;
  const name=domainToASCII(input.replace(/\.$/,'')).toLowerCase();
  if(name.length>253||!name.includes('.')||isIP(name)||!name.split('.').every(label=>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))return null;
  return name;
}

function normalizedAddress(address){
  if(isIP(address)===4)return address;
  if(isIP(address)===6)return new URL('https://['+address+']').hostname.slice(1,-1);
  return null;
}

export function domainConfig(env){
  if(!env.ATOMS_CUSTOM_DOMAIN_INGRESS)return null;
  const ingress=new URL(env.ATOMS_CUSTOM_DOMAIN_INGRESS);
  const address=normalizedAddress(ingress.hostname.replace(/^\[|\]$/g,''));
  const port=Number(env.ATOMS_CUSTOM_DOMAIN_PORT??443);
  const cname=env.ATOMS_CUSTOM_DOMAIN_CNAME?domainName(env.ATOMS_CUSTOM_DOMAIN_CNAME):null;
  const rawAddresses=(env.ATOMS_CUSTOM_DOMAIN_ADDRESSES??'').split(',').map(item=>item.trim()).filter(Boolean);
  const addresses=rawAddresses.map(normalizedAddress);
  if(ingress.protocol!=='https:'||!address||ingress.pathname!=='/'||ingress.username||ingress.password||ingress.hash||ingress.search||
    !Number.isInteger(port)||port<1||port>65535||env.ATOMS_CUSTOM_DOMAIN_CNAME&&!cname||addresses.includes(null)||!cname&&!addresses.length){
    throw new Error('自定义域名入口配置无效');
  }
  const resolver=new Resolver({timeout:1500,tries:2});
  if(env.ATOMS_CUSTOM_DOMAIN_DNS_SERVERS)resolver.setServers(env.ATOMS_CUSTOM_DOMAIN_DNS_SERVERS.split(',').map(value=>value.trim()));
  const allowed=(env.ATOMS_CUSTOM_DOMAIN_ALLOWLIST??'').split(',').map(value=>value.trim()).filter(Boolean).map(value=>{
    const wildcard=value.startsWith('*.');
    const hostname=domainName(wildcard?value.slice(2):value);
    if(!hostname)throw new Error('自定义域名范围配置无效');
    return {hostname,wildcard};
  });
  return {address,ingressPort:Number(ingress.port||443),port,cname,addresses:[...new Set(addresses)],allowed,resolver};
}

async function lookup(query){
  try{return await query();}
  catch(error){if(dnsMissing.has(error.code))return [];throw error;}
}

export async function evaluateDomainDNS(config,row){
  try{
    const records=await lookup(()=>config.resolver.resolveTxt('_atoms.'+row.hostname));
    if(!records.some(parts=>parts.join('')==='atoms-domain='+row.proof))return 'ownership';
    if(row.routing==='cname'){
      const cnames=await lookup(()=>config.resolver.resolveCname(row.hostname));
      return cnames.length===1&&domainName(cnames[0])===config.cname?null:'routing';
    }
    const [ipv4,ipv6]=await Promise.all([lookup(()=>config.resolver.resolve4(row.hostname)),lookup(()=>config.resolver.resolve6(row.hostname))]);
    const actual=new Set([...ipv4,...ipv6].map(normalizedAddress));
    return actual.size===config.addresses.length&&config.addresses.every(value=>actual.has(value))?null:'routing';
  }catch{return 'resolver';}
}

function httpsProof(config,row){
  return new Promise(resolve=>{
    const request=https.get({host:config.address,port:config.ingressPort,servername:row.hostname,path:proofPath,
      headers:{Host:authority(config,row.hostname)},signal:AbortSignal.timeout(6000),agent:false,rejectUnauthorized:true},response=>{
      if(response.statusCode!==200){response.resume();resolve(false);return;}
      let body='';
      response.setEncoding('utf8');
      response.on('data',chunk=>{body+=chunk;if(body.length>80){resolve(false);response.destroy();}});
      response.on('error',()=>resolve(false));
      response.on('end',()=>resolve(body===row.id));
    });
    request.on('error',()=>resolve(false));
  });
}

function authority(config,hostname){return hostname+(config.port===443?'':':'+config.port);}
function publicRecord(config,row){
  const routing=row.routing==='cname'?[{type:'CNAME',name:row.hostname,value:config.cname}]:config.addresses.map(value=>
    ({type:isIP(value)===4?'A':'AAAA',name:row.hostname,value}));
  return {id:row.id,hostname:row.hostname,origin:'https://'+authority(config,row.hostname),state:row.state,
    primary:row.is_primary,checkedAt:row.checked_at,failure:row.failure,dns:[
      {type:'TXT',name:'_atoms.'+row.hostname,value:'atoms-domain='+row.proof},...routing]};
}

export function projectDomains({pool,config,studio,preview,appDomain,apiPort,hosted,requireStudio,projectFor,throttle}){
  function acceptedHost(host){
    if(!config||typeof host!=='string')return null;
    const parts=host.toLowerCase().split(':');
    if(parts.length>2||parts[1]!==undefined&&parts[1]!==String(config.port)||parts.length===1&&config.port!==443)return null;
    return domainName(parts[0])===parts[0]?parts[0]:null;
  }
  function allowed(host){
    return host!==config.cname&&host!==studio.hostname&&host!==preview.hostname&&host!==appDomain&&!host.endsWith('.'+appDomain)&&
      host!=='localhost'&&!host.endsWith('.localhost')&&(!config.allowed.length||config.allowed.some(rule=>
        rule.wildcard?host.endsWith('.'+rule.hostname):host===rule.hostname));
  }
  async function route(host){
    const name=acceptedHost(host);
    if(!name||!allowed(name))return null;
    const {rows:[row]}=await pool.query(`SELECT d.id,d.project_id FROM project_domains d JOIN projects p ON p.id=d.project_id
      WHERE d.hostname=$1 AND d.state='active' AND d.dns_until>now() AND p.published_version IS NOT NULL`,[name]);
    return row?{key:row.project_id,audience:domainAudience(row.id),origin:'https://'+authority(config,name)}:null;
  }
  async function preferred(db,project,fallback){
    if(config&&project.published_version){
      const {rows:[row]}=await db.query(`SELECT hostname FROM project_domains WHERE project_id=$1 AND is_primary
        AND state='active' AND dns_until>now()`,[project.id]);
      if(row&&allowed(row.hostname))return 'https://'+authority(config,row.hostname);
    }
    return fallback??hosted.preferred(db,project);
  }
  async function preferredList(db,projects){
    const platform=await hosted.preferredMany(db,projects.filter(project=>project.published_version));
    const ids=config?projects.filter(project=>project.published_version).map(project=>project.id):[];
    const {rows}=ids.length?await db.query(`SELECT project_id,hostname FROM project_domains WHERE project_id=ANY($1::uuid[])
      AND is_primary AND state='active' AND dns_until>now()`,[ids]):{rows:[]};
    const custom=new Map(rows.filter(row=>allowed(row.hostname)).map(row=>[row.project_id,'https://'+authority(config,row.hostname)]));
    return projects.map(project=>({...project,releaseUrl:project.published_version?(custom.get(project.id)??platform.get(project.id)):null}));
  }
  async function updateDNS(row,result){
    return transaction(pool,async db=>{
      const {rows:[updated]}=await db.query(`UPDATE project_domains SET checked_at=now(),failure=$3,
        dns_until=CASE WHEN $3::text IS NULL THEN now()+interval '24 hours' WHEN $3='resolver' THEN dns_until ELSE NULL END,
        is_primary=CASE WHEN $3 IS NULL OR $3='resolver' THEN is_primary ELSE false END,
        state=CASE WHEN $3='resolver' THEN state WHEN $3 IS NOT NULL THEN 'dns' WHEN state='dns' THEN 'tls' ELSE state END
        WHERE id=$1 AND proof=$2 RETURNING *`,[row.id,row.proof,result]);
      if(updated&&result&&result!=='resolver')await db.query('DELETE FROM sessions WHERE audience=$1',[domainAudience(row.id)]);
      return updated;
    });
  }

  function mountIngress(site){
    if(!config)return;
    site.get(proofPath,async(req,res)=>{
      const hostname=acceptedHost(req.headers.host);
      if(!hostname||!allowed(hostname))return res.sendStatus(404);
      const {rows:[row]}=await pool.query(`SELECT d.id FROM project_domains d JOIN projects p ON p.id=d.project_id
        WHERE d.hostname=$1 AND d.state IN ('tls','active') AND d.dns_until>now() AND p.published_version IS NOT NULL`,[hostname]);
      if(!row)return res.sendStatus(404);
      res.set('Cache-Control','no-store').type('text').send(row.id);
    });
    site.get(tlsPath,async(req,res)=>{
      if(req.headers.host!=='127.0.0.1:'+apiPort||!loopback.has(req.socket.remoteAddress)||req.headers['x-forwarded-for'])return res.sendStatus(404);
      const hostname=domainName(req.query.domain);
      if(!hostname||!allowed(hostname))return res.sendStatus(404);
      const {rowCount}=await pool.query(`SELECT 1 FROM project_domains d JOIN projects p ON p.id=d.project_id
        WHERE d.hostname=$1 AND d.state IN ('tls','active') AND d.dns_until>now() AND p.published_version IS NOT NULL`,[hostname]);
      res.status(rowCount?204:404).end();
    });
  }
  function mountAPI(site){
    const prefix='/api/projects/:id/domains';
    async function rowFor(db,project,id){
      if(!isId(id))throw notFound();
      const {rows:[row]}=await db.query('SELECT * FROM project_domains WHERE id=$1 AND project_id=$2',[id,project.id]);
      if(!row)throw notFound();
      return row;
    }
    site.get(prefix,requireStudio,async(req,res)=>{
      const project=await projectFor(req,req.params.id);
      const fallback=await hosted.preferred(pool,project);
      if(!config)return res.json({enabled:false,records:[],methods:[],fallback});
      const {rows}=await pool.query(`SELECT *,CASE WHEN state='active' AND dns_until<=now() THEN 'dns' ELSE state END AS state
        FROM project_domains WHERE project_id=$1 ORDER BY created_at`,[project.id]);
      res.json({enabled:true,records:rows.map(row=>publicRecord(config,row)),methods:[...(config.cname?['cname']:[]),
        ...(config.addresses.length?['address']:[])],fallback});
    });
    if(!config)return;
    site.post(prefix,requireStudio,async(req,res)=>{
      throttle('domain-add:'+req.account,12,60000);
      const hostname=domainName(req.body?.hostname),routing=req.body?.routing;
      if(!hostname||('_atoms.'+hostname).length>253||!allowed(hostname))throw new Problem(422,'请输入部署允许的独立域名','DOMAIN_HOST_INVALID');
      if(!(routing==='cname'&&config.cname||routing==='address'&&config.addresses.length))throw new Problem(422,'请选择可用的 DNS 路由方式');
      const row=await transaction(pool,async db=>{
        const project=await projectFor(req,req.params.id,db,true);
        if(!project.published_version)throw unpublished();
        const {rows:[{count}]}=await db.query('SELECT count(*)::int AS count FROM project_domains WHERE project_id=$1',[project.id]);
        if(count>=5)throw new Problem(409,'项目已达到域名上限');
        const {rows:[row]}=await db.query(`INSERT INTO project_domains(id,project_id,hostname,routing,proof) VALUES($1,$2,$3,$4,$5)
          ON CONFLICT(hostname) DO UPDATE SET id=excluded.id,project_id=excluded.project_id,routing=excluded.routing,proof=excluded.proof,
            checked_at=NULL,failure=NULL,created_at=now() WHERE project_domains.state='dns'
            AND project_domains.created_at<now()-interval '24 hours' RETURNING *`,[randomUUID(),project.id,hostname,routing,randomBytes(24).toString('hex')]);
        if(!row)throw new Problem(409,'域名已有正在验证或生效的关联','DOMAIN_IN_USE');
        return row;
      });
      res.status(201).json(publicRecord(config,row));
    });
    site.post(prefix+'/:binding/verify',requireStudio,async(req,res)=>{
      throttle('domain-verify:'+req.account,12,60000);
      const project=await projectFor(req,req.params.id);
      if(!project.published_version)throw unpublished();
      const row=await rowFor(pool,project,req.params.binding);
      if(!allowed(row.hostname))throw new Problem(422,'该域名超出部署允许范围','DOMAIN_HOST_INVALID');
      const checked=await updateDNS(row,await evaluateDomainDNS(config,row));
      if(!checked)throw notFound();
      if(checked.failure)return res.json(publicRecord(config,checked));
      const verified=await httpsProof(config,checked);
      const {rows:[updated]}=await pool.query(`UPDATE project_domains SET failure=CASE WHEN $2 THEN NULL ELSE 'tls' END,
        state=CASE WHEN $2 THEN 'active' ELSE 'tls' END,is_primary=is_primary AND $2
        WHERE id=$1 AND state IN ('tls','active') AND dns_until>now() RETURNING *`,[row.id,verified]);
      if(!updated)throw notFound();
      if(!verified)await pool.query('DELETE FROM sessions WHERE audience=$1',[domainAudience(row.id)]);
      res.json(publicRecord(config,updated));
    });
    site.post(prefix+'/:binding/primary',requireStudio,async(req,res)=>{
      const updated=await transaction(pool,async db=>{
        const project=await projectFor(req,req.params.id,db,true);
        if(!project.published_version)throw unpublished();
        const row=await rowFor(db,project,req.params.binding);
        if(!allowed(row.hostname)||row.state!=='active'||row.dns_until<=new Date())throw new Problem(409,'请先验证域名','DOMAIN_NOT_READY');
        await db.query('UPDATE project_domains SET is_primary=false WHERE project_id=$1 AND is_primary',[project.id]);
        const {rows:[saved]}=await db.query(`UPDATE project_domains SET is_primary=true WHERE id=$1 AND state='active' AND dns_until>now()
          RETURNING *`,[row.id]);
        if(!saved)throw new Problem(409,'域名状态已变化，请重新验证','DOMAIN_NOT_READY');
        return saved;
      });
      res.json(publicRecord(config,updated));
    });
    site.delete(prefix+'/:binding',requireStudio,async(req,res)=>{
      await transaction(pool,async db=>{
        const project=await projectFor(req,req.params.id,db,true);
        const row=await rowFor(db,project,req.params.binding);
        await db.query('DELETE FROM project_domains WHERE id=$1',[row.id]);
        await db.query('DELETE FROM sessions WHERE audience=$1',[domainAudience(row.id)]);
      });
      res.status(204).end();
    });
  }
  let maintaining=false;
  function startMaintenance(){
    if(!config)return;
    setInterval(async()=>{
      if(maintaining)return;
      maintaining=true;
      try{
        const {rows}=await pool.query(`SELECT * FROM project_domains WHERE state='active'
          AND checked_at<now()-interval '6 hours' ORDER BY checked_at LIMIT 8`);
        for(const row of rows)await updateDNS(row,allowed(row.hostname)?await evaluateDomainDNS(config,row):'routing');
      }catch{console.error('自定义域名后台核验失败');}
      finally{maintaining=false;}
    },60000).unref();
  }
  return {route,preferred,preferredList,mountIngress,mountAPI,startMaintenance};
}
