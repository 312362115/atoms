// Runs in the isolated preview. Payloads are text and a bounded numeric position.
export function installPreviewConsole(channel,page,redact){
  const levels=['debug','info','log','warn','error'];
  const post=parent.postMessage.bind(parent);
  const pending=[];
  let scheduled=false;
  let windowStart=Date.now();
  let normal=0,errorCount=0,dropped=0;

  function flush(){
    scheduled=false;
    if(!pending.length&&!dropped)return;
    post({atoms:channel,page,previewConsole:pending.splice(0),consoleDropped:dropped},'*');
    dropped=0;
  }

  function record(level,source,text,line,column){
    const now=Date.now();
    if(now-windowStart>=1000){windowStart=now;normal=0;errorCount=0;}
    if((level==='error'?++errorCount>12:++normal>24)||pending.length>=36){
      dropped=Math.min(dropped+1,100000);
    }else{
      const message=redact(text);
      if(message)pending.push({level,source,message,line,column});
    }
    if(!scheduled){scheduled=true;setTimeout(flush,70);}
  }

  function describe(value){
    if(typeof value==='string')return value.slice(0,1600);
    if(value===null||['undefined','number','boolean','bigint','symbol'].includes(typeof value))return String(value);
    try{if(value instanceof Error)return (value.name+': '+value.message).slice(0,1600);}catch{/* Ignore app-defined getters. */}
    return Array.isArray(value)?'[数组]':'[对象]';
  }

  for(const level of levels){
    const original=console[level];
    if(typeof original!=='function')continue;
    console[level]=function(...args){
      try{record(level,'console',args.slice(0,6).map(describe).join(' '));}catch{/* Logging must not affect app code. */}
      return Reflect.apply(original,console,args);
    };
  }
  addEventListener('error',event=>{
    if(event instanceof ErrorEvent&&event.message){
      record('error','exception',event.message,event.lineno,event.colno);
    }else if(event.target instanceof Element){
      const names={img:'图片',video:'视频',audio:'音频',link:'样式',script:'脚本',source:'媒体'};
      const name=names[event.target.localName];
      if(name)record('warn','resource',name+'资源加载失败');
    }
  },true);
  addEventListener('unhandledrejection',event=>record('error','rejection',describe(event.reason)));
}
