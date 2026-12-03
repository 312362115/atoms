import {useEffect,useRef,useState} from 'react';
import type {FormEvent} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {Database,Download,Plus,RefreshCw,Search,Upload,X} from 'lucide-react';
import {api,post,reason,RequestError} from './requests';
import {DataSchemaDialog,fieldTypes} from './project-data-schema';
import type {DataField,DataTables,FieldType} from './project-data-schema';

type Environment='preview'|'published';
type BudgetRow={id:string;name:string;category:string;quantity:string;unitPrice:string};
type RecordRow={id:string;collection:string;data:Record<string,unknown>};
type DataRow=BudgetRow|RecordRow;
type SchemaTask={id:string;phase:string;error:string|null};
type Snapshot={kind:'unavailable'|'static'|'budget'|'data';version:string|null;number:number|null;generation:number;revision:number;
  rows:DataRow[];tables:DataTables;schema_editable:boolean|null;schema_task:SchemaTask|null};
type DataChange={action:'create'|'edit'|'delete'|'import';collection:string;id?:string;record?:Record<string,unknown>;csv?:string};
type Edit={action:'create'|'edit'|'delete'|'import';row?:DataRow};
const environmentLabels={preview:'开发',published:'线上'};
const budgetFields={name:'名称',category:'分类',quantity:'数量',unitPrice:'单价'};
const dataTypes:Record<string,string>={string:'文本',number:'数字',boolean:'布尔',object:'对象'};
const pageSize=20;
const maxCsvBytes=210_000;
const finishedSchema=new Set(['succeeded','failed','cancelled']);
const group=(row:DataRow)=>'collection' in row?row.collection:'budget';
const fields=(row:DataRow):Record<string,unknown>=>{
  if('data' in row)return row.data;
  const {name,category,quantity,unitPrice}=row;
  return {name,category,quantity,unitPrice};
};
const display=(value:unknown)=>typeof value==='string'?value:value===undefined?'':JSON.stringify(value);
const fieldLabel=(field:string,budget:boolean)=>budget?budgetFields[field as keyof typeof budgetFields]??field:field;
function inferredFields(rows:DataRow[],keys:string[]):DataField[]{
  return keys.map(name=>{
    const types=new Set(rows.flatMap(row=>{
      const value=fields(row)[name];
      return value==null?[]:[Array.isArray(value)?'array':typeof value];
    }));
    return {name,key:name,type:types.size===1?types.values().next().value as FieldType:'json',required:false,unique:false};
  });
}

function DataEditDialog({edit,budget,environment,collection,onClose,onReload,onSave}:{
  edit:Edit;budget:boolean;environment:Environment;collection:string;onClose:()=>void;onReload:()=>void;
  onSave:(change:DataChange)=>Promise<void>;
}){
  const [title,setTitle]=useState(edit.row?group(edit.row):collection);
  const [values,setValues]=useState(edit.row?fields(edit.row):{name:'',category:'',quantity:'1',unitPrice:'0'});
  const [json,setJson]=useState(edit.row&&!budget?JSON.stringify(fields(edit.row),null,2):'{}');
  const [file,setFile]=useState<File|null>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [needsRefresh,setNeedsRefresh]=useState(false);
  const name={create:'添加记录',edit:'编辑记录',delete:'删除记录',import:'导入 CSV'}[edit.action];
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    if(busy||needsRefresh)return;
    setBusy(true);setError('');
    try{
      const change:DataChange={action:edit.action,collection:budget?'budget':title.trim(),id:edit.row?.id};
      if(edit.action==='import'){
        if(!file||file.size>maxCsvBytes)throw new Error('请选择不大于 210 KB 的 UTF-8 CSV 文件');
        try{change.csv=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer());}
        catch{throw new Error('CSV 文件必须使用 UTF-8 编码');}
      }else if(edit.action!=='delete'){
        if(budget)change.record=values;
        else{
          try{change.record=JSON.parse(json);}
          catch{throw new Error('请输入有效的 JSON 对象');}
          if(!change.record||typeof change.record!=='object'||Array.isArray(change.record))throw new Error('记录字段必须是 JSON 对象');
        }
      }
      await onSave(change);
    }catch(error){
      setError(reason(error));
      setNeedsRefresh(error instanceof RequestError&&error.status===409&&
        ['DATA_REVISION_CHANGED','DATA_VERSION_CHANGED'].includes(error.code??''));
    }finally{setBusy(false);}
  }
  return <Dialog.Root open onOpenChange={open=>{if(!open&&!busy)onClose();}}>
    <Dialog.Portal><Dialog.Overlay className="dialog-overlay"/>
      <Dialog.Content className="agent-dialog data-edit-dialog">
        <header><Dialog.Title>{name}</Dialog.Title><Dialog.Close asChild>
          <button type="button" className="icon-button" aria-label="关闭数据编辑" disabled={busy}><X size={17}/></button>
        </Dialog.Close></header>
        <Dialog.Description>{environmentLabels[environment]}环境{edit.row?' · '+edit.row.id:''}</Dialog.Description>
        <form className="agent-form data-edit-form" onSubmit={submit}>
          {edit.action==='delete'?<p>确认删除这条{environmentLabels[environment]}记录？</p>:<>
            {!budget&&edit.action!=='edit'&&<label>数据表<input required pattern="[A-Za-z0-9_\-]{1,48}" maxLength={48} value={title}
              onChange={event=>setTitle(event.target.value)}/></label>}
            {edit.action==='import'?<>
              <label>CSV 文件<input type="file" required accept=".csv,text/csv" onChange={event=>setFile(event.target.files?.[0]??null)}/></label>
              <p>列标题 {budget?'id、name、category、quantity、unitPrice':'id、data（JSON 对象）'}。留空 ID 可自动生成。</p>
            </>:budget?<div className="data-budget-fields">{Object.entries(budgetFields).map(([key,label])=>
              <label key={key}>{label}<input required={key==='quantity'||key==='unitPrice'} value={String(values[key]??'')}
                inputMode={key==='quantity'||key==='unitPrice'?'decimal':'text'} maxLength={120}
                onChange={event=>setValues(previous=>({...previous,[key]:event.target.value}))}/></label>)}</div>:
              <label>记录字段（JSON）<textarea rows={9} maxLength={8192} value={json} onChange={event=>setJson(event.target.value)}/></label>}
          </>}
          {error&&<p className="error" role="alert">{error}</p>}
          <div className="actions">
            {needsRefresh?<button type="button" onClick={onReload}>关闭并刷新记录</button>:
              <button type="submit" className="primary" disabled={busy}>{busy?'提交中…':edit.action==='delete'?'确认删除':edit.action==='import'?'确认导入':'保存记录'}</button>}
            <button type="button" disabled={busy} onClick={onClose}>取消</button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

export function ProjectDataPanel({project,onPreviewDataChange}:{project:string;onPreviewDataChange:()=>void}){
  const [environment,setEnvironment]=useState<Environment>('preview');
  const [snapshot,setSnapshot]=useState<Snapshot|null>(null);
  const [reload,setReload]=useState(0);
  const [collection,setCollection]=useState('');
  const [query,setQuery]=useState('');
  const [filter,setFilter]=useState('');
  const [page,setPage]=useState(0);
  const [edit,setEdit]=useState<Edit|null>(null);
  const [notice,setNotice]=useState('');
  const [error,setError]=useState('');
  const [schema,setSchema]=useState(false);
  const [schemaEdit,setSchemaEdit]=useState<{table:string|null;fields:DataField[]}|null>(null);
  const [schemaJob,setSchemaJob]=useState<string|null>(null);
  const requestKey=useRef<{signature:string;key:string}|null>(null);
  const url='/api/projects/'+project+'/data';
  const budget=snapshot?.kind==='budget';
  const available=budget||snapshot?.kind==='data';
  useEffect(()=>{
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>|undefined;
    async function load(){
      try{
        const data=await api<Snapshot>(url+'?environment='+environment,{signal:controller.signal});
        if(controller.signal.aborted)return;
        setSnapshot(data);setError('');
        if(data.schema_task&&!finishedSchema.has(data.schema_task.phase))timer=setTimeout(load,1200);
      }catch(error){if(!controller.signal.aborted)setError(reason(error));}
    }
    void load();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[url,environment,reload]);

  const groups=budget?['budget']:[...new Set([...Object.keys(snapshot?.tables??{}),...(snapshot?.rows.map(group)??[])])].sort();
  const table=groups.includes(collection)?collection:groups[0]??'';
  const rows=snapshot?.rows.filter(row=>group(row)===table)??[];
  const declared=snapshot?.tables&&Object.hasOwn(snapshot.tables,table)?snapshot.tables[table]:undefined;
  const keys=budget?Object.keys(budgetFields):declared?.map(field=>field.name)??[...new Set(rows.flatMap(row=>Object.keys(fields(row))))].sort();
  const task=snapshot?.schema_task;
  const schemaBusy=Boolean(task&&!finishedSchema.has(task.phase));
  const mayEditSchema=environment==='preview'&&snapshot?.schema_editable;
  const types=new Map<string,Set<string>>();
  if(schema)for(const row of rows)for(const [name,value] of Object.entries(fields(row))){
    if(!types.has(name))types.set(name,new Set());
    types.get(name)?.add(value===null?'null':Array.isArray(value)?'数组':dataTypes[typeof value]??typeof value);
  }
  const search=query.trim().toLocaleLowerCase();
  const matches=search?rows.filter(row=>{
    if(filter==='id')return row.id.toLocaleLowerCase().includes(search);
    const data=fields(row);
    if(filter)return display(data[filter])?.toLocaleLowerCase().includes(search);
    return [row.id,...Object.values(data).map(display)].some(value=>value?.toLocaleLowerCase().includes(search));
  }):rows;
  const pageCount=Math.max(1,Math.ceil(matches.length/pageSize));
  const pageNumber=Math.min(page,pageCount-1);
  const displayed=matches.slice(pageNumber*pageSize,(pageNumber+1)*pageSize);

  function refresh(){
    setSnapshot(null);setError('');setReload(value=>value+1);
  }
  function selectEnvironment(next:Environment){
    if(next===environment)return;
    setSnapshot(null);setError('');setNotice('');setEnvironment(next);setCollection('');setQuery('');setFilter('');setPage(0);setSchema(false);
  }
  function openEdit(next:Edit){
    if(!available)return;
    requestKey.current=null;setNotice('');setEdit(next);
  }
  function openSchema(editing:boolean){
    requestKey.current=null;setNotice('');
    setSchemaEdit({table:editing?table:null,fields:editing?declared??inferredFields(rows,keys):[]});
  }
  async function saveSchema(name:string,data:DataField[]){
    if(!snapshot?.version)return;
    if(!schemaEdit?.table&&groups.includes(name))throw new Error('数据表已存在，请选择编辑表结构');
    const body={baseVersion:snapshot.version,prompt:(schemaEdit?.table?'变更数据表 ':'新建数据表 ')+name,dataTables:{[name]:data}};
    const signature=JSON.stringify(body);
    if(requestKey.current?.signature!==signature)requestKey.current={signature,key:crypto.randomUUID()};
    const {taskId}=await post<{taskId:string}>('/api/projects/'+project+'/edits',body,requestKey.current.key);
    requestKey.current=null;
    setSchemaJob(taskId);setSchemaEdit(null);setCollection(name);setQuery('');setFilter('');setSchema(true);
    refresh();
  }
  async function save(change:DataChange){
    if(!snapshot)return;
    const body={...change,environment,version:snapshot.version,generation:snapshot.generation,revision:snapshot.revision};
    const signature=JSON.stringify(body);
    if(requestKey.current?.signature!==signature)requestKey.current={signature,key:crypto.randomUUID()};
    await post(url,body,requestKey.current.key);
    if(environment==='preview')onPreviewDataChange();
    requestKey.current=null;
    setEdit(null);setCollection(change.collection);setPage(0);setFilter('');
    if(change.action==='create'||change.action==='import')setQuery('');
    setNotice({create:'记录已添加',edit:'记录已保存',delete:'记录已删除',import:'CSV 已导入'}[change.action]);
    refresh();
  }
  return <section className="project-data-panel" aria-label="应用数据">
    <header className="data-panel-heading">
      <h2><Database size={17}/> 应用数据</h2>
      <button type="button" className="icon-button" aria-label="刷新应用数据" onClick={refresh}><RefreshCw size={16}/></button>
    </header>
    <div className="data-panel-controls">
      <div className="resource-tabs" role="group" aria-label="数据环境">{(Object.keys(environmentLabels) as Environment[]).map(item=>
        <button key={item} type="button" aria-pressed={environment===item} onClick={()=>selectEnvironment(item)}>{environmentLabels[item]}</button>)}</div>
      {available&&<span>V{snapshot.number} · 数据修订 {snapshot.revision}</span>}
    </div>
    {notice&&<p className="data-panel-notice" role="status">{notice}</p>}
    {schemaBusy&&<p className="data-panel-notice" role="status">正在检查表结构变更…</p>}
    {task&&task.id===schemaJob&&task.phase==='succeeded'&&<p className="data-panel-notice" role="status">表结构已保存为 V{snapshot?.number}</p>}
    {task?.phase==='failed'&&<p className="error" role="alert">{task.error??'表结构变更失败'}</p>}
    {error&&<p className="error" role="alert">{error}</p>}
    {!snapshot&&!error&&<p className="empty" role="status">正在读取应用数据…</p>}
    {snapshot?.kind==='unavailable'&&<p className="empty">{environment==='preview'?'应用构建完成后可管理数据。':'发布应用后可管理线上数据。'}</p>}
    {snapshot?.kind==='static'&&<p className="empty">此版本没有持久化业务数据。</p>}
    {available&&<>
      <div className="data-panel-controls">
        {groups.length>0&&<label>数据表<select aria-label="数据表" value={table} onChange={event=>{setCollection(event.target.value);setQuery('');setFilter('');setPage(0);}}>
          {groups.map(item=><option key={item} value={item}>{budget?'活动预算':item}</option>)}</select></label>}
        <div className="actions">
          {mayEditSchema&&<button type="button" disabled={schemaBusy} onClick={()=>openSchema(false)}>新建数据表</button>}
          <button type="button" className="primary" onClick={()=>openEdit({action:'create'})}><Plus size={15}/>添加记录</button>
          <button type="button" onClick={()=>openEdit({action:'import'})}><Upload size={15}/>导入 CSV</button>
          {table&&<a className="data-export" href={url+'/export.csv?'+new URLSearchParams({environment,collection:table})} download>
            <Download size={15}/>导出 CSV</a>}
        </div>
      </div>
      {table&&<div className="data-panel-controls">
        <label className="data-search"><Search size={15}/><span className="sr-only">搜索记录</span><input type="search" value={query}
          placeholder="搜索记录" onChange={event=>{setQuery(event.target.value);setPage(0);}}/></label>
        <label>字段<select aria-label="按字段搜索" value={filter} onChange={event=>{setFilter(event.target.value);setPage(0);}}>
          <option value="">全部字段</option><option value="id">记录 ID</option>
          {keys.filter(key=>key!=='id').map(key=><option key={key} value={key}>{fieldLabel(key,budget)}</option>)}</select></label>
        <button type="button" aria-expanded={schema} onClick={()=>setSchema(value=>!value)}>字段详情</button>
        {mayEditSchema&&<button type="button" disabled={schemaBusy} onClick={()=>openSchema(true)}>编辑表结构</button>}
      </div>}
      {table&&schema&&<dl className="data-schema" aria-label="字段详情"><div><dt>记录 ID</dt><dd>文本 · 主键</dd></div>
        {declared?declared.map(field=><div key={field.key}><dt>{field.name}</dt>
          <dd>{fieldTypes[field.type]}{field.required?' · 必填':''}{field.unique?' · 唯一':''}
            {field.default!==undefined&&<small className="data-field-default">默认值 {JSON.stringify(field.default)}</small>}
            {field.name!==field.key&&<small className="data-field-default">存储键 {field.key}</small>}</dd></div>):
          keys.map(key=><div key={key}><dt>{fieldLabel(key,budget)}</dt><dd>{budget?'文本':[...types.get(key)??[]].join(' / ')}</dd></div>)}</dl>}
      {displayed.length>0?<div className="data-table-wrap" tabIndex={0} aria-label="记录表格">
        <table role="table"><thead role="rowgroup"><tr role="row"><th scope="col">记录 ID</th>
          {keys.slice(0,5).map(key=><th scope="col" key={key}>{fieldLabel(key,budget)}</th>)}
          <th scope="col">操作</th></tr></thead><tbody role="rowgroup">{displayed.map(row=><tr role="row" key={row.id}>
          <th scope="row" title={row.id}>{row.id}</th>
          {keys.slice(0,5).map(key=><td key={key} data-field={fieldLabel(key,budget)} title={display(fields(row)[key])}>
            {display(fields(row)[key])||'—'}</td>)}
          <td className="data-record-actions"><div className="actions"><button type="button" onClick={()=>openEdit({action:'edit',row})}>编辑</button>
            <button type="button" onClick={()=>openEdit({action:'delete',row})}>删除</button></div></td></tr>)}</tbody></table>
      </div>:<p className="empty">{search?'没有匹配记录。':'当前环境没有记录。'}</p>}
      {table&&<footer className="data-panel-controls"><span>{matches.length} 条记录</span>{pageCount>1&&<div className="actions">
        <button type="button" disabled={pageNumber===0} onClick={()=>setPage(pageNumber-1)}>上一页</button>
        <span>{pageNumber+1} / {pageCount}</span>
        <button type="button" disabled={pageNumber>=pageCount-1} onClick={()=>setPage(pageNumber+1)}>下一页</button></div>}</footer>}
    </>}
    {edit&&snapshot&&<DataEditDialog edit={edit} budget={budget} environment={environment} collection={table} onClose={()=>setEdit(null)}
      onReload={()=>{setEdit(null);refresh();}} onSave={save}/>}
    {schemaEdit&&<DataSchemaDialog table={schemaEdit.table} initial={schemaEdit.fields} onClose={()=>setSchemaEdit(null)} onSave={saveSchema}/>}
  </section>;
}
