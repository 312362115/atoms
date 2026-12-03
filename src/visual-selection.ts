export type VisualSelection={path:string;selector:string;tag:string;text:string|null;originalText:string|null;saved:boolean;alt?:string|null};

export function selectionForPreview(value:VisualSelection):boolean{
  return typeof value.path==='string'&&value.path.length<=120&&typeof value.selector==='string'&&value.selector.length<=280&&
    /^[\w:()# >-]+$/.test(value.selector)&&typeof value.tag==='string'&&/^[a-z][a-z0-9-]{0,31}$/.test(value.tag)&&
    (value.text===null||typeof value.text==='string'&&value.text.length<=360)&&
    (value.originalText===null||typeof value.originalText==='string'&&value.originalText.length<=360)&&typeof value.saved==='boolean'&&
    (value.alt==null||typeof value.alt==='string'&&value.alt.length<=360);
}
