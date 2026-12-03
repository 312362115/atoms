import assert from 'node:assert/strict';
import {test} from 'node:test';
import {changeDetail,versionChanges} from '../server/version-compare.mjs';

const app=(files,fields={})=>({kind:'data',workspace:{files,profile:'node-web-v1',...fields}});

test('version comparison identifies exact renames, additions, removals and application config',()=>{
  const from=app({'src/old.js':'export const same=1;','src/removed.js':'removed','index.html':'<main>before</main>'});
  const to=app({'src/new.js':'export const same=1;','src/added.js':'added','index.html':'<main>after</main>'},
    {routes:[{method:'GET',path:'/summary'}]});
  const items=versionChanges(from,to);
  assert.equal(items.find(item=>item.name==='src/new.js').change,'renamed');
  assert.equal(items.find(item=>item.name==='src/new.js').before.path,'src/old.js');
  assert.equal(items.find(item=>item.name==='src/removed.js').change,'removed');
  assert.equal(items.find(item=>item.name==='src/added.js').change,'added');
  assert.equal(items.find(item=>item.key==='config:routes').group,'config');
  const diff=changeDetail(items.find(item=>item.name==='index.html'));
  assert.deepEqual(diff.hunks[0].lines.filter(line=>line.operation!=='\\').map(line=>[line.operation,line.old,line.new]),
    [['-',1,null],['+',null,1]]);
});

test('version comparison does not guess ambiguous moves or return base64 media',()=>{
  const from=app({'src/one.js':'same','src/two.js':'same','assets/photo.png':'YQ=='});
  const to=app({'src/different.js':'same','assets/photo.png':'YWI='});
  const items=versionChanges(from,to);
  assert.ok(items.every(item=>item.change!=='renamed'));
  const detail=changeDetail(items.find(item=>item.name==='assets/photo.png'));
  assert.equal(detail.status,'binary');
  assert.equal(detail.before.bytes,1);
  assert.equal(detail.after.bytes,2);
  assert.ok(!JSON.stringify(detail).includes('YWI='));
});

test('a large file yields metadata instead of an unbounded inline comparison',()=>{
  const old={kind:'static',html:'<main>v1</main>',css:'',js:'a'.repeat(320000),backend:''};
  const next={...old,js:'b'.repeat(320000)};
  const [change]=versionChanges(old,next);
  assert.equal(change.name,'app.js');
  assert.equal(changeDetail(change).status,'large');
  assert.deepEqual(versionChanges(old,old),[]);
});
