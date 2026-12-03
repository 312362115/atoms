import {useId,useState} from 'react';
import {useProjectIndex} from './project-index';

type Choice={id:string;name:string};

export default function ScheduleProjectPicker({initial,disabled}:{initial?:Choice;disabled:boolean}){
  const [search,setSearch]=useState('');
  const [chosen,setChosen]=useState(initial??null);
  const selectId=useId();
  const {rows,next,loading,more,error,reload}=useProjectIndex('all',undefined,search);
  const options=chosen&&!rows?.some(project=>project.id===chosen.id)?[chosen,...(rows??[])]:rows??[];
  return <div className="schedule-project-picker">
    <label>搜索项目名称<input type="search" value={search} maxLength={80} disabled={disabled}
      onChange={event=>setSearch(event.target.value)}/></label>
    <div><label htmlFor={selectId}>目标项目</label><select id={selectId} name="projectId" required value={chosen?.id??''} disabled={disabled}
      onChange={event=>setChosen(options.find(project=>project.id===event.target.value)??null)}>
      <option value="">{loading&&!options.length?'正在读取项目…':'请选择项目'}</option>
      {options.map(project=><option key={project.id} value={project.id}>{project.name}</option>)}
    </select></div>
    {next&&<button type="button" disabled={disabled||loading} onClick={()=>void more()}>
      {loading?'正在读取…':'加载更多目标项目'}</button>}
    {rows?.length===0&&!error&&<p role="status">{search.trim()?'没有匹配的项目':'暂无可选项目'}</p>}
    {error&&<p className="error" role="alert">{error} <button type="button" onClick={reload}>重试</button></p>}
  </div>;
}
