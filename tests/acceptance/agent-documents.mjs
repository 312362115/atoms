import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {unzipSync} from 'fflate';
import {createHarness,waitFor} from './harness.mjs';
import {startDedicatedPostgres} from './isolated-postgres.mjs';
import {login,stop} from './flow.mjs';
import {testPdf,testDocx,testPptx,testXlsx} from './document-fixtures.mjs';

const pdf=testPdf('document first page', 'PDF-PAGE-TWO-713');
const word=testDocx('WORD-REFERENCE-713');
const workbook=testXlsx('SHEET-REFERENCE-713');
const slides=testPptx('SLIDE-REFERENCE-713');
const buildPrompt='根据 PDF、Word 和 Excel 制作交付登记页';
const folderPrompt='读取目录中预算 PDF 的第二页，并核对演示文稿';
const lateMarker='FOLDER-BUDGET-PAGE-TWO-713';
const productText='文档交付登记已依据三份参考原件';
const direct='input[type=file][aria-label="上传附件"]';
const directoryInput='input[type=file][aria-label="上传文件夹"]';

function fixtureReply({messages,tools}){
  const context=JSON.parse(messages[1].content);
  const references=context.referenceResources;
  if(context.requirement===buildPrompt){
    assert.equal(references.length,3);
    assert.match(references[0].content,/第 2 页[\s\S]*PDF-PAGE-TWO-713/);
    assert.match(references[1].content,/WORD-REFERENCE-713/);
    assert.match(references[2].content,/工作表 费用明细[\s\S]*\| SHEET-REFERENCE-713 \| 713 \|/);
    return {content:JSON.stringify({kind:'static',html:'<main><h1>'+productText+'</h1></main>',css:'body{color:#123}',js:';'})};
  }
  assert.equal(context.requirement,folderPrompt);
  const [folder,presentation]=references;
  assert.equal(folder.name,'交付资料');
  assert.equal(folder.import_info.files,2);
  assert.match(presentation.content,/幻灯片 1[\s\S]*SLIDE-REFERENCE-713/);
  assert.equal(folder.content.includes(lateMarker),false);
  assert.ok(folder.nextOffset>0);
  const section=folder.import_info.sections.find(part=>part.label==='技术/预算.pdf · 第 2 页');
  assert.ok(section.offset>folder.nextOffset);
  assert.ok(tools.some(tool=>tool.function.name==='read_reference_text'));
  const results=messages.filter(message=>message.role==='tool').map(message=>JSON.parse(message.content));
  if(!results.length)return {content:null,tool_calls:[
    {id:'missing-'+randomUUID(),type:'function',function:{name:'read_reference_text',arguments:JSON.stringify({id:randomUUID()})}},
    {id:'section-'+randomUUID(),type:'function',function:{name:'read_reference_text',arguments:JSON.stringify({id:folder.id,offset:section.offset,length:180})}},
  ]};
  assert.ok(results[0].error&&!results[0].content);
  assert.equal(results[1].name,'交付资料');
  assert.match(results[1].content,new RegExp('技术/预算.pdf · 第 2 页[\\s\\S]*'+lateMarker));
  return {content:'交付资料 / 技术/预算.pdf 第 2 页给出了预算编号，幻灯片 1 提供了设计参考。'};
}

async function accepted(page,path,action){
  const [res]=await Promise.all([page.waitForResponse(reply=>reply.request().method()==='POST'&&
    new URL(reply.url()).pathname.endsWith(path)),action()]);
  if(res.status()!==202)throw Error('SUBMISSION_HTTP_'+res.status());
  return res.json();
}
async function finished(h,id){
  const row=await waitFor(async()=>{
    const {rows:[item]}=await h.pool.query(`SELECT phase,error_code,answer,resource_context FROM tasks WHERE id=$1
      AND phase IN ('succeeded','failed','cancelled')`,[id]);
    return item||false;
  },'文档任务完成',55000);
  if(row.phase!=='succeeded')throw Error(row.error_code||'UNEXPECTED_DOCUMENT_TASK');
  return row;
}
async function downloaded(page,button){
  const [file]=await Promise.all([page.waitForEvent('download'),button.click()]);
  const content=await readFile(await file.path());
  await file.delete();
  return content;
}

const temp=await mkdtemp('/tmp/atoms-documents-');
const folder=join(temp,'交付资料');
let database,h,worker,step='准备离线文档夹具';
const checked=[];
try{
  const inFolder=testPdf('folder first page',lateMarker);
  await mkdir(join(folder,'技术'),{recursive:true});
  await writeFile(join(folder,'一份说明.md'),'背景资料。'.repeat(2200));
  await writeFile(join(folder,'技术','预算.pdf'),inFolder);
  await writeFile(join(folder,'跳过.bin'),Buffer.from([0,1,2]));
  database=await startDedicatedPostgres();
  h=await createHarness('fixture',{databaseUrl:database.databaseUrl});
  const api=await h.modelServer(async(req,res)=>{
    try{
      const parts=[];
      for await(const part of req)parts.push(part);
      const response=fixtureReply(JSON.parse(Buffer.concat(parts).toString('utf8')));
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({id:'document-fixture-'+randomUUID(),choices:[{message:response}]}));
    }catch(error){
      console.error('文档模型夹具 '+error.name+' '+(error.stack?.match(/agent-documents\.mjs:\d+/)?.[0]??''));
      res.writeHead(422).end();
    }
  });
  worker=await h.worker({OPENAI_BASE_URL:api,OPENAI_MODEL:'document-fixture'});
  const page=await h.browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(22000);
  page.on('dialog',dialog=>void dialog.accept());
  await page.goto(h.origin);
  await login(page,h.credential);
  const selection=page.getByRole('list',{name:'本次引用资料'});

  step='从首页上传三类文档并构建';
  await page.locator(direct).setInputFiles([
    {name:'预算说明.pdf',mimeType:'application/pdf',buffer:pdf},
    {name:'交付需求.docx',mimeType:'application/octet-stream',buffer:word},
    {name:'费用工作簿.xlsx',mimeType:'application/octet-stream',buffer:workbook},
  ]);
  await selection.getByText('费用工作簿.xlsx',{exact:true}).waitFor();
  assert.equal(await selection.getByRole('listitem').count(),3);
  await page.getByLabel('描述你的应用').fill(buildPrompt);
  const project=await accepted(page,'/api/projects',()=>page.getByRole('button',{name:'开始构建'}).click());
  const built=await finished(h,project.taskId);
  assert.equal(built.resource_context.length,3);
  await page.frameLocator('iframe[title="应用预览"]').getByRole('heading',{name:productText}).waitFor();
  checked.push('pdf-page-numbered-text','docx-text','xlsx-named-sheet','browser-documents-reach-build-agent');

  step='拒绝格式伪装并上传真实嵌套文件夹';
  await page.locator(direct).setInputFiles({name:'错误类型.pdf',mimeType:'application/pdf',buffer:word});
  await page.getByRole('alert').filter({hasText:'附件损坏、格式不匹配或超出解析限制'}).waitFor();
  await page.locator(directoryInput).setInputFiles(folder);
  await selection.getByText('交付资料',{exact:true}).waitFor();
  await page.getByRole('status').filter({hasText:'已跳过 1 份隐藏或不支持的文件。'}).waitFor();
  await page.locator(direct).setInputFiles({name:'演示稿.pptx',mimeType:'application/octet-stream',buffer:slides});
  await selection.getByText('演示稿.pptx',{exact:true}).waitFor();
  await page.getByLabel('构建方式').selectOption('ask');
  await page.getByLabel('输入问题').fill(folderPrompt);
  const question=await accepted(page,'/builds',()=>page.getByRole('button',{name:'发送问题'}).click());
  const answered=await finished(h,question.taskId);
  assert.match(answered.answer,/技术\/预算\.pdf 第 2 页/);
  await page.getByText(answered.answer,{exact:true}).waitFor();
  const activity=page.locator('.chat-turn').filter({hasText:folderPrompt});
  await activity.getByRole('button',{name:'查看活动'}).click();
  await activity.getByRole('list',{name:'工具活动'}).getByText(/参考资料.*交付资料.*读取完成/).waitFor();
  await activity.getByRole('list',{name:'工具活动'}).getByText(/参考资料.*读取失败/).waitFor();
  checked.push('wrong-container-format-rejected','nested-folder-upload','unsupported-folder-member-disclosed',
    'pptx-slide-numbered-text','source-index-reaches-agent','agent-reads-beyond-inline-reference','unselected-reference-denied','reference-activity-visible');

  step='资料库预览并下载 PDF 与目录原件';
  await page.getByRole('button',{name:'返回首页',exact:true}).click();
  await page.getByRole('button',{name:'资源',exact:true}).click();
  await page.getByRole('button',{name:'资料',exact:true}).click();
  await page.getByRole('button',{name:'预算说明.pdf',exact:true}).click();
  await page.locator('.agent-resource-list pre').filter({hasText:/PDF-PAGE-TWO-713/}).waitFor();
  const original=await downloaded(page,page.getByRole('link',{name:'下载原文件',exact:true}));
  assert.deepEqual(original,pdf);
  await page.getByRole('button',{name:'交付资料',exact:true}).click();
  await page.locator('.agent-resource-list pre').filter({hasText:/技术\/预算\.pdf · 第 2 页/}).waitFor();
  const bundle=unzipSync(await downloaded(page,page.getByRole('link',{name:'下载目录 ZIP',exact:true})));
  assert.deepEqual(Object.keys(bundle).sort(),['一份说明.md','技术/预算.pdf']);
  assert.deepEqual(Buffer.from(bundle['技术/预算.pdf']),inFolder);
  const folderId=answered.resource_context[0].id;
  assert.equal((await h.requestLocalHttps(h.origin,'/api/agent/resources/'+folderId+'/download')).status,401);
  await page.screenshot({path:join(h.evidence,'reference-folder.png')});
  checked.push('pdf-download-matches-upload','folder-zip-preserves-source-paths','downloads-require-studio-session');

  const result=await h.record({target:'agent-documents',status:'passed',checked,notCovered:['real-model','production-runsc','scanned-document-ocr']});
  console.log('文档和目录验收通过 '+result);
}catch(error){
  const reason=/^[A-Z0-9_]{3,65}$/.test(error.message)?error.message:error.name;
  await h?.record({target:'agent-documents',status:'failed',step,reason,checked}).catch(()=>{});
  console.error(step+' 未通过 '+reason+(error.stack?.match(/agent-documents\.mjs:\d+/)?.[0]?' '+error.stack.match(/agent-documents\.mjs:\d+/)[0]:''));
  process.exitCode=1;
}finally{
  if(worker)await stop(worker);
  await h?.destroy();
  await database?.cleanup();
  await rm(temp,{recursive:true,force:true});
}
