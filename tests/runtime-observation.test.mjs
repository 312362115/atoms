import test from 'node:test';
import assert from 'node:assert/strict';
import {runtimeOutcome} from '../server/runtime-observation.mjs';

test('runtime observations separate invalid application results, expected rejections and opaque server failures',()=>{
  assert.deepEqual(runtimeOutcome(200),{kind:'ok',code:null});
  assert.deepEqual(runtimeOutcome(422,'APP_ROUTE_INPUT_INVALID'),{kind:'rejected',code:'HTTP_422'});
  assert.deepEqual(runtimeOutcome(409,'RELEASE_CHANGED'),{kind:'rejected',code:'RELEASE_CHANGED'});
  assert.deepEqual(runtimeOutcome(422,'APP_ROUTE_RESULT_INVALID'),{kind:'failure',code:'APP_ROUTE_RESULT_INVALID'});
  assert.deepEqual(runtimeOutcome(429,'APP_RUNTIME_CAPACITY'),{kind:'failure',code:'APP_RUNTIME_CAPACITY'});
  assert.deepEqual(runtimeOutcome(500,'UNTRUSTED_PRIVATE_DETAIL'),{kind:'failure',code:'HTTP_500'});
});
