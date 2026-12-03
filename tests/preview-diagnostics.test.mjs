import assert from 'node:assert/strict';
import test from 'node:test';
import {diagnosticEntries,diagnosticReport,redactDiagnostic} from '../server/preview-diagnostics.mjs';

test('preview diagnostics redact credential fields, raw URL parameters and embedded media',()=>{
  const original=`assets https://user:local-pass@example.invalid/frames/c8cdafde-12ee-46bc-b691-dd227d6235af?id=private-query#private-hash
Authorization: Basic fixture-credentials
{"Cookie":"example-session=private-cookie"}
api_key=private-api-key password='private-password'
sending data:image/png;base64,AAAA delivery to sample@example.invalid`;
  const redacted=redactDiagnostic(original);
  for(const value of ['local-pass','private-query','private-hash','fixture-credentials','private-cookie','private-api-key','private-password',
    'c8cdafde-12ee-46bc-b691-dd227d6235af','AAAA','sample@example.invalid'])assert.ok(!redacted.includes(value));
  assert.match(redacted,/assets https:\/\/example\.invalid\/frames\//);
  assert.match(redacted,/\[媒体数据\]/);
});

test('diagnostics carry only validated levels, categories, and bounded positions',()=>{
  const note={level:'error',source:'exception',message:'  Failed\n to open  ',line:8,column:-1,credentials:'ignored'};
  assert.deepEqual(diagnosticEntries([note,{...note,level:'custom'}]),[{level:'error',source:'exception',message:'Failed to open',line:8}]);
  assert.equal(diagnosticReport({stage:'unknown',entries:[note]},'/'),null);
  assert.equal(diagnosticEntries(Array(40).fill(note)).length,8);
});
