import { describe, expect, it } from 'vitest';
import { NotionClient } from './notion.js';
import type { StateStore } from './state.js';
import {
  blockToLine,
  contentToBlocks,
  NotionApiError,
  isMissingObject,
} from './notion.js';

describe('isMissingObject', () => {
  it('recognizes a deleted/unshared object, and only that', () => {
    const gone = new NotionApiError('...', 404, '{"object":"error","code":"object_not_found"}');
    expect(isMissingObject(gone)).toBe(true);
    expect(isMissingObject(new NotionApiError('...', 401, 'unauthorized'))).toBe(false);
    expect(isMissingObject(new NotionApiError('...', 404, 'something else'))).toBe(false);
    expect(isMissingObject(new Error('Invalid id value'))).toBe(false);
    expect(isMissingObject('nope')).toBe(false);
  });
});

describe('contentToBlocks', () => {
  it('maps bullets, headings and paragraphs, skipping blank lines', () => {
    const blocks = contentToBlocks('# רעיון\n\nתיאור קצר\n- נקודה אחת\n* נקודה שתיים') as {
      type: string;
    }[];
    expect(blocks.map((b) => b.type)).toEqual([
      'heading_1',
      'paragraph',
      'bulleted_list_item',
      'bulleted_list_item',
    ]);
  });

  it('caps at 50 blocks', () => {
    const blocks = contentToBlocks(Array.from({ length: 60 }, (_, i) => `שורה ${i}`).join('\n'));
    expect(blocks).toHaveLength(50);
  });
});

describe('blockToLine', () => {
  const rt = (s: string) => ({ rich_text: [{ plain_text: s }] });

  it('renders the supported block types', () => {
    expect(blockToLine('paragraph', rt('טקסט'))).toBe('טקסט');
    expect(blockToLine('heading_2', rt('כותרת'))).toBe('## כותרת');
    expect(blockToLine('bulleted_list_item', rt('נקודה'))).toBe('- נקודה');
    expect(blockToLine('to_do', { ...rt('משימה'), checked: true })).toBe('[x] משימה');
    expect(blockToLine('quote', rt('ציטוט'))).toBe('> ציטוט');
  });

  it('returns an empty line for unsupported types', () => {
    expect(blockToLine('image', undefined)).toBe('');
    expect(blockToLine('divider', undefined)).toBe('');
  });
});

describe('withDatabase self-healing', () => {
  const silent = { warn() {}, info() {}, error() {}, debug() {} } as never;
  // Minimal StateStore surface: a cached id that can be cleared.
  function stubState(cached: string | null) {
    let id = cached;
    const cleared: string[] = [];
    return {
      cleared,
      get id() {
        return id;
      },
      store: {
        notionDbId: () => id,
        setNotionDbId: (_k: string, v: string) => {
          id = v;
        },
        clearNotionDbId: (k: string) => {
          cleared.push(k);
          id = null;
        },
      } as unknown as StateStore,
    };
  }
  const missing = new NotionApiError('gone', 404, '{"code":"object_not_found"}');

  it('clears the stale id and retries once with the re-resolved one', async () => {
    const st = stubState('stale-id');
    const client = new NotionClient('k', 'parent', silent);
    // Re-resolution finds the real database instead of hitting the network.
    (client as unknown as { findDatabaseByTitle: () => Promise<string> }).findDatabaseByTitle =
      async () => 'fresh-id';

    const seen: string[] = [];
    const out = await client.withDatabase('notes', st.store, async (db) => {
      seen.push(db);
      if (db === 'stale-id') throw missing;
      return 'wrote';
    });

    expect(out).toBe('wrote');
    expect(seen).toEqual(['stale-id', 'fresh-id']);
    expect(st.cleared).toEqual(['notes']);
  });

  it('gives up after one retry rather than looping', async () => {
    const st = stubState('stale-id');
    const client = new NotionClient('k', 'parent', silent);
    (client as unknown as { findDatabaseByTitle: () => Promise<string> }).findDatabaseByTitle =
      async () => 'fresh-id';

    let calls = 0;
    await expect(
      client.withDatabase('notes', st.store, async () => {
        calls++;
        throw missing;
      }),
    ).rejects.toThrow('gone');
    expect(calls).toBe(2);
  });

  it('does not touch the cached id for unrelated failures', async () => {
    const st = stubState('good-id');
    const client = new NotionClient('k', 'parent', silent);
    await expect(
      client.withDatabase('notes', st.store, async () => {
        throw new NotionApiError('rate limited', 429, '{}');
      }),
    ).rejects.toThrow('rate limited');
    expect(st.cleared).toEqual([]);
  });
});
