import {PassThrough} from 'node:stream';
import {join} from 'node:path';
import {describe, expect, it, vi} from 'vitest';
import {createTaskPlatform} from '../../src/app/createTaskPlatform.js';
import {AppServerConnection} from '../../src/appserver/AppServerConnection.js';
import {AppServerCodexBackend} from '../../src/appserver/AppServerCodexBackend.js';
import type {AppServerRuntimeFactory} from '../../src/appserver/AppServerCodexBackend.js';
import {parseCardActionValue} from '../../src/feishu/FeishuCardActions.js';
import * as modelCatalog from '../../src/models/CodexModelCatalog.js';
import {agentIdForApp} from '../../src/security/AgentExecutionIdentity.js';
import {sampleConfig} from '../helpers/fakes.js';
import {createTmpDir} from '../helpers/tmp.js';

describe('host workspace application', () => {
  it.each([false,true])('starts without Docker/project tools and adds scheduling only when enabled (adaptive=%s)', async adaptive => {
    const root = await createTmpDir(), config = sampleConfig(root);
    config.execution = {mode: 'host-workspace', workspaceRoot: root, ...(adaptive ? {scheduling:'adaptive' as const} : {})};
    config.personalAgent = {enabled: true, ownerUserId: 'ou_owner'};
    config.allowedUsers.push('ou_owner');
    config.replyPrivacyPrompt = '根据受众判断示例能否公开';
    config.projects = []; config.liveCards.enabled = false;
    config.taskPlatformRollout.enabled = true; config.taskPlatformRollout.conversationScopedTasks = true;
    config.userSandboxes = {enabled: false, enabledOwners: [], legacyFallbackEnabled: false, maxAppServersPerUser: 1,
      maxActiveTurnsPerUser: 1, processIdleTimeoutMinutes: 120, containerIdleTimeoutMinutes: 120, containerWrapperRetentionHours: 24};
    config.media = {enabled: true, storageRoot: join(root, 'media'), maxImagesPerTurn: 8, maxFilesPerTurn: 10,
      maxImageBytes: 100000, maxFileBytes: 100000, maxTotalBytesPerTurn: 1000000, pendingGroupAttachmentTtlMs: 300000, retentionHours: 24};
    const requests: {method: string; params: Record<string, unknown>}[] = [];
    let nextThread = 0;
    let failNextThread = false;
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
          if (request.method === 'thread/start' && failNextThread) {
            failNextThread = false;
            queueMicrotask(() => inbound.write(JSON.stringify({id: request.id, error: {code: -32000, message: 'start failed'}}) + '\n'));
            continue;
          }
          const result = request.method === 'initialize' ? {serverVersion: 'test'}
            : request.method === 'thread/start' ? {thread: {id: `thread-host-${++nextThread}`}}
            : request.method === 'thread/resume' ? {thread: {id: request.params.threadId}}
            : request.method === 'thread/read' ? {thread: {id: request.params.threadId, turns: []}}
            : request.method === 'turn/start' ? {turn: {id: 'turn-host'}} : {};
          queueMicrotask(() => inbound.write(JSON.stringify({id: request.id, result}) + '\n'));
        }
      });
      const connection = new AppServerConnection({readable: inbound, writable: outbound, generation});
      return {connection, close: async () => {await connection.close();}};
    };
    const resolveDetailMessageScope = vi.fn<NonNullable<import('../../src/feishu/FeishuGateway.js').FeishuGateway['resolveDetailMessageScope']>>()
      .mockResolvedValue({chatId: 'oc_1', chatType: 'group'});
    const app = createTaskPlatform({projectRoot: root, config, codexHomes: {project: join(root, 'codex'), global: join(root, 'codex')},
      gateway: {isDetailReaderMember: async () => false, isGroupBotPresent: async () => true,
        resolveDetailMessageScope,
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
      const ownerCommand = {...admitted!, userId: 'ou_owner', messageId: 'new-initial', text: '/new'};
      await app.controller.handleMessage(ownerCommand);
      const task = app.store.listTasks()[0]!;
      const previous = app.store.getActiveTaskContext(task.id)!;
      const oldProfile = task.executionProfile!;
      config.codex.executionProfiles.worker = {...config.codex.executionProfiles.worker, model: 'ark-code-latest'};
      failNextThread = true;
      await expect(app.controller.handleMessage({...ownerCommand, messageId: 'failed-context'})).rejects.toThrow('start failed');
      expect(app.store.getActiveTaskContext(task.id)).toEqual(previous);
      expect(app.store.getTask(task.id)?.executionProfile).toEqual(oldProfile);
      const rotated = await app.controller.handleMessage({...ownerCommand, messageId: 'new-context'});
      expect(rotated.text).toContain(`in task ${task.id}`);
      const next = app.store.getActiveTaskContext(task.id)!;
      expect(next).toMatchObject({codexThreadId: 'thread-host-2', checkpointMemoryId: expect.any(String)});
      expect(next.hostSchedulingToolRevision).toBe(adaptive ? 1 : undefined);
      expect(app.store.getTaskContext(previous.id)).toMatchObject({state: 'archived', executionProfile: oldProfile});
      expect(requests.filter(request => request.method === 'thread/start').at(-1)!.params.model).toBe('ark-code-latest');
      await app.controller.handleMessage({...ownerCommand, messageId: 'restore-context', text: `/use-context ${previous.id}`});
      expect(app.store.getTask(task.id)).toMatchObject({codexThreadId: previous.codexThreadId, executionProfile: oldProfile});
      const blank = await app.controller.handleMessage({...ownerCommand, messageId: 'blank-context', text: '/new --blank'});
      expect(blank.text).toContain(`in task ${task.id}`);
      expect(app.store.getActiveTaskContext(task.id)).toMatchObject({codexThreadId: 'thread-host-3'});
      expect(app.store.getActiveTaskContext(task.id)?.checkpointMemoryId).toBeUndefined();
      const catalog = vi.spyOn(modelCatalog, 'readCodexModelCatalog').mockResolvedValueOnce({
        kind: 'available',
        models: [{slug: 'gpt-6.2-sol', displayName: 'GPT 6.2 Sol', priority: 1, supportedReasoningLevels: ['medium']}],
      });
      const card = await app.controller.handleMessage({...ownerCommand, messageId: 'show-model', text: '/model'});
      catalog.mockRestore();
      const rendered = card.rendered?.preferred;
      expect(rendered?.kind).toBe('card');
      if (rendered?.kind !== 'card') throw Error('Expected a model selector');
      const payload = rendered.payload as {
        body: {elements: Array<{elements?: Array<{behaviors?: Array<{value: unknown}>}>}>};
      };
      const value = payload.body.elements[1]?.elements?.flatMap(element => element.behaviors ?? [])[0]?.value;
      const selection = parseCardActionValue(value, {model: 'gpt-6.2-sol', reasoning: 'medium', serviceTier: 'default'});
      expect(selection?.action).toMatchObject({kind: 'model_select', issuedGroupServiceVersion: 1});
      if (selection?.action.kind !== 'model_select') throw Error('Expected a model selection');
      const callback = {...selection, action: selection.action, messageId: 'om_model_card', userId: 'ou_owner'};
      for (const rejected of [
        {...callback, userId: 'ou_member'},
        {...callback, chatId: 'oc_other'},
        {...callback, action: {...callback.action, issuedGroupServiceVersion: undefined}},
        {...callback, action: {...callback.action, issuedGroupServiceVersion: 2}},
        {...callback, threadId: 'omt_other'},
      ]) {
        await expect(app.controller.handleCardAction(rejected)).resolves.toMatchObject({text: expect.stringContaining('重新发送 /model')});
      }
      expect(app.store.getTask(task.id)?.executionProfile?.effective.model).toBe('ark-code-latest');
      await expect(app.controller.handleCardAction(callback)).resolves.toMatchObject({text: expect.stringContaining('gpt-6.2-sol')});
      await app.controller.handleMessage(admitted!);
      expect(app.store.listTasks()).toHaveLength(1);
      expect(app.store.listTasks()[0]).toMatchObject({mode: 'chat', runtimeMode: 'host-workspace', ownerUserId: 'ou_owner'});
      expect(app.store.listTasks()[0].projectId).toBeUndefined();
      const params = requests.find(request => request.method === 'thread/start')!.params;
      expect(params).toMatchObject({cwd: root, sandbox: 'danger-full-access', approvalPolicy: 'never'});
      expect(JSON.stringify(requests.find(request => request.method === 'turn/start')!.params.input))
        .toContain(config.replyPrivacyPrompt);
      expect(requests.find(request => request.method === 'turn/start')!.params)
        .toMatchObject({threadId: 'thread-host-3', model: 'gpt-6.2-sol', effort: 'medium'});
      await expect(app.controller.handleMessage({...ownerCommand, messageId: 'new-during-turn'})).rejects.toThrow('正在执行');
      expect(JSON.stringify(params.dynamicTools)).toContain('artifact_publish');
      expect(JSON.stringify(params.dynamicTools).includes('host_execution_acquire')).toBe(adaptive);
      expect(JSON.stringify(params.dynamicTools)).not.toMatch(/project_|\/workspace\//);
      const reply = await app.controller.handleMessage({chatId: 'oc_1', chatType: 'group', userId: 'ou_owner', wasMentioned: true, text: '/project switch old'});
      expect(reply.text).toContain('不再需要');
      expect(docker.run).not.toHaveBeenCalled();
      const grant = {agentId: agentIdForApp(config.feishu.appId), chatId: 'oc_1', ownerUserId: 'ou_owner', source: 'owner' as const, updatedAt: 'now'};
      app.store.applyGroupServiceTransition({...grant, status: 'revoked', eventId: 'disable', expectedVersion: 1, occurredAt: 2});
      app.store.applyGroupServiceTransition({...grant, status: 'enabled', eventId: 're-enable', expectedVersion: 2, occurredAt: 3});
      await expect(app.controller.handleCardAction(callback)).resolves.toMatchObject({text: expect.stringContaining('重新发送 /model')});
    } finally {await app.close();}
  });
});
