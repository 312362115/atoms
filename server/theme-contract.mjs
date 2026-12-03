export const paletteLabels={background:'页面背景',foreground:'正文',card:'卡片背景',cardText:'卡片正文',popover:'浮层背景',
  popoverText:'浮层正文',primary:'主色',primaryText:'主按钮文字',secondary:'次要背景',secondaryText:'次要文字',
  muted:'弱化背景',mutedText:'辅助文字',border:'边框',accent:'强调背景',accentText:'强调文字',danger:'错误',shadowColor:'阴影色'};
export const fontOptions={
  system:'system-ui, sans-serif',humanist:'Avenir, "Segoe UI", sans-serif',classic:'Georgia, "Times New Roman", serif',
  book:'Palatino, "Book Antiqua", serif',terminal:'ui-monospace, Menlo, monospace',typewriter:'"Courier New", monospace',
};
export const fontLabels={system:'系统无衬线',humanist:'人文无衬线',classic:'古典衬线',book:'书籍衬线',terminal:'系统等宽',typewriter:'打字机等宽'};
export const categories={workspace:'工作台',product:'产品页面',editorial:'内容与品牌'};
export const modes={system:'跟随系统',light:'浅色',dark:'深色'};
export const effectRanges={radius:[0,32,'圆角'],spacing:[4,32,'基础间距'],shadowX:[-24,24,'水平偏移'],
  shadowY:[-24,24,'垂直偏移'],blur:[0,48,'模糊'],spread:[-16,16,'扩展'],opacity:[0,60,'阴影透明度']};
const color=value=>typeof value==='string'&&/^#[a-fA-F0-9]{6}$/.test(value);
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const slug=key=>key.replace(/[A-Z]/g,letter=>'-'+letter.toLowerCase());

function palette(values){return Object.fromEntries(Object.keys(paletteLabels).map((key,index)=>[key,values[index]]));}
const light=palette(['#f6f8ff','#172038','#ffffff','#172038','#ffffff','#172038','#273dc6','#ffffff','#e8edff',
  '#283459','#e9eef9','#475675','#c7d2ee','#e0e8ff','#182c70','#ab2638','#16254d']);
const dark=palette(['#141c2e','#ebefff','#1b263d','#ebefff','#212c45','#ebefff','#a7baff','#142247','#2d3b5a',
  '#e5ecff','#25314b','#bbc9ec','#465477','#334981','#eef2ff','#ffaaaf','#020818']);
const base={category:'workspace',mode:'system',light,dark,fonts:{sans:'system',serif:'classic',mono:'terminal'},
  effects:{radius:10,spacing:12,shadowX:0,shadowY:5,blur:16,spread:0,opacity:14},stylePrompt:'清晰的内容层级与紧凑易读的数据布局。'};

export const featuredThemes=[
  {id:'slate-studio',revision:1,name:'蓝调工作台',spec:base},
  {id:'garden-paper',revision:1,name:'苔庭纸本',spec:{...base,category:'editorial',light:{...light,background:'#f4f0e5',
    foreground:'#26332b',card:'#fffdf4',cardText:'#26332b',popover:'#fffdf4',popoverText:'#26332b',primary:'#295145',
    secondary:'#e3ebd9',secondaryText:'#263c33',muted:'#e9eadf',mutedText:'#4d5d4f',accent:'#d8e7cc',accentText:'#264135',border:'#bac8b4'},
    dark:{...dark,background:'#19231d',foreground:'#f2efde',card:'#233329',cardText:'#f2efde',primary:'#b7d9a7',primaryText:'#1d3026',
      popover:'#273b2f',popoverText:'#f2efde',secondary:'#364a38',secondaryText:'#f2efde',border:'#50644d',accent:'#375342',accentText:'#f2efde'},
    fonts:{...base.fonts,serif:'book'},effects:{...base.effects,radius:5,spacing:16},stylePrompt:'自然纸感、柔和留白，标题使用衬线字。'}},
  {id:'copper-signal',revision:1,name:'铜光产品页',spec:{...base,category:'product',mode:'dark',
    light:{...light,background:'#fff5ec',foreground:'#392920',card:'#fffaf3',cardText:'#392920',primary:'#874121',
      secondary:'#f6dfcf',secondaryText:'#67391f',accent:'#f6d9c5',accentText:'#683818',border:'#dfbcaa'},
    dark:{...dark,background:'#211b1c',foreground:'#fff0e7',card:'#33272a',cardText:'#fff0e7',popover:'#3b2d31',
      popoverText:'#fff0e7',primary:'#f6ad83',primaryText:'#3d211c',secondary:'#523c3a',secondaryText:'#fff0e7',
      muted:'#453539',mutedText:'#e5c9bf',accent:'#683d33',accentText:'#ffeadf',border:'#73564f'},
    fonts:{...base.fonts,sans:'humanist'},effects:{...base.effects,radius:16,spacing:18},stylePrompt:'强调标题和行动入口，采用温暖的高对比色。'}},
];

export function themeSpec(value){
  if(!object(value)||!Object.hasOwn(categories,value.category)||!Object.hasOwn(modes,value.mode)||
    typeof value.stylePrompt!=='string'||value.stylePrompt.length>1200||value.stylePrompt.includes('\0'))throw new Error('主题设置无效');
  const validatedPalette=tones=>{
    if(!object(tones)||Object.keys(paletteLabels).some(key=>!color(tones[key])))throw new Error('主题色值须为六位十六进制颜色');
    return Object.fromEntries(Object.keys(paletteLabels).map(key=>[key,tones[key].toLowerCase()]));
  };
  const families=['sans','serif','mono'];
  if(!object(value.fonts)||families.some(key=>!Object.hasOwn(fontOptions,value.fonts[key]))||!object(value.effects)){
    throw new Error('请为主题选择有效字族和效果');
  }
  const effects=Object.fromEntries(Object.entries(effectRanges).map(([key,[min,max,label]])=>{
    const number=value.effects[key];
    if(!Number.isInteger(number)||number<min||number>max)throw new Error(label+'应在 '+min+' 至 '+max+' 范围内');
    return [key,number];
  }));
  return {category:value.category,mode:value.mode,light:validatedPalette(value.light),dark:validatedPalette(value.dark),
    fonts:Object.fromEntries(families.map(key=>[key,value.fonts[key]])),effects,stylePrompt:value.stylePrompt.trim()};
}

export function themeName(value){
  if(typeof value!=='string'||!value.trim()||value.trim().length>64||/[\u0000-\u001f\u007f]/.test(value))throw new Error('主题名称需要 1 至 64 个字');
  return value.trim();
}

export function themeReference(value){
  if(!object(value)||typeof value.id!=='string'||!(/^[a-z0-9-]{1,64}$/).test(value.id)||
    !Number.isSafeInteger(value.revision)||value.revision<1||value.revision>2147483647)throw new Error('主题版本无效');
  return {id:value.id,revision:value.revision};
}

export function themeSnapshot(value){
  return {...themeReference(value),name:themeName(value.name),spec:themeSpec(value.spec)};
}

export function themeVariables(spec,mode){
  const e=spec.effects;
  const tokens=Object.fromEntries(Object.entries(spec[mode]).map(([key,value])=>['--atoms-'+slug(key),value]));
  return {...tokens,'--atoms-font-sans':fontOptions[spec.fonts.sans],'--atoms-font-serif':fontOptions[spec.fonts.serif],
    '--atoms-font-mono':fontOptions[spec.fonts.mono],'--atoms-radius':e.radius+'px','--atoms-spacing':e.spacing+'px',
    '--atoms-shadow':`${e.shadowX}px ${e.shadowY}px ${e.blur}px ${e.spread}px ${spec[mode].shadowColor}${Math.round(e.opacity*2.55).toString(16).padStart(2,'0')}`};
}

function themeRoot(spec,scheme){
  return ':root{color-scheme:'+scheme+';'+Object.entries(themeVariables(spec,scheme)).map(([key,value])=>key+':'+value).join(';')+'}';
}

export function themeStyles(spec){
  const mode=spec.mode==='system'?'light':spec.mode;
  const adaptive=spec.mode==='system'?'@media(prefers-color-scheme:dark){'+themeRoot(spec,'dark')+'}':'';
  return themeRoot(spec,mode)+adaptive+`@layer atoms-theme{
    :where(body){background:var(--atoms-background);color:var(--atoms-foreground);font-family:var(--atoms-font-sans)}
    :where(h1,h2,h3){font-family:var(--atoms-font-serif)}
    :where(pre,code,kbd,samp){font-family:var(--atoms-font-mono)}
    :where(button,input,select,textarea){font:inherit;border:1px solid var(--atoms-border);border-radius:var(--atoms-radius);padding:calc(var(--atoms-spacing) / 2) var(--atoms-spacing)}
    :where(button){background:var(--atoms-primary);color:var(--atoms-primary-text)}
    :where(input,select,textarea){background:var(--atoms-card);color:var(--atoms-card-text)}
    :where(a){color:var(--atoms-primary)}
    :where(dialog,[data-theme-popover]){background:var(--atoms-popover);color:var(--atoms-popover-text);box-shadow:var(--atoms-shadow)}
    :where([data-theme-card]){background:var(--atoms-card);color:var(--atoms-card-text);border:1px solid var(--atoms-border);padding:var(--atoms-spacing);border-radius:var(--atoms-radius);box-shadow:var(--atoms-shadow)}
  }`;
}
