const form=document.querySelector('#stock-form');
const status=document.querySelector('#status');
const search=document.querySelector('#search');
const list=document.querySelector('#ledger');
const save=document.querySelector('#save');
const cancel=document.querySelector('#cancel');
let snapshot={rows:[],revision:0};
let editing=null,loaded=false,saving=false;

function reset(){
  editing=null;form.reset();cancel.hidden=true;
  document.querySelector('#form-title').textContent='登记物料';
}

function edit(row){
  editing=row.id;
  for(const [field,value] of Object.entries(row.data))if(form.elements.namedItem(field))form.elements.namedItem(field).value=String(value);
  cancel.hidden=false;document.querySelector('#form-title').textContent='编辑物料';
  form.elements.namedItem('name').focus();
}

function render(){
  const rows=snapshot.rows.filter(row=>row.collection==='inventory');
  document.querySelector('#items').textContent=String(rows.length);
  document.querySelector('#stock').textContent=String(rows.reduce((sum,row)=>sum+row.data.quantity,0));
  document.querySelector('#low').textContent=String(rows.filter(row=>row.data.quantity<=row.data.minimum).length);
  const term=search.value.trim().toLocaleLowerCase();
  const shown=rows.filter(row=>(row.data.sku+' '+row.data.name).toLocaleLowerCase().includes(term));
  list.replaceChildren(...shown.map(row=>{
    const item=document.createElement('li');
    const text=document.createElement('div');
    const title=document.createElement('strong');
    title.textContent=row.data.name;
    const detail=document.createElement('small');
    detail.textContent=row.data.sku+' · 库存 '+row.data.quantity+(row.data.quantity<=row.data.minimum?' · 待补货':'');
    text.append(title,detail);
    const controls=document.createElement('div');controls.className='bar';
    const button=document.createElement('button');button.type='button';button.textContent='编辑';button.onclick=()=>edit(row);
    const remove=document.createElement('button');remove.type='button';remove.textContent='删除';
    remove.onclick=async()=>{if(await commit(snapshot.rows.filter(item=>item.id!==row.id))&&editing===row.id)reset();};
    controls.append(button,remove);
    item.append(text,controls);
    return item;
  }));
  if(!shown.length){
    const empty=document.createElement('small');empty.textContent=term?'没有匹配的物料':'还没有登记物料。';
    list.append(empty);
  }
}

async function load(){
  save.disabled=true;status.textContent='正在读取库存';
  try{snapshot=await window.Atoms.request('read');loaded=true;status.textContent='';}
  catch(error){status.textContent=error.message||'库存读取失败';}
  finally{save.disabled=!loaded;render();}
}
async function commit(rows){
  if(!loaded||saving)return false;
  saving=true;save.disabled=true;status.textContent='正在保存';
  try{
    snapshot=await window.Atoms.request('save',{rows,revision:snapshot.revision});
    status.textContent='已保存';render();return true;
  }catch(error){status.textContent=error.message||'保存失败';return false;}
  finally{saving=false;save.disabled=false;}
}
save.onclick=async()=>{
  if(!form.reportValidity())return;
  const values=new FormData(form);
  const sku=String(values.get('sku')).trim();
  const name=String(values.get('name')).trim();
  if(!sku||!name){status.textContent='请填写有效的物料编号和名称。';return;}
  const item={id:editing??crypto.randomUUID(),collection:'inventory',data:{sku,name,
    quantity:Number(values.get('quantity')),minimum:Number(values.get('minimum'))}};
  const rows=editing?snapshot.rows.map(row=>row.id===editing?item:row):[...snapshot.rows,item];
  if(await commit(rows))reset();
};
cancel.onclick=reset;
search.oninput=render;
reset();
void load();
