import { Script } from 'node:vm';

process.stderr.write('atoms-guest-start\n');

class BrowserCheckFailure extends Error {
  constructor(stage,entries){super('Candidate browser check failed');this.stage=stage;this.entries=entries;}
}

async function checkBrowser(artifact, document, example, capture, visualTargets, expectedTheme) {
  if(artifact.js!==undefined){
    try{new Script(artifact.js,{filename:'app.js'});}
    catch(error){throw new BrowserCheckFailure('compile',[{level:'error',source:'compile',message:String(error.message??'脚本语法错误').slice(0,1200)}]);}
  }
  const {chromium}=await import('playwright');
  const browser=await chromium.launch({headless:true});
  const errors=[];
  const warnings=[];
  let stage='startup';
  try {
    const page=await browser.newPage({
      viewport:example==='budget'?{width:390,height:780}:{width:1280,height:800},
    });
    page.on('pageerror',error=>{
      if(errors.length>=4)return;
      const location=String(error.stack??'').slice(0,2400).match(/(?:about:srcdoc|app\.js):(\d+):(\d+)/);
      errors.push({level:'error',source:'exception',message:String(error.message??'浏览器异常').slice(0,1200),
        ...(location?{line:Number(location[1]),column:Number(location[2])}:{})});
    });
    page.on('console',message=>{
      const type=message.type();
      if(warnings.length<3&&['error','warning'].includes(type))warnings.push({level:type==='error'?'error':'warn',source:'console',
        message:message.text().slice(0,1200)});
    });
    // The workbench embeds over HTTPS. Fulfill the synthetic top-level document
    // in Playwright so the guest sees a secure context without any network I/O.
    const host='https://atoms-check.invalid/';
    await page.route('**/*',route=>{
      const request=route.request();
      if (request.url()===host && request.isNavigationRequest() && request.frame()===page.mainFrame()) {
        return route.fulfill({contentType:'text/html',
          body:'<!doctype html><iframe width="100%" height="720" sandbox="allow-scripts" title="Candidate"></iframe>'});
      }
      return route.abort();
    });
    await page.goto(host);
    await page.evaluate((document)=>{
      const frame=window.document.querySelector('iframe');
      window.atomsCheck={revision:0,rows:[]};
      const files=new Map();
      addEventListener('message',event=>{
        if (event.source!==frame.contentWindow) return;
        const data=event.data;
        const state=window.atomsCheck;
        const reply={atoms:data?.atoms,id:data?.id};
        if(data?.operation==='storage'){
          const {action,bucket,key,file,target}=data.input??{};
          const address=JSON.stringify([bucket,key]);
          const existing=files.get(address);
          const respond=result=>frame.contentWindow.postMessage({...reply,result},'*');
          if(action==='list')return respond({entries:[...files.values()].filter(item=>item.bucket===bucket&&
            item.path.slice(0,Math.max(0,item.path.lastIndexOf('/')))===key).map(({file:_payload,...item})=>item)});
          if((action==='put'&&file instanceof Blob&&file.size<=1024*1024||action==='mkdir')&&files.size<20){
            const item={bucket,path:key,kind:action==='put'?'file':'folder',size:file?.size??0,file};
            files.set(address,item);
            const {file:_blob,...metadata}=item;
            return respond(metadata);
          }
          if(action==='get'&&existing?.file)return respond(existing.file);
          if(action==='download'&&existing)return respond({ready:true});
          if(action==='remove'&&files.delete(address))return respond({});
          if(action==='rename'&&existing){
            files.delete(address);files.set(JSON.stringify([bucket,target]),{...existing,path:target});
            return respond({path:target});
          }
          frame.contentWindow.postMessage({...reply,error:'检查环境中没有可用文件',status:404},'*');
          return;
        }
        if (data?.operation==='save') {
          if (data.input?.revision!==state.revision || !Array.isArray(data.input.rows)) {
            frame.contentWindow.postMessage({...reply,error:'检查版本冲突',status:409},'*');
            return;
          }
          window.atomsCheck={revision:state.revision+1,rows:data.input.rows};
        } else if (data?.operation!=='read') return;
        frame.contentWindow.postMessage({...reply,result:window.atomsCheck},'*');
      });
      frame.srcdoc=document;
    },document);
    const candidate=page.frameLocator('iframe');
    const body=candidate.locator('body');
    await body.filter({hasText:/\S/}).waitFor({timeout:4000});
    if(errors.length)throw new Error('页面启动时有未处理异常');
    if(expectedTheme){
      stage='appearance';
      const guest=await (await page.locator('iframe').elementHandle()).contentFrame();
      const matches=await guest.evaluate(theme=>{
        const scheme=theme.mode==='system'?(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'):theme.mode;
        const root=getComputedStyle(document.documentElement);
        return root.colorScheme===scheme&&Object.entries(theme[scheme]).every(([name,value])=>root.getPropertyValue(name).trim()===value);
      },expectedTheme);
      if(!matches)throw new Error('Candidate theme variables do not match the selected revision');
    }
    if(visualTargets?.length){
      stage='appearance';
      const guest=await (await page.locator('iframe').elementHandle()).contentFrame();
      const rendered=await guest.waitForFunction(edits=>{
        const media=[];
        const rgb=hex=>'rgb('+[1,3,5].map(index=>parseInt(hex.slice(index,index+2),16)).join(', ')+')';
        for(const edit of edits){
          const matched=document.querySelectorAll(edit.selector);
          if(matched.length!==1||matched[0].localName!==edit.tag)return false;
          const element=matched[0],c=edit.changes,style=getComputedStyle(element);
          const radius=c.radius+'px';
          const matches=(c.text===undefined||element.textContent===c.text)&&
            (c.alt===undefined||element.getAttribute('alt')===c.alt)&&(c.objectFit===undefined||style.objectFit===c.objectFit)&&
            (c.iconColor===undefined||style.color===rgb(c.iconColor))&&
            (c.color===undefined||style.color===rgb(c.color))&&(c.background===undefined||style.backgroundColor===rgb(c.background))&&
            (c.fontSize===undefined||style.fontSize===c.fontSize+'px')&&(c.align===undefined||style.textAlign===c.align)&&
            (c.radius===undefined||[style.borderTopLeftRadius,style.borderTopRightRadius,style.borderBottomLeftRadius,style.borderBottomRightRadius]
              .every(value=>value===radius))&&
            (c.flow===undefined||style.display==='flex'&&style.flexDirection===c.flow)&&
            (c.shadow===undefined||(c.shadow==='none'?style.boxShadow==='none':style.boxShadow.endsWith(c.shadow==='soft'?'0px 3px 10px 0px':'0px 9px 24px 0px')));
          if(!matches)return false;
          if(c.icon){
            const overlay=element.querySelector(':scope > [data-atoms-icon-render]');
            if(element.getAttribute('data-atoms-visual-icon')!==c.icon.name||element.getAttribute('viewBox')!=='0 0 24 24'||
              !overlay||overlay.children.length!==c.icon.nodes.length||getComputedStyle(overlay).display==='none')return false;
            const exact=c.icon.nodes.every(([tag,attributes],index)=>{
              const shape=overlay.children[index];
              return shape.localName===tag&&Object.entries(attributes).every(([name,value])=>
                name==='fill'?shape.hasAttribute('data-atoms-icon-dot'):shape.getAttribute(name)===value);
            });
            if(!exact)return false;
            if([...element.children].some(child=>child!==overlay&&!['title','desc'].includes(child.localName)&&getComputedStyle(child).display!=='none'))return false;
          }
          if(c.iconColor&&[...element.querySelectorAll('[data-atoms-ink-fill],[data-atoms-ink-stroke]')].some(shape=>{
            const ink=getComputedStyle(shape),want=rgb(c.iconColor);
            return shape.hasAttribute('data-atoms-ink-fill')&&ink.fill!==want||shape.hasAttribute('data-atoms-ink-stroke')&&ink.stroke!==want;
          }))return false;
          if(c.image){
            if(element.loading==='lazy')element.loading='eager';
            const prefix='data:image/webp;base64,';
            if(element.getAttribute('data-atoms-visual-image')!==c.image||element.currentSrc!==element.src||
              !element.complete||!element.naturalWidth||element.naturalWidth>2304||element.naturalHeight>2304||!element.currentSrc.startsWith(prefix))return false;
            media.push([element.currentSrc.slice(prefix.length),c.image]);
          }
          if(c.video){
            if(element.preload!=='auto')element.preload='auto';
            const prefix='data:video/webm;base64,';
            if(element.getAttribute('data-atoms-visual-video')!==c.video||element.currentSrc!==element.src||
              element.readyState<2||element.error||!element.videoWidth||element.videoWidth>854||!element.videoHeight||element.videoHeight>480||
              !Number.isFinite(element.duration)||element.duration<=0||element.duration>30.075||!element.currentSrc.startsWith(prefix))return false;
            media.push([element.currentSrc.slice(prefix.length),c.video]);
          }
        }
        return media;
      },visualTargets,{timeout:3500});
      try{
        const verified=await rendered.evaluate(async media=>{
          const hashes=new Map();
          const checks=media.map(async ([data,expected])=>{
            if(!hashes.has(data)){
              const bytes=typeof Uint8Array.fromBase64==='function'?Uint8Array.fromBase64(data):Uint8Array.from(atob(data),character=>character.charCodeAt(0));
              hashes.set(data,crypto.subtle.digest('SHA-256',bytes));
            }
            const hash=new Uint8Array(await hashes.get(data));
            return Array.from(hash,byte=>byte.toString(16).padStart(2,'0')).join('')===expected;
          });
          return (await Promise.all(checks)).every(Boolean);
        });
        if(!verified)throw new Error('Rendered media does not match the version');
      }finally{await rendered.dispose();}
    }
    stage='interaction';
    if (example==='budget') await checkBudget(page,candidate);
    else if (example==='temperature') await checkTemperature(candidate);
    else if (artifact.kind==='budget') await candidate.locator('button').first().waitFor({timeout:3500});
    if (errors.length) throw new Error('页面交互时有未处理异常');
    if(capture){
      try {
        await page.setViewportSize({width:790,height:500});
        const preview=await page.locator('iframe').screenshot({type:'jpeg',quality:52,timeout:1800});
        if(preview.length<=64_000)return preview.toString('base64');
      } catch { /* Thumbnail creation is optional after candidate validation. */ }
    }
  }catch(error){
    const fallback=error?.name==='TimeoutError'?
      ({startup:'等待候选页面显示内容超时',appearance:'等待候选页面应用样式或媒体超时',interaction:'等待候选应用完成检查操作超时'}[stage]):
      String(error?.message??'浏览器检查失败').split('\n',1)[0].slice(0,720);
    throw new BrowserCheckFailure(stage,[...errors,{level:'error',source:'check',message:fallback},...warnings]);
  }finally{await browser.close();}
}

async function checkBudget(page,candidate) {
  const inputs=[
    {name:'候选场地',category:'场地',quantity:'1',unitPrice:'1.005',subtotal:'1.01'},
    {name:'候选物料',category:'物料',quantity:'1',unitPrice:'2.345',subtotal:'2.35'},
    {name:'候选运杂',category:'',quantity:'1',unitPrice:'0.105',subtotal:'0.11'},
  ];
  const timeout=3500;
  const add=candidate.locator('[data-atoms-add]').first();
  const rows=candidate.locator('[data-atoms-row]');
  const field=(row,key)=>row.locator('[data-atoms-field="'+key+'"]');
  const money=(amount)=>new RegExp('[¥￥]\\s*'+amount.replace('.','\\.')+'(?![\\d.])');
  const expectMoney=async(locator,amount,message)=>{
    try{await locator.filter({hasText:money(amount)}).first().waitFor({timeout});}
    catch(error){if(error?.name!=='TimeoutError')throw error;throw new Error(message+'应为 ¥'+amount);}
  };
  const total=candidate.locator('[data-atoms-total]');
  for(const [index,{subtotal,...values}] of inputs.entries()){
    await add.click({timeout});
    await rows.nth(index).waitFor({timeout});
    const blank=await rows.evaluateAll(items=>items.findIndex(row=>row.querySelector('[data-atoms-field="name"]')?.value===''));
    const row=rows.nth(blank<0?index:blank);
    for(const [key,value] of Object.entries(values))await field(row,key).fill(value,{timeout});
    await field(row,'unitPrice').press('Tab',{timeout});
    await expectMoney(row,subtotal,values.name+'的小计');
  }
  await expectMoney(total,'3.47','逐行舍入后的合计');
  await page.waitForFunction(expected=>window.atomsCheck.rows.length===expected.length&&expected.every(item=>
    window.atomsCheck.rows.some(row=>row.name===item.name&&row.category===item.category&&
      row.quantity===item.quantity&&row.unitPrice===item.unitPrice)),inputs,{timeout});
  // Reload the same artifact and let its SDK fetch the saved row from the host.
  await Promise.all([
    page.waitForEvent('framenavigated',{timeout,predicate:frame=>frame.parentFrame()===page.mainFrame()&&frame.url()==='about:srcdoc'}),
    page.locator('iframe').evaluate(frame=>{frame.srcdoc=frame.srcdoc;}),
  ]);
  await expectMoney(total,'3.47','重新读回后的合计');
  const index=await rows.evaluateAll(items=>items.findIndex(row=>row.querySelector('[data-atoms-field="name"]')?.value==='候选运杂'));
  if(index<0)throw new Error('重新打开后缺少预算行');
  await rows.nth(index).locator('[data-atoms-delete]').click({timeout});
  await expectMoney(total,'3.36','删除一行后的合计');
  await page.waitForFunction(()=>window.atomsCheck.rows.length===2&&
    !window.atomsCheck.rows.some(row=>row.name==='候选运杂'),null,{timeout});
}

async function checkTemperature(candidate) {
  const input=candidate.locator('[data-atoms-celsius]');
  const action=candidate.locator('[data-atoms-convert]');
  const result=candidate.locator('[data-atoms-fahrenheit]');
  await input.fill('0',{timeout:4000});
  await action.click({timeout:3000});
  await result.filter({hasText:/\b32(?:\.0+)?\b/}).waitFor({timeout:3000});
  await input.fill('-40');
  await action.click({timeout:3000});
  await result.filter({hasText:/-40(?:\.0+)?\b/}).waitFor({timeout:3000});
}

const chunks=[];
for await (const chunk of process.stdin) chunks.push(chunk);
const {artifact,operation,rows,input,route,document,example,capture,visualTargets,expectedTheme}=JSON.parse(Buffer.concat(chunks).toString());
if(operation==='compile'){
  try {
    const {compileWorkspace}=await import('./build-workspace.mjs');
    process.stdout.write(JSON.stringify(await compileWorkspace(artifact.kind,artifact.workspace)));
  }catch(error){
    const diagnostics=error?.errors?.slice(0,4).map(item=>{
      const location=item.location;
      const file=location?.file?.replace(/^atoms-workspace:/,'');
      const position=file&&/^[\w/.\-]{1,160}$/.test(file)?file+':'+location.line+': '+String(location.column+1)+' ':'';
      return position+String(item.text).replace(/[\r\n\t]/g,' ').slice(0,230);
    });
    process.stdout.write(JSON.stringify({unsupported:error?.code==='ERR_MODULE_NOT_FOUND',
      error:diagnostics?.join('\n')||String(error?.message||'工作区构建失败').slice(0,240)}));
  }
} else if (operation==='check') {
  try{
    const thumbnail=await checkBrowser(artifact,document,example,capture,visualTargets,expectedTheme);
    process.stdout.write(JSON.stringify({checked:true,thumbnail}));
  }catch(error){
    if(!(error instanceof BrowserCheckFailure))throw error;
    process.stdout.write(JSON.stringify({checked:false,issue:{stage:error.stage,entries:error.entries}}));
  }
} else if(operation==='inspect-project'){
  try{
    const {inspectProject}=await import('./inspect-project.mjs');
    process.stdout.write(JSON.stringify(await inspectProject(input)));
  }catch(error){
    process.stdout.write(JSON.stringify(error?.code==='ERR_MODULE_NOT_FOUND'?{unsupported:true}:{error:'IMPORT_ARCHIVE_INVALID'}));
  }
} else if(operation==='normalize-video'){
  try{
    const {normalizeVideo}=await import('./video-media.mjs');
    process.stdout.write(JSON.stringify(await normalizeVideo(input)));
  }catch(error){
    process.stdout.write(JSON.stringify(error?.code==='ERR_MODULE_NOT_FOUND'?{unsupported:true}:{error:'VIDEO_INVALID'}));
  }
} else if(operation==='extract'){
  try{
    const {extractAttachment}=await import('./extract-attachment.mjs');
    process.stdout.write(JSON.stringify(await extractAttachment(input)));
  }catch(error){
    process.stdout.write(JSON.stringify(error?.code==='ERR_MODULE_NOT_FOUND'?{unsupported:true}:{error:'DOCUMENT_INVALID'}));
  }
} else {
  const moduleUrl='data:text/javascript;base64,'+Buffer.from(artifact.backend).toString('base64');
  const handlers=await import(moduleUrl);
  const handle=route?handlers[route.handler]:handlers.handle;
  if(typeof handle!=='function')throw new Error('Application handler is unavailable');
  const result=await handle({operation,rows,input,...(route?{request:{method:route.method,path:route.path}}:{})});
  process.stdout.write(JSON.stringify(result));
}
