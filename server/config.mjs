import { resolve } from 'node:path';

export const dataDirectory = resolve(process.env.ATOMS_DATA_DIR || '.data');
export const runnerSocket = resolve(process.env.ATOMS_RUNNER_SOCKET || dataDirectory + '/runner.sock');
export const workbench = new URL(process.env.SITE_ORIGIN || 'http://localhost:3000');
export const production = process.env.NODE_ENV === 'production';
export const appDomain = process.env.APP_BASE_DOMAIN || 'apps.localhost';

if (!/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(appDomain)) throw new Error('APP_BASE_DOMAIN 无效');
if (production && (workbench.protocol !== 'https:' || !process.env.APP_BASE_DOMAIN ||
    workbench.hostname === appDomain || workbench.hostname.endsWith('.' + appDomain))) {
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

export function hostedReleaseUrl(label) {
  const port = process.env.APP_PORT || workbench.port;
  const authority = label + '.' + appDomain + (port ? ':' + port : '');
  return (production ? 'https:' : workbench.protocol) + '//' + authority;
}

export function releaseUrl(projectId) {
  return hostedReleaseUrl('p-' + projectId);
}
