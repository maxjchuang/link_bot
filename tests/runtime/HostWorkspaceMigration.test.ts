import {describe, expect, it} from 'vitest';
import {join} from 'node:path';
import {mkdir, writeFile, readFile} from 'node:fs/promises';
import {SqliteStateStore} from '../../src/state/SqliteStateStore.js';
import {planHostMigration, applyHostMigration, verifyHostMigration, rollbackHostMigration} from '../../src/runtime/HostWorkspaceMigration.js';
import {createTmpDir} from '../helpers/tmp.js';
import type {TaskRecord} from '../../src/tasks/TaskTypes.js';

async function fixture() {
  const root = await createTmpDir(), store = new SqliteStateStore(':memory:');
  const before: TaskRecord = {id: 'task_migrate', ownerUserId: 'ou_owner', agentOwnerUserId: 'ou_owner', identityMode: 'personal-agent',
    runtimeMode: 'user-sandbox', mode: 'chat', baseRef: '', branchName: '', runtimeState: 'warm', pinned: true,
    codexThreadId: 'container-thread', createdAt: 'before', updatedAt: 'before', lastUserInteractionAt: 'before'};
  store.saveTask(before);
  store.saveTaskContext({id: 'context_old', taskId: before.id, codexThreadId: 'container-thread', state: 'active', createdBy: 'ou_owner', createdAt: 'before', updatedAt: 'before'});
  const source = join(root, 'source'); await mkdir(source); await writeFile(join(source, 'uncommitted.txt'), 'user changes');
  const input = {ownerId: 'ou_owner', workspaceRoot: join(root, 'workspace'), statePath: ':memory:', files: [{source, target: 'repo'}]};
  return {store, before, input, source};
}
describe('offline host migration', () => {
  it('preserves task identity, old contexts, original files and supports idempotent apply and rollback', async () => {
    const f = await fixture();
    try {
      const plan = await planHostMigration(f.store.db, f.input);
      expect(f.store.getTask(f.before.id)).toEqual(f.before);
      await applyHostMigration(f.store.db, plan); await applyHostMigration(f.store.db, plan);
      plan.status = 'planned'; // Simulate a crash before the manifest write.
      await applyHostMigration(f.store.db, plan);
      await verifyHostMigration(f.store.db, plan);
      expect(f.store.getTask(f.before.id)).toMatchObject({id: f.before.id, ownerUserId: 'ou_owner', pinned: true, runtimeMode: 'host-workspace'});
      expect(f.store.getTaskContext('context_old')?.state).toBe('archived');
      await rollbackHostMigration(f.store.db, plan);
      expect(f.store.getTask(f.before.id)?.codexThreadId).toBe('container-thread');
      expect(f.store.getTaskContext('context_old')?.state).toBe('active');
      expect(await readFile(join(f.source, 'uncommitted.txt'), 'utf8')).toBe('user changes');
      expect(await readFile(join(f.input.workspaceRoot, 'repo/uncommitted.txt'), 'utf8')).toBe('user changes');
    } finally {f.store.close();}
  });
  it('refuses changed sources, existing targets and rollback over host edits', async () => {
    const f = await fixture();
    try {
      const plan = await planHostMigration(f.store.db, f.input);
      await writeFile(join(f.source, 'uncommitted.txt'), 'changed');
      await expect(applyHostMigration(f.store.db, plan)).rejects.toThrow('Source changed');
      const next = await planHostMigration(f.store.db, f.input); await applyHostMigration(f.store.db, next);
      await writeFile(join(f.input.workspaceRoot, 'repo/uncommitted.txt'), 'new host edits');
      await expect(rollbackHostMigration(f.store.db, next)).rejects.toThrow('Files changed');
      await expect(planHostMigration(f.store.db, f.input)).rejects.toThrow('already exists');
    } finally {f.store.close();}
  });
  it('uses compare-and-swap and refuses unresolved submissions', async () => {
    const f = await fixture();
    try {
      const plan = await planHostMigration(f.store.db, {...f.input, files: []});
      f.store.updateTask(f.before.id, task => ({...task, updatedAt: 'concurrent'}));
      await expect(applyHostMigration(f.store.db, plan)).rejects.toThrow('Task changed');
      f.store.updateTask(f.before.id, task => ({...task, activeTurnId: 'uncertain'}));
      await expect(planHostMigration(f.store.db, f.input)).rejects.toThrow('active turns');
    } finally {f.store.close();}
  });
  it('leaves archived tasks untouched unless selected and preserves the archive and pin when selected', async () => {
    const f = await fixture();
    try {
      f.store.updateTask(f.before.id, task => ({...task, runtimeState: 'archived', archiveReason: 'explicit'}));
      expect((await planHostMigration(f.store.db, {...f.input, files: []})).tasks).toHaveLength(0);
      const plan = await planHostMigration(f.store.db, {...f.input, files: [], taskIds: [f.before.id]});
      await applyHostMigration(f.store.db, plan);
      expect(f.store.getTask(f.before.id)).toMatchObject({runtimeState: 'archived', archiveReason: 'explicit', pinned: true});
    } finally {f.store.close();}
  });
});
