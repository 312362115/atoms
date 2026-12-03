import assert from 'node:assert/strict';
import {test} from 'node:test';
import {planDataChange,validateDataChange} from '../server/project-data.mjs';

test('management import preserves existing records when the backend reorders JSON fields',()=>{
  const original={id:'original',collection:'purchases',data:{title:'existing',verified:true}};
  const plan=planDataChange('data',[original],{collection:'purchases',action:'import',
    csv:'id,data\r\nadded,"{""title"":""new""}"\r\n'});
  const saved=[{...original,data:{verified:true,title:'existing'}},{...plan.rows[1],data:{title:'normalized'}}];
  assert.deepEqual(validateDataChange('data',plan,{rows:saved}),saved);
  assert.throws(()=>validateDataChange('data',plan,{rows:[{...original,data:{title:'changed'}},saved[1]]}),
    {reason:'DATA_UNEXPECTED_CHANGES'});
});

test('management import is rejected as a whole if IDs repeat or column titles are invalid',()=>{
  const original={id:'repeated',collection:'purchases',data:{title:'existing'}};
  const plan=csv=>planDataChange('data',[original],{collection:'purchases',action:'import',csv});
  assert.throws(()=>plan('id,data,id\nrow,{},row\n'),{reason:'DATA_CSV_HEADERS'});
  assert.throws(()=>plan('id,data\nrepeated,{}\n'),{status:422});
  assert.deepEqual(original.data,{title:'existing'});
});
