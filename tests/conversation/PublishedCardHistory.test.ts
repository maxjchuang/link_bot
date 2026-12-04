import {describe, expect, it} from 'vitest';
import {SqliteStateStore} from '../../src/state/SqliteStateStore.js';
import {publishedCardAnswer, readPublishedCardAnswer} from '../../src/conversation/PublishedCardHistory.js';

describe('confirmed public card history', () => {
  it('copies only the visible answer, never folded commands or arbitrary old cards', () => {
    expect(publishedCardAnswer({body: {elements: [
      {element_id: 'turn_primary', tag: 'column_set', columns: [{elements: [{tag: 'markdown', content: '**Public answer**'}]}]},
      {tag: 'collapsible_panel', elements: [{tag: 'markdown', content: 'private command output'}]},
    ]}})).toBe('**Public answer**');
    expect(publishedCardAnswer({body: {elements: [{tag: 'markdown', content: 'unclassified legacy content'}]}})).toBeUndefined();
  });
  it('requires the exact delivered message and chat and never exposes a pending intent', () => {
    const store = new SqliteStateStore(':memory:');
    try {
      const save = (state: string, extra = {}) => {
        store.db.prepare(`INSERT OR REPLACE INTO live_cards(id,payload,created_at,updated_at)
          VALUES ('test',?,'now','now')`).run(JSON.stringify({target: {chatId: 'group'}, cardMessageId: 'card', state,
            finalizationIntent: {publishedAnswer: 'public', fallbackText: 'actual fallback'}, ...extra}));
      };
      save('finalizing');
      expect(readPublishedCardAnswer(store.db, 'card', 'group')).toBeUndefined();
      save('finalized', {publicDelivery: {messageId: 'card', text: 'public'}});
      expect(readPublishedCardAnswer(store.db, 'card', 'group')).toBe('public');
      expect(readPublishedCardAnswer(store.db, 'card', 'another')).toBeUndefined();
      expect(readPublishedCardAnswer(store.db, 'another', 'group')).toBeUndefined();
      save('finalized', {fallbackMessageId: 'fallback', publicDelivery: {messageId: 'fallback', text: 'actual fallback'}});
      expect(readPublishedCardAnswer(store.db, 'card', 'group')).toBeUndefined();
      expect(readPublishedCardAnswer(store.db, 'fallback', 'group')).toBe('actual fallback');
    } finally {store.close();}
  });
});
