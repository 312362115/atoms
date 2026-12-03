import assert from 'node:assert/strict';
import {waitFor} from './harness.mjs';

const rows=frame=>frame.locator('[data-atoms-row]');
const field=(row,key)=>row.locator('[data-atoms-field="'+key+'"]');
const previewName='本地验收预算';
const materialName='验收物料';
const extraName='验收运杂';
const liveName='线上验收预算';
const format=amount=>new RegExp('[¥￥]\\s*'+amount.replace('.','\\.')+'(?![\\d.])');
const budgetRow=(name,category,quantity,unitPrice)=>({name,category,quantity,unitPrice});

export async function expectBudgetAmount(frame,amount){
  await frame.locator('[data-atoms-total]').filter({hasText:format(amount)}).waitFor();
}

async function expectSubtotal(row,amount){
  await row.filter({hasText:format(amount)}).waitFor();
}

async function expectCategory(frame,name,amount){
  await frame.locator('[data-atoms-category], li, tr').filter({hasText:name})
    .filter({hasText:format(amount)}).first().waitFor();
}

async function findRow(frame,name){
  const index=await waitFor(async()=>{
    const index=await rows(frame).evaluateAll((elements,expected)=>
      elements.findIndex(row=>row.querySelector('[data-atoms-field="name"]')?.value===expected),name);
    return index<0?false:index+1;
  },'预算行 '+name);
  return rows(frame).nth(index-1);
}

async function editRow(row,values){
  for(const [key,value] of Object.entries(values))await field(row,key).fill(value);
  await field(row,'unitPrice').press('Tab');
}

async function addRow(frame,values){
  const count=await rows(frame).count();
  await frame.locator('[data-atoms-add]').first().click();
  await rows(frame).nth(count).waitFor();
  const blank=await rows(frame).evaluateAll(elements=>
    elements.findIndex(row=>row.querySelector('[data-atoms-field="name"]')?.value===''));
  await editRow(rows(frame).nth(blank<0?count:blank),values);
}

async function invalidPrice(row,amount,frame){
  const price=field(row,'unitPrice');
  await price.fill('-1');
  await price.press('Tab');
  await row.locator('[data-atoms-field="unitPrice"][aria-invalid="true"]').or(
    row.getByText('请输入非负数，最多六位小数',{exact:true})).first().waitFor();
  await expectBudgetAmount(frame,amount);
}

async function budgetSnapshot(h,projectId,environment,expected){
  return waitFor(async()=>{
    const {rows:[snapshot]}=await h.pool.query(
      'SELECT revision,rows FROM app_data WHERE project_id=$1 AND environment=$2',[projectId,environment]);
    if(!snapshot||snapshot.rows.length!==expected.length)return false;
    return expected.every(row=>snapshot.rows.some(item=>Object.entries(row).every(([key,value])=>item[key]===value)))?snapshot:false;
  },environment+'预算自动保存到 PostgreSQL',15000);
}

export async function checkBudgetPreview(h,page,frame,projectId){
  const first=budgetRow(previewName,'场地组','2','30');
  const second=budgetRow(materialName,'物料组','3','20');
  await addRow(frame,first);
  await addRow(frame,second);
  await expectBudgetAmount(frame,'120.00');
  await expectSubtotal(await findRow(frame,previewName),'60.00');
  await expectSubtotal(await findRow(frame,materialName),'60.00');
  await budgetSnapshot(h,projectId,'preview',[first,second]);
  await page.setViewportSize({width:390,height:780});
  await page.getByRole('button',{name:'应用与源码',exact:true}).click();
  await (await findRow(frame,materialName)).locator('[data-atoms-delete]').click();
  await expectBudgetAmount(frame,'60.00');
  await budgetSnapshot(h,projectId,'preview',[first]);
  await addRow(frame,{...second,unitPrice:''});
  await expectBudgetAmount(frame,'60.00');
  const material=await findRow(frame,materialName);
  await invalidPrice(material,'60.00',frame);
  await editRow(material,second);
  await expectBudgetAmount(frame,'120.00');
  const saved=await budgetSnapshot(h,projectId,'preview',[first,second]);
  assert.equal(await frame.locator('body').evaluate(body=>body.scrollWidth<=window.innerWidth),true);
  await page.setViewportSize({width:1280,height:800});
  return {rowCount:saved.rows.length,revision:saved.revision,mobileDeleteTotal:'60.00',desktopTotal:'120.00',emptyAsZero:true,invalidKeptValue:true};
}

export async function checkBudgetCategories(h,frame,projectId){
  await expectCategory(frame,'场地组','60.00');
  await expectCategory(frame,'物料组','60.00');
  const first=budgetRow(previewName,'场地组','1','1.005');
  const second=budgetRow(materialName,'物料组','1','2.345');
  const extra=budgetRow(extraName,'','1','0.105');
  await editRow(await findRow(frame,previewName),first);
  await editRow(await findRow(frame,materialName),second);
  await addRow(frame,extra);
  for(const [name,amount] of [[previewName,'1.01'],[materialName,'2.35'],[extraName,'0.11']])
    await expectSubtotal(await findRow(frame,name),amount);
  await expectBudgetAmount(frame,'3.47');
  await expectCategory(frame,'场地组','1.01');
  await expectCategory(frame,'物料组','2.35');
  await expectCategory(frame,'未分类','0.11');
  await invalidPrice(await findRow(frame,previewName),'3.47',frame);
  const saved=await budgetSnapshot(h,projectId,'preview',[first,second,extra]);
  return {rowCount:saved.rows.length,revision:saved.revision,amounts:['1.01','2.35','0.11'],total:'3.47',categoriesMatch:true};
}

export async function checkPublishedBudget(h,live,frame,projectId){
  const original=budgetRow(liveName,'线上场地','2','30');
  const revised={...original,unitPrice:'35'};
  const temporary=budgetRow('线上待删除预算','临时','1','10');
  await addRow(frame,original);
  const inserted=await budgetSnapshot(h,projectId,'published',[original]);
  await editRow(await findRow(frame,liveName),revised);
  const edited=await budgetSnapshot(h,projectId,'published',[revised]);
  assert.equal(edited.rows[0].id,inserted.rows[0].id);
  await addRow(frame,temporary);
  await expectBudgetAmount(frame,'80.00');
  const added=await budgetSnapshot(h,projectId,'published',[revised,temporary]);
  await (await findRow(frame,temporary.name)).locator('[data-atoms-delete]').click();
  await expectBudgetAmount(frame,'70.00');
  const deleted=await budgetSnapshot(h,projectId,'published',[revised]);
  assert.equal(deleted.rows[0].id,inserted.rows[0].id);
  assert.ok(edited.revision>inserted.revision&&added.revision>edited.revision&&deleted.revision>added.revision);
  await live.reload();
  await expectBudgetAmount(frame,'70.00');
  assert.equal(await rows(frame).count(),1);
  return {rowCount:1,revision:deleted.revision,added:inserted.revision,edited:edited.revision,
    deleted:deleted.revision,reloadedTotal:'70.00'};
}
