import test from 'node:test';
import assert from 'node:assert/strict';
import {domainConfig,domainName,evaluateDomainDNS} from '../server/project-domains.mjs';

test('custom domain input accepts IDNs and restricts connections to configured fixed ingress addresses',()=>{
  assert.equal(domainName(' WWW.Example.COM. '),'www.example.com');
  assert.equal(domainName('例子.example'),'xn--fsqu00a.example');
  for(const name of ['127.0.0.1','https://example.com','a@example.com','example.com:8443','*.example.com','-no.example']){
    assert.equal(domainName(name),null);
  }
  assert.throws(()=>domainConfig({ATOMS_CUSTOM_DOMAIN_INGRESS:'https://arbitrary.example',ATOMS_CUSTOM_DOMAIN_CNAME:'ingress.example'}));
  const config=domainConfig({ATOMS_CUSTOM_DOMAIN_INGRESS:'https://[::1]:8443',ATOMS_CUSTOM_DOMAIN_ADDRESSES:'127.0.0.1,::1'});
  assert.equal(config.address,'::1');
  assert.equal(config.ingressPort,8443);
});

test('domain DNS verification requires ownership and all resolved addresses to match the intended gateway',async()=>{
  const row={hostname:'budget.private.example',routing:'address',proof:'binding'};
  const config={addresses:['192.0.2.10','2001:db8::1'],resolver:{
    resolveTxt:async()=>[['atoms-domain=','binding']],resolve4:async()=>['192.0.2.10'],resolve6:async()=>['2001:0db8:0:0::1'],
  }};
  assert.equal(await evaluateDomainDNS(config,row),null);
  config.resolver.resolve4=async()=>['192.0.2.10','192.0.2.11'];
  assert.equal(await evaluateDomainDNS(config,row),'routing');
  config.resolver.resolveTxt=async()=>[['atoms-domain=someone-else']];
  assert.equal(await evaluateDomainDNS(config,row),'ownership');
  config.resolver.resolveTxt=async()=>{throw Object.assign(new Error('resolver down'),{code:'ESERVFAIL'});};
  assert.equal(await evaluateDomainDNS(config,row),'resolver');
});
