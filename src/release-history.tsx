export type ReleaseOperation='publish'|'rollback'|'unpublish';
type AvailabilityOperation='pause'|'resume';
type Action='first_publish'|'update'|'republish'|'rollback'|'unpublish'|AvailabilityOperation;
export type Release={generation:number;task_id:string|null;version_id:string|null;version_number:number|null;
  previous_version_id:string|null;previous_version_number:number|null;operation:ReleaseOperation|AvailabilityOperation;
  action:Action;created_at:string;initial_data?:{records:number;files:number;folders:number;bytes:number}|null};

const actions:Record<Action,string>={first_publish:'首发',update:'更新',republish:'重新发布',rollback:'回滚',unpublish:'下线',
  pause:'暂停运行',resume:'恢复运行'};
const releaseTime=new Intl.DateTimeFormat('zh-CN',{dateStyle:'short',timeStyle:'medium'});

export default function ReleaseHistoryList({records,live,locked,onRollback}:{records:Release[];live:string|null;
  locked:boolean;onRollback:(id:string)=>void}){
  if(records.length===0)return <p className="empty">暂无发布记录</p>;
  return <ol className="release-history">{records.map(record=>{
    const number=record.operation==='unpublish'?record.previous_version_number:record.version_number;
    const target=record.version_id;
    const moved=record.action==='update'||record.action==='rollback';
    const copied=record.initial_data;
    return <li key={record.generation}>
      <strong>{actions[record.action]}{number!==null?' V'+number:''}</strong>
      {record.previous_version_number!==null&&moved&&<span className="release-from">从 V{record.previous_version_number} 切换</span>}
      {copied&&<span className="release-from">迁移 {copied.records} 条记录 · {copied.files} 个文件{copied.folders>0?` · ${copied.folders} 个文件夹`:''}</span>}
      <time dateTime={record.created_at}>{releaseTime.format(new Date(record.created_at))}</time>
      {target&&target!==live&&record.version_number!==null&&record.operation!=='pause'&&record.operation!=='resume'&&
        <button disabled={locked} onClick={()=>onRollback(target)}>回滚至 V{record.version_number}</button>}
    </li>;
  })}</ol>;
}
