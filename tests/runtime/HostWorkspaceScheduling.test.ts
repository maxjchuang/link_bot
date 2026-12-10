import {describe, expect, it} from 'vitest';
import {mkdir, writeFile, readFile, symlink, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createTmpDir} from '../helpers/tmp.js';
import {SqliteStateStore} from '../../src/state/SqliteStateStore.js';
import {HostWorkspaceScheduling, parseHostAccessRequest, type HostAccessRequest} from '../../src/runtime/HostWorkspaceScheduling.js';

const exec = promisify(execFile);
async function fixture() {
  const root = await createTmpDir();
  const store = new SqliteStateStore(join(root, 'state.sqlite'));
  const scheduler = new HostWorkspaceScheduling(store, root);
  const add = (id: string, discovery = true) => {
    store.saveTask({id, ownerUserId: 'owner', runtimeMode: 'host-workspace', mode: 'chat', baseRef: '', branchName: '',
      runtimeState: 'hot', pinned: false, activeTurnId: id, createdAt: id, updatedAt: id, lastUserInteractionAt: id});
    store.saveTurn({id, taskId: id, state: 'running', prompt: 'test', createdBy: 'owner', createdAt: id, updatedAt: id,
      ...(discovery ? {hostAccess: {state: 'discovering'}} : {})});
  };
  const dir = async (name: string) => {const path = join(root, name); await mkdir(path, {recursive: true}); return path;};
  const done = (id: string) => {
    store.updateTurn(id, t => ({...t, state: 'completed'}));
    store.updateTask(id, t => ({...t, activeTurnId: undefined}));
  };
  const request = (path: string, overrides: Partial<HostAccessRequest> = {}): HostAccessRequest =>
    ({paths: [path], mode: 'write', sharedResources: [], isolation: 'none', ...overrides});
  return {root, store, scheduler, add, dir, done, request};
}
describe('host workspace scheduling', () => {
  it('allows independent directories, overlapping readers, and queues conflicting writers until release', async () => {
    const f = await fixture();
    try {
      const a = await f.dir('a'), b = await f.dir('b');
      f.add('1'); f.add('2'); f.add('3');
      expect((await f.scheduler.acquire('1', f.request(a, {mode: 'read'}))).state).toBe('granted');
      expect((await f.scheduler.acquire('2', f.request(a, {mode: 'read'}))).state).toBe('granted');
      expect((await f.scheduler.acquire('3', f.request(b))).state).toBe('granted');
      f.add('4'); const request = f.request(a);
      expect((await f.scheduler.acquire('4', request)).state).toBe('waiting');
      f.done('1'); f.done('2');
      expect((await f.scheduler.acquire('4', request)).state).toBe('granted');
      expect(await f.scheduler.acquire('4', request)).toEqual(f.store.getTurn('4')!.hostAccess);
      await expect(f.scheduler.acquire('4', f.request(b))).rejects.toThrow('cannot change');
    } finally {f.store.close();}
  });
  it('canonicalizes symlinks and directory ancestors, but not similarly prefixed siblings', async () => {
    const f = await fixture();
    try {
      const a = await f.dir('a'), nested = await f.dir('a/nested'), sibling = await f.dir('ab');
      const alias = join(f.root, 'alias'); await symlink(a, alias);
      for (const id of ['1','2','3','4']) f.add(id);
      await f.scheduler.acquire('1', f.request(a));
      expect((await f.scheduler.acquire('2', f.request(alias))).state).toBe('waiting');
      expect((await f.scheduler.acquire('3', f.request(nested))).state).toBe('waiting');
      expect((await f.scheduler.acquire('4', f.request(sibling))).state).toBe('granted');
    } finally {f.store.close();}
  });
  it('queues shared deployment resources across unrelated directories and fences legacy/unknown work', async () => {
    const f = await fixture();
    try {
      const a = await f.dir('a'), b = await f.dir('b'); f.add('1'); f.add('2');
      await f.scheduler.acquire('1', f.request(a, {sharedResources: ['deploy:service']}));
      expect((await f.scheduler.acquire('2', f.request(b, {sharedResources: ['deploy:service']}))).state).toBe('waiting');
      f.done('1'); f.done('2'); f.add('3', false); f.add('4');
      expect((await f.scheduler.acquire('4', f.request(b))).state).toBe('waiting');
      f.done('3');
      expect((await f.scheduler.acquire('4', f.request(b))).state).toBe('granted');
      f.add('5'); f.store.updateTurn('5', t => ({...t, submissionPhase: 'unknown'})); f.add('6');
      expect((await f.scheduler.acquire('6', f.request(a))).state).toBe('waiting');
    } finally {f.store.close();}
  });
  it('serializes simultaneous claims and preserves a waiting lease after reopening SQLite', async () => {
    const f = await fixture();
    const a = await f.dir('a'); f.add('1'); f.add('2');
    const leases = await Promise.all(['1','2'].map(id => f.scheduler.acquire(id, f.request(a))));
    expect(leases.map(l => l.state)).toEqual(['granted','waiting']);
    f.store.close();
    const reopened = new SqliteStateStore(join(f.root, 'state.sqlite'));
    try {
      const scheduler = new HostWorkspaceScheduling(reopened, f.root);
      expect((await scheduler.acquire('2', f.request(a))).state).toBe('waiting');
      reopened.updateTask('1', t => ({...t, activeTurnId: undefined}));
      reopened.updateTurn('1', t => ({...t, state: 'completed'}));
      expect((await scheduler.acquire('2', f.request(a))).state).toBe('granted');
    } finally {reopened.close();}
  });
  it('uses a separate branch/worktree for committed work without modifying or merging the source', async () => {
    const f = await fixture();
    try {
      const repo = await f.dir('repo');
      await exec('/usr/bin/git', ['init', repo]);
      await writeFile(join(repo, 'input.txt'), 'committed');
      await exec('/usr/bin/git', ['-C', repo, 'add', 'input.txt']);
      await exec('/usr/bin/git', ['-C', repo, '-c', 'user.name=Test User', '-c', 'user.email=test@example.com', 'commit', '-m', 'fixture']);
      f.add('1'); f.add('2');
      await f.scheduler.acquire('1', f.request(repo));
      const lease = await f.scheduler.acquire('2', f.request(repo, {isolation: 'worktree'}));
      expect(lease.state).toBe('granted');
      const worktree = lease.locations![0].path;
      expect(worktree).not.toBe(repo);
      expect(await readFile(join(worktree,'input.txt'), 'utf8')).toBe('committed');
      await writeFile(join(worktree,'input.txt'), 'independent');
      expect(await readFile(join(repo,'input.txt'), 'utf8')).toBe('committed');
      expect((await exec('/usr/bin/git', ['-C',worktree,'symbolic-ref','--short','HEAD'])).stdout).toContain('linkbot/');
      f.done('2'); expect((await stat(worktree)).isDirectory()).toBe(true);
      await writeFile(join(repo,'input.txt'), 'dirty'); f.add('3');
      expect(await f.scheduler.acquire('3', f.request(repo, {isolation: 'worktree'}))).toMatchObject({state:'granted',sourceDirty:true});
      expect(await readFile(join(repo,'input.txt'), 'utf8')).toBe('dirty');
    } finally {f.store.close();}
  });
  it('copies only explicit inputs for a compatible non-Git task, rejecting traversal and unstable source writes', async () => {
    const f = await fixture();
    try {
      const source = await f.dir('source'); await writeFile(join(source,'input.txt'), 'input');
      await writeFile(join(source,'unrelated.txt'), 'unrelated'); f.add('1'); f.add('2');
      await f.scheduler.acquire('1', f.request(source, {mode:'read'}));
      const lease = await f.scheduler.acquire('2', f.request(source, {isolation:'copy', copyFiles:['input.txt']}));
      expect(lease.state).toBe('granted');
      expect(await readFile(join(lease.locations![0].path, 'input.txt'),'utf8')).toBe('input');
      await expect(stat(join(lease.locations![0].path,'unrelated.txt'))).rejects.toThrow();
      f.add('3');
      expect((await f.scheduler.acquire('3',f.request(source,{isolation:'copy',copyFiles:['../state.sqlite']}))).state).toBe('waiting');
      f.done('1'); f.add('4'); await f.scheduler.acquire('4',f.request(source)); f.add('5');
      expect((await f.scheduler.acquire('5', f.request(source,{isolation:'copy', copyFiles:['input.txt']}))).state).toBe('waiting');
    } finally {f.store.close();}
  });
  it('validates requests rather than treating malformed declarations as independent work', () => {
    expect(() => parseHostAccessRequest({paths:['relative'],mode:'write',sharedResources:[],isolation:'none'})).toThrow();
    expect(() => parseHostAccessRequest({paths:[],mode:'write',sharedResources:[],isolation:'none'})).toThrow();
    expect(() => parseHostAccessRequest({paths:['/tmp'],mode:'write',sharedResources:[],isolation:'copy'})).toThrow();
  });
});
