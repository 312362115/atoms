import assert from 'node:assert/strict';
import test from 'node:test';
import {githubSource,githubSourceClient} from '../server/github-source.mjs';

const revision='ab'.repeat(20);

test('GitHub import accepts repository names and branch paths, and rejects ambiguous or non-GitHub addresses',()=>{
  assert.deepEqual(githubSource('https://GitHub.com/Example/Checkout.git/','更新/验收'),
    {owner:'Example',name:'Checkout',ref:'更新/验收',tracking:true});
  assert.deepEqual(githubSource('example/checkout',revision.toUpperCase()),{owner:'example',name:'checkout',ref:revision,tracking:false});
  for(const address of ['https://github.com@localhost/example/checkout','https://github.com/example/x/../checkout',
    'https://github.com/example%2Fcheckout','https://github.com/example/checkout?token=redacted','http://github.com/example/checkout']){
    assert.throws(()=>githubSource(address,''),{reason:'GITHUB_SOURCE_INVALID'});
  }
  for(const ref of ['../main','head//work','foo.lock','refs/@{mine}','a\\b'])assert.throws(()=>githubSource('example/checkout',ref),
    {reason:'GITHUB_SOURCE_INVALID'});
});

test('GitHub import refuses an archive redirect off the expected host, repository, or commit',async()=>{
  for(const location of ['https://127.0.0.1/example/checkout/legacy.zip/'+revision,
    'https://codeload.github.com/another/repository/legacy.zip/'+revision,
    'https://codeload.github.com/example/checkout/legacy.zip/main']){
    const requests=[];
    const responses=[Response.json({id:11,private:false,full_name:'example/checkout',default_branch:'main'}),
      new Response(revision),new Response(null,{status:302,headers:{Location:location}})];
    const client=githubSourceClient({env:{ATOMS_GITHUB_READ_REPOSITORIES:'example/approved',ATOMS_GITHUB_READ_TOKEN:'synthetic-token'},
      request:async(url,options)=>{requests.push({url,options});return responses.shift();}});
    await assert.rejects(client.download(githubSource('example/checkout','')),{reason:'GITHUB_RESPONSE_INVALID'});
    assert.equal(requests.length,3);
    assert.ok(requests.every(({options})=>options.redirect==='manual'&&!options.headers.Authorization));
  }
});
