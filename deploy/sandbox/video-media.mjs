import {execFile} from 'node:child_process';
import {stat,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {MAX_VIDEO_BYTES,MAX_VIDEO_HEIGHT,MAX_VIDEO_SECONDS,MAX_VIDEO_UPLOAD_BYTES,MAX_VIDEO_UPLOAD_WIRE_BYTES,MAX_VIDEO_WIDTH,webmHeader}
  from './video-contract.mjs';

const run=promisify(execFile);
const ceilingPixels=3840*2160;
const videoError=code=>Object.assign(new Error(code),{videoCode:code});
const invalid=()=>videoError('VIDEO_INVALID');
const limit=()=>videoError('VIDEO_LIMIT');

async function probe(path,format){
  const {stdout}=await run('ffprobe',['-v','error','-max_alloc','67108864','-protocol_whitelist','file',
    '-f',format,'-show_entries','format=duration:stream=codec_type,codec_name,width,height:stream_disposition=attached_pic',
    '-of','json',path],{encoding:'utf8',timeout:4500,maxBuffer:80*1024});
  const info=JSON.parse(stdout);
  const streams=info.streams??[];
  const videos=streams.filter(stream=>stream.codec_type==='video'&&!stream.disposition?.attached_pic);
  if(videos.length!==1||streams.some(stream=>stream.disposition?.attached_pic))throw invalid();
  const video=videos[0];
  const duration=Number(info.format?.duration);
  return {video,duration,streams};
}

async function inspectNormalized(path){
  const {video,duration,streams}=await probe(path,'matroska');
  if(!Number.isFinite(duration)||duration<=0||duration>MAX_VIDEO_SECONDS+0.075||video.codec_name!=='vp8'||
    !video.width||video.width>MAX_VIDEO_WIDTH||!video.height||video.height>MAX_VIDEO_HEIGHT||
    streams.length>2||streams.some(stream=>stream!==video&&(stream.codec_type!=='audio'||stream.codec_name!=='opus'))){
    throw invalid();
  }
  return {seconds:duration,width:video.width,height:video.height};
}

export async function checkVideoAsset(bytes){
  if(!webmHeader(bytes)||bytes.length>MAX_VIDEO_BYTES)throw invalid();
  const folder=await mkdtemp('/tmp/atoms-asset-');
  try{
    const path=join(folder,'asset.webm');
    await writeFile(path,bytes,{flag:'wx'});
    await inspectNormalized(path);
  }finally{await rm(folder,{recursive:true,force:true});}
}

export async function normalizeVideo(input){
  let folder;
  try{
    const {base64,extension}=input??{};
    if(typeof base64!=='string'||base64.length>MAX_VIDEO_UPLOAD_WIRE_BYTES||!['mp4','webm'].includes(extension))throw invalid();
    const data=Buffer.from(base64,'base64');
    if(data.length<32||data.length>MAX_VIDEO_UPLOAD_BYTES||data.toString('base64')!==base64||
      (extension==='webm'?!webmHeader(data):data.toString('ascii',4,8)!=='ftyp'))throw invalid();
    folder=await mkdtemp('/tmp/atoms-video-');
    const original=join(folder,'input.'+extension);
    const normalized=join(folder,'output.webm');
    await writeFile(original,data,{flag:'wx'});
    const format=extension==='webm'?'matroska':'mov';
    const {video,duration}=await probe(original,format);
    if(!video.width||!video.height||video.width*video.height>ceilingPixels||video.width>4096||video.height>4096||
      (Number.isFinite(duration)&&duration>MAX_VIDEO_SECONDS+0.075))throw limit();
    const scaling=`scale=w='min(${MAX_VIDEO_WIDTH},iw)':h='min(${MAX_VIDEO_HEIGHT},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1,fps=24`;
    await run('ffmpeg',['-hide_banner','-nostdin','-v','error','-xerror','-max_alloc','67108864','-protocol_whitelist','file',
      '-threads','2','-f',format,'-i',original,'-map','0:v:0','-map','0:a:0?','-sn','-dn','-map_metadata','-1','-map_chapters','-1',
      '-vf',scaling,'-filter_threads','2','-c:v','libvpx','-deadline','realtime','-cpu-used','6','-threads','2',
      '-pix_fmt','yuv420p','-b:v','1000k','-maxrate','1600k','-bufsize','1600k','-g','48',
      '-c:a','libopus','-b:a','64k','-ar','48000','-ac','2','-t',String(MAX_VIDEO_SECONDS+0.25),
      '-fs',String(MAX_VIDEO_BYTES+1),'-f','webm',normalized],{timeout:16000,maxBuffer:64*1024});
    const {size}=await stat(normalized);
    if(size>MAX_VIDEO_BYTES)throw limit();
    const metadata=await inspectNormalized(normalized);
    const bytes=await readFile(normalized);
    if(!webmHeader(bytes))throw invalid();
    return {base64:bytes.toString('base64'),metadata};
  }catch(error){
    return error.code==='ENOENT'&&error.syscall?.startsWith('spawn')?{unsupported:true}:
      {error:error.videoCode??(error.killed?'VIDEO_LIMIT':'VIDEO_INVALID')};
  }finally{if(folder)await rm(folder,{recursive:true,force:true});}
}
