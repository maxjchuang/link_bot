import {mkdir, copyFile, stat, realpath} from 'node:fs/promises';
import {isAbsolute, join, resolve} from 'node:path';
import type {TaskRuntimeProvisioner, ProvisionedTaskRuntime} from '../tasks/TaskPlatformService.js';
import type {TaskRecord} from '../tasks/TaskTypes.js';

export function hostTaskDirectory(root: string, taskId: string): string {
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(taskId)) throw Error('Invalid task directory ID.');
  return join(root, '.linkbot', 'tasks', taskId);
}

/** Organization only: cwd is not a filesystem or network permission boundary. */
export class HostWorkspaceTaskProvisioner implements TaskRuntimeProvisioner {
  constructor(readonly workspaceRoot: string, private readonly codexHome: string) {}
  private async runtime(): Promise<ProvisionedTaskRuntime> {
    await mkdir(this.workspaceRoot, {recursive: true});
    if (!(await stat(this.workspaceRoot)).isDirectory()) throw Error('Host workspace is not a directory.');
    return {cwd: await realpath(this.workspaceRoot), codexHome: this.codexHome, branchName: '', runtimeId: 'host-workspace', startupType: 'warm'};
  }
  async provision(): Promise<ProvisionedTaskRuntime> {return this.runtime();}
  async resume(task: TaskRecord): Promise<ProvisionedTaskRuntime> {this.requireHost(task); return this.runtime();}
  async stop(task: TaskRecord): Promise<void> {this.requireHost(task);}
  async delete(task: TaskRecord): Promise<void> {this.requireHost(task); /* Never delete a shared workspace. */}
  async observeTaskState(task: TaskRecord): Promise<'hot'> {this.requireHost(task); return 'hot';}
  async refreshCodexAuth(task: TaskRecord): Promise<void> {this.requireHost(task); /* Native CLI owns its credentials. */}
  async stageInboundAttachment(task: TaskRecord, turnId: string, source: string, fileName: string): Promise<string> {
    this.requireHost(task);
    if (!/^[A-Za-z0-9_-]+$/.test(turnId) || fileName !== fileName.split(/[\\/]/).at(-1) || ['.', '..'].includes(fileName)) throw Error('Invalid attachment filename.');
    const target = join(hostTaskDirectory(this.workspaceRoot, task.id), 'inbox', turnId, fileName);
    await mkdir(resolve(target, '..'), {recursive: true}); await copyFile(source, target); return target;
  }
  async exportArtifact(task: TaskRecord, source: string, destination: string): Promise<void> {
    this.requireHost(task);
    if (!isAbsolute(source) || !(await stat(source)).isFile()) throw Error('An explicit regular artifact file is required.');
    await copyFile(source, destination);
  }
  async removeInboundAttachments(task: TaskRecord): Promise<void> {this.requireHost(task); /* No shared-directory cleanup. */}
  private requireHost(task: TaskRecord): void {
    if (task.runtimeMode !== 'host-workspace') throw Error('Historical task requires explicit host migration.');
  }
}
