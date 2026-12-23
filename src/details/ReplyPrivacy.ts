import type { BotConfig } from '../domain/types.js';
import { sanitizePublicAnswerText } from './DetailSanitizer.js';

const defaultPrompt = '发送回复前，结合当前受众和上下文判断哪些内容可以分享。保留有助于理解的代码、示例值和业务链接。真实凭据或不适合当前受众的信息只隐去必要部分，简要说明原因。';

/** Personal-agent replies are reviewed by the generating model. Keep transport cleanup separate. */
export function formatModelReply(text: string): string {
  return text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

export function replyPrivacy(config: Pick<BotConfig, 'personalAgent' | 'replyPrivacyPrompt'>) {
  const enabled = config.personalAgent?.enabled === true;
  return {
    instructions: enabled ? config.replyPrivacyPrompt ?? defaultPrompt : undefined,
    format: enabled ? formatModelReply : sanitizePublicAnswerText,
  };
}
