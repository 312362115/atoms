export const svgShapeAttributes={
  path:['d'],circle:['cx','cy','r'],ellipse:['cx','cy','rx','ry'],rect:['x','y','width','height','rx','ry'],
  line:['x1','y1','x2','y2'],polyline:['points'],polygon:['points'],
};
export const iconName=value=>typeof value==='string'&&/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)&&value.length<=70;
export const svgNumber=value=>typeof value==='string'&&/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/.test(value)&&
  Number.isFinite(Number(value))&&Math.abs(Number(value))<=1000000;

export function svgGeometry(tag,name,value){
  if(typeof value!=='string'||!Object.hasOwn(svgShapeAttributes,tag)||!svgShapeAttributes[tag].includes(name))return false;
  if(name==='d')return value.length<=4096&&/^[MmZzLlHhVvCcSsQqTtAaEe\s,.+\d-]+$/.test(value);
  if(name==='points')return value.length<=4096&&/^[\s,.+\dEe-]+$/.test(value);
  return svgNumber(value);
}

export function normalizeIcon(value){
  if(!value||!iconName(value.name)||!Array.isArray(value.nodes)||!value.nodes.length||value.nodes.length>24){
    throw new Error('图标定义无效');
  }
  const nodes=value.nodes.map(part=>{
    if(!Array.isArray(part)||part.length!==2)throw new Error('图标图形无效');
    const [tag,attributes]=part;
    if(!Object.hasOwn(svgShapeAttributes,tag)||!attributes||typeof attributes!=='object'||Array.isArray(attributes)){
      throw new Error('图标图形无效');
    }
    const fields=Object.entries(attributes).sort(([left],[right])=>left.localeCompare(right));
    if(!fields.length||fields.some(([name,entry])=>name==='fill'?tag!=='circle'||entry!=='currentColor':!svgGeometry(tag,name,entry))){
      throw new Error('图标图形属性无效');
    }
    return [tag,Object.fromEntries(fields)];
  });
  if(JSON.stringify(nodes).length>3500)throw new Error('图标定义过大');
  return {name:value.name,nodes};
}
