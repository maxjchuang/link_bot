import {describe, expect, it} from 'vitest';
import {modelManagementCommand} from '../../src/commands/ModelManagementIntent.js';

describe('explicit model management intent', () => {
  it.each(['切换为 gpt 6.2 astra', '@bot 请帮我切换模型到 gpt-6.2-astra', '把模型切换成 GPT-6.2-ASTRA'])('routes %s through the command controller', text => {
    expect(modelManagementCommand(text)).toBe('/model gpt-6.2-astra');
  });
  it.each(['不要切换为 gpt-6.2-astra', '为什么切换为 gpt-6.2-astra', '解释 gpt-6.2-astra 的区别',
    '切换为 gpt-6.2-astra 吗？', '写一篇“切换为 gpt-6.2-astra”的文档', '切换为 gpt-6.2-astra，然后删库'])('does not hijack ordinary work: %s', text => {
    expect(modelManagementCommand(text)).toBeUndefined();
  });
});
