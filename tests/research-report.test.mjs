import assert from 'node:assert/strict';
import test from 'node:test';
import {createResearchEvidence,researchMarkdown,validateResearchReport} from '../server/research-report.mjs';

const searchTool={researchInfo:{connector:'经授权检索',toolName:'search_web',web:true}};

test('report citations can only resolve to selected files or observed tool sources',()=>{
  const registry=createResearchEvidence([{id:'requirements',name:'需求说明',content:'明确审批人。'}]);
  const added=registry.collect(searchTool,JSON.stringify({results:[
    {url:'https://example.invalid/guide?token=hidden&lang=zh',title:'审批指南',snippet:'指定审批人。'},
    {url:'javascript:alert(0)',title:'不可链接',snippet:'舍弃不适用的地址。'},
    {url:'https://user:password@example.invalid/private',title:'认证地址',snippet:'舍弃含有用户信息的地址。'},
  ]}),{});
  assert.deepEqual(added.map(({id,url})=>({id,url})),[{id:'S2',url:'https://example.invalid/guide?lang=zh'}]);
  const draft={title:'审批报告',summary:{text:'明确角色。',sources:['S1']},
    sections:[{heading:'建议',paragraphs:[{text:'指定审批人。',sources:['S2']}]}],limitations:[]};
  const report=validateResearchReport(draft,registry.sources);
  assert.match(researchMarkdown(report),/\[S2\] 审批指南 <https:\/\/example.invalid\/guide\?lang=zh>/);
  assert.throws(()=>validateResearchReport({...draft,summary:{...draft.summary,sources:['S99']}},registry.sources),
    error=>error.reason==='RESEARCH_REPORT_INVALID');
});

test('an empty annotated search response supplies no citation',()=>{
  const registry=createResearchEvidence();
  assert.deepEqual(registry.collect(searchTool,JSON.stringify({results:[]}),{}),[]);
  assert.deepEqual(registry.sources,[]);
});
