import {useRef,useState} from 'react';
import type {FormEvent} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {Plus,X} from 'lucide-react';
import {reason} from './requests';

export const fieldTypes={string:'文本',integer:'整数',number:'数字',boolean:'布尔',object:'对象',array:'数组',json:'JSON'};
export type FieldType=keyof typeof fieldTypes;
export type DataField={name:string;key:string;type:FieldType;required:boolean;unique:boolean;default?:unknown};
export type DataTables=Record<string,DataField[]>;
type DraftField=Omit<DataField,'default'>&{draftId:number;initialValue:string};
const scalar=(type:FieldType)=>type!=='object'&&type!=='array'&&type!=='json';
const fieldPattern='[A-Za-z_][A-Za-z0-9_\\-]{0,63}';

export function DataSchemaDialog({table,initial,onClose,onSave}:{
  table:string|null;initial:DataField[];onClose:()=>void;onSave:(name:string,fields:DataField[])=>Promise<void>;
}){
  const [name,setName]=useState(table??'');
  const [fields,setFields]=useState<DraftField[]>(initial.map(({default:value,...field},index)=>({
    ...field,draftId:index,initialValue:value===undefined?'':JSON.stringify(value),
  })));
  const nextId=useRef(initial.length);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  function update(draftId:number,change:Partial<DraftField>){
    setFields(previous=>previous.map(field=>field.draftId===draftId?{...field,...change}:field));
  }
  function add(){
    const draftId=nextId.current++;
    setFields(previous=>[...previous,{draftId,name:'',key:'',type:'string',required:false,unique:false,initialValue:''}]);
  }
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    if(busy)return;
    setBusy(true);setError('');
    try{
      const data=fields.map(({draftId:_,initialValue,...field})=>{
        let value:unknown;
        if(initialValue.trim()){
          try{value=JSON.parse(initialValue);}
          catch{throw Error('字段 '+field.name+' 的默认值必须是有效 JSON');}
        }
        return {...field,key:field.key||field.name,...(value===undefined?{}:{default:value})};
      });
      await onSave(name,data);
    }catch(error){setError(reason(error));}finally{setBusy(false);}
  }

  return <Dialog.Root open onOpenChange={open=>{if(!open&&!busy)onClose();}}>
    <Dialog.Portal><Dialog.Overlay className="dialog-overlay"/>
      <Dialog.Content className="agent-dialog data-schema-dialog">
        <header><Dialog.Title>{table?'编辑表结构':'新建数据表'}</Dialog.Title><Dialog.Close asChild>
          <button type="button" className="icon-button" aria-label="关闭表结构编辑" disabled={busy}><X size={17}/></button>
        </Dialog.Close></header>
        <Dialog.Description>表结构随工作台版本生效。移除字段会保留已有值，旧版本仍可读取。</Dialog.Description>
        <form className="agent-form data-edit-form" onSubmit={submit}>
          <label>数据表名称<input required pattern={fieldPattern} maxLength={48} value={name} readOnly={Boolean(table)}
            onChange={event=>setName(event.target.value)}/></label>
          <fieldset className="data-schema-field"><legend>记录 ID</legend><small>文本 · 主键</small></fieldset>
          {fields.map(field=><fieldset key={field.draftId} className="data-schema-field">
            <legend>{field.name||'新字段'}</legend>
            <div className="data-schema-field-controls">
              <label>字段名<input required maxLength={64} pattern={fieldPattern} value={field.name}
                onChange={event=>update(field.draftId,{name:event.target.value})}/></label>
              <label>类型<select aria-label="字段类型" value={field.type} onChange={event=>{
                const type=event.target.value as FieldType;
                update(field.draftId,{type,unique:scalar(type)&&field.unique});
              }}>{Object.entries(fieldTypes).map(([type,label])=><option key={type} value={type}>{label}</option>)}</select></label>
            </div>
            {field.key&&field.key!==field.name&&<small>存储键 {field.key}</small>}
            <label>默认值（JSON）<input value={field.initialValue} maxLength={2048} placeholder={field.type==='string'?'"文本"':'可留空'}
              onChange={event=>update(field.draftId,{initialValue:event.target.value})}/></label>
            <div className="data-schema-constraints">
              <label><input type="checkbox" checked={field.required} onChange={event=>update(field.draftId,{required:event.target.checked})}/>必填</label>
              <label><input type="checkbox" checked={field.unique} disabled={!scalar(field.type)}
                onChange={event=>update(field.draftId,{unique:event.target.checked})}/>唯一</label>
              <button type="button" aria-label={'移除字段 '+(field.name||'未命名')}
                onClick={()=>setFields(previous=>previous.filter(item=>item.draftId!==field.draftId))}>移除</button>
            </div>
          </fieldset>)}
          {error&&<p className="error" role="alert">{error}</p>}
          <div className="actions">
            <button type="button" disabled={busy||fields.length>=32} onClick={add}><Plus size={15}/>添加字段</button>
            <button type="submit" className="primary" disabled={busy}>{busy?'提交中…':'提交结构变更'}</button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
