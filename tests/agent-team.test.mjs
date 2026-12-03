import assert from 'node:assert/strict';
import test from 'node:test';
import {agentMentions,suggestedAgents} from '../server/agent-team.mjs';
import {taskTeam} from '../server/team-selection.mjs';

test('Agent mentions respect user text boundaries, team mode, and deduplication',()=>{
  const prompt='从 sample@alex.example 获取联系人，交给 @Emma 和 @Bob。请 @emma 汇总。';
  assert.deepEqual(agentMentions(prompt),['emma','bob']);
  assert.equal(taskTeam('engineer','按采购类别排序'),null);
  assert.throws(()=>taskTeam('engineer',prompt),error=>error.reason==='TEAM_MODE_REQUIRED');
  assert.deepEqual(taskTeam(undefined,'请 @Alex 构建', {mode:'team',mentions:['emma']}),{mode:'team',mentions:['alex']});
  assert.deepEqual(suggestedAgents(['alex','bob','bob','unknown','emma']),['bob','emma']);
});
