import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';

export const uid = () => randomUUID();
export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export class Store {
  constructor(directory) {
    mkdirSync(directory, { recursive: true });
    this.db = new DatabaseSync(join(directory, 'atoms.sqlite'));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS workspace_projects ON projects(workspace);
      CREATE TABLE IF NOT EXISTS requests (workspace TEXT, key TEXT, project TEXT, task TEXT, PRIMARY KEY(workspace,key));`);
  }
  workspace(cookie) {
    const id = /(?:^|;\s*)atoms_workspace=([a-f0-9]{64})(?:;|$)/.exec(cookie || '')?.[1];
    if (id && this.db.prepare('SELECT id FROM workspaces WHERE id=?').get(id)) return { id };
    const fresh = randomBytes(32).toString('hex');
    this.db.prepare('INSERT INTO workspaces VALUES (?)').run(fresh);
    return { id: fresh, fresh: true };
  }
  list(workspace) {
    return this.db.prepare('SELECT body FROM projects WHERE workspace=?').all(workspace).map(r => {
      const p = JSON.parse(r.body);
      return { id:p.id, name:p.name, updatedAt:p.updatedAt, currentVersionId:p.currentVersionId, versionCount:p.versions.length, kind:p.kind, sample:p.sample, status:p.activeTaskId?'building':p.tasks.at(-1)?.status || 'ready' };
    }).sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt));
  }
  get(workspace, id) {
    const row = this.db.prepare('SELECT body FROM projects WHERE workspace=? AND id=?').get(workspace,id);
    if (!row) throw new HttpError(404, '项目不可访问');
    return JSON.parse(row.body);
  }
  save(workspace, p) {
    this.db.prepare('INSERT INTO projects VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body WHERE workspace=excluded.workspace').run(p.id,workspace,JSON.stringify(p));
    return p;
  }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result=fn(); this.db.exec('COMMIT'); return result; }
    catch(error) { this.db.exec('ROLLBACK'); throw error; }
  }
  request(workspace,key) { return this.db.prepare('SELECT project,task FROM requests WHERE workspace=? AND key=?').get(workspace,key); }
  recordRequest(workspace,key,project,task) { this.db.prepare('INSERT INTO requests VALUES (?,?,?,?)').run(workspace,key,project,task); }
  recover() {
    for (const row of this.db.prepare('SELECT workspace,body FROM projects').all()) {
      const p=JSON.parse(row.body);
      if (!p.activeTaskId) continue;
      const task=p.tasks.find(t=>t.id===p.activeTaskId);
      if(task) { task.status='failed'; task.error='服务已重启，未完成的任务已保留，请重试。'; task.finishedAt=new Date().toISOString(); }
      p.activeTaskId=null; this.save(row.workspace,p);
    }
  }
  close() { this.db.close(); }
}
export function newProject(prompt, sample=false) {
  const now=new Date().toISOString();
  return { id:uid(),name:sample?'活动预算计算器':prompt.replace(/\s+/g,' ').slice(0,24),kind:/预算/.test(prompt)?'budget':'tool',sample,createdAt:now,updatedAt:now,currentVersionId:null,activeTaskId:null,messages:[],tasks:[],versions:[],appData:{schema:1,rows:[],values:{}},dataRevision:0 };
}
