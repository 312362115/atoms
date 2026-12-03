import {useState} from 'react';
import type {ReactNode} from 'react';
import {Search} from 'lucide-react';
import {useProjectIndex} from './project-index';
import type {OrganizedProject} from './project-organization';

export default function PublishedDiscovery({compact=false,revision,render}:{
  compact?:boolean;revision:number;render:(projects:OrganizedProject[])=>ReactNode;
}){
  const [search,setSearch]=useState('');
  const {rows,loading,error,reload,more,next}=useProjectIndex('published',undefined,search,revision);
  if(compact&&!rows?.length)return null;

  return <section aria-label="本工作区已发布应用" className="published-discovery">
    <h2>{compact?'已发布应用':'本工作区已发布应用'}</h2>
    {!compact&&<label className="project-search"><Search size={16}/><span className="sr-only">搜索已发布应用</span>
      <input type="search" placeholder="搜索已发布应用" maxLength={80} value={search} onChange={event=>setSearch(event.target.value)}/>
    </label>}
    {error&&<p className="error" role="alert">{error} <button type="button" onClick={reload}>重试</button></p>}
    {rows===null&&!error&&<p role="status">正在读取已发布应用…</p>}
    {rows&&(rows.length?render(compact?rows.slice(0,6):rows):
      <p className="empty">{search.trim()?'没有匹配的已发布应用':'暂无已发布应用'}</p>)}
    {!compact&&next&&<button type="button" disabled={loading} onClick={()=>void more()}>
      {loading?'正在读取…':'加载更多应用'}
    </button>}
  </section>;
}
