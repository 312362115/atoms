// Serialized into each preview document so the same implementation renders saved and local edits.
export function visualBrowser({committed,mediaData,page,nonce,channel,iconAttributes,targetLimit}){
  const key=edit=>edit.selector;
  const saved=new Map(committed.map(edit=>[key(edit),edit]));
  const sealedMedia=new Map(Object.entries(mediaData));
  const written=new Map();
  const attributes=new Map();
  const iconGroups=new Map();
  const highlighted=new Map();
  const geometrySelector=Object.keys(iconAttributes).join(',')+',use';
  const style=document.createElement('style');
  style.nonce=nonce;
  document.head.append(style);
  let inspecting=false;
  let selected=null;
  let selectionState={active:[],pinned:[]};
  let local=[];
  const localMedia=new Map();
  const reloadingVideos=new Set();
  let draftPlayback=null;
  let effective=saved;
  let scheduled=false;

  function textNode(element){
    if(!element||element.children.length||!(/^(H[1-6]|P|SPAN|STRONG|EM|SMALL|BUTTON|LABEL|LI|A|OUTPUT|LEGEND)$/).test(element.tagName))return null;
    const nodes=Array.from(element.childNodes).filter(node=>node.nodeType===Node.TEXT_NODE);
    return nodes.length===1&&nodes[0].data.length<=360?nodes[0]:null;
  }
  function find(edit){
    try{
      const elements=document.querySelectorAll(edit.selector);
      const node=elements[0];
      return elements.length===1&&(node instanceof HTMLElement||node instanceof SVGSVGElement)&&node.localName===edit.tag?node:null;
    }catch{return null;}
  }
  function renderText(){
    for(const [selector,value] of written){
      const edit=effective.get(selector);
      const node=edit&&textNode(find(edit));
      if(node===value.node&&edit.changes.text===value.value&&node.data===value.value)continue;
      if(value.node.data===value.value)value.node.data=value.original;
      written.delete(selector);
    }
    for(const edit of effective.values()){
      const desired=edit.changes?.text;
      if(typeof desired!=='string'||desired.length>360||typeof edit.originalText!=='string'||written.has(key(edit)))continue;
      const node=textNode(find(edit));
      if(!node||node.data!==edit.originalText)continue;
      if(node.data!==desired){
        written.set(key(edit),{node,original:node.data,value:desired});
        node.data=desired;
      }
    }
  }
  function stopPlayback(){
    if(!draftPlayback)return;
    const {node,muted}=draftPlayback;
    node.pause();node.muted=muted;draftPlayback=null;
  }
  function iconGroup(svg,icon){
    const previous=iconGroups.get(svg);
    const signature=JSON.stringify(icon);
    if(previous?.signature===signature&&previous?.group.parentNode===svg)return;
    previous?.group.remove();
    const group=document.createElementNS(svg.namespaceURI,'g');
    group.setAttribute('data-atoms-icon-render','');
    group.setAttribute('aria-hidden','true');
    for(const [tag,fields] of icon.nodes){
      if(!Object.hasOwn(iconAttributes,tag))continue;
      const shape=document.createElementNS(svg.namespaceURI,tag);
      for(const [attribute,value] of Object.entries(fields)){
        if(iconAttributes[tag].includes(attribute)&&typeof value==='string'&&value.length<4097){
          shape.setAttribute(attribute,value);
        }else if(tag==='circle'&&attribute==='fill'&&value==='currentColor'){
          shape.setAttribute('data-atoms-icon-dot','');
        }
      }
      group.append(shape);
    }
    svg.append(group);
    iconGroups.set(svg,{signature,group});
  }
  function renderAttributes(){
    const next=new Map();
    const displayedIcons=new Set();
    for(const edit of effective.values()){
      const {image,video,alt,icon,iconColor}=edit.changes;
      if(edit.tag==='svg'&&(icon||iconColor)){
        const svg=find(edit);
        if(!svg)continue;
        if(icon&&Array.isArray(icon.nodes)&&icon.nodes.length<=24){
          iconGroup(svg,icon);
          displayedIcons.add(svg);
          next.set(svg,new Map([['data-atoms-visual-icon',icon.name],['viewBox','0 0 24 24'],['preserveAspectRatio','xMidYMid meet']]));
        }else if(iconColor){
          for(const shape of svg.querySelectorAll(geometrySelector)){
            if(shape.closest('svg')!==svg||shape.closest('defs,clipPath,mask,symbol,[data-atoms-icon-render]'))continue;
            const ink=getComputedStyle(shape);
            const values=new Map();
            if(ink.fill!=='none')values.set('data-atoms-ink-fill','');
            if(ink.stroke!=='none')values.set('data-atoms-ink-stroke','');
            if(values.size)next.set(shape,values);
          }
        }
        continue;
      }
      if(!['img','video'].includes(edit.tag)||(image===undefined&&video===undefined&&alt===undefined))continue;
      const node=find(edit);
      if(!node)continue;
      const values=new Map();
      if(typeof alt==='string'&&alt.length<=360)values.set('alt',alt);
      const hash=video??image;
      const url=sealedMedia.get(hash)??localMedia.get(hash);
      if(url){
        values.set('src',url);
        if(edit.tag==='video')values.set('data-atoms-visual-video',video);
        else{
          values.set('srcset',null);
          values.set('data-atoms-visual-image',image);
          if(node.parentElement?.localName==='picture'){
            for(const source of node.parentElement.querySelectorAll(':scope > source'))next.set(source,new Map([['srcset',null]]));
          }
        }
      }
      next.set(node,values);
    }
    for(const [svg,{group}] of iconGroups){
      if(displayedIcons.has(svg))continue;
      group.remove();iconGroups.delete(svg);
    }
    for(const [node,values] of attributes){
      for(const [name,record] of values){
        if(next.get(node)?.has(name))continue;
        if(node.getAttribute(name)===record.value)write(node,name,record.original);
        values.delete(name);
      }
      if(!values.size)attributes.delete(node);
    }
    for(const [node,values] of next){
      const records=attributes.get(node)??new Map();
      for(const [name,value] of values){
        const actual=node.getAttribute(name);
        const record=records.get(name);
        if(actual===value&&(!record||record.value===value))continue;
        records.set(name,{value,original:record&&actual===record.value?record.original:actual});
        write(node,name,value);
      }
      if(records.size)attributes.set(node,records);
    }
    for(const node of reloadingVideos){
      if(draftPlayback?.node===node)stopPlayback();
      node.load();
    }
    reloadingVideos.clear();
  }
  function write(node,name,value){
    if(node.getAttribute(name)===value)return;
    if(value===null)node.removeAttribute(name);else node.setAttribute(name,value);
    if(name==='src'&&node instanceof HTMLVideoElement)reloadingVideos.add(node);
  }
  function apply(){scheduled=false;renderText();renderAttributes();renderHighlights();}
  function schedule(){if(!scheduled){scheduled=true;requestAnimationFrame(apply);}}
  const observer=new MutationObserver(schedule);
  function render(){
    effective=new Map(saved);
    for(const edit of local){
      const base=effective.get(key(edit));
      if(edit.changes===null)effective.delete(key(edit));
      else effective.set(key(edit),{...edit,originalText:base&&Object.hasOwn(base.changes,'text')?base.originalText:edit.originalText,
        changes:{...base?.changes,...edit.changes}});
    }
    const lines=[
      '[data-atoms-design-selection="active"]{outline:2px solid #578fff!important;outline-offset:2px!important}',
      '[data-atoms-design-selection="pinned"]{outline:2px dashed #8d75dd!important;outline-offset:2px!important}',
      'svg[data-atoms-visual-icon]>g[data-atoms-icon-render]{display:inline!important;color:inherit!important;fill:none!important;stroke:currentColor!important;stroke-width:2!important;stroke-linecap:round!important;stroke-linejoin:round!important}',
      'g[data-atoms-icon-render]>*{fill:inherit!important;stroke:inherit!important;stroke-width:inherit!important;stroke-linecap:inherit!important;stroke-linejoin:inherit!important}',
      'g[data-atoms-icon-render]>[data-atoms-icon-dot]{fill:currentColor!important}',
    ];
    for(const edit of effective.values()){
      if(typeof edit.selector!=='string'||!(/^[A-Za-z0-9_:#(). >-]{1,280}$/).test(edit.selector)||!(/^[a-z][a-z0-9-]{0,31}$/).test(edit.tag))continue;
      const c=edit.changes;
      const rules=[];
      const hex=value=>typeof value==='string'&&/^#[a-f0-9]{6}$/i.test(value);
      if(hex(c.color))rules.push('color:'+c.color);
      if(edit.tag==='svg'&&c.icon){
        lines.push(edit.selector+':is(svg)[data-atoms-visual-icon]>:not([data-atoms-icon-render],title,desc){display:none!important}');
      }
      if(edit.tag==='svg'&&hex(c.iconColor)){
        rules.push('color:'+c.iconColor);
        if(!c.icon){
          lines.push(edit.selector+':is(svg) [data-atoms-ink-fill]{fill:'+c.iconColor+'!important}');
          lines.push(edit.selector+':is(svg) [data-atoms-ink-stroke]{stroke:'+c.iconColor+'!important}');
        }
      }
      if(hex(c.background))rules.push('background-color:'+c.background);
      if(Number.isInteger(c.fontSize)&&c.fontSize>=8&&c.fontSize<=96)rules.push('font-size:'+c.fontSize+'px');
      if(Number.isInteger(c.radius)&&c.radius>=0&&c.radius<=96)rules.push('border-radius:'+c.radius+'px');
      if(['left','center','right','justify'].includes(c.align))rules.push('text-align:'+c.align);
      if(['row','column'].includes(c.flow))rules.push('display:flex','flex-direction:'+c.flow);
      if(['img','video'].includes(edit.tag)&&['cover','contain','fill','none','scale-down'].includes(c.objectFit))rules.push('object-fit:'+c.objectFit);
      const shadow={none:'none',soft:'0 3px 10px #0003',strong:'0 9px 24px #0005'};
      if(Object.hasOwn(shadow,c.shadow))rules.push('box-shadow:'+shadow[c.shadow]);
      if(rules.length)lines.push(edit.selector+':is('+edit.tag+'){'+rules.map(rule=>rule+'!important;').join('')+'}');
    }
    style.textContent=lines.join('\n');
    observer.disconnect();
    const characterData=[...effective.values()].some(edit=>typeof edit.changes.text==='string');
    const overlays=[...effective.values()].some(edit=>edit.changes.image||edit.changes.video||edit.changes.icon||
      edit.changes.iconColor||edit.changes.alt!==undefined);
    if(characterData||overlays||inspecting)observer.observe(document.body,{subtree:true,childList:true,characterData,
      ...(overlays?{attributeFilter:['src','srcset','alt','viewBox','style','class','fill','stroke']}:{})});
    apply();
  }
  function locate(element){
    const parts=[];
    while(element&&element!==document.body&&parts.length<8){
      if(/^[A-Za-z][\w-]{0,60}$/.test(element.id)){parts.unshift('#'+element.id);return parts.join(' > ');}
      const peers=Array.from(element.parentElement?.children??[]).filter(node=>node.tagName===element.tagName);
      parts.unshift(element.localName+':nth-of-type('+(peers.indexOf(element)+1)+')');
      element=element.parentElement;
    }
    return element===document.body?['body',...parts].join(' > '):null;
  }
  function renderHighlights(){
    const next=new Map();
    if(inspecting){
      for(const [state,targets] of [['pinned',selectionState.pinned],['active',selectionState.active]]){
        for(const edit of targets.slice(0,targetLimit)){
          const node=edit?.path===page?find(edit):null;
          if(node)next.set(node,state);
        }
      }
    }
    const primary=inspecting&&selectionState.active[0]?.path===page?find(selectionState.active[0]):null;
    if(selected!==primary)stopPlayback();
    selected=primary;
    for(const node of highlighted.keys())if(!next.has(node))node.removeAttribute('data-atoms-design-selection');
    highlighted.clear();
    for(const [node,state] of next){
      if(node.getAttribute('data-atoms-design-selection')!==state)node.setAttribute('data-atoms-design-selection',state);
      highlighted.set(node,state);
    }
  }
  render();
  return {
    click(event){
      if(!inspecting||!(event.target instanceof Element)||event.target===document.body)return false;
      const element=event.target instanceof SVGElement?event.target.closest('svg'):event.target;
      if(!(element instanceof HTMLElement||element instanceof SVGSVGElement))return false;
      event.preventDefault();event.stopImmediatePropagation();
      const selector=locate(element);
      if(!selector||selector.length>280)return true;
      const target={path:page,selector,tag:element.localName};
      if(find(target)!==element)return true;
      const text=textNode(element)?.data??null;
      const baseline=saved.get(selector);
      const originalText=written.get(selector)?.original??baseline?.originalText??text;
      const alt=target.tag==='img'?(element.getAttribute('alt')??'').slice(0,360):null;
      parent.postMessage({atoms:channel,page,designSelection:{...target,text,originalText,saved:!!baseline,alt},
        appendSelection:event.metaKey||event.ctrlKey},'*');
      return true;
    },
    receive(message){
      if(message.designMode!==undefined){
        inspecting=message.designMode===true;
        if(!inspecting){local=[];localMedia.clear();selectionState={active:[],pinned:[]};}
        render();
        return true;
      }
      if(message.designDrafts!==undefined){
        if(inspecting&&Array.isArray(message.designDrafts)){
          local=message.designDrafts.filter(edit=>edit&&edit.path===page&&typeof edit.selector==='string'&&
            (edit.changes===null||edit.changes&&typeof edit.changes==='object')).slice(0,targetLimit);
          const provided=message.designMedia;
          for(const edit of local){
            const video=edit.tag==='video';
            const hash=video?edit.changes?.video:edit.changes?.image;
            if(typeof hash!=='string'||!(/^[a-f0-9]{64}$/).test(hash)||localMedia.has(hash)||sealedMedia.has(hash))continue;
            const data=provided&&Object.hasOwn(provided,hash)?provided[hash]:null;
            const prefix=video?'data:video/webm;base64,':'data:image/webp;base64,';
            const limit=video?8388608:2097152;
            if(typeof data==='string'&&data.length<=limit+prefix.length&&data.startsWith(prefix)&&/^[A-Za-z0-9+/]+=*$/.test(data.slice(prefix.length))){
              localMedia.set(hash,data);
            }
          }
          const retained=new Set(local.map(edit=>edit.changes?.video??edit.changes?.image));
          for(const hash of localMedia.keys())if(!retained.has(hash))localMedia.delete(hash);
          render();
        }
        return true;
      }
      if(message.designTargets!==undefined){
        if(inspecting&&Array.isArray(message.designTargets?.active)&&Array.isArray(message.designTargets?.pinned)){
          selectionState=message.designTargets;renderHighlights();
        }
        return true;
      }
      if(message.designPlayback!==undefined){
        if(!inspecting||!(selected instanceof HTMLVideoElement)||message.designPlayback!==locate(selected))return true;
        if(draftPlayback){stopPlayback();return true;}
        draftPlayback={node:selected,muted:selected.muted};
        selected.muted=true;
        const node=selected;
        void node.play().catch(()=>{if(draftPlayback?.node===node)stopPlayback();});
        return true;
      }
      if(message.designMediaCapture!==undefined){
        const capture=message.designMediaCapture;
        if(!inspecting||!capture||capture.path!==page||typeof capture.id!=='string'||
          !(/^[a-f0-9-]{36}$/).test(capture.id))return true;
        const eligible=selected instanceof HTMLImageElement||selected instanceof HTMLVideoElement;
        const url=eligible&&capture.selector===locate(selected)?(selected.currentSrc||selected.getAttribute('src')||''):'';
        const prefix=url.match(/^data:(image\/(?:png|jpeg|webp)|video\/(?:mp4|webm));base64,/i);
        let result={id:capture.id,error:'无法读取原素材，请选择已经加载的 PNG、JPEG、WebP、MP4 或 WebM。'};
        const mediaType=prefix?.[1].toLowerCase();
        if(mediaType&&(selected instanceof HTMLVideoElement?mediaType.startsWith('video/'):mediaType.startsWith('image/'))){
          const limit=selected instanceof HTMLVideoElement?27962028:8388608;
          const size=url.length-prefix[0].length;
          if(size>0&&size<=limit)result={id:capture.id,mediaType,base64:url.slice(prefix[0].length)};
          else result={id:capture.id,error:'原素材超过重制大小上限。'};
        }
        parent.postMessage({atoms:channel,page,designMediaSource:result},'*');
        return true;
      }
      return false;
    },
  };
}
