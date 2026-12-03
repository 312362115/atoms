import {applicationPath} from './workspace-contract.mjs';
import {visualHash} from './visual-assets.mjs';
import {normalizeIcon} from './visual-icon-contract.mjs';

export const visualTargetLimit=20;
const persistedLimit=80;
const object=value=>value&&typeof value==='object'&&!Array.isArray(value);
const selectorPattern=/^(?:(?:#[A-Za-z][\w-]{0,60}|body) > )?(?:[a-z][a-z0-9-]{0,31}:nth-of-type\([1-9]\d{0,3}\)(?: > [a-z][a-z0-9-]{0,31}:nth-of-type\([1-9]\d{0,3}\)){0,7})$|^#[A-Za-z][\w-]{0,60}$/;
const textValue=value=>typeof value==='string'&&value.length<=360&&!value.includes('\0');
const color=value=>typeof value==='string'&&/^#[a-f0-9]{6}$/i.test(value);
const policies={text:textValue,color,background:color,fontSize:value=>Number.isInteger(value)&&value>=8&&value<=96,
  radius:value=>Number.isInteger(value)&&value>=0&&value<=96,align:value=>['left','center','right','justify'].includes(value),
  flow:value=>['row','column'].includes(value),shadow:value=>['none','soft','strong'].includes(value),
  image:visualHash,alt:textValue,video:visualHash,objectFit:value=>['cover','contain','fill','none','scale-down'].includes(value),
  icon:object,iconColor:color};
const imageProperties=new Set(['image','alt']);
const colorProperties=new Set(['color','background','iconColor']);

export const visualKey=edit=>edit.path+'\n'+edit.selector;

function normalize(edits,limit,allowRemoval){
  if(edits===undefined)return [];
  if(!Array.isArray(edits)||edits.length>limit)throw new Error('可视化改动的数量超过上限');
  const seen=new Set();
  let iconBytes=0;
  return edits.map(edit=>{
    if(!object(edit)||!applicationPath(edit.path)||typeof edit.selector!=='string'||edit.selector.length>280||
      !selectorPattern.test(edit.selector)||typeof edit.tag!=='string'||!(/^[a-z][a-z0-9-]{0,31}$/).test(edit.tag)||
      ['body','head','script','style','iframe','html'].includes(edit.tag)||(edit.originalText!==null&&!textValue(edit.originalText))){
      throw new Error('可视化目标无效');
    }
    const key=visualKey(edit);
    if(seen.has(key))throw new Error('同一元素只能包含一项可视化改动');
    seen.add(key);
    const target={path:edit.path,selector:edit.selector,tag:edit.tag,originalText:edit.originalText};
    if(allowRemoval&&edit.changes===null)return {...target,changes:null};
    if(!object(edit.changes)||!Object.keys(edit.changes).length||Object.entries(edit.changes).some(([name,value])=>
      !Object.hasOwn(policies,name)||!policies[name](value)||(name==='text'&&edit.originalText===null)||
      (imageProperties.has(name)&&edit.tag!=='img')||(name==='video'&&edit.tag!=='video')||
      ((name==='icon'||name==='iconColor')&&edit.tag!=='svg')||
      (name==='objectFit'&&!['img','video'].includes(edit.tag)))){
      throw new Error('可视化属性值无效');
    }
    const changes=Object.fromEntries(Object.keys(policies).filter(name=>Object.hasOwn(edit.changes,name)).map(name=>
      [name,colorProperties.has(name)?edit.changes[name].toLowerCase():edit.changes[name]]));
    if(changes.icon){
      changes.icon=normalizeIcon(changes.icon);
      iconBytes+=Buffer.byteLength(JSON.stringify(changes.icon));
      if(iconBytes>72*1024)throw new Error('图标改动超过版本大小上限');
    }
    return {...target,changes};
  });
}

export const normalizeVisualEdits=edits=>normalize(edits,persistedLimit,false);

export function visualPatch(value){
  const edits=normalize(value,visualTargetLimit,true);
  if(!edits.length)throw new Error('请先修改至少一个元素');
  return edits;
}

export function mergeVisualEdits(previous,patch,paths){
  const merged=new Map(normalizeVisualEdits(previous).map(edit=>[visualKey(edit),edit]));
  for(const edit of visualPatch(patch)){
    const key=visualKey(edit);
    const old=merged.get(key);
    if(!paths.includes(edit.path)||(old&&old.tag!==edit.tag))throw new Error('可视化目标已变化，请重新选择');
    if(edit.changes===null){
      if(!old)throw new Error('该元素没有已保存的可视化样式');
      merged.delete(key);
    }else{
      const originalText=old&&Object.hasOwn(old.changes,'text')?old.originalText:edit.originalText;
      if(old&&Object.hasOwn(old.changes,'text')&&originalText!==edit.originalText)throw new Error('可视化文字已变化，请重新选择');
      merged.set(key,{...edit,originalText,changes:{...old?.changes,...edit.changes}});
    }
  }
  return normalizeVisualEdits([...merged.values()]);
}
