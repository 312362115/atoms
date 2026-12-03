// Self-contained so the same functions can be injected into a sandboxed document.
export function createBudgetSdk(request) {
  const scale=1_000_000n;
  function scaled(value) {
    if (typeof value!=='string' || !/^\d{1,10}(\.\d{1,6})?$/.test(value)) return null;
    const [integer,fraction='']=value.split('.');
    const converted=BigInt(integer)*scale + BigInt(fraction.padEnd(6,'0'));
    return converted<=1_000_000_000n*scale ? converted : null;
  }
  function decimal(raw,previous='0') {
    const value=String(raw??'').trim()||'0';
    return scaled(value)===null
      ? {value:scaled(previous)===null?'0':previous,error:'请输入非负数，最多六位小数'}
      : {value,error:null};
  }
  function format(cents) {
    return '¥'+(cents/100n).toString()+'.'+(cents%100n).toString().padStart(2,'0');
  }
  function summarize(rows) {
    let total=0n;
    const categories=new Map();
    const items=rows.map(row=>{
      const quantity=scaled(row.quantity)??0n;
      const price=scaled(row.unitPrice)??0n;
      const cents=(quantity*price*100n+scale*scale/2n)/(scale*scale);
      const category=row.category.trim()||'未分类';
      categories.set(category,(categories.get(category)||0n)+cents);
      total+=cents;
      return {id:row.id,subtotal:format(cents)};
    });
    return {items,total:format(total),categories:[...categories].map(([category,cents])=>({category,subtotal:format(cents)}))};
  }
  function createStore(onChange=()=>{}) {
    let rows=[];
    let revision=0;
    let state='loading';
    let message='';
    let edit=0;
    let savedEdit=0;
    let timer;
    let attempt;
    let active;
    let loading;
    const copy=(values)=>values.map(row=>({...row}));
    function get() { return {rows:copy(rows),revision,state,message}; }
    function notify(next,detail='') {
      state=next;
      message=detail;
      onChange(get());
    }
    function schedule() {
      clearTimeout(timer);
      timer=setTimeout(()=>{void flush();},300);
    }
    async function load({keepDraft=false}={}) {
      if (active) await active;
      if (loading) return loading;
      clearTimeout(timer);
      const pending=(async()=>{
        notify('loading');
        try {
          const data=await request('read');
          revision=data.revision;
          attempt=null;
          if (!keepDraft) { rows=copy(data.rows);savedEdit=edit; }
          if (keepDraft && savedEdit!==edit) notify('unsaved','已读取最新版本，确认后可再保存当前编辑');
          else notify('saved');
        } catch(error) { notify('load-error',error.message||'读取预算失败'); }
      })();
      loading=pending;
      try { await pending; } finally { loading=null; }
    }
    function setRows(values) {
      if (state==='loading' || state==='load-error') return;
      rows=copy(values);
      edit++;
      if (!active && !attempt) {
        notify('unsaved');
        schedule();
      } else onChange(get());
    }
    async function flush() {
      clearTimeout(timer);
      if (state==='loading' || state==='load-error' || state==='conflict') return;
      if (active) return active;
      if (savedEdit===edit && !attempt) return;
      attempt??={input:{rows:copy(rows),revision},key:crypto.randomUUID(),edit};
      const submission=attempt;
      const pending=(async()=>{
        notify('saving');
        try {
          const result=await request('save',submission.input,submission.key);
          revision=result.revision;
          savedEdit=submission.edit;
          attempt=null;
          if (savedEdit===edit) { rows=copy(result.rows); notify('saved'); }
          else { notify('unsaved'); schedule(); }
        } catch(error) {
          notify(error.status===409?'conflict':'unsaved',error.message||'保存失败，请重试');
        }
      })();
      active=pending;
      try { return await pending; } finally { active=null; }
    }
    return Object.freeze({load,setRows,flush,get});
  }
  return Object.freeze({decimal,summarize,createStore,isDecimal:value=>scaled(value)!==null});
}
