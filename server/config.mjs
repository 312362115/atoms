import { resolve } from 'node:path';
import { isIP } from 'node:net';

export const dataDirectory = resolve(process.env.ATOMS_DATA_DIR || '.data');
export const runnerSocket = resolve(process.env.ATOMS_RUNNER_SOCKET || dataDirectory + '/runner.sock');
export const workbench = new URL(process.env.SITE_ORIGIN || 'http://localhost:3000');
export const production = process.env.NODE_ENV === 'production';
export const appDomain = process.env.APP_BASE_DOMAIN || 'apps.localhost';
export const releaseOrigin = process.env.APP_RELEASE_ORIGIN ? new URL(process.env.APP_RELEASE_ORIGIN) : null;

if (!/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(appDomain)) throw new Error('APP_BASE_DOMAIN 无效');
if (production && (workbench.protocol !== 'https:' || (!releaseOrigin && (!process.env.APP_BASE_DOMAIN ||
    workbench.hostname === appDomain || workbench.hostname.endsWith('.' + appDomain))))) {
  throw new Error('生产部署需要 HTTPS 工作台和独立的应用域名');
}

const previewPort=process.env.APP_PORT || workbench.port;
export const previewOrigin=new URL(process.env.PREVIEW_ORIGIN ||
  (production?'https:':workbench.protocol)+'//preview.'+appDomain+(previewPort?':'+previewPort:''));
if (!['http:','https:'].includes(previewOrigin.protocol) || previewOrigin.username || previewOrigin.password ||
    previewOrigin.pathname!=='/' || previewOrigin.search || previewOrigin.hash || previewOrigin.host===workbench.host ||
    /^p-[a-f0-9-]+\./.test(previewOrigin.hostname) || (production && previewOrigin.protocol!=='https:')) {
  throw new Error('预览服务需要独立的站点来源');
}
if (releaseOrigin && (!isIP(workbench.hostname.replace(/^\[|\]$/g,'')) ||
    releaseOrigin.hostname !== workbench.hostname || previewOrigin.hostname !== workbench.hostname ||
    releaseOrigin.protocol !== workbench.protocol || previewOrigin.protocol !== workbench.protocol ||
    releaseOrigin.host === workbench.host || releaseOrigin.host === previewOrigin.host ||
    releaseOrigin.username || releaseOrigin.password || releaseOrigin.pathname !== '/' || releaseOrigin.search || releaseOrigin.hash)) {
  throw new Error('IP 部署需要工作台、预览和发布使用同一个 IP 的三个独立端口');
}

export function hostedReleaseUrl(label) {
  if (releaseOrigin) return releaseOrigin.origin+'/app/'+label;
  const port = process.env.APP_PORT || workbench.port;
  const authority = label + '.' + appDomain + (port ? ':' + port : '');
  return (production ? 'https:' : workbench.protocol) + '//' + authority;
}

export function releaseUrl(projectId) {
  return hostedReleaseUrl('p-' + projectId);
}
