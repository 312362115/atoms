const tasks=[
  {key:'preview',title:'试用桌面与手机预览',section:'构建检查'},
  {key:'data',title:'确认数据保存和刷新读回',section:'构建检查'},
  {key:'access',title:'检查发布站点的访问权限',section:'发布准备'},
  {key:'recovery',title:'保留可用的回滚版本',section:'发布准备'},
  {key:'smoke',title:'用独立会话打开发布地址',section:'上线复核'},
  {key:'handoff',title:'记录线上版本和负责人',section:'上线复核'},
];
const list=document.querySelector('#checks');
const status=document.querySelector('#status');
const filter=document.querySelector('#filter');
let snapshot={rows:[],revision:0};
let pending=true;

function render(){
  const saved=new Map(snapshot.rows.filter(row=>row.collection==='checklist').map(row=>[row.id,row.data.done]));
  const count=tasks.filter(item=>saved.get(item.key)).length;
  document.querySelector('#progress').textContent=count+' / '+tasks.length;
  document.querySelector('#remaining').textContent=String(tasks.length-count);
  list.replaceChildren(...tasks.filter(item=>filter.value==='all'||Boolean(saved.get(item.key))===(filter.value==='done')).map(item=>{
    const li=document.createElement('li');
    const label=document.createElement('label');
    label.className='check-item';
    const box=document.createElement('input');
    box.type='checkbox';box.checked=Boolean(saved.get(item.key));box.disabled=pending;
    box.addEventListener('change',()=>void save(item.key,box.checked));
    label.append(box,item.title);
    const stage=document.createElement('small');
    stage.textContent=item.section;
    li.append(label,stage);
    return li;
  }));
  if(!list.children.length){const empty=document.createElement('li');empty.textContent='此筛选下暂无任务。';list.append(empty);}
}
async function save(id,done){
  if(pending)return;
  pending=true;render();
  status.textContent='正在保存';
  try{
    const rows=[...snapshot.rows.filter(row=>row.collection!=='checklist'||row.id!==id),{id,collection:'checklist',data:{done}}];
    snapshot=await window.Atoms.request('save',{rows,revision:snapshot.revision});
    status.textContent='已保存';
  }catch(error){status.textContent=error.message||'保存失败';}
  finally{pending=false;render();}
}
filter.onchange=render;
render();
void window.Atoms.request('read').then(result=>{snapshot=result;pending=false;render();})
  .catch(error=>{status.textContent=error.message||'读取失败';});
