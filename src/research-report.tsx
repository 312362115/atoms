import {useRef,useState} from 'react';
import {ArrowUpRight,Download,Paperclip} from 'lucide-react';

type Passage={text:string;sources:string[]};
type Source={id:string;kind:'resources'|'web'|'connector';name:string;excerpt:string;url?:string;publisher?:string};
export type ResearchReport={title:string;summary:Passage;sections:{heading:string;paragraphs:Passage[]}[];limitations:string[];sources:Source[]};

export function ResearchReportPanel({report,download,busy,full,attached,onAttach}:{
  report:ResearchReport;download:string;busy:boolean;full:boolean;attached:boolean;onAttach:()=>void;
}){
  const [open,setOpen]=useState(false);
  const details=useRef<HTMLElement|null>(null);

  function citation(id:string){
    setOpen(true);
    requestAnimationFrame(()=>{
      const item=details.current?.querySelector<HTMLElement>('[data-research-source="'+id+'"]');
      item?.focus({preventScroll:true});item?.scrollIntoView({block:'nearest'});
    });
  }

  function passage(item:Passage,index:number){
    return <p className="research-passage" key={index}>{item.text}<span className="research-citations">{item.sources.map(id=>
      <button type="button" key={id} aria-label={'查看来源 '+id} onClick={()=>citation(id)}>{id}</button>)}</span></p>;
  }

  return <section className="research-report" aria-label="研究报告">
    <header><h3>{report.title}</h3></header>
    {passage(report.summary,0)}
    {report.sections.map((section,index)=><section key={index}>
      <h4>{section.heading}</h4>{section.paragraphs.map(passage)}
    </section>)}
    {report.limitations.length>0&&<section><h4>研究限制</h4><ul>{report.limitations.map((item,index)=><li key={index}>{item}</li>)}</ul></section>}
    <details open={open} onToggle={event=>setOpen(event.currentTarget.open)} ref={node=>{details.current=node;}}>
      <summary>来源 · {report.sources.length}</summary>
      <ol className="research-sources">{report.sources.map(source=><li key={source.id} tabIndex={-1} data-research-source={source.id}>
        <span className="research-source-id">{source.id}</span>
        <div>{source.url?<a href={source.url} target="_blank" rel="noreferrer">{source.name} <ArrowUpRight size={12}/></a>:
          <strong>{source.name}</strong>}
          {source.publisher&&<small>{source.publisher}</small>}
          <p>{source.excerpt}</p>
        </div>
      </li>)}</ol>
    </details>
    <div className="actions">
      <a href={download} download><Download size={15}/>下载 Markdown</a>
      <button type="button" disabled={busy||full||attached} onClick={onAttach}><Paperclip size={14}/>
        {attached?'已引用':full?'已达到资料引用上限':'引用到构建'}</button>
    </div>
  </section>;
}
