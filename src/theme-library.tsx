import {useEffect,useRef,useState} from 'react';
import type {CSSProperties,FormEvent} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {ArrowLeft,Download,Plus,Redo2,Undo2,Upload,X} from 'lucide-react';
import {categories,effectRanges,featuredThemes,fontLabels,modes,paletteLabels,themeName,themeSpec,themeVariables} from '../server/theme-contract.mjs';
import type {Scheme,ThemeSnapshot,ThemeSpec} from '../server/theme-contract.mjs';
import {api,post,reason} from './requests';

type Library={featured:ThemeSnapshot[];custom:ThemeSnapshot[]};
type Draft={name:string;spec:ThemeSpec};
type Editing={initial:Draft;target?:ThemeSnapshot};
const format='atoms-theme-v1';
const swatches=['background','card','primary','secondary','accent'];
const tabs={colors:'颜色',fonts:'字体',effects:'效果',style:'风格'};
const fontFields={sans:'无衬线',serif:'衬线',mono:'等宽'} as const;

function download(draft:Draft){
  const name=themeName(draft.name);
  const data=JSON.stringify({format,name,spec:themeSpec(draft.spec)},null,2)+'\n';
  const link=document.createElement('a');
  link.href='data:application/json;charset=utf-8,'+encodeURIComponent(data);
  link.download=name.replace(/[\\/:*?"<>|]/g,'_')+'.theme.json';
  link.click();
}

function ThemeSample({spec,scheme,compact=false}:{spec:ThemeSpec;scheme:Scheme;compact?:boolean}){
  const style=themeVariables(spec,scheme) as CSSProperties;
  if(compact)return <span className="theme-miniature" style={style} aria-hidden="true">
    <span><i/><i/><i/></span><span><b/><b/><em/></span>
  </span>;
  return <div className="theme-sample" style={style} data-scheme={scheme} aria-label="主题实时预览">
    <div className="theme-sample-nav"><strong>项目工作台</strong><span>总览</span></div>
    <div className="theme-sample-card"><h3>创建里程碑</h3><p>为团队设定清晰的目标和截止时间。</p>
      <span className="theme-sample-field">项目名称</span><span className="theme-sample-input">季度发布</span>
      <span className="theme-sample-action">保存里程碑</span>
    </div><code>status = ready</code>
  </div>;
}

function ThemeGrid({items,selected,choose}:{items:ThemeSnapshot[];selected:ThemeSnapshot|null;choose:(theme:ThemeSnapshot)=>void}){
  return <div className="theme-grid">{items.map(theme=>{
    const scheme=theme.spec.mode==='dark'?'dark':'light';
    return <button className="theme-card" type="button" key={theme.id} aria-pressed={theme.id===selected?.id&&theme.revision===selected.revision}
      onClick={()=>choose(theme)} aria-label={theme.name}>
      <ThemeSample spec={theme.spec} scheme={scheme} compact/>
      <strong>{theme.name}</strong>
      <span className="theme-swatches" aria-hidden="true">{swatches.map(role=><i key={role} style={{backgroundColor:theme.spec[scheme][role]}}/>)}</span>
    </button>;
  })}</div>;
}

function ThemeEditor({editing,onBack,onSaved,onDirty,onBusy}:{editing:Editing;onBack:()=>void;onSaved:(theme:ThemeSnapshot)=>void;
  onDirty:(dirty:boolean)=>void;onBusy:(busy:boolean)=>void}){
  const [history,setHistory]=useState<{past:Draft[];present:Draft;future:Draft[]}>(()=>({past:[],present:editing.initial,future:[]}));
  const [tab,setTab]=useState<keyof typeof tabs>('colors');
  const [scheme,setScheme]=useState<Scheme>(editing.initial.spec.mode==='dark'?'dark':'light');
  const [saving,setSaving]=useState(false);
  const [error,setError]=useState('');
  const draft=history.present;
  const dirty=JSON.stringify(draft)!==JSON.stringify(editing.initial);
  useEffect(()=>onDirty(dirty),[dirty,onDirty]);
  function edit(change:(previous:Draft)=>Draft){
    setHistory(state=>({past:[...state.past,state.present].slice(-40),present:change(state.present),future:[]}));
  }
  function changeSpec(change:Partial<ThemeSpec>){edit(previous=>({...previous,spec:{...previous.spec,...change}}));}
  function undo(){
    setHistory(({past,present,future})=>past.length?{past:past.slice(0,-1),present:past.at(-1)!,future:[present,...future]}:{past,present,future});
  }
  function redo(){
    setHistory(({past,present,future})=>future.length?{past:[...past,present],present:future[0],future:future.slice(1)}:{past,present,future});
  }
  async function save(event:FormEvent){
    event.preventDefault();
    if(saving)return;
    setSaving(true);onBusy(true);setError('');
    try{
      const {target}=editing;
      const data={name:themeName(draft.name),spec:themeSpec(draft.spec)};
      const stored=target?await api<ThemeSnapshot>('/api/design/themes/'+target.id,{method:'PUT',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({...data,revision:target.revision})}):await post<ThemeSnapshot>('/api/design/themes',data);
      onDirty(false);onSaved(stored);
    }catch(error){setError(reason(error));}
    finally{setSaving(false);onBusy(false);}
  }
  return <form className="theme-editor" onSubmit={save}>
    <div className="theme-editor-fields"><label>主题名称<input maxLength={64} required value={draft.name}
      onChange={event=>{const name=event.target.value;edit(previous=>({...previous,name}));}}/></label>
      <div className="theme-fields-row"><label>分类<select aria-label="分类" value={draft.spec.category} onChange={event=>changeSpec({category:event.target.value})}>
        {Object.entries(categories).map(([value,label])=><option value={value} key={value}>{label}</option>)}
      </select></label><label>应用外观<select aria-label="应用外观" value={draft.spec.mode} onChange={event=>changeSpec({mode:event.target.value as ThemeSpec['mode']})}>
        {Object.entries(modes).map(([value,label])=><option value={value} key={value}>{label}</option>)}
      </select></label></div>
      <div className="tabs theme-tabs" role="group" aria-label="主题属性">{Object.entries(tabs).map(([key,label])=>
        <button type="button" key={key} aria-pressed={tab===key} onClick={()=>setTab(key as keyof typeof tabs)}>{label}</button>)}</div>
      {tab==='colors'&&<div className="theme-palette-fields">{Object.entries(paletteLabels).map(([key,label])=><label key={key}>
        {label}<input type="color" value={draft.spec[scheme][key]} onChange={event=>changeSpec({[scheme]:{...draft.spec[scheme],[key]:event.target.value}})}/>
      </label>)}</div>}
      {tab==='fonts'&&Object.entries(fontFields).map(([key,label])=><label key={key}>{label}<select aria-label={label} value={draft.spec.fonts[key as keyof typeof fontFields]}
        onChange={event=>changeSpec({fonts:{...draft.spec.fonts,[key]:event.target.value}})}>
        {Object.entries(fontLabels).map(([value,name])=><option value={value} key={value}>{name}</option>)}
      </select></label>)}
      {tab==='effects'&&<div className="theme-fields-row">{Object.entries(effectRanges).map(([key,[min,max,label]])=><label key={key}>{label}
        <input type="range" aria-label={label} min={min} max={max} value={draft.spec.effects[key]}
          onChange={event=>changeSpec({effects:{...draft.spec.effects,[key]:Number(event.target.value)}})}/>
        <output>{draft.spec.effects[key]}{key==='opacity'?'%':' px'}</output>
      </label>)}</div>}
      {tab==='style'&&<label>风格说明<textarea rows={5} maxLength={1200} value={draft.spec.stylePrompt}
        onChange={event=>changeSpec({stylePrompt:event.target.value})}/></label>}
    </div>
    <section className="theme-editor-preview" aria-label="示例组件">
      <div className="tabs" role="group" aria-label="预览外观">
        <button type="button" aria-pressed={scheme==='light'} onClick={()=>setScheme('light')}>浅色预览</button>
        <button type="button" aria-pressed={scheme==='dark'} onClick={()=>setScheme('dark')}>深色预览</button>
      </div><ThemeSample spec={draft.spec} scheme={scheme}/>
      <div className="actions">
        <button type="button" aria-label="撤销主题改动" disabled={!history.past.length} onClick={undo}><Undo2 size={15}/></button>
        <button type="button" aria-label="重做主题改动" disabled={!history.future.length} onClick={redo}><Redo2 size={15}/></button>
        <button type="button" disabled={!dirty} onClick={()=>edit(()=>editing.initial)}>恢复初始设置</button>
      </div>
    </section>
    {error&&<p className="error" role="alert">{error}</p>}
    <div className="actions theme-footer">
      <button type="button" className="theme-back" disabled={saving} onClick={onBack}><ArrowLeft size={14}/>返回主题库</button>
      <button type="button" disabled={!draft.name.trim()||saving} onClick={()=>{try{download(draft);}catch(error){setError(reason(error));}}}>
        <Download size={15}/>导出主题</button>
      <button className="primary" type="submit" disabled={!draft.name.trim()||saving}>{saving?'保存中…':'保存主题'}</button>
    </div>
  </form>;
}

export function ThemeLibrary({current,project,onClose,onChoose}:{current:ThemeSnapshot|null;project:boolean;onClose:()=>void;
  onChoose:(theme:ThemeSnapshot|null)=>Promise<boolean>}){
  const [library,setLibrary]=useState<Library|null>(null);
  const [request,setRequest]=useState(0);
  const [selected,choose]=useState<ThemeSnapshot|null>(current);
  const [editing,setEditing]=useState<Editing|null>(null);
  const [dirty,setDirty]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [query,setQuery]=useState('');
  const [category,setCategory]=useState('');
  const [mode,setMode]=useState('');
  const file=useRef<HTMLInputElement>(null);
  const returnFocus=useRef(document.activeElement);
  useEffect(()=>{
    const controller=new AbortController();
    void api<Library>('/api/design/themes',{signal:controller.signal}).then(setLibrary)
      .catch(error=>{if(!controller.signal.aborted)setError(reason(error));});
    return ()=>controller.abort();
  },[request]);

  const filters=(theme:ThemeSnapshot)=>theme.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())&&
    (!category||category===theme.spec.category)&&(!mode||mode===theme.spec.mode);
  const foundFeatured=library?.featured.filter(filters)??[];
  const foundCustom=library?.custom.filter(filters)??[];
  const currentLatest=library?.custom.find(theme=>theme.id===current?.id);
  const outdated=currentLatest&&current&&currentLatest.revision>current.revision;
  const currentChoice=selected?.id===current?.id&&selected?.revision===current?.revision;
  const canEdit=Boolean(selected&&library?.custom.some(theme=>theme.id===selected.id&&theme.revision===selected.revision));
  function openEditor(target?:ThemeSnapshot){
    const spec=target?.spec??selected?.spec??featuredThemes[0].spec;
    setError('');setDirty(false);setEditing({initial:{name:target?.name??'',spec},target});
  }
  function leave(next:()=>void){
    if(!busy&&(!dirty||window.confirm('舍弃尚未保存的主题改动？'))){setDirty(false);next();}
  }
  async function useTheme(theme:ThemeSnapshot|null){
    if(busy)return;
    setBusy(true);setError('');
    try{if(await onChoose(theme))onClose();}
    catch(error){setError(reason(error));}
    finally{setBusy(false);}
  }
  async function remove(theme:ThemeSnapshot){
    if(busy||!window.confirm('删除主题「'+theme.name+'」？已应用的版本会保留设置。'))return;
    setBusy(true);setError('');
    try{
      await api('/api/design/themes/'+theme.id,{method:'DELETE',headers:{'Content-Type':'application/json'},body:JSON.stringify({revision:theme.revision})});
      setLibrary(previous=>previous?{...previous,custom:previous.custom.filter(item=>item.id!==theme.id)}:previous);
      choose(current);
    }catch(error){setError(reason(error));}
    finally{setBusy(false);}
  }
  async function importTheme(input:File){
    setError('');
    try{
      if(input.size>32768)throw new Error('主题文件大小不能超过 32 KiB');
      const external=JSON.parse(await input.text());
      if(external?.format!==format)throw new Error('请选择 Atoms 主题 JSON 文件');
      setDirty(false);setEditing({initial:{name:themeName(external.name),spec:themeSpec(external.spec)}});
    }catch(error){setError(reason(error));}
  }
  return <Dialog.Root open onOpenChange={open=>{if(!open)leave(onClose);}}><Dialog.Portal><Dialog.Overlay className="dialog-overlay"/>
    <Dialog.Content className="agent-dialog theme-dialog" onCloseAutoFocus={event=>{
      const element=returnFocus.current;
      if(element instanceof HTMLElement&&element.isConnected){event.preventDefault();element.focus();}
    }}>
      <header><Dialog.Title>{editing?'主题编辑器':'主题库'}</Dialog.Title><Dialog.Close asChild>
        <button type="button" className="icon-button" disabled={busy} aria-label="关闭主题库"><X size={17}/></button>
      </Dialog.Close></header>
      <Dialog.Description className="sr-only">{editing?'编辑主题并查看浅色和深色示例。':'选择预设或管理自己保存的主题。'}</Dialog.Description>
      {editing?<ThemeEditor editing={editing} onDirty={setDirty} onBusy={setBusy} onBack={()=>leave(()=>setEditing(null))} onSaved={stored=>{
        setLibrary(previous=>previous?{...previous,custom:[stored,...previous.custom.filter(theme=>theme.id!==stored.id)]}:previous);
        if(!library)setRequest(value=>value+1);
        choose(stored);setEditing(null);
      }}/>:<>
        <div className="theme-current"><strong>{project?'当前主题':'构建主题'}</strong><span>{current?current.name+' · V'+current.revision:'未应用主题'}</span>
          {outdated&&<button type="button" disabled={busy} onClick={()=>choose(currentLatest)}>选择新版 V{currentLatest.revision}</button>}
        </div>
        <div className="theme-filters">
          <input type="search" aria-label="搜索主题" placeholder="搜索主题" maxLength={64} value={query} onChange={event=>setQuery(event.target.value)}/>
          <select aria-label="主题分类" value={category} onChange={event=>setCategory(event.target.value)}><option value="">全部分类</option>
            {Object.entries(categories).map(([value,label])=><option value={value} key={value}>{label}</option>)}</select>
          <select aria-label="主题风格" value={mode} onChange={event=>setMode(event.target.value)}><option value="">全部外观</option>
            {Object.entries(modes).map(([value,label])=><option value={value} key={value}>{label}</option>)}</select>
        </div>
        {error&&<p role="alert" className="error">{error} <button type="button" onClick={()=>{setError('');setRequest(value=>value+1);}}>刷新主题库</button></p>}
        {!library&&!error&&<p role="status">正在读取主题库…</p>}
        {library&&<><h3>精选主题</h3>{foundFeatured.length?<ThemeGrid items={foundFeatured} selected={selected} choose={choose}/>:<p>没有匹配的预设。</p>}
          <h3>我的主题</h3>{foundCustom.length?<ThemeGrid items={foundCustom} selected={selected} choose={choose}/>:<p>{library.custom.length?'没有匹配的主题。':'还没有自定义主题。'}</p>}</>}
        <div className="actions theme-footer">
          <button type="button" disabled={busy} onClick={()=>openEditor()}><Plus size={15}/>新建主题</button>
          <input ref={file} type="file" hidden accept=".json,application/json" aria-label="导入主题文件" onChange={event=>{
            const chosen=event.currentTarget.files?.[0];event.currentTarget.value='';if(chosen)void importTheme(chosen);
          }}/>
          <button type="button" disabled={busy} onClick={()=>file.current?.click()}><Upload size={15}/>导入主题</button>
          {selected&&<button type="button" disabled={busy} onClick={()=>download(selected)}><Download size={15}/>导出主题</button>}
          {selected&&canEdit&&<><button type="button" disabled={busy} onClick={()=>openEditor(selected)}>编辑主题</button>
            <button type="button" disabled={busy} onClick={()=>void remove(selected)}>删除主题</button></>}
          {current&&<button type="button" disabled={busy} onClick={()=>void useTheme(null)}>移除当前主题</button>}
          <button type="button" className="primary" disabled={busy||!selected||currentChoice} onClick={()=>void useTheme(selected)}>
            {busy?'处理中…':project?'应用到项目':'用于构建'}</button>
        </div>
      </>}
    </Dialog.Content></Dialog.Portal></Dialog.Root>;
}
