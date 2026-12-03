import {Problem,isId,transaction} from './db.mjs';
import {queuePresence} from './followups.mjs';
import {syncApplicationJobs} from './application-jobs.mjs';
import {readProjectIndex} from './project-index.mjs';

function folderName(value){
  const name=typeof value==='string'?value.trim():'';
  if(!name||name.length>60)throw new Problem(422,'请输入 1 至 60 字的文件夹名称');
  return name;
}

export function mountProjectOrganization(site,{pool,projectFor,requireStudio,throttle,preferredList}){
  const folders='/api/project-folders/:folder';
  async function folderFor(req,db=pool,lock=false){
    if(!isId(req.params.folder))throw new Problem(404,'文件夹不可访问');
    const {rows:[folder]}=await db.query('SELECT id,name FROM project_folders WHERE account_id=$1 AND id=$2'+(lock?' FOR UPDATE':''),
      [req.account,req.params.folder]);
    if(!folder)throw new Problem(404,'文件夹不可访问');
    return folder;
  }
  site.patch(folders,requireStudio,async(req,res)=>{
    const name=folderName(req.body?.name);
    const folder=await folderFor(req);
    try{
      const {rows:[updated]}=await pool.query('UPDATE project_folders SET name=$3 WHERE id=$1 AND account_id=$2 RETURNING id,name',
        [folder.id,req.account,name]);
      if(!updated)throw new Problem(404,'文件夹不可访问');
      res.json(updated);
    }catch(error){if(error.code==='23505')throw new Problem(409,'已有同名文件夹','FOLDER_NAME_TAKEN');throw error;}
  });
  site.delete(folders,requireStudio,async(req,res)=>{
    await transaction(pool,async db=>{
      const folder=await folderFor(req,db,true);
      if(folder.name!==req.body?.name)throw new Problem(409,'文件夹名称已变化，请重新打开确认');
      await db.query('UPDATE projects SET folder_id=NULL WHERE account_id=$1 AND folder_id=$2',[req.account,folder.id]);
      await db.query('DELETE FROM project_folders WHERE account_id=$1 AND id=$2',[req.account,folder.id]);
    });
    res.status(204).end();
  });

  site.get('/api/project-archive',requireStudio,async(req,res)=>{
    const {projects}=await readProjectIndex(pool,req.account,{view:'archive'},preferredList,50);
    res.json({projects});
  });
  site.get('/api/project-index',requireStudio,async(req,res)=>{
    throttle('project-index:'+req.account,90,60000);
    res.json(await readProjectIndex(pool,req.account,req.query,preferredList));
  });
  site.patch('/api/projects/:id/archive',requireStudio,async(req,res)=>{
    const {archived}=req.body??{};
    if(typeof archived!=='boolean')throw new Problem(422,'请选择归档或恢复项目');
    const project=await projectFor(req,req.params.id);
    const {rows:[result]}=await pool.query(`UPDATE projects SET archived_at=CASE WHEN $3 THEN COALESCE(archived_at,now()) ELSE NULL END
      WHERE account_id=$1 AND id=$2 AND deleted_at IS NULL RETURNING id,archived_at`,[req.account,project.id,archived]);
    if(!result)throw new Problem(404,'项目不可访问');
    res.json(result);
  });
  site.delete('/api/projects/:id',requireStudio,async(req,res)=>{
    throttle('delete-project:'+req.account,12,60000);
    await transaction(pool,async db=>{
      await db.query('SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE',[req.account]);
      const project=await projectFor(req,req.params.id,db,true);
      if(req.body?.name!==project.name)throw new Problem(422,'请输入当前项目名称以确认删除','PROJECT_DELETE_CONFIRMATION');
      const {active,waiting}=await queuePresence(db,project.id);
      const {rows:[{external}]}=await db.query(`SELECT
        EXISTS(SELECT 1 FROM media_remakes WHERE project_id=$1 AND phase IN ('queued','submitted','generating'))
        OR EXISTS(SELECT 1 FROM github_project_pushes WHERE project_id=$1 AND phase IN ('sending','unknown'))
        OR EXISTS(SELECT 1 FROM github_repository_creations WHERE project_id=$1 AND phase IN ('creating','unknown')) AS external`,[project.id]);
      if(active||waiting||external)throw new Problem(409,'请先完成或停止项目任务，再删除项目','PROJECT_DELETE_BUSY');
      await db.query(`UPDATE projects SET deleted_at=now(),published_version=NULL,published_paused_at=NULL,generation=generation+1
        WHERE id=$1`,[project.id]);
      await syncApplicationJobs(db,project.id,null,project.generation+1,[]);
      await db.query('UPDATE agent_schedules SET enabled=false,next_at=NULL WHERE project_id=$1 AND enabled',[project.id]);
      await db.query('DELETE FROM preview_sessions WHERE project_id=$1',[project.id]);
      await db.query(`DELETE FROM sessions WHERE audience=$1::text
        OR audience IN (SELECT 'hosted:'||id FROM hosted_project_addresses WHERE project_id=$1::uuid)
        OR audience IN (SELECT 'domain:'||id FROM project_domains WHERE project_id=$1::uuid)`,[project.id]);
      await db.query('DELETE FROM project_domains WHERE project_id=$1',[project.id]);
    });
    res.status(204).end();
  });
}
