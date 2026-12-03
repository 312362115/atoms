import { createHash } from 'node:crypto';
import { MAX_VIDEO_BYTES,webmHeader } from './video-contract.mjs';

const budgets={image:4*1024*1024,video:8*1024*1024};
export const MAX_VISUAL_ASSET_BYTES=budgets.image+budgets.video;
export const MAX_VISUAL_ASSET_WIRE_BYTES=4*Math.ceil(MAX_VISUAL_ASSET_BYTES/3)+1024;
const singleLimits={image:1536*1024,video:MAX_VIDEO_BYTES};
export const visualHash=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
export const visualAssetPath=(hash,kind)=>'visual/assets/'+hash+(kind==='video'?'.webm':'.webp');
export const visualAssetKind=edit=>edit.changes?.video?'video':edit.changes?.image?'image':null;

export function visualMediaEntries(edits){
  const entries=new Map();
  for(const edit of edits??[]){
    const kind=visualAssetKind(edit);
    if(!kind)continue;
    const hash=edit.changes[kind];
    const previous=entries.get(hash);
    if(previous&&previous!==kind)throw new Error('同一媒体摘要的类型冲突');
    entries.set(hash,kind);
  }
  return entries;
}

function webpHeader(bytes){
  return bytes.length>=20&&bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP'&&bytes.readUInt32LE(4)+8===bytes.length;
}

export function visualAssetBytes(hash,encoded,kind){
  const limit=singleLimits[kind];
  if(!visualHash(hash)||!limit||typeof encoded!=='string'||encoded.length>4*Math.ceil(limit/3))throw new Error('可视化媒体不可用');
  const bytes=Buffer.from(encoded,'base64');
  if(bytes.length>limit||bytes.toString('base64')!==encoded||!(kind==='video'?webmHeader(bytes):webpHeader(bytes))||
    createHash('sha256').update(bytes).digest('hex')!==hash)throw new Error('可视化媒体内容无效');
  return bytes;
}

export function bindVisualAssets(edits,assets){
  const bound=[];
  const sizes=new Map();
  for(const [hash,kind] of visualMediaEntries(edits)){
    const encoded=Object.hasOwn(assets??{},hash)?assets[hash]:null;
    sizes.set(hash,visualAssetBytes(hash,encoded,kind).length);
    bound.push([hash,encoded]);
  }
  const embedded=new Set();
  const embeddedBytes={image:0,video:0};
  for(const edit of edits??[]){
    const kind=visualAssetKind(edit);
    if(!kind)continue;
    const hash=edit.changes[kind];
    const key=edit.path+'\n'+hash;
    if(embedded.has(key))continue;
    embedded.add(key);
    embeddedBytes[kind]+=sizes.get(hash);
    if(embeddedBytes[kind]>budgets[kind])throw new Error(kind==='video'?'当前版本各页面的替换视频合计超过 8 MiB':'当前版本各页面的替换图片合计超过 4 MiB');
  }
  return Object.fromEntries(bound);
}
