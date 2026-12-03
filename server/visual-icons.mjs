import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {icons} from 'lucide-react';
import {parseFragment} from 'parse5';
import {Problem} from './problem.mjs';
import {iconName,normalizeIcon} from './visual-icon-contract.mjs';

const toSlug=name=>name.replace(/([A-Z])([A-Z][a-z])/g,'$1-$2').replace(/([a-z0-9])([A-Z])/g,'$1-$2').toLowerCase();
const names=new Map(Object.keys(icons).map(component=>[toSlug(component),component]));
const sorted=[...names.keys()].sort();
const geometry=new Map();
const searchTerms={heart:'心形 喜欢 收藏',star:'星星 收藏',sun:'太阳 天气 浅色',moon:'月亮 深色',
  camera:'相机 拍照',image:'图片',video:'视频',home:'家 首页',house:'房子 首页',search:'搜索',check:'勾 确认 完成',
  'badge-check':'认证 验证 勾 完成','shield-check':'盾牌 安全 保护',calendar:'日历',clock:'时间 时钟',
  'arrow-right':'右箭头',settings:'设置',shopping:'购物',shoppingcart:'购物车','shopping-cart':'购物车',user:'人物 用户',
  bell:'通知 铃铛',download:'下载',upload:'上传',folder:'文件夹',leaf:'叶子 植物',chart:'图表',trash:'删除 垃圾桶',
  checkmark:'勾',circle:'圆形',square:'方形',mail:'邮件',phone:'电话',map:'地图',cloud:'云',rain:'雨',github:'代码 仓库'};

export function catalogIcon(name){
  if(!names.has(name))return null;
  if(geometry.has(name))return geometry.get(name);
  const component=icons[names.get(name)];
  const [svg]=parseFragment(renderToStaticMarkup(createElement(component))).childNodes;
  const icon=normalizeIcon({name,nodes:svg.childNodes.map(node=>[node.tagName,Object.fromEntries(node.attrs.map(attr=>[attr.name,attr.value]))])});
  geometry.set(name,icon);
  return icon;
}

export function listVisualIcons({q='',after='0',ids}={}){
  if(ids!==undefined){
    const recent=typeof ids==='string'?ids.split(','):[];
    if(!recent.length||recent.length>8||!recent.every(iconName))throw new Problem(422,'最近使用的图标无效');
    return {items:[...new Set(recent)].map(catalogIcon).filter(Boolean),next:null};
  }
  if(typeof q!=='string'||q.length>80||typeof after!=='string'||!/^(?:0|[1-9]\d{0,3})$/.test(after))throw new Problem(422,'图标搜索参数无效');
  const terms=q.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const filtered=terms.length?sorted.filter(name=>{
    const labels=[name,name.replaceAll('-',' '),...name.split('-').map(term=>searchTerms[term]??''),searchTerms[name]??''].join(' ');
    return terms.every(term=>labels.includes(term));
  }):sorted;
  const offset=Number(after);
  const limit=32;
  const items=filtered.slice(offset,offset+limit).map(catalogIcon);
  return {items,next:offset+limit<filtered.length?offset+limit:null};
}
