import type Database from 'better-sqlite3';
import {createHash, randomUUID} from 'node:crypto';
import {lstat, readdir, readFile, readlink, cp, mkdir} from 'node:fs/promises';
import {resolve, join, relative, isAbsolute} from 'node:path';
import type {TaskRecord, TaskContextRecord} from '../tasks/TaskTypes.js';
import {assertTaskIdentityTransition} from '../security/AgentExecutionIdentity.js';

interface FileCopy {source: string; target: string; digest: string}
interface TaskMove {before: TaskRecord; after: TaskRecord; contexts: TaskContextRecord[]}
export interface HostMigrationPlan {
  version: 1; operationId: string; ownerId: string; workspaceRoot: string; statePath: string;
  tasks: TaskMove[]; files: FileCopy[]; status: 'planned'|'applied'|'rolled_back';
}
function records<T>(db: Database.Database, sql: string, ...args: string[]): T[] {
  return (db.prepare(sql).all(...args) as {payload: string}[]).map(row => JSON.parse(row.payload) as T);
}
function idle(db: Database.Database): void {
  if (db.prepare("SELECT 1 FROM tasks WHERE json_extract(payload,'$.activeTurnId') IS NOT NULL LIMIT 1").get()) throw Error('Stop and reconcile active turns before migration.');
  if (db.prepare("SELECT 1 FROM turns JOIN tasks ON turns.task_id=tasks.id WHERE tasks.runtime_state<>'archived' AND turns.state NOT IN ('completed','interrupted','failed') AND json_extract(turns.payload,'$.submissionPhase') IN ('submitting','unknown','accepted') LIMIT 1").get()) throw Error('Unresolved turn submission prevents migration.');
}
async function digestTree(path: string): Promise<string> {
  const hash = createHash('sha256');
  const visit = async (path: string, key: string): Promise<void> => {
    const s = await lstat(path);
    hash.update(JSON.stringify([key, s.mode & 0o777]));
    if (s.isSymbolicLink()) hash.update('link:' + await readlink(path));
    else if (s.isFile()) hash.update(await readFile(path));
    else if (s.isDirectory()) {for (const name of (await readdir(path)).sort()) await visit(join(path, name), join(key, name));}
    else throw Error('Migration only supports regular files, directories and symlinks.');
  };
  await visit(path, ''); return hash.digest('hex');
}
async function exists(path: string): Promise<boolean> {try {await lstat(path); return true;} catch (e) {if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; throw e;}}

/** Dry-run is read-only. Files are explicit mappings, never discovered from credentials or Docker. */
export async function planHostMigration(db: Database.Database, input: {ownerId: string; workspaceRoot: string; statePath: string; files?: {source: string; target: string}[]; taskIds?: string[]}): Promise<HostMigrationPlan> {
  idle(db);
  const operationId = randomUUID(), workspaceRoot = resolve(input.workspaceRoot);
  const tasks: TaskMove[] = [];
  for (const before of records<TaskRecord>(db, 'SELECT payload FROM tasks WHERE owner_user_id=?', input.ownerId)) {
    if (input.taskIds && !input.taskIds.includes(before.id)) continue;
    if (before.identityMode !== 'personal-agent' || before.runtimeMode === 'host-workspace' || before.runtimeState === 'archived' && !input.taskIds) continue;
    if (before.pendingProjectBind || before.projectBindContinuation) throw Error(`Resolve pending project work before migrating ${before.id}.`);
    const contexts = records<TaskContextRecord>(db, 'SELECT payload FROM task_contexts WHERE task_id=?', before.id);
    const turns = records<{prompt: string; state: string}>(db, 'SELECT payload FROM turns WHERE task_id=? ORDER BY created_at DESC LIMIT 10', before.id).reverse();
    const published = records<{publicDelivery?: {text: string}}>(db, "SELECT payload FROM live_cards WHERE task_id=? AND json_extract(payload,'$.publicDelivery.text') IS NOT NULL ORDER BY updated_at DESC LIMIT 3", before.id);
    const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const handoff = ['<host_migration_context trust="historical-only">',
      'Execution moved to the owner host workspace. This is a new native context; old contexts and all task history remain retained. Container paths are historical, not current host paths. Reinspect files before continuing; do not replay completed commands.',
      ...turns.map(turn => escape(`${turn.state}: ${turn.prompt.slice(0, 1000)}`)),
      ...published.map(card => escape(`Previously delivered: ${card.publicDelivery!.text.slice(0, 2000)}`)), '</host_migration_context>'].join('\n');
    const {projectId: _project, codexThreadId, runtimeId: _runtime, sandboxId: _sandbox, sandboxGeneration: _generation,
      appServerProcessGeneration: _process, connectionGeneration: _connection, sandboxWorkspaceLayout: _layout,
      projectWorkspacePath: _path, projectBindHandoff: _handoff, workspacePlan: _plan, ...retained} = before;
    const after: TaskRecord = {...retained, mode: 'chat', runtimeMode: 'host-workspace', runtimeState: before.runtimeState === 'archived' ? 'archived' : 'warm', baseRef: '', branchName: '',
      hostMigration: {operationId, sourceThreadId: codexThreadId, handoff}, updatedAt: new Date().toISOString()};
    assertTaskIdentityTransition(before, after);
    tasks.push({before, after, contexts});
  }
  const files: FileCopy[] = [];
  for (const mapping of input.files ?? []) {
    const source = resolve(mapping.source), target = resolve(workspaceRoot, mapping.target), rel = relative(workspaceRoot, target);
    if (!rel || rel === '..' || rel.startsWith('..' + '/') || isAbsolute(rel) || source === target || target.startsWith(source + '/')) throw Error('Invalid migration file mapping.');
    if (await exists(target)) throw Error(`Migration target already exists: ${target}`);
    files.push({source, target, digest: await digestTree(source)});
  }
  for (const [i, copy] of files.entries()) if (files.some((other, j) => j !== i && (copy.target === other.target || copy.target.startsWith(other.target + '/')))) throw Error('Overlapping migration destinations.');
  return {version: 1, operationId, ownerId: input.ownerId, workspaceRoot, statePath: input.statePath, tasks, files, status: 'planned'};
}

function verifyTask(db: Database.Database, task: TaskRecord): void {
  const row = db.prepare('SELECT payload FROM tasks WHERE id=?').get(task.id) as {payload: string}|undefined;
  if (!row || row.payload !== JSON.stringify(task)) throw Error(`Task changed since migration plan: ${task.id}`);
}
function writeTask(db: Database.Database, before: TaskRecord, after: TaskRecord): void {
  assertTaskIdentityTransition(before, after);
  const changed = db.prepare('UPDATE tasks SET project_id=?,runtime_state=?,payload=?,updated_at=? WHERE id=? AND payload=?')
    .run(after.projectId ?? '', after.runtimeState, JSON.stringify(after), after.updatedAt, before.id, JSON.stringify(before)).changes;
  if (changed !== 1) throw Error('Migration task compare-and-swap failed.');
}
export async function applyHostMigration(db: Database.Database, plan: HostMigrationPlan): Promise<void> {
  if (plan.status === 'applied') {await verifyHostMigration(db, plan); return;}
  if (plan.status !== 'planned') throw Error('Migration is not planned.');
  // The process may have exited after the atomic DB commit but before saving the manifest.
  if (plan.tasks.length && plan.tasks.every(task => records<TaskRecord>(db, 'SELECT payload FROM tasks WHERE id=?', task.before.id)[0]?.hostMigration?.operationId === plan.operationId)) {
    await verifyHostMigration(db, plan); plan.status = 'applied'; return;
  }
  idle(db);
  for (const task of plan.tasks) verifyTask(db, task.before);
  for (const file of plan.files) {
    if (await digestTree(file.source) !== file.digest) throw Error('Source changed after preflight.');
    if (await exists(file.target)) {
      if (await digestTree(file.target) !== file.digest) throw Error('Existing destination conflicts with migration.');
    } else {await mkdir(resolve(file.target, '..'), {recursive: true}); await cp(file.source, file.target, {recursive: true, dereference: false, verbatimSymlinks: true, errorOnExist: true, force: false});}
    if (await digestTree(file.target) !== file.digest) throw Error('Copied file verification failed.');
  }
  db.transaction(() => {
    idle(db);
    for (const task of plan.tasks) {
      verifyTask(db, task.before); writeTask(db, task.before, task.after);
      for (const context of task.contexts.filter(value => value.state === 'active')) {
        const archived = {...context, state: 'archived', archivedAt: task.after.updatedAt, updatedAt: task.after.updatedAt};
        const changed = db.prepare("UPDATE task_contexts SET state='archived',payload=?,updated_at=? WHERE id=? AND payload=?")
          .run(JSON.stringify(archived), task.after.updatedAt, context.id, JSON.stringify(context)).changes;
        if (changed !== 1) throw Error('Context changed since preflight.');
      }
    }
  }).immediate();
  plan.status = 'applied';
}
export async function verifyHostMigration(db: Database.Database, plan: HostMigrationPlan): Promise<void> {
  for (const {after} of plan.tasks) {
    const current = records<TaskRecord>(db, 'SELECT payload FROM tasks WHERE id=?', after.id)[0];
    if (current?.hostMigration?.operationId !== plan.operationId || current.runtimeMode !== 'host-workspace') throw Error('Migrated task verification failed.');
  }
  for (const file of plan.files) if (!await exists(file.target)) throw Error('Migrated files missing.');
}
export async function rollbackHostMigration(db: Database.Database, plan: HostMigrationPlan): Promise<void> {
  if (plan.status !== 'applied') throw Error('Only an applied migration can roll back.');
  idle(db);
  // Never overwrite either side after user edits. Copies and original volumes are retained.
  for (const file of plan.files) if (await digestTree(file.source) !== file.digest || await digestTree(file.target) !== file.digest)
    throw Error('Files changed after migration. Reconcile host changes explicitly before rollback.');
  db.transaction(() => {
    idle(db);
    for (const task of plan.tasks) {
      const current = records<TaskRecord>(db, 'SELECT payload FROM tasks WHERE id=?', task.before.id)[0];
      if (!current || current.hostMigration?.operationId !== plan.operationId || current.pendingGroupRequests?.length)
        throw Error('Host task has queued work; reconcile it before rollback.');
      const restored = {...task.before, pendingGroupRequests: current.pendingGroupRequests,
        lastUserInteractionAt: current.lastUserInteractionAt};
      writeTask(db, current, restored);
      for (const context of records<TaskContextRecord>(db, 'SELECT payload FROM task_contexts WHERE task_id=?', current.id)
        .filter(context => !task.contexts.some(old => old.id === context.id) && context.state === 'active')) {
        const archived = {...context, state: 'archived', archivedAt: new Date().toISOString()};
        db.prepare("UPDATE task_contexts SET state='archived',payload=? WHERE id=?").run(JSON.stringify(archived), context.id);
      }
      for (const context of task.contexts) db.prepare('UPDATE task_contexts SET state=?,payload=?,updated_at=? WHERE id=?')
        .run(context.state, JSON.stringify(context), context.updatedAt, context.id);
    }
  }).immediate();
  plan.status = 'rolled_back';
}
