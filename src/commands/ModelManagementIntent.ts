/** Only whole-message, explicit switches. Discussion, quotes and negations are ordinary tasks. */
export function modelManagementCommand(text: string): string | undefined {
  const request = text.replace(/^(?:@\S+(?:\s+|$))*/, '').trim();
  const match = request.match(/^(?:请)?(?:帮我)?(?:把模型)?切换(?:模型)?(?:为|到|成)\s*((?:gpt|codex|claude|gemini)[a-z0-9 ._-]*|o\d[a-z0-9._-]*)[。！!]?$/i);
  if (!match) return;
  return `/model ${match[1]!.trim().toLowerCase().replace(/\s+/g, '-')}`;
}
