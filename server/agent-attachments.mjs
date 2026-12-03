import {createHash} from 'node:crypto';
import {Problem} from './problem.mjs';
import {sandbox} from './sandbox-client.mjs';
import {ATTACHMENT_DOCUMENT_TYPES,ATTACHMENT_FOLDER_TYPE,MAX_ATTACHMENT_BYTES,MAX_EXTRACTED_CHARACTERS,MAX_FOLDER_FILES}
  from './attachment-contract.mjs';
import {ATTACHMENT_VIDEO_TYPE,MAX_VIDEO_BYTES,MAX_VIDEO_HEIGHT,MAX_VIDEO_SECONDS,MAX_VIDEO_UPLOAD_BYTES,MAX_VIDEO_WIDTH,webmHeader}
  from './video-contract.mjs';

export {MAX_ATTACHMENT_BYTES};
export const MAX_WORKSPACE_ATTACHMENT_BYTES=128*1024*1024;
export const ATTACHMENT_IMAGE_TYPE='image/webp';
const maxImageBytes=1536*1024;
const maxTextCharacters=16000;
const textTypes=new Map([['txt','text/plain'],['md','text/markdown'],['csv','text/csv'],['json','application/json']]);
const imageTypes=new Map([['png','png'],['jpg','jpeg'],['jpeg','jpeg'],['webp','webp']]);
const png=Buffer.from([137,80,78,71,13,10,26,10]);

function uploadName(encoded){
  let name;
  try{name=typeof encoded==='string'?decodeURIComponent(encoded).trim():'';}
  catch{throw new Problem(422,'附件文件名无效','ATTACHMENT_NAME');}
  if(!name||name.length>100||/[\\/\u0000-\u001f\u007f]/.test(name))throw new Problem(422,'附件文件名无效','ATTACHMENT_NAME');
  return name;
}

function rasterFormat(data){
  if(data.subarray(0,8).equals(png))return 'png';
  if(data[0]===255&&data[1]===216&&data[2]===255)return 'jpeg';
  if(data.toString('ascii',0,4)==='RIFF'&&data.toString('ascii',8,12)==='WEBP')return 'webp';
  return null;
}

async function normalizedImage(data,format){
  if(rasterFormat(data)!==format)throw new Problem(422,'图片内容与扩展名不匹配','ATTACHMENT_IMAGE_INVALID');
  const {default:sharp}=await import('sharp');
  try{
    const image=sharp(data,{failOn:'warning',limitInputPixels:16000000,autoOrient:true});
    const metadata=await image.metadata();
    if(metadata.format!==format||!metadata.width||!metadata.height||metadata.width*metadata.height>16000000||metadata.pages>1){
      throw new Error('Invalid still image');
    }
    const result=await image.resize({width:2304,height:2304,fit:'inside',withoutEnlargement:true})
      .webp({quality:88}).timeout({seconds:6}).toBuffer();
    if(result.length>maxImageBytes)throw new Problem(413,'截图压缩后超过 1.5 MiB','ATTACHMENT_TOO_LARGE');
    return result;
  }catch(error){
    if(error instanceof Problem)throw error;
    throw new Problem(422,'图片损坏、尺寸过大或含多个画面','ATTACHMENT_IMAGE_INVALID');
  }
}

async function extractedDocument(data,format,signal){
  let result;
  try{result=await sandbox({operation:'extract',input:{format,base64:data.toString('base64')}},undefined,signal);}
  catch(error){
    if(error instanceof Problem&&error.status===422){
      throw new Problem(422,'文档过于复杂或解析超时，请拆分后重试','ATTACHMENT_DOCUMENT_LIMIT');
    }
    throw error;
  }
  if(result?.unsupported)throw new Problem(503,'当前隔离镜像缺少文档解析工具','ATTACHMENT_TOOLCHAIN_UNAVAILABLE');
  if(result?.error==='DOCUMENT_EMPTY'){
    throw new Problem(422,'附件没有可提取的文本。扫描件可改用文字版或上传截图。','ATTACHMENT_DOCUMENT_EMPTY');
  }
  if(result?.error)throw new Problem(422,'附件损坏、格式不匹配或超出解析限制','ATTACHMENT_DOCUMENT_INVALID');
  const {content,importInfo}=result??{};
  if(typeof content!=='string'||!content||content.length>MAX_EXTRACTED_CHARACTERS||content.includes('\0')||
    !Number.isInteger(importInfo?.files)||importInfo.files<1||importInfo.files>MAX_FOLDER_FILES||
    typeof importInfo.truncated!=='boolean'||!Array.isArray(importInfo.sections)||!importInfo.sections.length||
    importInfo.sections.length>100||importInfo.sections.some((part,index,sections)=>
      typeof part?.label!=='string'||part.label.length>350||!Number.isInteger(part.offset)||part.offset<0||
      part.offset>=content.length||(index>0&&part.offset<=sections[index-1].offset))){
    throw new Problem(503,'隔离运行器返回无效的文档解析结果','ATTACHMENT_DOCUMENT_RESULT');
  }
  let original=data;
  if(format==='folder'){
    original=typeof result.archive==='string'?Buffer.from(result.archive,'base64'):null;
    if(!original?.length||original.length>MAX_ATTACHMENT_BYTES||original.toString('base64')!==result.archive){
      throw new Problem(503,'隔离运行器返回无效的目录包','ATTACHMENT_DOCUMENT_RESULT');
    }
  }
  return {content,original,importInfo:{files:importInfo.files,truncated:importInfo.truncated,
    sections:importInfo.sections.map(({label,offset})=>({label,offset}))}};
}

async function normalizedVideo(data,extension,signal){
  let result;
  try{result=await sandbox({operation:'normalize-video',input:{extension,base64:data.toString('base64')}},undefined,signal);}
  catch(error){
    if(error instanceof Problem&&error.status===422)throw new Problem(422,'视频解码失败或超时','ATTACHMENT_VIDEO_INVALID');
    throw error;
  }
  if(result?.unsupported)throw new Problem(503,'隔离镜像缺少视频转码工具','ATTACHMENT_VIDEO_TOOLCHAIN_UNAVAILABLE');
  if(result?.error==='VIDEO_LIMIT')throw new Problem(422,'请选择 30 秒以内且分辨率不超过 4K 的视频','ATTACHMENT_VIDEO_LIMIT');
  if(result?.error)throw new Problem(422,'请上传可播放的 MP4 或 WebM 视频','ATTACHMENT_VIDEO_INVALID');
  const video=typeof result?.base64==='string'?Buffer.from(result.base64,'base64'):null;
  const info=result?.metadata;
  if(!video||video.length>MAX_VIDEO_BYTES||video.toString('base64')!==result.base64||!webmHeader(video)||
    !Number.isFinite(info?.seconds)||info.seconds<=0||info.seconds>MAX_VIDEO_SECONDS+0.075||
    !Number.isInteger(info.width)||info.width<1||info.width>MAX_VIDEO_WIDTH||!Number.isInteger(info.height)||info.height<1||info.height>MAX_VIDEO_HEIGHT){
    throw new Problem(503,'隔离运行器返回无效的视频','ATTACHMENT_VIDEO_RESULT');
  }
  const content=`视频素材，时长 ${info.seconds.toFixed(2)} 秒，${info.width} × ${info.height}，WebM。`;
  return {video,content};
}

export async function prepareAttachment(encodedName,data,{folder=false,video=false,signal}={}){
  const name=uploadName(encodedName);
  if(!Buffer.isBuffer(data)||!data.length)throw new Problem(422,'附件内容为空','ATTACHMENT_EMPTY');
  if(data.length>(video?MAX_VIDEO_UPLOAD_BYTES:MAX_ATTACHMENT_BYTES))throw new Problem(413,video?'视频超过 20 MiB':'附件超过 6 MiB','ATTACHMENT_TOO_LARGE');
  const extension=name.split('.').at(-1).toLowerCase();
  if(video){
    if(!['mp4','webm'].includes(extension))throw new Problem(415,'请选择 MP4 或 WebM 视频','ATTACHMENT_TYPE');
    const result=await normalizedVideo(data,extension,signal);
    const digest=createHash('sha256').update('video\0').update(name).update('\0').update(data).digest('hex');
    return {name,...result,image:null,mediaType:ATTACHMENT_VIDEO_TYPE,size:result.video.length,digest};
  }
  const documentType=Object.hasOwn(ATTACHMENT_DOCUMENT_TYPES,extension)?ATTACHMENT_DOCUMENT_TYPES[extension]:null;
  const textType=textTypes.get(extension);
  const imageType=imageTypes.get(extension);
  if(!folder&&!documentType&&!textType&&!imageType){
    throw new Problem(415,'支持文本、PDF、DOCX、XLSX、PPTX 及 PNG、JPEG、WebP 图片','ATTACHMENT_TYPE');
  }
  const hash=createHash('sha256');
  if(folder)hash.update('folder\0');
  const digest=hash.update(name).update('\0').update(data).digest('hex');
  if(folder||documentType){
    const document=await extractedDocument(data,folder?'folder':extension,signal);
    return {name,...document,mediaType:folder?ATTACHMENT_FOLDER_TYPE:documentType,image:null,size:document.original.length,digest};
  }
  if(imageType){
    const image=await normalizedImage(data,imageType);
    return {name,content:'',mediaType:ATTACHMENT_IMAGE_TYPE,image,size:image.length,digest};
  }
  if(data.length>maxTextCharacters*4)throw new Problem(413,'文本附件超过 16000 字','ATTACHMENT_TOO_LARGE');
  let content;
  try{content=new TextDecoder('utf-8',{fatal:true}).decode(data);}
  catch{throw new Problem(422,'文本附件需要使用 UTF-8 编码','ATTACHMENT_TEXT_INVALID');}
  if(!content.trim()||/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(content)){
    throw new Problem(422,'文本附件为空或含有二进制内容','ATTACHMENT_TEXT_INVALID');
  }
  if(content.length>maxTextCharacters)throw new Problem(413,'文本附件超过 16000 字','ATTACHMENT_TOO_LARGE');
  return {name,content,mediaType:textType,image:null,size:data.length,digest};
}

export async function modelAttachmentParts(db,task){
  const images=(task.resource_context??[]).filter(item=>item.media_type===ATTACHMENT_IMAGE_TYPE);
  if(!images.length)return [];
  const ids=images.map(item=>item.id);
  const {rows}=await db.query(`SELECT r.id,r.image_bytes FROM agent_resources r JOIN projects p ON p.account_id=r.account_id
    WHERE p.id=$1 AND r.id=ANY($2::uuid[]) AND r.media_type=$3 AND r.image_bytes IS NOT NULL
    ORDER BY array_position($2::uuid[],r.id)`,[task.project_id,ids,ATTACHMENT_IMAGE_TYPE]);
  if(rows.length!==images.length)throw new Problem(410,'已引用的截图不可访问','ATTACHMENT_UNAVAILABLE');
  return rows.flatMap((row,index)=>[
    {type:'text',text:'参考截图 '+images[index].name},
    {type:'image_url',image_url:{url:'data:'+ATTACHMENT_IMAGE_TYPE+';base64,'+row.image_bytes.toString('base64'),detail:'high'}},
  ]);
}
