const field=document.querySelector('[data-atoms-celsius]');
const result=document.querySelector('[data-atoms-fahrenheit]');
const status=document.querySelector('#status');
function convert(){
  const input=field.value.trim();
  const value=Number(input);
  const fahrenheit=value*1.8+32;
  if(!input||!/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(input)||!Number.isFinite(fahrenheit)){
    field.setAttribute('aria-invalid','true');result.textContent='—';status.textContent='请输入有效的摄氏温度。';return;
  }
  field.removeAttribute('aria-invalid');status.textContent='';
  result.textContent=new Intl.NumberFormat('zh-CN',{maximumFractionDigits:6,useGrouping:false}).format(fahrenheit)+' °F';
}
document.querySelector('[data-atoms-convert]').addEventListener('click',convert);
field.addEventListener('keydown',event=>{if(event.key==='Enter'){event.preventDefault();convert();}});
