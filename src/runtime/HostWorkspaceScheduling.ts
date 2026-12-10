import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {copyFile, mkdir, realpath, stat, statfs, lstat} from 'node:fs/promises';
import {isAbsolute, relative, resolve, join, dirname} from 'node:path';
import {createHash} from 'node:crypto';
import type {SqliteStateStore} from '../state/SqliteStateStore.js';

const exec = promisify(execFile);
export interface HostAccessRequest {
  paths: string[];
  mode: 'read' | 'write';
  /** Deployment targets, ports, databases etc.; empty means none. */
  sharedResources: string[];
  isolation: 'none' | 'worktree' | 'copy';
  copyFiles?: string[];
}
export interface HostAccessLease {
  state: 'discovering' | 'waiting' | 'granted';
  requestedAt?: string;
  request?: HostAccessRequest;
  paths?: string[];
  repositories?: string[];
  locations?: Array<{source: string; path: string}>;
  reason?: string;
  sourceDirty?: boolean;
  isolationUnavailable?: boolean;
}
const terminal = new Set(['completed', 'interrupted', 'failed']);
const contains = (a: string, b: string) => {
  const suffix = relative(a,b);
  return suffix !== '..' && !suffix.startsWith('../') && !isAbsolute(suffix);
};
const overlaps = (a: string, b: string) => contains(a,b) || contains(b,a);
const git = async (cwd: string, ...args: string[]) => (await exec('/usr/bin/git', ['-C', cwd, ...args],
  {maxBuffer: 1024 * 1024, timeout: 30_000})).stdout.trim();

export function parseHostAccessRequest(value: unknown): HostAccessRequest {
  const v = value as HostAccessRequest;
  if (!v || !Array.isArray(v.paths) || v.paths.length > 16 || !v.paths.every(p => typeof p === 'string' && isAbsolute(p))
    || !['read','write'].includes(v.mode) || !['none','worktree','copy'].includes(v.isolation)
    || !Array.isArray(v.sharedResources) || v.sharedResources.length > 16
    || !v.sharedResources.every(s => typeof s === 'string' && /^[a-z0-9][a-z0-9:._/-]{0,159}$/.test(s))
    || v.copyFiles !== undefined && (!Array.isArray(v.copyFiles) || v.copyFiles.length > 256
      || !v.copyFiles.every(s => typeof s === 'string' && s.length > 0 && !isAbsolute(s))))
    throw Error('Invalid host access request. Declare absolute paths and stable shared resource names.');
  if (v.isolation !== 'none' && (v.mode !== 'write' || v.paths.length !== 1))
    throw Error('Isolation requires exactly one writable source directory.');
  if (v.isolation === 'copy' && !v.copyFiles?.length) throw Error('A copy requires explicit necessary input files.');
  if (v.mode === 'write' && !v.paths.length && !v.sharedResources.length) throw Error('Writable operations need a target.');
  return {paths: [...new Set(v.paths)], mode: v.mode, sharedResources: [...new Set(v.sharedResources)],
    isolation: v.isolation, ...(v.copyFiles ? {copyFiles: [...new Set(v.copyFiles)]} : {})};
}

/** Cooperative scheduling, not an OS permission boundary. Leases live in durable turn payloads. */
export class HostWorkspaceScheduling {
  constructor(private readonly store: SqliteStateStore, private readonly root: string) {}

  async acquire(turnId: string, request: HostAccessRequest): Promise<HostAccessLease> {
    return this.store.withTaskLock('host-workspace:resources', async () => {
      const turn = this.store.getTurn(turnId);
      if (!turn || terminal.has(turn.state) || this.store.getTask(turn.taskId)?.activeTurnId !== turnId)
        throw Error('No active host turn.');
      const prior = turn.hostAccess;
      if (prior?.request && JSON.stringify(prior.request) !== JSON.stringify(request))
        throw Error('Resource claims cannot change during a turn; finish it before changing targets.');
      if (prior?.state === 'granted') return prior;
      let paths = await Promise.all(request.paths.map(p => realpath(p)));
      const repositories = await Promise.all(paths.map(async p => {
        const cwd = (await stat(p)).isDirectory() ? p : dirname(p);
        try {return await realpath(resolve(cwd, await git(cwd, 'rev-parse', '--git-common-dir')));}
        catch (error) {
          // A normal non-repository directory is valid; other Git errors must not become independent claims.
          const e = error as {stderr?: string};
          if (e.stderr?.includes('not a git repository')) return '';
          throw error;
        }
      }));
      const others = this.store.listTasks().filter(t => t.runtimeMode === 'host-workspace' && t.activeTurnId && t.activeTurnId !== turnId)
        .map(t => this.store.getTurn(t.activeTurnId!)).filter(t => t && (!terminal.has(t.state) || t.submissionPhase === 'unknown'));
      const earlier = (other: NonNullable<typeof others[number]>) => {
        const key = other.hostAccess?.requestedAt;
        return key && (key < (prior?.requestedAt ?? turn.createdAt)
          || key === (prior?.requestedAt ?? turn.createdAt) && other.id < turnId);
      };
      const holders = others.filter(t => t!.submissionPhase === 'unknown' || !t!.hostAccess || t!.hostAccess.state === 'granted'
        || t!.hostAccess.state === 'waiting' && earlier(t!));
      const sharedConflict = holders.some(t => t!.submissionPhase === 'unknown' || !t!.hostAccess
        || !(request.mode === 'read' && t!.hostAccess.request?.mode === 'read')
        && (t!.hostAccess.request?.sharedResources.includes('global') || request.sharedResources.includes('global')
          || t!.hostAccess.request?.sharedResources.some(r => request.sharedResources.includes(r))));
      const fileConflict = holders.some(t => {
        const lease = t!.hostAccess;
        if (!lease) return true;
        if (request.mode === 'read' && lease.request?.mode === 'read') return false;
        const oldPaths = lease.paths ?? lease.request?.paths ?? [];
        return paths.some(p => oldPaths.some(q => overlaps(p,q)))
          || repositories.some(r => r && lease.repositories?.includes(r));
      });
      let reason: string | undefined = sharedConflict ? '共享资源正在使用，或历史任务尚未登记操作目标。' : undefined;
      let locations: HostAccessLease['locations'];
      let sourceDirty: boolean | undefined;
      let isolationUnavailable = prior?.isolationUnavailable;
      if (!reason && fileConflict) {
        // A writer may be changing the source while we copy/read it: never snapshot an unstable input.
        const sourceWriter = holders.some(t => t!.hostAccess?.request?.mode === 'write'
          && paths.some(p => (t!.hostAccess?.paths ?? []).some(q => overlaps(p,q))));
        if (isolationUnavailable) reason = prior?.reason ?? '独立工作区未能创建，等待串行处理。';
        else if (request.isolation === 'worktree' && repositories[0]) {
          try {
            const source = paths[0];
            const repo = await git(source, 'rev-parse', '--show-toplevel');
            sourceDirty = Boolean(await git(repo, 'status', '--porcelain'));
            const commit = await git(repo, 'rev-parse', '--verify', 'HEAD^{commit}');
            const listing = (await exec('/usr/bin/git', ['-C', repo, 'ls-tree', '-r', '-l', '-z', commit],
              {maxBuffer: 16 * 1024 * 1024, timeout: 30_000})).stdout;
            const expectedBytes = listing.split('\0').reduce((sum, entry) => {
              const size = /^\d+ \S+ [a-f0-9]+\s+(\d+)\t/.exec(entry)?.[1];
              return sum + (size ? Math.ceil(Number(size) / 4096) * 4096 + 4096 : 0);
            }, 0);
            const target = await this.isolationTarget(turnId, 'worktree', expectedBytes);
            if (overlaps(repo, target)) throw Error('Independent worktree must be outside the source.');
            // Git serializes its metadata with lockfiles; no stash/reset/merge or source checkout.
            await git(repo, 'worktree', 'add', '-b', `linkbot/${createHash('sha256').update(turnId).digest('hex').slice(0,20)}`, target, commit);
            paths = [target];
            locations = [{source, path: resolve(target, relative(repo, source))}];
          } catch {isolationUnavailable = true; reason = '临时 worktree 创建失败；未修改原工作区，等待串行处理。';}
        } else if (request.isolation === 'copy' && !repositories[0] && !sourceWriter) {
          try {
            const source = paths[0];
            const inputs = await Promise.all(request.copyFiles!.map(async file => {
              const absolute = resolve(source, file);
              const canonical = await realpath(absolute);
              if (!contains(source, canonical) || !contains(source, absolute)
                || canonical === source || (await lstat(absolute)).isSymbolicLink() || !(await stat(canonical)).isFile())
                throw Error('Copy input must be a regular file inside the source directory.');
              return {file: relative(source, absolute), canonical, size: (await stat(canonical)).size};
            }));
            const expectedBytes = inputs.reduce((sum, f) => sum + f.size, 0);
            if (expectedBytes > 64 * 1024 * 1024) throw Error('Copy inputs exceed 64 MiB.');
            const target = await this.isolationTarget(turnId, 'copy', expectedBytes);
            if (overlaps(source, target)) throw Error('Independent copy must be outside the source.');
            await mkdir(target); // new-only: never overwrite an earlier attempt
            for (const input of inputs) {
              const output = resolve(target, input.file);
              await mkdir(dirname(output), {recursive: true}); await copyFile(input.canonical, output);
            }
            paths = [target]; locations = [{source, path: target}];
          } catch {isolationUnavailable = true; reason = '必要文件副本无法安全创建，等待串行处理。';}
        } else reason = '操作目录或仓库重叠，且本轮不适合使用独立副本。';
      }
      const lease: HostAccessLease = {state: reason ? 'waiting' : 'granted', request,
        requestedAt: prior?.requestedAt ?? turn.createdAt, paths,
        // Worktrees share Git metadata but not their working files. Global effects must be declared separately.
        repositories: locations ? [] : repositories.filter(Boolean), ...(locations ? {locations} : {}),
        ...(isolationUnavailable ? {isolationUnavailable} : {}),
        ...(sourceDirty !== undefined ? {sourceDirty} : {}), ...(reason ? {reason} : {})};
      const current = this.store.getTurn(turnId);
      if (!current || terminal.has(current.state) || this.store.getTask(current.taskId)?.activeTurnId !== turnId)
        throw Error('Host turn ended during resource preparation; prepared files were preserved.');
      this.store.updateTurn(turnId, t => ({...t, hostAccess: lease}));
      return lease;
    });
  }

  private async isolationTarget(turnId: string, kind: string, expectedBytes: number): Promise<string> {
    const parent = join(this.root, '.linkbot', 'parallel');
    await mkdir(parent, {recursive: true, mode: 0o700});
    const disk = await statfs(parent);
    if (disk.bavail * disk.bsize < 2 * 1024 ** 3 + expectedBytes * 1.2)
      throw Error('Insufficient free space for an independent checkout and reserve.');
    return join(parent, `${kind}-${createHash('sha256').update(turnId).digest('hex').slice(0,24)}`);
  }
}

export function hostSchedulingTools(): Array<Record<string, unknown>> {
  return [{type: 'namespace', name: 'host_execution', description: 'Declare real execution targets before host operations.', tools: [{
    type: 'function', name: 'host_execution_acquire', deferLoading: false,
    description: 'After read-only target discovery, acquire all paths and shared resources before business operations. '
      + 'Use stable names for shared deployment targets, databases, ports, and remote Git refs. '
      + 'Worktree is only for independent changes based on committed HEAD; copy only when explicit necessary inputs suffice. '
      + 'The tool waits automatically on conflicts. Do no business operations until it grants access. '
      + 'Use returned locations, never write back automatically. Dirty source changes are not present in a worktree.',
    inputSchema: {type: 'object', additionalProperties: false, required: ['paths','mode','sharedResources','isolation'], properties: {
      paths: {type: 'array', maxItems: 16, items: {type: 'string'}}, mode: {type: 'string', enum: ['read','write']},
      sharedResources: {type: 'array', maxItems: 16, items: {type: 'string'}},
      isolation: {type: 'string', enum: ['none','worktree','copy']},
      copyFiles: {type: 'array', maxItems: 256, items: {type: 'string'}},
    }},
  }]}];
}
