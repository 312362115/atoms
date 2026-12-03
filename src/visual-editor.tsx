import {Image as ImageIcon,Pin,Play,Shapes,Sparkles,Video,X} from 'lucide-react';
import type {VisualSelection} from './visual-selection';

export type {VisualSelection} from './visual-selection';
export type VisualIcon={name:string;nodes:[string,Record<string,string>][]};
export type VisualChanges={text?:string;color?:string;background?:string;fontSize?:number;radius?:number;
  align?:'left'|'center'|'right'|'justify';flow?:'row'|'column';shadow?:'none'|'soft'|'strong';
  image?:string;video?:string;alt?:string;objectFit?:'cover'|'contain'|'fill'|'none'|'scale-down';icon?:VisualIcon;iconColor?:string};
export type VisualEdit=Omit<VisualSelection,'text'|'saved'|'alt'> & {changes:VisualChanges|null};
export type VisualDraftGroup={id:string;targets:VisualSelection[];changes:VisualChanges|null;instruction:string};
export const draftLimit=5;
export const targetLimit=20;
export const sameVisualTarget=(first:VisualEdit|VisualSelection,second:VisualEdit|VisualSelection)=>
  first.path===second.path&&first.selector===second.selector;

export function visualKind(target:VisualSelection){
  if(target.tag==='img'||target.tag==='video'||target.tag==='svg')return target.tag;
  return target.text===null?'container':'text';
}

export function groupEdits(group:VisualDraftGroup):VisualEdit[]{
  if(group.changes&&Object.keys(group.changes).length===0)return [];
  return group.targets.map(({path,selector,tag,originalText})=>({path,selector,tag,originalText,changes:group.changes}));
}

export const withinDraftLimits=(groups:VisualDraftGroup[])=>groups.length<=draftLimit&&
  groups.reduce((total,group)=>total+group.targets.length,0)<=targetLimit;

export const validVisualDraft=(edit:VisualEdit)=>{
  const c=edit.changes;
  return c===null||(c.fontSize===undefined||Number.isInteger(c.fontSize)&&c.fontSize>=8&&c.fontSize<=96)&&
    (c.radius===undefined||Number.isInteger(c.radius)&&c.radius>=0&&c.radius<=96);
};

export function VisualEditorPanel({targets,changes,instruction,restoring,groups,edits,pinned,busy,mediaName,onMedia,onRemake,onIcon,onPlayback,onChange,
  onInstruction,onPin,onDiscard,onSelectPin,onRemovePin,onRestore,onAgent,onCommit}:{
  targets:VisualSelection[];changes:VisualChanges;instruction:string;restoring:boolean;groups:VisualDraftGroup[];edits:VisualEdit[];
  pinned:VisualDraftGroup[];busy:boolean;
  mediaName?:string;onMedia:()=>void;onRemake:()=>void;onIcon:()=>void;onPlayback:()=>void;onChange:(value:VisualChanges)=>void;onInstruction:(value:string)=>void;
  onPin:()=>void;onDiscard:()=>void;onSelectPin:(id:string)=>void;onRemovePin:(id:string)=>void;onRestore:()=>void;onAgent:()=>void;onCommit:()=>void;
}){
  const invalid=edits.some(edit=>!validVisualDraft(edit));
  const withinLimits=withinDraftLimits(groups);
  const target=targets[0];
  const hasInstruction=groups.some(group=>group.instruction.trim());
  const canAgent=groups.length>0&&withinLimits&&!invalid&&!busy;
  const canCommit=canAgent&&edits.length>0&&!hasInstruction;
  const hasChanges=restoring||Object.values(changes).some(value=>value!==undefined)||Boolean(instruction.trim());
  const canPin=Boolean(target)&&hasChanges&&!invalid&&withinLimits&&!busy;
  const type=target&&visualKind(target);
  const mixed=targets.some(item=>visualKind(item)!==type);
  const video=type==='video';
  const svg=type==='svg';
  const label=video?'视频':'图片';
  const MediaIcon=video?Video:ImageIcon;
  return <section className="design-panel design-editor" aria-label="可视化编辑">
    {target?<>
      {targets.length>1?<div className="visual-selection-list"><strong>{targets.length} 个元素</strong>
        <ul aria-label="当前选区">{targets.map(item=><li key={item.path+'\n'+item.selector}><code title={item.selector}>{item.selector}</code></li>)}</ul>
      </div>:<code title={target.selector}>{target.selector}</code>}
      {restoring?<p>将清除选中的已保存改动。</p>:!mixed&&<div className="design-properties">
        {svg&&<>
          <button type="button" disabled={busy} onClick={onIcon}><Shapes size={14}/>替换 SVG 图标</button>
          {changes.icon&&<span className="visual-image-name" title={changes.icon.name}>{changes.icon.name}</span>}
          <label>SVG 颜色<input type="color" aria-label="SVG 颜色" value={changes.iconColor??'#222222'}
            onChange={event=>onChange({...changes,iconColor:event.target.value})}/></label>
        </>}
        {(type==='img'||video)&&<>
          <button type="button" disabled={busy} onClick={onMedia}><MediaIcon size={14}/>替换{label}</button>
          <button type="button" disabled={busy} onClick={onRemake}><Sparkles size={14}/>重制{label}</button>
          {mediaName&&<span className="visual-image-name" title={mediaName}>{mediaName}</span>}
          {video?<button type="button" disabled={busy} onClick={onPlayback}><Play size={14}/>静音播放 / 暂停</button>:
            <label>替代文本<input maxLength={360} value={changes.alt??target.alt??''}
              onChange={event=>onChange({...changes,alt:event.target.value})}/></label>}
          <label>{label}适配<select aria-label={label+'适配'} value={changes.objectFit??''}
            onChange={event=>onChange({...changes,objectFit:(event.target.value||undefined) as VisualChanges['objectFit']})}>
            <option value="">原样</option><option value="cover">裁剪填满</option><option value="contain">完整显示</option>
            <option value="fill">拉伸</option><option value="none">原尺寸</option><option value="scale-down">按需缩小</option>
          </select></label>
        </>}
        {type==='text'&&<>
          <label>文字<input aria-label="预览文字" maxLength={360} value={changes.text??(targets.length===1?target.text??'':'')}
            onChange={event=>onChange({...changes,text:event.target.value})}/></label>
          <label>文字颜色<input type="color" aria-label="文字颜色" value={changes.color??'#222222'}
            onChange={event=>onChange({...changes,color:event.target.value})}/></label>
          <label>字号<input type="number" min={8} max={96} value={changes.fontSize??''} placeholder="px"
            onChange={event=>onChange({...changes,fontSize:event.target.value===''?undefined:Number(event.target.value)})}/></label>
          <label>对齐<select aria-label="对齐" value={changes.align??''} onChange={event=>onChange({...changes,align:(event.target.value||undefined) as VisualChanges['align']})}>
            <option value="">原样</option><option value="left">左对齐</option><option value="center">居中</option>
            <option value="right">右对齐</option><option value="justify">两端对齐</option>
          </select></label>
        </>}
        {!svg&&<label>背景<input type="color" aria-label="背景颜色" value={changes.background??'#ffffff'}
          onChange={event=>onChange({...changes,background:event.target.value})}/></label>}
        {!svg&&<label>圆角<input type="number" min={0} max={96} value={changes.radius??''} placeholder="px"
          onChange={event=>onChange({...changes,radius:event.target.value===''?undefined:Number(event.target.value)})}/></label>}
        {type==='container'&&<label>排列<select value={changes.flow??''} onChange={event=>onChange({...changes,flow:(event.target.value||undefined) as VisualChanges['flow']})}>
          <option value="">原样</option><option value="row">横向</option><option value="column">纵向</option>
        </select></label>}
        {!svg&&<label>阴影<select value={changes.shadow??''} onChange={event=>onChange({...changes,shadow:(event.target.value||undefined) as VisualChanges['shadow']})}>
          <option value="">原样</option><option value="none">无阴影</option><option value="soft">轻</option><option value="strong">深</option>
        </select></label>}
      </div>}
      {!restoring&&<textarea className="visual-instruction" aria-label="选区修改说明" maxLength={1000} rows={2}
        placeholder={mixed?'描述这组选区的改动':'补充改动说明（可选）'} value={instruction} onChange={event=>onInstruction(event.target.value)}/>}
      <div className="actions">
        <button type="button" disabled={!canPin} onClick={onPin}><Pin size={14}/>暂存此项</button>
        {hasChanges&&<button type="button" disabled={busy} onClick={onDiscard}>撤销当前草稿</button>}
        {!mixed&&targets.every(item=>item.saved)&&!restoring&&<button type="button" disabled={busy} onClick={onRestore}>清除已保存改动</button>}
      </div>
    </>:<p>点击预览中的元素。按住 ⌘ 或 Ctrl，或开启多选来添加元素。</p>}
    {pinned.length>0&&<ul className="visual-drafts" aria-label="暂存的可视化改动">{pinned.map((group,index)=><li key={group.id}>
      <button type="button" disabled={busy} title={group.targets.map(item=>item.selector).join(', ')} onClick={()=>onSelectPin(group.id)}>
        第 {index+1} 项 · {group.targets.length>1?group.targets.length+' 个元素':group.targets[0].tag}</button>
      <button type="button" className="icon-button" disabled={busy} aria-label={'移除第 '+(index+1)+' 项草稿'} onClick={()=>onRemovePin(group.id)}><X size={14}/></button>
    </li>)}</ul>}
    {(invalid||!withinLimits)&&<p role="alert" className="error">{invalid?'字号须为 8 至 96，圆角须为 0 至 96。':'一次最多暂存五组、共二十个元素。'}</p>}
    <div className="actions design-submit">
      <button type="button" disabled={!canAgent} onClick={onAgent}>加入修改需求</button>
      <button type="button" disabled={!canCommit} onClick={onCommit}>保存可视化改动</button>
    </div>
  </section>;
}
