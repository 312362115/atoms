import assert from 'node:assert/strict';
import {test} from 'node:test';
import {checkedApplicationRows,storedApplicationRows,visibleApplicationRows} from '../server/application-data.mjs';
import {normalizeDataTables} from '../server/workspace-contract.mjs';

const original={id:'supply-1',collection:'inventory',data:{title:'展板',note:'备注',sku:'001'}};
const originalSchema=normalizeDataTables('data',{inventory:[
  {name:'title',type:'string',required:true},{name:'note',type:'string'},{name:'sku',type:'string',unique:true},
]});

test('rename and field removal switch the visible schema without changing stored keys',()=>{
  const renamed=normalizeDataTables('data',{inventory:[
    {name:'label',key:'title',type:'string',required:true},{name:'sku',type:'string',unique:true},
    {name:'stock',type:'integer',required:true,default:3},
  ]});
  const visible=visibleApplicationRows('data',[original],renamed);
  assert.deepEqual(visible[0].data,{label:'展板',sku:'001',stock:3});
  const saved=storedApplicationRows('data',[{...visible[0],data:{...visible[0].data,label:'新版展板'}}],[original],renamed);
  assert.deepEqual(saved[0].data,{title:'新版展板',note:'备注',sku:'001',stock:3});
  assert.deepEqual(visibleApplicationRows('data',saved,originalSchema)[0].data,{title:'新版展板',note:'备注',sku:'001'});
});

test('validation defaults missing fields and rejects incompatible values and duplicate updates',()=>{
  const tables=normalizeDataTables('data',{inventory:[{name:'value',type:'integer',required:true,unique:true,default:1}]});
  const blank={id:'missing',collection:'inventory',data:{}};
  assert.equal(checkedApplicationRows('data',[blank],tables)[0].data.value,1);
  assert.throws(()=>checkedApplicationRows('data',[blank,{...blank,id:'other'}],tables),{reason:'DATA_TABLE_FIELD_UNIQUE'});
  assert.throws(()=>checkedApplicationRows('data',[{...blank,data:{value:'1'}}],tables),{reason:'DATA_TABLE_FIELD_TYPE'});
  assert.throws(()=>checkedApplicationRows('data',[{...blank,data:{unknown:true}}],tables),{reason:'DATA_TABLE_FIELD_UNKNOWN'});
  assert.throws(()=>normalizeDataTables('data',{inventory:[{name:'value',type:'integer',default:'1'}]}),/默认值/);
  assert.throws(()=>normalizeDataTables('budget',tables),/全栈/);
});
