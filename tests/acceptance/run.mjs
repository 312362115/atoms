import { createHarness } from './harness.mjs';
import { mainFlow, realTemperature, recovery, taskControls } from './flow.mjs';
import { realAgent } from './real-agent.mjs';

const [mode, target='all'] = process.argv.slice(2);
let harness;
try {
  if (!['fixture','real'].includes(mode) || (mode==='fixture'&&!['all','flow','budget','recovery','controls'].includes(target)) ||
      (mode==='real' && !['all','flow','agent','workspace'].includes(target))) {
    throw new Error('用法：run.mjs fixture [all|flow|budget|recovery|controls] 或 run.mjs real [all|flow|agent|workspace]');
  }
  harness=await createHarness(mode);
  if (['all','flow','budget'].includes(target))await mainFlow(harness,{fixtureBudgetContract:target==='budget'});
  if (mode==='real'&&['all','flow'].includes(target))await realTemperature(harness);
  if (mode==='real'&&['agent','workspace'].includes(target))await realAgent(harness,{workspaceRequired:target==='workspace'});
  if (mode==='fixture' && (target==='all'||target==='recovery')) await recovery(harness);
  if (mode==='fixture' && (target==='all'||target==='controls')) await taskControls(harness);
  const notCovered=['production-host-https','full-production-isolation','capacity','disaster-recovery'];
  if (mode==='fixture') notCovered.push('real-model');
  if (harness.provider!=='runsc') notCovered.push('runsc');
  const path=await harness.record({status:'passed',checks:harness.events,notCovered});
  console.log(mode+' 验收通过。脱敏记录：'+path);
} catch(error) {
  let message=String(error.message || '验收中断');
  for (const value of [harness?.credential.username,harness?.credential.password,process.env.OPENAI_API_KEY,process.env.ATOMS_TEST_DATABASE_URL]) {
    if (value) message=message.replaceAll(value,'[redacted]');
  }
  if (harness) {
    const path=await harness.record({status:'failed',checks:harness.events,error:message}).catch(()=>null);
    if (path) console.error('验收未通过。脱敏记录：'+path);
  }
  console.error(message);
  process.exitCode=1;
} finally {
  try { await harness?.destroy(); }
  catch {
    console.error('验收资源清理失败，请检查本机独立验收进程和数据库。');
    process.exitCode=1;
  }
}
