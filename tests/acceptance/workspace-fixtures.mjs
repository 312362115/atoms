export const fullWorkspace={
  kind:'data',
  workspace:{
    profile:'node-web-v1',
    entries:{html:'index.html',frontend:'src/index.tsx',styles:'src/style.css',backend:'server/index.ts'},
    files:{
      'index.html':'<main id="root"></main>',
      'src/index.tsx':`import {useEffect,useState} from 'react';
        import {createRoot} from 'react-dom/client';
        import {heading} from './content';
        import type {Row,Snapshot} from './types';
        import info from './data/policy.json';
        import crest from './assets/crest.svg';
        function App(){
          const [state,setState]=useState<Snapshot>({rows:[],revision:0});
          const [draft,setDraft]=useState('');
          const [ready,setReady]=useState(false);
          useEffect(()=>{
            void (window as any).Atoms.request('read').then((result:Snapshot)=>{setState(result);setReady(true)});
          },[]);
          async function save(){
            const item:Row={id:crypto.randomUUID(),collection:'purchases',data:{title:draft}};
            const saved=await (window as any).Atoms.request('save',{rows:[...state.rows,item],revision:state.revision});
            setState(saved);setDraft('');
          }
          return <main><h1>{heading()}</h1><p>{info.label}</p><img alt="采购标记" src={crest}/>
            <label>采购项<input value={draft} onChange={event=>setDraft(event.target.value)}/></label>
            <button disabled={!ready || !draft.trim()} onClick={save}>保存采购项</button>
            <ul>{state.rows.map(row=><li key={row.id}>{row.data.title}</li>)}</ul></main>;
        }
        createRoot(document.getElementById('root')!).render(<App/>);`,
      'src/content.ts':'export function heading():string {return "采购记录 · 首版";}',
      'src/types.ts':'export type Row={id:string;collection:string;data:{title:string}}; export type Snapshot={rows:Row[];revision:number};',
      'src/data/policy.json':'{"label":"来自独立 JSON 模块"}',
      'src/assets/crest.svg':'<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="12" fill="seagreen"/></svg>',
      'src/style.css':'h1 { color: rgb(46, 139, 87); } img { width: 32px; height: 32px; }',
      'server/index.ts':`import {normalizeRows} from './policy';
        type Row={id:string;collection:string;data:Record<string,unknown>};
        export function handle({operation,rows,input}:{operation:string;rows:Row[];input:{rows:Row[]}}){
          return {rows:operation==='read'?rows:normalizeRows(input.rows)};
        }`,
      'server/policy.ts':`type Row={id:string;collection:string;data:Record<string,unknown>};
        export function normalizeRows(rows:Row[]){
          return rows.map(row=>row.collection!=='purchases'?row:{...row,data:{...row.data,
            title:'后端已核验 '+String(row.data.title).replace(/^后端已核验 /,'').trim()}});
        }`,
    },
  },
};

export const staticWorkspace={
  kind:'static',workspace:{profile:'static-web-v1',entries:{html:'landing.html',frontend:'main.ts'},
    files:{'landing.html':'<main><h1>静态工作区</h1><p id="label">正在加载</p></main>',
      'main.ts':"import {title} from './strings'; document.querySelector('#label')!.textContent=title;",
      'strings.ts':"export const title:string='已加载相对模块';"}},
};
