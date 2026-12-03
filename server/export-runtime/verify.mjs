import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';

const root=new URL('.',import.meta.url);
const manifest=JSON.parse(await readFile(new URL('atoms-project.json',root),'utf8'));
if(manifest.format!=='atoms-project-export-v1'||!manifest.sha256||typeof manifest.sha256!=='object'){
  throw new Error('导出清单无效');
}
for(const [path,hash] of Object.entries(manifest.sha256)){
  if(!path.split('/').every(part=>/^[\w-][\w.-]{0,79}$/.test(part))||!/^[a-f0-9]{64}$/.test(hash)){
    throw new Error('导出文件摘要清单无效');
  }
  const bytes=await readFile(new URL(path,root));
  if(createHash('sha256').update(bytes).digest('hex')!==hash)throw new Error('文件摘要不匹配 '+path);
}
console.log('导出文件摘要校验通过');
