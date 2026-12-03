import assert from 'node:assert/strict';
import test from 'node:test';
import {hostedLabel} from '../server/hosted-addresses.mjs';

test('editable hosted labels accept DNS-safe names and preserve built-in routing namespaces',()=>{
  for(const label of ['budget-tool','123456','a'.repeat(30)])assert.equal(hostedLabel(label),true);
  for(const label of ['short','a'.repeat(31),'-first','last-','含中文短名','bad_label','A12345','preview','xn--testname',
    'p-575ff801-c99a-41a9-90a1-4be5f42cec2f','example.com','https://budget','budget:443',null])assert.equal(hostedLabel(label),false);
});
