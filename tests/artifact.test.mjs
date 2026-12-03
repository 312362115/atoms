import test from 'node:test';
import assert from 'node:assert/strict';
import { applicationPage, artifactDigest, budgetRows, documentFor, pack, pagePaths, patchArtifactSource, restoreArtifact, sealWorkspace } from '../server/artifact.mjs';
import {applyModelResult} from '../server/model-workspace.mjs';

test('preview drops active HTML boundaries and external attributes', () => {
  const artifact = pack({
    kind:'static',
    html:'<main onclick="f()"><h1>预算</h1><iframe src="https://example.invalid"></iframe><input formaction="/api/session" name="price"></main>',
    css:'main{color:black}',
    js:'document.querySelector("h1").textContent="Budget";',
  });
  assert.equal(artifact.html, '<main><h1>预算</h1><input name="price"></main>');
  assert.match(documentFor(artifact,'test-channel'), /connect-src 'none'/);
  assert.throws(() => pack({...artifact,js:'</script><script>0'}),/非法文档边界/);
});

test('budget contract rejects duplicate IDs and invalid values before a write', () => {
  const row={id:'venue',name:'场地',category:'活动',quantity:'2',unitPrice:'30.125'};
  assert.deepEqual(budgetRows([row]),[row]);
  for (const rows of [[null],[row,row],[{...row,quantity:'-1'}],[{...row,unitPrice:'1.1234567'}]]) {
    assert.throws(() => budgetRows(rows),error=>error.status===422);
  }
});

const workspace={kind:'static',workspace:{profile:'static-web-v1',entries:{html:'index.html',frontend:'src/app.ts'},
  files:{'index.html':'<main>主页</main>','src/app.ts':'import "./helper";','src/helper.ts':'export const label="主页";'}}};

test('workspace changes preserve entrypoint and path invariants',()=>{
  const resized=patchArtifactSource(workspace,{'src/new.ts':'export const label="改版";'});
  assert.equal(resized.workspace.files['src/new.ts'],'export const label="改版";');
  assert.throws(()=>patchArtifactSource(workspace,{'../escape.ts':'export {};'}),/文件名或文本格式无效/);
  assert.throws(()=>patchArtifactSource(workspace,{'src/app.ts':null}),/入口不存在/);
  assert.throws(()=>patchArtifactSource(workspace,{'src/APP.ts':'export {};'}),/大小写/);
  assert.throws(()=>patchArtifactSource(workspace,{'src/app.ts/child.ts':'export {};'}),/文件与目录重名/);
  assert.throws(()=>patchArtifactSource(workspace,{'large.ts':'x'.repeat(2*1024*1024)}),/超过 2 MiB/);
});

test('incremental source and manifest changes apply to the same snapshot',()=>{
  const landing={html:'index.html',frontend:'src/app.ts'};
  const original=pack({...workspace,workspace:{...workspace.workspace,pages:{'/details':landing,'/unrelated':landing}}});
  const updated=applyModelResult({changes:{files:{'src/app.ts':null,'src/home.ts':'export const title="新首页";'},
    entries:{frontend:'src/home.ts'},pages:{'/details':null,'/report':{...landing,frontend:'src/home.ts'},
      '/unrelated':{...landing,frontend:'src/helper.ts'}}}},original);
  assert.equal(updated.workspace.entries.frontend,'src/home.ts');
  assert.equal(updated.workspace.files['src/app.ts'],undefined);
  assert.equal(updated.workspace.files['src/helper.ts'],original.workspace.files['src/helper.ts']);
  assert.deepEqual(Object.keys(updated.workspace.pages),['/report','/unrelated']);
  assert.equal(original.workspace.entries.frontend,'src/app.ts');
  assert.equal(original.workspace.pages['/details'].frontend,'src/app.ts');
  assert.throws(()=>applyModelResult({changes:{files:{'src/app.ts':null}}},original),
    error=>error.reason==='MODEL_SOURCE_CHANGES_INVALID');
  assert.throws(()=>applyModelResult({changes:{files:{'src/app.ts':null}}},null),
    error=>error.reason==='MODEL_SOURCE_CHANGES_INVALID');
});

test('sealed workspace checksum includes source, output, and compiler image',()=>{
  const output={js:'(() => {})();',css:'',backend:''};
  const toolchain={compiler:'esbuild@0.28.2',runtime:'22.1.0',react:'19.3.1',image:'sha256:'+'a'.repeat(64)};
  const sealed=sealWorkspace(workspace,output,toolchain);
  assert.equal(artifactDigest(sealed),artifactDigest(restoreArtifact(JSON.parse(JSON.stringify(sealed)))));
  const edited=sealWorkspace(patchArtifactSource(workspace,{'src/helper.ts':'export const label="改版";'}),output,toolchain);
  assert.notEqual(artifactDigest(sealed),artifactDigest(edited));
  assert.notEqual(artifactDigest(sealed),artifactDigest(sealWorkspace(workspace,output,{...toolchain,image:'sha256:'+'b'.repeat(64)})));
  assert.throws(()=>sealWorkspace(workspace,{...output,js:'</script>'},toolchain),/非法文档边界/);
});

test('declared pages are sealed and navigation cannot target undeclared routes',()=>{
  const sources={...workspace,workspace:{...workspace.workspace,pages:{'/reports':{html:'reports.html',frontend:'src/app.ts'}},
    files:{...workspace.workspace.files,'index.html':'<main><a href="/reports">报表</a><a href="/unknown">未知</a></main>',
      'reports.html':'<main>报表内容</main>'}}};
  const toolchain={compiler:'esbuild@0.28.2',runtime:'22.1.0',react:'19.3.1',image:'sha256:'+'a'.repeat(64)};
  const output={js:';',css:'',backend:'',pages:{'/reports':{js:';',css:''}}};
  const version=sealWorkspace(sources,output,toolchain);
  assert.deepEqual(pagePaths(version),['/','/reports']);
  assert.match(version.html,/href="\/reports"/);
  assert.doesNotMatch(version.html,/href="\/unknown"/);
  assert.match(applicationPage(version,'/reports').html,/报表内容/);
  assert.throws(()=>applicationPage(version,'/unknown'),error=>error.status===404);
  assert.equal(artifactDigest(restoreArtifact(JSON.parse(JSON.stringify(version)))),artifactDigest(version));
  assert.notEqual(artifactDigest({...version,pages:{'/reports':{html:'<main>已改变</main>',js:';',css:''}}}),artifactDigest(version));
  assert.throws(()=>pack({...sources,workspace:{...sources.workspace,pages:{'/api/sessions':sources.workspace.pages['/reports']}}}),/非保留路径/);
});

test('reopening an old version preserves the sealed markup and its digest',()=>{
  const sources=structuredClone(workspace);
  sources.workspace.files['index.html']='<main>主页</main><svg viewBox="0 0 24 24"><path d="M0 0 L8 8"/></svg>';
  const output={js:';',css:'',backend:''};
  const toolchain={compiler:'esbuild@0.28.2',runtime:'22.1.0',react:'19.3.1',image:'sha256:'+'a'.repeat(64)};
  const built=sealWorkspace(sources,output,toolchain);
  assert.match(built.html,/<svg viewBox="0 0 24 24">/);
  const olderVersion={...built,html:'<main>主页</main>'};
  const restored=restoreArtifact(olderVersion);
  assert.equal(restored.html,olderVersion.html);
  assert.equal(artifactDigest(restored),artifactDigest(olderVersion));
});

test('workspace HTML embeds local media using each page entry as its base and keeps external links blocked',()=>{
  const sources=structuredClone(workspace);
  sources.workspace.files['index.html']='<main><img src="images/logo.png?v=1"><img src="https://workspace.invalid/images/logo.png"><img src="//untrusted.invalid/logo.png"></main>';
  sources.workspace.files['reports/index.html']='<main><img src="../images/logo.png"><video poster="/images/logo.png"><source src="../images/sample.webm"></video></main>';
  sources.workspace.files['images/logo.png']='aW1hZ2U=';
  sources.workspace.files['images/sample.webm']='dmlkZW8=';
  sources.workspace.pages={'/reports':{html:'reports/index.html',frontend:'src/app.ts'}};
  const output={js:';',css:'',backend:'',pages:{'/reports':{js:';',css:''}}};
  const toolchain={compiler:'esbuild@0.28.2',runtime:'22.1.0',react:'19.3.1',image:'sha256:'+'a'.repeat(64)};
  const sealed=sealWorkspace(sources,output,toolchain);
  assert.equal(sealed.html,'<main><img src="data:image/png;base64,aW1hZ2U="><img><img></main>');
  assert.match(sealed.pages['/reports'].html,/<video poster="data:image\/png;base64,aW1hZ2U="><source src="data:video\/webm;base64,dmlkZW8="/);
  assert.equal(artifactDigest(restoreArtifact(sealed)),artifactDigest(sealed));
});
