import {unzipSync,zipSync} from 'fflate';
import {OfficeGenerator,OfficeParser} from 'officeparser';
import {ATTACHMENT_DOCUMENT_TYPES,MAX_ATTACHMENT_BYTES,MAX_ATTACHMENT_WIRE_BYTES,MAX_EXTRACTED_CHARACTERS,MAX_FOLDER_FILES,folderPath}
  from './attachment-contract.mjs';

const officeEntry={docx:'word/document.xml',xlsx:'xl/workbook.xml',pptx:'ppt/presentation.xml'};
const boundaries={pdf:'page',docx:'heading',pptx:'slide'};
const textExtensions=new Set(['txt','md','csv','json']);
const maxSections=100;
const maxPdfPages=64;
const decoder=new TextDecoder('utf-8',{fatal:true});
const extension=path=>path.split('.').at(-1).toLowerCase();
const cleanText=value=>value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,'').trim();
const cleanLabel=value=>String(value).replace(/[\r\n\u0000-\u001f]/g,' ').trim().slice(0,350);

function zipEntries(data,{totalLimit,entryLimit,read=false}){
  let expanded=0;
  const paths=new Set();
  const entries=unzipSync(data,{filter:entry=>{
    if(entry.name.endsWith('/')&&entry.originalSize===0)return false;
    const path=entry.name.normalize('NFC');
    if(paths.has(path)||paths.size>=entryLimit||entry.originalSize<0)throw new Error('Invalid archive entries');
    paths.add(path);
    expanded+=entry.originalSize;
    if(expanded>totalLimit)throw new Error('Expanded archive limit');
    if(read&&(!folderPath(entry.name)||(!textExtensions.has(extension(path))&&!Object.hasOwn(ATTACHMENT_DOCUMENT_TYPES,extension(path))))){
      throw new Error('Invalid folder file path or type');
    }
    return read;
  }});
  return {paths,entries};
}

function sectionLabel(format,metadata={}){
  if(format==='pdf'&&Number.isInteger(metadata.pageNumber))return '第 '+metadata.pageNumber+' 页';
  if(format==='pptx'&&Number.isInteger(metadata.slideNumber))return '幻灯片 '+metadata.slideNumber;
  if(format==='xlsx'&&metadata.sheetName)return '工作表 '+metadata.sheetName;
  return metadata.closestHeading||'正文';
}

async function documentChunks(data,format){
  if(format==='pdf'){
    if(!data.subarray(0,1024).includes(Buffer.from('%PDF-')))throw new Error('Expected PDF');
  }else{
    const {paths}=zipEntries(data,{totalLimit:32*1024*1024,entryLimit:800});
    if(!paths.has(officeEntry[format])||!paths.has('[Content_Types].xml'))throw new Error('Unexpected Office format');
  }
  const ast=await OfficeParser.parseOffice(data,{
    fileType:format,extractAttachments:false,ocr:false,ignoreComments:true,ignoreInternalLinks:true,
    ignoreHeadersAndFooters:true,ignoreSlideMasters:true,decompressionLimits:{
      maxUncompressedBytes:32*1024*1024,maxZipEntries:800,maxTableCells:50000,
    },pdfParserConfig:{pageRange:'1-'+maxPdfPages,extractTextColor:false},
  });
  if(ast.type!==format)throw new Error('Unexpected parsed format');
  if(format==='xlsx'){
    const chunks=[];
    for(const sheet of ast.content){
      if(sheet.type!=='sheet')continue;
      const {value}=await OfficeGenerator.generate({...ast,content:[sheet]},'md');
      chunks.push({label:sectionLabel(format,sheet.metadata),text:value});
    }
    return {chunks,truncated:false};
  }
  const {value}=await ast.to('chunks',{chunksConfig:{splitBy:boundaries[format],maxChunkSize:3600}});
  const chunks=value.map(chunk=>({label:sectionLabel(format,chunk.metadata),text:chunk.text}));
  return {chunks,truncated:format==='pdf'&&ast.metadata.pages>maxPdfPages};
}

function extractedText(){
  const sections=[];
  let content='';
  let lastLabel;
  let truncated=false;
  return {
    add(value,body){
      const text=cleanText(body);
      if(!text)return true;
      const label=cleanLabel(value)||'正文';
      const heading=label!==lastLabel?'## '+label+'\n':'';
      const separator=content?'\n\n':'';
      const offset=content.length+separator.length;
      if(offset+heading.length>=MAX_EXTRACTED_CHARACTERS||(heading&&sections.length>=maxSections)){
        truncated=true;return false;
      }
      if(heading)sections.push({label,offset});
      lastLabel=label;
      const room=MAX_EXTRACTED_CHARACTERS-offset-heading.length;
      let excerpt=text.slice(0,room);
      if(/[\ud800-\udbff]$/.test(excerpt))excerpt=excerpt.slice(0,-1);
      content+=separator+heading+excerpt;
      if(excerpt.length<text.length){truncated=true;return false;}
      return true;
    },
    finish(files,partial){
      return sections.length?{content,importInfo:{files,sections,truncated:truncated||Boolean(partial)}}:{error:'DOCUMENT_EMPTY'};
    },
  };
}

export async function extractAttachment(input){
  const {format,base64}=input??{};
  if((format!=='folder'&&!Object.hasOwn(ATTACHMENT_DOCUMENT_TYPES,format))||typeof base64!=='string'||
    base64.length>MAX_ATTACHMENT_WIRE_BYTES)throw new Error('Invalid extract request');
  const data=Buffer.from(base64,'base64');
  if(!data.length||data.length>MAX_ATTACHMENT_BYTES||data.toString('base64')!==base64)throw new Error('Invalid extract bytes');
  const output=extractedText();
  if(format!=='folder'){
    const {chunks,truncated}=await documentChunks(data,format);
    for(const item of chunks)if(!output.add(item.label,item.text))break;
    return output.finish(1,truncated);
  }
  const {entries}=zipEntries(data,{totalLimit:MAX_ATTACHMENT_BYTES,entryLimit:MAX_FOLDER_FILES,read:true});
  const paths=Object.keys(entries).sort();
  let partial=false;
  for(const path of paths){
    const kind=extension(path);
    const cap=textExtensions.has(kind)?{chunks:[{label:'',text:decoder.decode(entries[path])}],truncated:false}:
      await documentChunks(Buffer.from(entries[path]),kind);
    let complete=true;
    for(const chunk of cap.chunks){
      if(!output.add(path+(chunk.label?' · '+chunk.label:''),chunk.text)){complete=false;break;}
    }
    if(cap.truncated)partial=true;
    if(!complete){partial=true;break;}
  }
  const result=output.finish(paths.length,partial);
  if(result.error)return result;
  // Downloadable folders contain only validated files, with no source ZIP metadata or links.
  const download=zipSync(Object.fromEntries(paths.map(path=>[path,entries[path]])),{level:1,mtime:new Date(2020,0,1)});
  if(download.length>MAX_ATTACHMENT_BYTES)throw new Error('Folder archive size limit');
  return {...result,archive:Buffer.from(download).toString('base64')};
}
