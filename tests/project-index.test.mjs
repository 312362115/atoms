import test from 'node:test';
import assert from 'node:assert/strict';
import {projectIndexCursor,projectIndexFilter} from '../server/project-index.mjs';

test('project cursors preserve PostgreSQL precision and bind the original query and account',()=>{
  const id='71b12dea-db3d-49a0-a69a-fa3fb2d90c66';
  const filter=projectIndexFilter({search:'  %_预算  '},1);
  assert.equal(filter.search,'%_预算');
  const at='2026-12-03T12:04:51.456789Z';
  const cursor=projectIndexCursor(filter.key,{id,cursor_time:at});
  assert.deepEqual(projectIndexFilter({search:'%_预算',cursor},1).before,{id,time:at});
  for(const incorrect of [{view:'favorites',search:'%_预算'},{search:'another query'},{folder:id,search:'%_预算'}]){
    assert.throws(()=>projectIndexFilter({...incorrect,cursor},1),{reason:'PROJECT_INDEX_CURSOR_INVALID'});
  }
  assert.throws(()=>projectIndexFilter({search:'%_预算',cursor},2),{reason:'PROJECT_INDEX_CURSOR_INVALID'});
  const invalid=projectIndexCursor(filter.key,{id,cursor_time:'2026-02-31T12:04:51.456789Z'});
  assert.throws(()=>projectIndexFilter({search:'%_预算',cursor:invalid},1),{reason:'PROJECT_INDEX_CURSOR_INVALID'});
});
