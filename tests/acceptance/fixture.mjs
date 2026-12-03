export function budgetFixture(number) {
  return {
    kind:'budget',
    html:'<main><h1>预算集成样本 '+number+'</h1><label>预算名称<input id="name"></label><label>数量<input id="qty" value="2"></label><label>单价<input id="price" value="30"></label><button id="save">保存预算</button><p id="status"></p><ul id="items"></ul></main>',
    css:'body{font:18px system-ui;background:#f7f8fa;color:#222;padding:1.2rem}label{display:block;margin-top:10px}button{margin:12px;padding:6px}',
    js:`let revision=0, items=[];
const status=document.getElementById('status');
function render(data) {
  revision=data.revision;items=data.rows;
  document.getElementById('items').replaceChildren(...items.map(row=>{
    const li=document.createElement('li');li.textContent=row.name;return li;
  }));
}
Atoms.request('read').then(render).catch(e=>{status.textContent=e.message});
document.getElementById('save').onclick=async ()=>{
  const value=(id)=>document.getElementById(id).value;
  try {
    render(await Atoms.request('save',{revision,rows:[...items,{id:'row-'+revision,name:value('name'),category:'活动',quantity:value('qty'),unitPrice:value('price')}]}));
    status.textContent='已保存';
  } catch(e) {status.textContent=e.message;}
};`,
    backend:"export async function handle({operation,rows,input}) { return {rows:operation==='read'?rows:input.rows}; }",
  };
}
