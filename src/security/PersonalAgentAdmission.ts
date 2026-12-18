import type {BotConfig} from '../domain/types.js';
import type {TaskActorContext} from '../feishu/FeishuTaskController.js';
import type {SqliteStateStore} from '../state/SqliteStateStore.js';
import {agentIdForApp} from './AgentExecutionIdentity.js';
import {isAuthorizedChat} from './guards.js';
import {groupDisabledByOwner} from './GroupServiceTypes.js';
import {randomUUID} from 'node:crypto';

/** Ordinary task admission only. It never grants host/admin/approval authority. */
export class PersonalAgentAdmission {
  constructor(private readonly config: Pick<BotConfig, 'personalAgent'|'feishu'|'restrictChatIds'|'allowedChatIds'>,
    private readonly store: Pick<SqliteStateStore, 'getGroupService'|'applyGroupServiceTransition'>,
    /** Fresh verification of both the requesting member and this bot's presence. */
    private readonly isCurrentMember: (chatId: string, userId: string) => Promise<boolean>,
    private readonly isBotPresent?: (chatId: string) => Promise<boolean>) {}

  async admit(actor: TaskActorContext, groupUserEvent = false): Promise<TaskActorContext | undefined> {
    const mode = this.config.personalAgent;
    if (!mode?.enabled || !actor.userId || !actor.chatId) return undefined;
    // Strip any supplied epoch. Only a server-side grant may populate this field.
    const {groupServiceVersion: _untrustedVersion, ...principal} = actor;
    if (actor.chatType === 'private') return actor.userId === mode.ownerUserId ? principal : undefined;
    if (!isAuthorizedChat(this.config, actor)) return undefined;
    const agentId = agentIdForApp(this.config.feishu.appId);
    const before = this.store.getGroupService(agentId, actor.chatId);
    if (before && before.ownerUserId !== mode.ownerUserId || groupDisabledByOwner(before)) return undefined;
    try {
      const verified = groupUserEvent && actor.messageId
        ? await this.isBotPresent?.(actor.chatId)
        : await this.isCurrentMember(actor.chatId, actor.userId);
      if (!verified) return undefined;
    }
    catch {return undefined;}
    if (!this.config.personalAgent?.enabled || this.config.personalAgent.ownerUserId !== mode.ownerUserId) return undefined;
    let after = this.store.getGroupService(agentId, actor.chatId);
    if (after?.version !== before?.version) {
      // Concurrent first messages may share a newly established policy epoch, never a revoke/re-enable.
      if (before || after?.version !== 1 || after.source !== 'policy' || after.status !== 'enabled'
        || after.ownerUserId !== mode.ownerUserId) return undefined;
    } else if (after?.status !== 'enabled') {
      const now = new Date();
      after = this.store.applyGroupServiceTransition({agentId, chatId: actor.chatId, ownerUserId: mode.ownerUserId,
        status: 'enabled', disabledByOwner: false, expectedVersion: before?.version ?? 0,
        eventId: `member-policy:${randomUUID()}`, source: 'policy',
        occurredAt: Math.max(now.getTime(), before?.occurredAt ?? 0), updatedAt: now.toISOString()});
      if (after?.version !== (before?.version ?? 0) + 1 || after.source !== 'policy') return undefined;
    }
    if (after?.status !== 'enabled' || after.ownerUserId !== mode.ownerUserId || groupDisabledByOwner(after)) return undefined;
    return {...principal, groupServiceVersion: after.version};
  }
}
