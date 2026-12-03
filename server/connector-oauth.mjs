import {createCipheriv,createDecipheriv,randomBytes,randomUUID} from 'node:crypto';
import {exchangeAuthorization,refreshAuthorization,startAuthorization} from '@modelcontextprotocol/sdk/client/auth.js';
import {InvalidGrantError} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import {production,workbench} from './config.mjs';
import {digest,Problem,transaction} from './db.mjs';

const attemptSeconds=600;
const secretPattern=/^[A-Za-z0-9_-]{43}$/;
const connectorNeedsAuthorization=()=>new Problem(409,'连接器需要重新授权','CONNECTOR_REAUTHORIZATION_REQUIRED');

export function connectorUrl(value){
  const url=new URL(value);
  const loopback=['localhost','127.0.0.1','[::1]'].includes(url.hostname);
  if(url.username||url.password||url.hash||
    (url.protocol!=='https:'&&!(process.env.NODE_ENV==='development'&&loopback&&url.protocol==='http:'))){
    throw new Error('Invalid connector URL');
  }
  return url;
}

export function oauthSettings(value,endpoint,id){
  if(value===undefined)return null;
  if(!value||typeof value!=='object'||Array.isArray(value)||typeof value.clientId!=='string'||!value.clientId||
    value.clientId.length>200||(value.clientSecretEnv!==undefined&&!/^ATOMS_CONNECTOR_[A-Z0-9_]+$/.test(value.clientSecretEnv))||
    !Array.isArray(value.scopes)||!value.scopes.length||value.scopes.length>20||
    value.scopes.some(scope=>typeof scope!=='string'||!/^[A-Za-z0-9:_./-]{1,120}$/.test(scope))||
    typeof value.issuer!=='string'||typeof value.authorizationUrl!=='string'||typeof value.tokenUrl!=='string'){
    throw new Error('Invalid OAuth connector configuration');
  }
  const issuer=connectorUrl(value.issuer);
  const authorization=connectorUrl(value.authorizationUrl);
  const token=connectorUrl(value.tokenUrl);
  const revocation=value.revocationUrl===undefined?null:connectorUrl(value.revocationUrl);
  if(issuer.search||authorization.search||token.search||endpoint.search||revocation?.search||
    [authorization,token,...(revocation?[revocation]:[])].some(url=>url.origin!==issuer.origin)){
    throw new Error('OAuth endpoints must belong to the configured issuer');
  }
  const method=value.clientSecretEnv?(value.clientAuthMethod??'client_secret_basic'):'none';
  if(value.clientSecretEnv? !['client_secret_basic','client_secret_post'].includes(method):
    value.clientAuthMethod!==undefined&&value.clientAuthMethod!=='none')throw new Error('Invalid OAuth authentication method');
  const redirect=new URL('/connectors/oauth/callback/'+id,workbench.origin);
  if(redirect.protocol!=='https:'&&redirect.hostname!=='localhost'&&redirect.hostname!=='127.0.0.1'&&redirect.hostname!=='[::1]'){
    throw new Error('OAuth callback requires HTTPS or loopback');
  }
  const scope=[...new Set(value.scopes)].join(' ');
  return {
    issuer,revocation,method,redirect,scope,clientId:value.clientId,clientSecretEnv:value.clientSecretEnv,
    metadata:{issuer:issuer.href,authorization_endpoint:authorization.href,token_endpoint:token.href,
      response_types_supported:['code'],code_challenge_methods_supported:['S256'],
      token_endpoint_auth_methods_supported:[method]},
    fingerprint:digest(JSON.stringify([endpoint.href,issuer.href,authorization.href,token.href,
      redirect.href,value.clientId,method,scope])),
  };
}

function key(){
  const value=process.env.ATOMS_CONNECTOR_ENCRYPTION_KEY;
  if(!value||!secretPattern.test(value))throw new Problem(503,'连接器授权存储尚未配置','CONNECTOR_STORAGE_UNAVAILABLE');
  const decoded=Buffer.from(value,'base64url');
  if(decoded.length!==32||decoded.toString('base64url')!==value)throw new Problem(503,'连接器授权密钥格式无效','CONNECTOR_STORAGE_UNAVAILABLE');
  return decoded;
}

function seal(value,binding){
  const nonce=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',key(),nonce);
  cipher.setAAD(Buffer.from(JSON.stringify(binding)));
  return Buffer.concat([nonce,cipher.update(JSON.stringify(value)),cipher.final(),cipher.getAuthTag()]).toString('base64url');
}

function unseal(value,binding){
  const encryptionKey=key();
  try {
    const data=Buffer.from(value,'base64url');
    const decipher=createDecipheriv('aes-256-gcm',encryptionKey,data.subarray(0,12));
    decipher.setAAD(Buffer.from(JSON.stringify(binding)));
    decipher.setAuthTag(data.subarray(-16));
    return JSON.parse(Buffer.concat([decipher.update(data.subarray(12,-16)),decipher.final()]).toString('utf8'));
  }catch{throw new Problem(503,'无法读取连接器授权存储','CONNECTOR_STORAGE_UNAVAILABLE');}
}

function binding(account,spec,revision){
  return [account,spec.id,spec.oauth.fingerprint,revision];
}

function clientInformation(oauth){
  const secret=oauth.clientSecretEnv?process.env[oauth.clientSecretEnv]:undefined;
  if(oauth.clientSecretEnv&&!secret)throw new Problem(503,'连接器 OAuth 客户端凭据尚未配置');
  return {client_id:oauth.clientId,...(secret?{client_secret:secret}:{})};
}

function providerOptions(spec,signal){
  return {
    metadata:spec.oauth.metadata,
    clientInformation:clientInformation(spec.oauth),
    resource:spec.endpoint,
    fetchFn:(input,init)=>fetch(input,{...init,redirect:'error',
      signal:AbortSignal.any([init?.signal,signal,AbortSignal.timeout(10000)].filter(Boolean))}),
  };
}

export function oauthBrowserCookie(id){
  return (production?'__Secure-':'')+'atoms-connector-'+id;
}

export function oauthCookieOptions(spec){
  return {path:spec.oauth.redirect.pathname,httpOnly:true,sameSite:'lax',secure:production||workbench.protocol==='https:',maxAge:attemptSeconds*1000};
}

export async function startConnectorAuthorization(db,spec,account,session){
  const oauth=spec.oauth;
  const state=randomBytes(32).toString('base64url');
  const stateHash=digest(state);
  const browser=randomBytes(32).toString('base64url');
  const {authorizationUrl,codeVerifier}=await startAuthorization(oauth.issuer,{
    metadata:oauth.metadata,clientInformation:clientInformation(oauth),resource:spec.endpoint,
    redirectUrl:oauth.redirect,scope:oauth.scope,state,
  });
  const verifier=seal(codeVerifier,binding(account,spec,stateHash));
  await db.query(`INSERT INTO agent_connector_attempts(account_id,connector_id,session_digest,state_digest,browser_digest,
    oauth_fingerprint,verifier,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,now()+$8*interval '1 second')
    ON CONFLICT (account_id,connector_id) DO UPDATE SET session_digest=excluded.session_digest,state_digest=excluded.state_digest,
      browser_digest=excluded.browser_digest,oauth_fingerprint=excluded.oauth_fingerprint,verifier=excluded.verifier,
      expires_at=excluded.expires_at,claimed=false`,
  [account,spec.id,session,stateHash,digest(browser),oauth.fingerprint,verifier,attemptSeconds]);
  return {url:authorizationUrl.href,browser};
}

function validGrant(tokens,spec){
  const {access_token,token_type,refresh_token,expires_in,scope}=tokens;
  const requested=new Set(spec.oauth.scope.split(' '));
  if(typeof access_token!=='string'||!/^[A-Za-z0-9._~+/=-]{1,8192}$/.test(access_token)||
    typeof token_type!=='string'||token_type.toLowerCase()!=='bearer'||
    (refresh_token!==undefined&&(typeof refresh_token!=='string'||!refresh_token||refresh_token.length>8192))||
    (expires_in!==undefined&&(!Number.isSafeInteger(expires_in)||expires_in<1||expires_in>315360000))||
    (scope!==undefined&&(typeof scope!=='string'||scope.split(/\s+/).some(value=>!requested.has(value))))){
    throw new Problem(502,'授权服务返回了无效的令牌');
  }
  return {access:access_token,refresh:refresh_token,expires:expires_in===undefined?null:new Date(Date.now()+expires_in*1000)};
}

function grantValues(spec,account,grant){
  const revision=randomUUID();
  return [seal({access:grant.access,refresh:grant.refresh},binding(account,spec,revision)),revision,spec.oauth.fingerprint,
    grant.expires,Boolean(grant.refresh)];
}

function providerRejected(){
  return new Problem(502,'授权服务暂时不可用，请稍后重试','CONNECTOR_OAUTH_UNAVAILABLE');
}

export async function completeConnectorAuthorization(pool,spec,{state,browser,code,denied},probe){
  if(typeof state!=='string'||!secretPattern.test(state)||typeof browser!=='string'||!secretPattern.test(browser)||
    (!denied&&(typeof code!=='string'||!code||code.length>4096))){
    throw new Problem(400,'连接器授权回调无效','CONNECTOR_OAUTH_INVALID');
  }
  const stateHash=digest(state);
  const {rows:[attempt]}=await pool.query(`UPDATE agent_connector_attempts a SET claimed=true FROM sessions s
    WHERE a.state_digest=$1 AND a.browser_digest=$2 AND a.connector_id=$3 AND a.oauth_fingerprint=$4
      AND NOT a.claimed AND a.expires_at>now() AND a.session_digest=s.digest AND a.account_id=s.account_id
      AND s.audience='studio' AND s.expires_at>now() RETURNING a.account_id,a.verifier`,
  [stateHash,digest(browser),spec.id,spec.oauth.fingerprint]);
  if(!attempt)throw new Problem(400,'连接器授权会话已过期或已使用','CONNECTOR_OAUTH_INVALID');
  let grant;
  try {
    if(denied)throw new Problem(400,'用户取消了连接器授权','CONNECTOR_OAUTH_DENIED');
    const verifier=unseal(attempt.verifier,binding(attempt.account_id,spec,stateHash));
    let tokens;
    try {
      tokens=await exchangeAuthorization(spec.oauth.issuer,{...providerOptions(spec),authorizationCode:code,
        codeVerifier:verifier,redirectUri:spec.oauth.redirect});
    }catch(error){throw error instanceof Problem?error:providerRejected();}
    grant=validGrant(tokens,spec);
    const tools=await probe(grant.access);
    await transaction(pool,async db=>{
      const consumed=await db.query(`DELETE FROM agent_connector_attempts a USING sessions s
        WHERE a.state_digest=$1 AND a.session_digest=s.digest AND s.expires_at>now()`,[stateHash]);
      if(!consumed.rowCount)throw new Problem(400,'连接器授权会话已过期或已使用','CONNECTOR_OAUTH_INVALID');
      await db.query(`INSERT INTO agent_connectors(account_id,connector_id,oauth_grant,oauth_revision,
          oauth_fingerprint,oauth_expires_at,oauth_refreshable,tool_catalog,checked_at,checked_configuration,check_status)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,now(),$9,'healthy') ON CONFLICT(account_id,connector_id) DO UPDATE SET connected_at=now(),connection_id=gen_random_uuid(),
          oauth_grant=excluded.oauth_grant,oauth_revision=excluded.oauth_revision,oauth_fingerprint=excluded.oauth_fingerprint,
          oauth_expires_at=excluded.oauth_expires_at,oauth_refreshable=excluded.oauth_refreshable,oauth_reauthorization=false,
          tool_catalog=excluded.tool_catalog,checked_at=excluded.checked_at,checked_configuration=excluded.checked_configuration,check_status='healthy'`,
      [attempt.account_id,spec.id,...grantValues(spec,attempt.account_id,grant),JSON.stringify(tools),spec.configuration]);
    });
  }catch(error){
    await pool.query('DELETE FROM agent_connector_attempts WHERE state_digest=$1',[stateHash]);
    if(grant)await revokeGrant(spec,grant);
    throw error;
  }
}

export function oauthConnectionState(spec,row){
  if(!row)return 'disconnected';
  if(!spec.oauth)return row.oauth_grant?'disconnected':'connected';
  if(!row.oauth_grant||row.oauth_fingerprint!==spec.oauth.fingerprint||row.oauth_reauthorization||
    (!row.oauth_refreshable&&row.oauth_expires_at&&+row.oauth_expires_at<=Date.now())){
    return 'reauthorize';
  }
  return 'connected';
}

function shouldRefresh(row,rejectedRevision){
  return Boolean(row.oauth_revision===rejectedRevision||
    (row.oauth_expires_at&&row.oauth_refreshable&&+row.oauth_expires_at<=Date.now()+10000));
}

function tokenFrom(spec,account,row){
  return {...unseal(row.oauth_grant,binding(account,spec,row.oauth_revision)),revision:row.oauth_revision};
}

export const bindingChanged=()=>new Problem(409,'连接器的授权或配置已变化，请重新选择后提交任务','CONNECTOR_BINDING_CHANGED');

export async function oauthToken(pool,spec,account,signal,{rejectedRevision,connectionId}={}){
  const args=[account,spec.id];
  const select='SELECT * FROM agent_connectors WHERE account_id=$1 AND connector_id=$2';
  const {rows:[current]}=await pool.query(select,args);
  if(connectionId&&current?.connection_id!==connectionId)throw bindingChanged();
  if(oauthConnectionState(spec,current)!=='connected')throw connectorNeedsAuthorization();
  if(!shouldRefresh(current,rejectedRevision))return tokenFrom(spec,account,current);
  const next=await transaction(pool,async db=>{
    const {rows:[row]}=await db.query(select+' FOR UPDATE',args);
    if(connectionId&&row?.connection_id!==connectionId)throw bindingChanged();
    if(oauthConnectionState(spec,row)!=='connected')throw connectorNeedsAuthorization();
    const stored=tokenFrom(spec,account,row);
    if(!shouldRefresh(row,rejectedRevision))return stored;
    async function expire(){
      await db.query('UPDATE agent_connectors SET oauth_reauthorization=true WHERE account_id=$1 AND connector_id=$2',args);
      return null;
    }
    if(!stored.refresh)return expire();
    let tokens;
    try {
      tokens=await refreshAuthorization(spec.oauth.issuer,{...providerOptions(spec,signal),refreshToken:stored.refresh});
    }catch(error){
      if(error instanceof InvalidGrantError)return expire();
      if(signal?.aborted)throw signal.reason;
      throw error instanceof Problem?error:providerRejected();
    }
    const grant=validGrant(tokens,spec);
    const values=grantValues(spec,account,grant);
    await db.query(`UPDATE agent_connectors SET oauth_grant=$3,oauth_revision=$4,oauth_fingerprint=$5,
      oauth_expires_at=$6,oauth_refreshable=$7,oauth_reauthorization=false WHERE account_id=$1 AND connector_id=$2`,[...args,...values]);
    return {...grant,revision:values[1]};
  });
  if(!next)throw connectorNeedsAuthorization();
  return next;
}

export async function markOAuthRejected(db,spec,account,revision){
  await db.query(`UPDATE agent_connectors SET oauth_reauthorization=true WHERE account_id=$1 AND connector_id=$2
    AND oauth_revision=$3 AND oauth_fingerprint=$4`,[account,spec.id,revision,spec.oauth.fingerprint]);
}

async function revokeGrant(spec,grant){
  const {revocation,method}=spec.oauth;
  if(!revocation)return 'not-configured';
  try {
    const {client_id,client_secret}=clientInformation(spec.oauth);
    for(const value of [grant.refresh,grant.access].filter(Boolean)){
      const body=new URLSearchParams({token:value});
      const headers=new Headers({'Content-Type':'application/x-www-form-urlencoded'});
      if(method==='client_secret_basic'){
        const form=(input)=>new URLSearchParams({value:input}).toString().slice(6);
        headers.set('Authorization','Basic '+Buffer.from(form(client_id)+':'+form(client_secret)).toString('base64'));
      }else{
        body.set('client_id',client_id);
        if(method==='client_secret_post')body.set('client_secret',client_secret);
      }
      const response=await fetch(revocation,{method:'POST',headers,body,redirect:'error',signal:AbortSignal.timeout(5000)});
      if(!response.ok)return 'unconfirmed';
    }
    return 'revoked';
  }catch{return 'unconfirmed';}
}

export async function disconnectConnector(pool,spec,account,id){
  const row=await transaction(pool,async db=>{
    await db.query('DELETE FROM agent_connector_attempts WHERE account_id=$1 AND connector_id=$2',[account,id]);
    const {rows:[removed]}=await db.query(`DELETE FROM agent_connectors WHERE account_id=$1 AND connector_id=$2 RETURNING *`,[account,id]);
    return removed;
  });
  if(!row?.oauth_grant)return 'not-required';
  if(!spec?.oauth||row.oauth_fingerprint!==spec.oauth.fingerprint)return 'unconfirmed';
  try {return await revokeGrant(spec,tokenFrom(spec,account,row));}
  catch{return 'unconfirmed';}
}
