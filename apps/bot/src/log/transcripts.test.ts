import { describe, expect, it } from 'vitest';
import { summarizeHealth } from './transcripts.js';

const line = (o: Record<string, unknown>) => `${JSON.stringify(o)}\n`;
const WEEK_AGO = '2026-08-10T00:00:00.000Z';

describe('summarizeHealth', () => {
  it('counts failures per tool, worst first, with a sample', () => {
    const jsonl =
      line({
        at: '2026-08-12T10:00:00.000Z',
        toolCalls: [
          { name: 'notion_note_add', result: '<error: Error: Notion API responded 404' },
          { name: 'expenses_add', result: '{"status":"ok"}' },
        ],
        reply: 'ok',
      }) +
      line({
        at: '2026-08-13T10:00:00.000Z',
        toolCalls: [
          { name: 'notion_note_add', result: '<error: Error: Notion API responded 404' },
          { name: 'email_draft', result: '{"status":"invalid_message_id"}' },
        ],
        reply: 'ok',
      });
    const r = summarizeHealth(jsonl, WEEK_AGO);
    expect(r.turns).toBe(2);
    expect(r.toolCalls).toBe(4);
    expect(r.failuresByTool).toEqual([
      { tool: 'notion_note_add', count: 2, sample: 'Error: Notion API responded 404' },
      { tool: 'email_draft', count: 1, sample: '{"status":"invalid_message_id"}' },
    ]);
  });

  it('ignores anything older than the window', () => {
    const jsonl =
      line({ at: '2026-08-01T10:00:00.000Z', toolCalls: [{ name: 'x', result: '<error: old' }], reply: 'ok' }) +
      line({ at: '2026-08-14T10:00:00.000Z', toolCalls: [], reply: 'ok' });
    const r = summarizeHealth(jsonl, WEEK_AGO);
    expect(r.turns).toBe(1);
    expect(r.failuresByTool).toEqual([]);
  });

  it('counts turns the user never got a reply to', () => {
    const jsonl =
      line({ at: '2026-08-13T10:00:00.000Z', toolCalls: [], reply: null }) +
      line({ at: '2026-08-13T11:00:00.000Z', toolCalls: [], reply: 'ok' });
    expect(summarizeHealth(jsonl, WEEK_AGO).deadTurns).toBe(1);
  });

  it('does not count honest negatives as breakage', () => {
    const jsonl = line({
      at: '2026-08-13T10:00:00.000Z',
      reply: 'ok',
      toolCalls: [
        { name: 'calendar_delete', result: '{"status":"not_found"}' },
        { name: 'calendar_delete', result: '{"status":"ambiguous"}' },
        { name: 'email_label', result: '{"status":"nothing_to_do"}' },
      ],
    });
    const r = summarizeHealth(jsonl, WEEK_AGO);
    expect(r.toolCalls).toBe(3);
    expect(r.failuresByTool).toEqual([]);
  });

  it('counts an unconfigured integration, which is a real thing to fix', () => {
    const jsonl = line({
      at: '2026-08-13T10:00:00.000Z',
      reply: 'ok',
      toolCalls: [{ name: 'contacts_search', result: '{"error":"not_configured"}' }],
    });
    expect(summarizeHealth(jsonl, WEEK_AGO).failuresByTool[0]?.tool).toBe('contacts_search');
  });

  it('survives a torn line from a write in progress', () => {
    const jsonl =
      line({ at: '2026-08-13T10:00:00.000Z', toolCalls: [], reply: 'ok' }) + '{"at":"2026-08-13T1';
    expect(summarizeHealth(jsonl, WEEK_AGO).turns).toBe(1);
  });

  it('reports nothing for an empty log', () => {
    expect(summarizeHealth('', WEEK_AGO)).toEqual({
      turns: 0,
      toolCalls: 0,
      deadTurns: 0,
      failuresByTool: [],
    });
  });
});
