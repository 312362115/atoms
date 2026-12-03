const list=document.querySelector('#budget-rows');
const status=document.querySelector('[data-atoms-save-status]');
const add=document.querySelector('[data-atoms-add]');
const save=document.querySelector('#save');
const categories=document.querySelector('#categories');
const views=new Map();
const labels={name:'预算名称',category:'分类',quantity:'数量',unitPrice:'单价'};
const sdk=window.Atoms.budget;

function makeRow(row){
  const element=document.createElement('section');
  element.className='budget-row';
  element.setAttribute('data-atoms-row',row.id);
  const fields=document.createElement('div');
  fields.className='fields';
  const inputs=new Map();
  for(const [field,label] of Object.entries(labels)){
    const wrapper=document.createElement('label');
    const input=document.createElement('input');
    const error=document.createElement('small');
    const numeric=field==='quantity'||field==='unitPrice';
    input.setAttribute('data-atoms-field',field);
    input.maxLength=numeric?24:120;
    if(numeric)input.inputMode='decimal';
    wrapper.append(label,input,error);
    error.className='row-error';
    fields.append(wrapper);
    inputs.set(field,input);
    input.addEventListener('input',()=>{
      const latest=store.get().rows;
      const current=latest.find(item=>item.id===row.id);
      if(!current)return;
      const parsed=numeric?sdk.decimal(input.value,current[field]):{value:input.value,error:null};
      error.textContent=parsed.error??'';
      input.setAttribute('aria-invalid',String(Boolean(parsed.error)));
      store.setRows(latest.map(item=>item.id===row.id?{...item,[field]:parsed.value}:item));
    });
  }
  const footer=document.createElement('div');
  footer.className='bar';
  const total=document.createElement('output');
  total.setAttribute('data-atoms-subtotal','');
  const remove=document.createElement('button');
  remove.type='button';
  remove.textContent='删除预算';
  remove.setAttribute('data-atoms-delete','');
  remove.onclick=()=>store.setRows(store.get().rows.filter(item=>item.id!==row.id));
  footer.append(total,remove);
  element.append(fields,footer);
  list.append(element);
  return {element,inputs,total};
}

const store=sdk.createStore(({rows,state,message})=>{
  add.disabled=state==='loading'||state==='load-error';
  save.disabled=state==='loading'||state==='load-error';
  status.textContent=state==='saved'?'已保存':state==='saving'?'正在保存':state==='loading'?'正在读取':message||'未保存';
  for(const [id,view] of views)if(!rows.some(row=>row.id===id)){view.element.remove();views.delete(id);}
  const bill=sdk.summarize(rows);
  for(const row of rows){
    const view=views.get(row.id)??makeRow(row);
    views.set(row.id,view);
    for(const [field,input] of view.inputs)if(input!==document.activeElement&&input.getAttribute('aria-invalid')!=='true')input.value=row[field];
    view.total.textContent=bill.items.find(item=>item.id===row.id).subtotal;
  }
  document.querySelector('[data-atoms-total]').textContent=bill.total;
  document.querySelector('#row-count').textContent=String(rows.length);
  categories.replaceChildren(...bill.categories.map(item=>{
    const line=document.createElement('li');
    const name=document.createElement('span');
    const value=document.createElement('strong');
    name.textContent=item.category;value.textContent=item.subtotal;
    line.append(name,value);
    return line;
  }));
});
add.onclick=()=>store.setRows([...store.get().rows,{id:crypto.randomUUID(),name:'',category:'',quantity:'1',unitPrice:'0'}]);
save.onclick=()=>void store.flush();
void store.load();
