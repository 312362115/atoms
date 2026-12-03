import {strToU8,zipSync} from 'fflate';

const rel='http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const pkg='http://schemas.openxmlformats.org/package/2006/relationships';
const types='http://schemas.openxmlformats.org/package/2006/content-types';
const word='http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const sheet='http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const slides='http://schemas.openxmlformats.org/presentationml/2006/main';
const drawing='http://schemas.openxmlformats.org/drawingml/2006/main';
const escape=value=>value.replace(/[&<>"']/g,symbol=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[symbol]));
const contentTypes=items=>`<Types xmlns="${types}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>${items.map(([path,type])=>
    `<Override PartName="/${path}" ContentType="application/vnd.openxmlformats-officedocument.${type}+xml"/>`).join('')}</Types>`;
const relationships=items=>`<Relationships xmlns="${pkg}">${items.map(([id,type,target])=>
  `<Relationship Id="${id}" Type="${rel}/${type}" Target="${target}"/>`).join('')}</Relationships>`;
const archive=files=>Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([path,xml])=>[path,strToU8(xml)]))));

export function testPdf(...pages){
  const objects=new Map([[1,'<< /Type /Catalog /Pages 2 0 R >>'],
    [2,'<< /Type /Pages /Kids ['+pages.map((_,i)=>(4+i*2)+' 0 R').join(' ')+'] /Count '+pages.length+' >>'],
    [3,'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']]);
  pages.forEach((text,i)=>{
    const page=4+i*2;
    objects.set(page,`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${page+1} 0 R >>`);
    const stream='BT /F1 14 Tf 48 680 Td ('+text.replace(/[\\()]/g,'\\$&')+') Tj ET\n';
    objects.set(page+1,`<< /Length ${Buffer.byteLength(stream,'ascii')} >>\nstream\n${stream}endstream`);
  });
  let content='%PDF-1.4\n';
  const offsets=['0000000000 65535 f '];
  for(const [id,value] of objects){
    offsets.push(String(Buffer.byteLength(content,'ascii')).padStart(10,'0')+' 00000 n ');
    content+=`${id} 0 obj\n${value}\nendobj\n`;
  }
  const start=Buffer.byteLength(content,'ascii');
  return Buffer.from(content+`xref\n0 ${offsets.length}\n${offsets.join('\n')}\ntrailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`,'ascii');
}

export function testDocx(text){
  return archive({
    '[Content_Types].xml':contentTypes([['word/document.xml','wordprocessingml.document.main']]),
    '_rels/.rels':relationships([['rId1','officeDocument','word/document.xml']]),
    'word/document.xml':`<w:document xmlns:w="${word}"><w:body><w:p><w:r><w:t>${escape(text)}</w:t></w:r></w:p></w:body></w:document>`,
  });
}

export function testXlsx(text){
  return archive({
    '[Content_Types].xml':contentTypes([['xl/workbook.xml','spreadsheetml.sheet.main'],['xl/worksheets/sheet1.xml','spreadsheetml.worksheet']]),
    '_rels/.rels':relationships([['rId1','officeDocument','xl/workbook.xml']]),
    'xl/workbook.xml':`<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name="费用明细" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels':relationships([['rId1','worksheet','worksheets/sheet1.xml']]),
    'xl/worksheets/sheet1.xml':`<worksheet xmlns="${sheet}"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${escape(text)}</t></is></c><c r="B1"><v>713</v></c></row></sheetData></worksheet>`,
  });
}

export function testPptx(text){
  return archive({
    '[Content_Types].xml':contentTypes([['ppt/presentation.xml','presentationml.presentation.main'],['ppt/slides/slide1.xml','presentationml.slide']]),
    '_rels/.rels':relationships([['rId1','officeDocument','ppt/presentation.xml']]),
    'ppt/presentation.xml':`<p:presentation xmlns:p="${slides}" xmlns:r="${rel}"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels':relationships([['rId1','slide','slides/slide1.xml']]),
    'ppt/slides/slide1.xml':`<p:sld xmlns:p="${slides}" xmlns:a="${drawing}"><p:cSld><p:spTree><p:sp>
      <p:txBody><a:bodyPr/><a:p><a:r><a:t>${escape(text)}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
  });
}
