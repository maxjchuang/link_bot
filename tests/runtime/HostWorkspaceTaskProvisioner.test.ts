import {describe, expect, it} from 'vitest';
import {join} from 'node:path';
import {writeFile, readFile} from 'node:fs/promises';
import {HostWorkspaceTaskProvisioner} from '../../src/runtime/HostWorkspaceTaskProvisioner.js';
import type {TaskRecord} from '../../src/tasks/TaskTypes.js';
import {createTmpDir} from '../helpers/tmp.js';

describe('host workspace provisioning', () => {
  it('uses the actual shared directory, stages files and never deletes source projects', async () => {
    const root = await createTmpDir(), home = join(root, 'codex');
    const provisioner = new HostWorkspaceTaskProvisioner(root, home);
    const task = {id: 'task_test', runtimeMode: 'host-workspace'} as TaskRecord;
    const source = join(root, 'source.txt'); await writeFile(source, 'preserve');
    expect(await provisioner.provision()).toMatchObject({cwd: root, codexHome: home});
    const staged = await provisioner.stageInboundAttachment(task, 'turn_test', source, 'input.txt');
    expect(await readFile(staged, 'utf8')).toBe('preserve');
    await provisioner.exportArtifact(task, source, join(root, 'export.txt'));
    await provisioner.delete(task);
    expect(await readFile(source, 'utf8')).toBe('preserve');
    await expect(provisioner.resume({...task, runtimeMode: 'user-sandbox'})).rejects.toThrow('migration');
    await expect(provisioner.stageInboundAttachment(task, 'turn_test', source, '../escape')).rejects.toThrow('filename');
  });
});
