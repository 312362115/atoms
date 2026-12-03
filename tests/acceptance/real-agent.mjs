import assert from 'node:assert/strict';
import {login,realModelEnvironment,stop} from './flow.mjs';
import {waitFor} from './harness.mjs';
import {modelConfig} from '../../server/model-config.mjs';

async function reached(h,id,expected){
  const row=await waitFor(async()=>{
    const {rows:[task]}=await h.pool.query('SELECT phase,output_version,error_code,plan FROM tasks WHERE id=$1',[id]);
    return task&&(task.phase===expected||['succeeded','failed','cancelled'].includes(task.phase))?task:false;
  },'真实 Agent '+expected,240000);
  assert.equal(row.phase,expected,row.error_code||'真实 Agent 未进入目标阶段');
  return row;
}

async function submit(page,suffix,action){
  const awaiting=page.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname.endsWith(suffix));
  await action();
  const response=await awaiting;
  assert.equal(response.status(),202);
  return response.json();
}

export async function realAgent(h,{workspaceRequired=false}={}){
  assert.equal(h.mode,'real');
  const provider=modelConfig();
  assert.ok(provider,'真实模型配置缺失');
  const worker=await h.worker(realModelEnvironment());
  const desktop=await h.browser.newPage({viewport:{width:1440,height:900}});
  desktop.setDefaultTimeout(18000);
  let live;
  try {
    desktop.on('dialog',dialog=>void dialog.accept());
    await desktop.goto(h.origin);
    await login(desktop,h.credential);
    await desktop.getByRole('button',{name:'试试活动预算台'}).click();
    if(workspaceRequired){
      const input=desktop.getByLabel('描述你的应用');
      await input.fill(await input.inputValue()+' 交付可编译的多文件工作区，前端组件和后端规则各自通过相对导入拆成独立文件。');
    }
    await desktop.getByRole('combobox',{name:'构建方式'}).selectOption('plan');
    const source=await submit(desktop,'/api/projects',()=>desktop.getByRole('button',{name:'开始构建'}).click());
    const planned=await reached(h,source.taskId,'awaiting_approval');
    assert.ok(planned.plan?.steps?.length);
    assert.equal(planned.output_version,null);
    await desktop.reload();
    await desktop.getByRole('region',{name:'构建计划'}).waitFor();
    if(planned.plan.questions.length)await desktop.getByLabel('补充或修改计划').fill(
      '做单工作区活动预算工具，人民币按行舍入，场地和物料是普通分类，使用应用的持久化数据，不接外部服务。其余按你的计划执行。',
    );
    await submit(desktop,'/plan',()=>desktop.getByRole('button',{name:'确认并构建'}).click());
    const version=await reached(h,source.taskId,'succeeded');
    const {rows:modelCalls}=await h.pool.query(`SELECT 'plan' AS stage, model, state, response_hash, (provider_request_id<>'') AS has_provider_id
      FROM agent_plan_calls WHERE task_id=$1 UNION ALL
      SELECT 'build',model,state,response_hash,(provider_request_id<>'') FROM model_calls WHERE task_id=$1 UNION ALL
      SELECT 'repair',model,state,response_hash,(provider_request_id<>'') FROM agent_repair_calls WHERE task_id=$1`,[source.taskId]);
    assert.ok(modelCalls.some(call=>call.stage==='plan')&&modelCalls.some(call=>call.stage==='build'));
    assert.ok(modelCalls.every(call=>call.model===provider.model&&call.state==='completed'&&call.response_hash?.length===64));
    let workspaceProof;
    if(workspaceRequired){
      const {rows:[{workspace,toolchain}]}=await h.pool.query(
        "SELECT artifact->'workspace' AS workspace,artifact->'toolchain' AS toolchain FROM versions WHERE id=$1",[version.output_version]);
      assert.equal(workspace?.profile,'node-web-v1','模型须交付实际构建的多文件工作区');
      assert.ok(Object.keys(workspace.files).length>=5,'工作区须包含拆分后的源文件');
      assert.match(toolchain?.image||'',/^sha256:[a-f0-9]{64}$/);
      workspaceProof={profile:workspace.profile,sourceFiles:Object.keys(workspace.files).length,compiler:toolchain.compiler,image:toolchain.image};
    }
    const preview=desktop.frameLocator('iframe[title="应用预览"]');
    await preview.locator('[data-atoms-add]').waitFor();
    const released=await submit(desktop,'/releases',()=>desktop.getByRole('button',{name:'发布此版本'}).click());
    assert.equal((await reached(h,released.taskId,'succeeded')).output_version,version.output_version);
    const address=await desktop.getByRole('link',{name:'打开线上应用'}).getAttribute('href');
    live=await h.browser.newPage({viewport:{width:390,height:780}});
    await live.goto(address);
    await login(live,h.credential);
    const app=live.frameLocator('iframe[title="应用预览"]');
    await app.locator('[data-atoms-add]').click();
    const row=app.locator('[data-atoms-row]').last();
    await row.locator('[data-atoms-field="name"]').fill('真实 Agent 验收场地');
    await row.locator('[data-atoms-field="quantity"]').fill('3');
    await row.locator('[data-atoms-field="unitPrice"]').fill('12.34');
    await app.getByRole('button',{name:'保存预算'}).click();
    await app.getByText('已保存',{exact:true}).waitFor();
    await live.reload();
    await app.locator('[data-atoms-total]').filter({hasText:/[¥￥]37\.02/}).waitFor();
    h.events.push({check:workspaceRequired?'real-workspace-plan-build-and-publish':'real-agent-plan-build-and-publish',status:'passed',projectId:source.projectId,
      taskId:source.taskId,versionId:version.output_version,releaseTaskId:released.taskId,
      modelCalls:modelCalls.map(({stage,has_provider_id})=>({stage,hasProviderRequestId:has_provider_id})),
      approvedAfterRefresh:true,publishedBudgetCents:3702,...(workspaceProof?{workspace:workspaceProof}:{})});
  }finally{
    await live?.close();
    await desktop.close();
    await stop(worker);
  }
}
