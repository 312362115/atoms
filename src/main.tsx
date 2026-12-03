import {Component,lazy,StrictMode,Suspense,useEffect,useState} from 'react';
import type {FormEvent,ReactNode} from 'react';
import {createRoot} from 'react-dom/client';
import {api,post,reason,RequestError,validId,beginApiSession,endApiSession,onSessionLoss,isSessionFailure} from './requests';
import {clearComposerDrafts} from './composer-draft-storage';
import {Logo} from './workbench-logo';
import type {Bootstrap} from './studio';
import './style.css';

const Studio=lazy(()=>import('./studio'));
const StandalonePreview=lazy(()=>import('./app-preview').then(module=>({default:module.StandalonePreview})));
const PublishedApp=lazy(()=>import('./published-app'));

class EntryLoadBoundary extends Component<{children:ReactNode},{failed:boolean}>{
  state={failed:false};
  static getDerivedStateFromError(){return {failed:true};}
  render(){
    if(!this.state.failed)return this.props.children;
    return <main className="login"><section className="card"><Logo/>
      <p className="error" role="alert">页面加载失败。</p>
      <button type="button" onClick={()=>window.location.reload()}>重新加载页面</button>
    </section></main>;
  }
}

function Login({onSuccess,notice}:{onSuccess:()=>void;notice:string}) {
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  async function login(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data=new FormData(event.currentTarget);
    setBusy(true); setError('');
    try {
      await post('/api/session',{username:data.get('username'),password:data.get('password')});
      onSuccess();
    } catch(e) { setError(reason(e)); }
    finally { setBusy(false); }
  }
  return <main className="login"><section className="card"><Logo/><h1>验收登录</h1>
    {notice&&<p role="status">{notice}</p>}
    <form onSubmit={login}><label>验收账号<input name="username" autoComplete="username" required /></label>
    <label>密码<input name="password" type="password" autoComplete="current-password" required /></label>
    {error && <p role="alert" className="error">{error}</p>}
    <button className="primary" disabled={busy}>{busy?'登录中…':'登录'}</button></form>
  </section></main>;
}
function App() {
  const [bootstrap,setBootstrap]=useState<Bootstrap|null>(null);
  const [status,setStatus]=useState<'loading'|'login'|'error'|'ready'>('loading');
  const [message,setMessage]=useState('');
  const [loginNotice,setLoginNotice]=useState('');
  async function load(signal?:AbortSignal) {
    try {
      const value=await api<Bootstrap>('/api/bootstrap',{signal});
      if(signal?.aborted)return;
      beginApiSession();
      setBootstrap(value);setLoginNotice('');setStatus('ready');
    }
    catch(e) {
      if (signal?.aborted) return;
      if (e instanceof RequestError && e.status===401) setStatus('login');
      else {setMessage(reason(e));setStatus('error');}
    }
  }
  useEffect(()=>{const controller=new AbortController();void load(controller.signal);return ()=>controller.abort();},[]);
  useEffect(()=>onSessionLoss(()=>{
    setBootstrap(null);setLoginNotice('会话已过期，请重新登录。');setStatus('login');
  }),[]);
  async function exit() {
    try{await api('/api/session',{method:'DELETE'});}
    catch(e){
      if(!(e instanceof RequestError&&e.status===401&&isSessionFailure(e.code))){
        setMessage(reason(e));setStatus('error');return;
      }
    }
    endApiSession();
    clearComposerDrafts();
    setBootstrap(null);setLoginNotice('');setStatus('login');
  }
  if (status==='login') return <Login onSuccess={()=>void load()} notice={loginNotice}/>;
  if (status==='error') return <main className="login"><section className="card"><Logo/><p className="error" role="alert">{message}</p><button onClick={()=>void load()}>重试</button></section></main>;
  if (!bootstrap) return <p className="empty">正在打开 Atoms…</p>;
  if(bootstrap.mode==='studio'){
    const url=new URL(window.location.href);
    const project=url.searchParams.get('preview');
    const version=url.searchParams.get('version');
    return <Suspense fallback={<p className="empty" role="status">正在打开工作台…</p>}>
      {validId(project)&&validId(version)?<StandalonePreview project={project} version={version} onExit={()=>void exit()}/>:
        <Studio initial={bootstrap.projects} initialFolders={bootstrap.folders??[]} onExit={()=>void exit()}/>}
    </Suspense>;
  }
  return <Suspense fallback={<p className="empty" role="status">正在打开应用…</p>}>
    <PublishedApp project={bootstrap.project} onExit={()=>void exit()}/>
  </Suspense>;
}
createRoot(document.getElementById('root')!).render(<StrictMode><EntryLoadBoundary><App/></EntryLoadBoundary></StrictMode>);
