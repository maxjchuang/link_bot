import type Database from 'better-sqlite3';
import type {AppServerTurnCardRecord} from '../livecards/AppServerTurnCardStore.js';

/** Copy only the visible answer region, never folded commands or raw model output. */
export function publishedCardAnswer(card: Record<string, unknown>): string | undefined {
  const find = (node: unknown): Record<string, unknown> | undefined => {
    if (!node || typeof node !== 'object') return;
    if (!Array.isArray(node) && (node as Record<string, unknown>).element_id === 'turn_primary') return node as Record<string, unknown>;
    for (const child of Object.values(node)) {const found = find(child); if (found) return found;}
  };
  const primary = find(card);
  if (!primary) return;
  const parts: string[] = [];
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const value = node as Record<string, unknown>;
    if (value.tag === 'collapsible_panel') return;
    if (value.tag === 'markdown' && typeof value.content === 'string') parts.push(value.content);
    else for (const child of Object.values(node)) visit(child);
  };
  visit(primary);
  const answer = parts.join('\n\n').trim();
  return answer && answer.length <= 24000 ? answer : undefined;
}

/** Remote message/chat provenance is checked before this lookup; never restore unsent intents. */
export function readPublishedCardAnswer(db: Database.Database, messageId: string, chatId: string): string | undefined {
  const row = db.prepare(`SELECT payload FROM live_cards WHERE
    json_extract(payload,'$.publicDelivery.messageId')=? LIMIT 1`).get(messageId) as {payload: string} | undefined;
  if (!row) return;
  const card = JSON.parse(row.payload) as AppServerTurnCardRecord;
  if (card.target.chatId !== chatId) return;
  if (card.publicDelivery?.messageId === messageId && ['finalized', 'interrupted'].includes(card.state)) return card.publicDelivery.text;
}
