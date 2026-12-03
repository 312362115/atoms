const backend="export async function handle({operation,rows,input}) { return {rows:operation==='read'?rows:input.rows}; }";

export function demoBudget(edition) {
  const updated=edition===2;
  return {
    kind:'budget',backend,
    html:`<main><h1>预算测试产物 V${edition}</h1><button data-atoms-add>新增预算</button>
      <div id="budget-list"></div><p data-atoms-total></p>${updated?'<h2>分类小计</h2><ul id="categories"></ul>':''}
      <button id="save">保存预算</button><p data-atoms-save-status role="status"></p></main>`,
    css:`*{box-sizing:border-box}body{font:16px system-ui;margin:0;color:#182235;background:#f3f6fa}
      main{margin:auto;padding:16px;max-width:840px}h1{color:${updated?'#123970':'#303b4c'}}
      button,input{font:inherit;padding:6px;max-width:100%}[data-atoms-row]{display:grid;gap:8px;padding:10px;background:white;margin:12px 0;border:1px solid #c8d1de;border-radius:8px}
      label{display:grid;gap:4px}.invalid{color:#8d1313}@media(min-width:650px){[data-atoms-row]{grid-template-columns:repeat(4,minmax(0,1fr))}}`,
    js:`
const list=document.getElementById('budget-list');
const controls=['name','category','quantity','unitPrice'];
const names={name:'预算名称',category:'分类',quantity:'数量',unitPrice:'单价'};
const byId=new Map();
const add=document.querySelector('[data-atoms-add]');
function makeRow(id) {
  const renderRow=document.createElement('section');
  renderRow.setAttribute('data-atoms-row',id);
  for (const key of controls) {
    const label=document.createElement('label');
    label.textContent=names[key];
    const input=document.createElement('input');
    input.setAttribute('data-atoms-field',key);
    const error=document.createElement('span');
    error.className='invalid';
    label.append(input,error);
    renderRow.append(label);
    input.addEventListener('input',()=>{
      const latest=store.get().rows;
      const row=latest.find(item=>item.id===id);
      if(!row)return;
      const numeric=key==='quantity'||key==='unitPrice';
      const edited=numeric?Atoms.budget.decimal(input.value,row[key]):{value:input.value,error:null};
      error.textContent=edited.error||'';
      input.setAttribute('aria-invalid',edited.error?'true':'false');
      store.setRows(latest.map(item=>item.id===id?{...item,[key]:edited.value}:item));
    });
  }
  const subtotal=document.createElement('output');
  subtotal.setAttribute('data-atoms-subtotal','');
  const remove=document.createElement('button');
  remove.textContent='删除预算';
  remove.setAttribute('data-atoms-delete','');
  remove.onclick=()=>store.setRows(store.get().rows.filter(item=>item.id!==id));
  renderRow.append(subtotal,remove);
  list.append(renderRow);
  return renderRow;
}
const store=Atoms.budget.createStore(({rows,state,message})=>{
  add.disabled=state==='loading'||state==='load-error';
  document.querySelector('[data-atoms-save-status]').textContent=
    state==='saved'?'已保存':state==='saving'?'正在保存':state==='loading'?'正在读取':'未保存'+(message?' · '+message:'');
  for(const [id,node] of byId)if(!rows.some(row=>row.id===id)){node.remove();byId.delete(id);}
  const totals=Atoms.budget.summarize(rows);
  for(const row of rows){
    const node=byId.get(row.id)||makeRow(row.id);
    byId.set(row.id,node);
    for(const key of controls){
      const input=node.querySelector('[data-atoms-field="'+key+'"]');
      if(input!==document.activeElement&&input.getAttribute('aria-invalid')!=='true')input.value=row[key];
    }
    node.querySelector('[data-atoms-subtotal]').textContent=totals.items.find(item=>item.id===row.id).subtotal;
  }
  document.querySelector('[data-atoms-total]').textContent=totals.total;
  const categories=document.getElementById('categories');
  if(categories)categories.replaceChildren(...totals.categories.map(item=>{
    const li=document.createElement('li'); li.textContent=item.category+' '+item.subtotal;return li;
  }));
});
add.onclick=()=>store.setRows([...store.get().rows,{id:crypto.randomUUID(),name:'',category:'',quantity:'0',unitPrice:'0'}]);
document.getElementById('save').onclick=()=>store.flush();
void store.load();
`,
  };
}

export function demoTemperature() {
  return {
    kind:'static',backend:'',
    html:'<main><h1>温度换算测试产物</h1><label>摄氏温度<input data-atoms-celsius></label><button data-atoms-convert>换算</button><output data-atoms-fahrenheit></output></main>',
    css:'main{padding:1rem;max-width:520px;margin:auto}output{display:block;margin-top:1rem}',
    js:`const input=document.querySelector('[data-atoms-celsius]');
document.querySelector('[data-atoms-convert]').onclick=()=>{
  const value=input.value.trim();
  document.querySelector('[data-atoms-fahrenheit]').textContent=
    value&&Number.isFinite(Number(value))?(Number(value)*1.8+32)+' °F':'请输入温度';
};`,
  };
}
