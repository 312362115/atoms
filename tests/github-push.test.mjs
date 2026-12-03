import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import sharp from 'sharp';
import {githubFileChanges} from '../server/github-push.mjs';

const source=files=>({kind:'static',workspace:{profile:'static-web-v1',entries:{html:'index.html',frontend:'main.ts'},files}});
const blob={mode:'100644',type:'blob'};

test('GitHub preview includes binary additions and managed removals while preserving unrelated repository files',()=>{
  const before=source({'index.html':'<main></main>','main.ts':'export {};','old.md':'previous'});
  const after=source({'index.html':'<main></main>','main.ts':'export {};','image.png':'aW1hZ2U='});
  const remote=new Map([['index.html',blob],['main.ts',blob],['old.md',blob],['LICENSE',blob]]);
  const plan=githubFileChanges(before,after,remote);
  assert.deepEqual(plan.additions,[{path:'image.png',contents:'aW1hZ2U='}]);
  assert.deepEqual(plan.deletions,[{path:'old.md'}]);
  assert.deepEqual(plan.paths,[{path:'image.png',change:'added'},{path:'old.md',change:'removed'}]);
});

test('GitHub preview rejects colliding unmanaged paths and symlinks',()=>{
  const before=source({'index.html':'<main></main>','main.ts':'export {};'});
  const after=source({'index.html':'<main>new</main>','main.ts':'export {};','local.md':'not synchronized'});
  assert.throws(()=>githubFileChanges(before,after,new Map([['index.html',blob],['local.md',blob]])),{reason:'GITHUB_PUSH_PATH_CONFLICT'});
  assert.throws(()=>githubFileChanges(before,after,new Map([['index.html',{mode:'120000',type:'blob'}]])),{reason:'GITHUB_PUSH_PATH_CONFLICT'});
});

test('the first push for a legacy project seeds portable source with an explicit application manifest',()=>{
  const artifact={kind:'static',html:'<main>old project</main>',css:'',js:'export {};'};
  const plan=githubFileChanges(null,artifact,new Map([['README.md',blob]]));
  const files=Object.fromEntries(plan.additions.map(item=>[item.path,Buffer.from(item.contents,'base64').toString('utf8')]));
  assert.equal(files['index.html'],artifact.html);
  assert.equal(files['README.md'],undefined);
  assert.deepEqual(JSON.parse(files['atoms.workspace.json']),{kind:'static',profile:'static-web-v1',
    entries:{html:'index.html',frontend:'app.js',styles:'style.css',backend:null}});
});

test('visual assets are content addressed, reused when unchanged and removed when replaced',async()=>{
  const image=async background=>sharp({create:{width:8,height:6,channels:3,background}}).webp().toBuffer();
  const original=await image('#2b1c87'),replacement=await image('#82a354');
  const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
  const gitHash=bytes=>createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
  const originalPath='visual/assets/'+hash(original)+'.webp',replacementPath='visual/assets/'+hash(replacement)+'.webp';
  function snapshot(bytes,script='export {};'){
    return {...source({'index.html':'<main></main>','main.ts':script}),visualEdits:[{path:'/',selector:'#hero',changes:{image:hash(bytes)}}],
      visualAssets:{[hash(bytes)]:bytes.toString('base64')}};
  }
  const remote=new Map([['main.ts',blob],['atoms.workspace.json',blob],['index.html',blob],[originalPath,{...blob,sha:gitHash(original)}]]);
  const unchanged=githubFileChanges(snapshot(original),snapshot(original,'export const value = 2;'),remote);
  assert.deepEqual(unchanged.additions.map(item=>item.path),['main.ts']);
  const updated=githubFileChanges(snapshot(original),snapshot(replacement),remote);
  assert.deepEqual(updated.deletions,[{path:originalPath}]);
  assert.equal(updated.additions.find(item=>item.path===replacementPath).contents,replacement.toString('base64'));
  assert.deepEqual(JSON.parse(Buffer.from(updated.additions.find(item=>item.path==='atoms.workspace.json').contents,'base64')).visualAssets,
    [hash(replacement)]);
  remote.set(replacementPath,{...blob,sha:gitHash(original)});
  assert.throws(()=>githubFileChanges(snapshot(original),snapshot(replacement),remote),{reason:'GITHUB_PUSH_MEDIA_CONFLICT'});
});
