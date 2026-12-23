import {PassThrough} from 'node:stream';
import {join} from 'node:path';
import {describe, expect, it, vi} from 'vitest';
import {createTaskPlatform} from '../../src/app/createTaskPlatform.js';
import {AppServerConnection} from '../../src/appserver/AppServerConnection.js';
import {AppServerCodexBackend} from '../../src/appserver/AppServerCodexBackend.js';
import type {AppServerRuntimeFactory} from '../../src/appserver/AppServerCodexBackend.js';
import {agentIdForApp} from '../../src/security/AgentExecutionIdentity.js';
import {sampleConfig} from '../helpers/fakes.js';
import {createTmpDir} from '../helpers/tmp.js';

describe('host workspace application', () => {
  it.each([false,true])('starts without Docker/project tools and adds scheduling only when enabled (adaptive=%s)', async adaptive => {
    const root = await createTmpDir(), config = sampleConfig(root);
    config.execution = {mode: 'host-workspace', workspaceRoot: root, ...(adaptive ? {scheduling:'adaptive' as const} : {})};
    config.personalAgent = {enabled: true, ownerUserId: 'ou_owner'};
    config.replyPrivacyPrompt = '根据受众判断示例能否公开';
    config.projects = []; config.liveCards.enabled = false;
    config.taskPlatformRollout.enabled = true; config.taskPlatformRollout.conversationScopedTasks = true;
    config.userSandboxes = {enabled: false, enabledOwners: [], legacyFallbackEnabled: false, maxAppServersPerUser: 1,
      maxActiveTurnsPerUser: 1, processIdleTimeoutMinutes: 120, containerIdleTimeoutMinutes: 120, containerWrapperRetentionHours: 24};
    config.media = {enabled: true, storageRoot: join(root, 'media'), maxImagesPerTurn: 8, maxFilesPerTurn: 10,
      maxImageBytes: 100000, maxFileBytes: 100000, maxTotalBytesPerTurn: 1000000, pendingGroupAttachmentTtlMs: 300000, retentionHours: 24};
    const requests: {method: string; params: Record<string, unknown>}[] = [];
    const docker = {run: vi.fn(async () => {throw Error('Docker must not run');})};
    const factory: AppServerRuntimeFactory = async (input, generation) => {
      expect(input.cwd).toBe(root);
      const inbound = new PassThrough(), outbound = new PassThrough();
      let buffer = '';
      outbound.setEncoding('utf8'); outbound.on('data', text => {
        buffer += text;
        for (;;) {
          const index = buffer.indexOf('\n'); if (index < 0) break;
          const request = JSON.parse(buffer.slice(0, index)); buffer = buffer.slice(index + 1);
          if (!request.method || request.id === undefined) continue;
          requests.push(request);
          const result = request.method === 'initialize' ? {serverVersion: 'test'}
            : request.method === 'thread/start' ? {thread: {id: 'thread-host'}}
            : request.method === 'thread/read' ? {thread: {id: 'thread-host', turns: []}}
            : request.method === 'turn/start' ? {turn: {id: 'turn-host'}} : {};
          queueMicrotask(() => inbound.write(JSON.stringify({id: request.id, result}) + '\n'));
        }
      });
      const connection = new AppServerConnection({readable: inbound, writable: outbound, generation});
      return {connection, close: async () => {await connection.close();}};
    };
    const app = createTaskPlatform({projectRoot: root, config, codexHomes: {project: join(root, 'codex'), global: join(root, 'codex')},
      gateway: {isDetailReaderMember: async () => false, isGroupBotPresent: async () => true,
        verifyGroupServiceContext: async () => false, sendRenderedMessageToTarget: async () => undefined} as never,
      dependencies: {runtimeFactory: factory, dockerRunner: docker, hostSampler: {sample: async () => ({totalBytes: 100e9, usedBytes: 1e9, managerAndInfrastructureBytes: 1e9, activeTurnPeakReserveBytes: 1e9, readySlotReserveBytes: 0})}}});
    try {
      const nativeHealth = vi.spyOn(AppServerCodexBackend.prototype, 'healthCheck').mockResolvedValue({ok: true});
      expect((await app.healthCheck()).ok).toBe(true);
      expect(nativeHealth).toHaveBeenCalledOnce(); nativeHealth.mockRestore();
      await app.recoverStartup();
      app.store.applyGroupServiceTransition({agentId: agentIdForApp(config.feishu.appId), chatId: 'oc_1', ownerUserId: 'ou_owner',
        status: 'enabled', source: 'owner', eventId: 'enable', expectedVersion: 0, occurredAt: 1, updatedAt: 'now'});
      const message = {chatId: 'oc_1', chatType: 'group' as const, userId: 'ou_member', wasMentioned: true,
        source: 'message' as const, messageId: 'host-input', text: 'inspect a repository in this workspace'};
      expect(await app.admitPersonalMessage!(message)).toBeUndefined();
      const admitted = await app.admitPersonalMessage!({...message, groupUserEvent: true});
      expect(admitted?.groupServiceVersion).toBe(1);
      expect(await app.admitPersonalMessage!(admitted!)).toEqual(admitted);
      await app.controller.handleMessage(admitted!);
      expect(app.store.listTasks()[0]).toMatchObject({mode: 'chat', runtimeMode: 'host-workspace', ownerUserId: 'ou_owner'});
      expect(app.store.listTasks()[0].projectId).toBeUndefined();
      const params = requests.find(request => request.method === 'thread/start')!.params;
      expect(params).toMatchObject({cwd: root, sandbox: 'danger-full-access', approvalPolicy: 'never'});
      expect(JSON.stringify(requests.find(request => request.method === 'turn/start')!.params.input))
        .toContain(config.replyPrivacyPrompt);
      expect(JSON.stringify(params.dynamicTools)).toContain('artifact_publish');
      expect(JSON.stringify(params.dynamicTools).includes('host_execution_acquire')).toBe(adaptive);
      expect(JSON.stringify(params.dynamicTools)).not.toMatch(/project_|\/workspace\//);
      const reply = await app.controller.handleMessage({chatId: 'oc_1', chatType: 'group', userId: 'ou_owner', wasMentioned: true, text: '/project switch old'});
      expect(reply.text).toContain('不再需要');
      expect(docker.run).not.toHaveBeenCalled();
    } finally {await app.close();}
  });
});
