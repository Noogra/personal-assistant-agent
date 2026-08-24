// Wiring test for the agent loop: a real Anthropic client pointed at a
// scripted fetch, so the SDK's tool runner actually executes our tool and
// loops. Verifies text extraction, turn-state plumbing, and usage counting.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import { runAgent, AgentError, describeToolError, supportsEffort } from './agent.js';
import type { AgentDeps } from './types.js';
import type { GcalEvent, GoogleCalendar } from '../gcal.js';
import type { Logger } from '../log/logger.js';
import { MemoryStore } from '../memory.js';
import { RemindersStore } from '../reminders.js';
import { StateStore } from '../state.js';
import type { Env } from '../env.js';

const log = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  child: () => log,
} as unknown as Logger;

function apiMessage(content: unknown[], stopReason: string) {
  return {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-5',
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: 100,
      output_tokens: 20,
      cache_read_input_tokens: 50,
      cache_creation_input_tokens: 0,
    },
  };
}

function scriptedClient(responses: unknown[]): Anthropic {
  let i = 0;
  return new Anthropic({
    apiKey: 'test-key',
    maxRetries: 0,
    fetch: async () =>
      new Response(JSON.stringify(responses[Math.min(i++, responses.length - 1)]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agent-test-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makeDeps(gcal: Partial<Record<keyof GoogleCalendar, unknown>>): AgentDeps {
  return {
    env: {
      ANTHROPIC_API_KEY: 'test-key',
      ANTHROPIC_MODEL: 'claude-sonnet-5',
      AGENT_EFFORT: 'low',
      AGENT_MAX_ITERATIONS: 8,
      OWNER_DISPLAY_NAME: 'בעל הבית',
    } as Env,
    log,
    gcal: gcal as unknown as GoogleCalendar,
    sheets: null,
    tasks: null,
    gmail: null,
    contacts: null,
    market: null,
    notion: null,
    reminders: new RemindersStore(dir),
    memory: new MemoryStore(dir),
    state: new StateStore(dir),
  };
}

describe('runAgent', () => {
  it('runs a tool-use loop and returns the final text with turn state', async () => {
    const events: GcalEvent[] = [
      {
        id: 'ev1',
        title: 'רופא שיניים',
        start: new Date('2026-08-04T10:00:00+03:00'),
        end: new Date('2026-08-04T11:00:00+03:00'),
        allDay: false,
        location: null,
        attendees: [],
      },
    ];
    const deps = makeDeps({ listEvents: async () => events });

    const client = scriptedClient([
      apiMessage(
        [
          {
            type: 'tool_use',
            id: 'toolu_1',
            name: 'calendar_list',
            input: { from_iso: '2026-08-04T00:00:00+03:00', to_iso: '2026-08-05T00:00:00+03:00' },
          },
        ],
        'tool_use',
      ),
      apiMessage([{ type: 'text', text: 'מחר: רופא שיניים · 10:00.' }], 'end_turn'),
    ]);

    const result = await runAgent({
      deps,
      chatJid: 'chat@s.whatsapp.net',
      text: 'מה יש לי מחר?',
      client,
    });

    expect(result.replyHe).toBe('מחר: רופא שיניים · 10:00.');
    expect(result.touchedEvents).toHaveLength(1);
    expect(result.touchedEvents[0]?.id).toBe('ev1');
    expect(result.undoable).toBeUndefined();
    expect(result.usage.iterations).toBe(2);
    expect(result.usage.cachedInputTokens).toBe(100);
  });

  it('resumes a pause_turn from server-side web search and counts searches', async () => {
    const deps = makeDeps({});
    const paused = apiMessage(
      [
        {
          type: 'server_tool_use',
          id: 'srvtoolu_1',
          name: 'web_search',
          input: { query: 'סושי תל אביב' },
        },
      ],
      'pause_turn',
    ) as { usage: Record<string, unknown> };
    paused.usage['server_tool_use'] = { web_search_requests: 1 };

    const client = scriptedClient([
      paused,
      apiMessage([{ type: 'text', text: 'מצאתי. סושי בר · 4.6.' }], 'end_turn'),
    ]);

    const result = await runAgent({ deps, chatJid: 'chat@s.whatsapp.net', text: 'סושי טוב?', client });
    expect(result.replyHe).toBe('מצאתי. סושי בר · 4.6.');
    expect(result.usage.iterations).toBe(2);
    expect(result.usage.webSearches).toBe(1);
  });

  it('throws AgentError on an empty final reply', async () => {
    const deps = makeDeps({});
    const client = scriptedClient([apiMessage([], 'end_turn')]);
    await expect(
      runAgent({ deps, chatJid: 'chat@s.whatsapp.net', text: 'היי', client }),
    ).rejects.toThrowError(AgentError);
  });

  it('throws AgentError when the reply was truncated by max_tokens', async () => {
    const deps = makeDeps({});
    const client = scriptedClient([apiMessage([{ type: 'text', text: 'חצי תשו' }], 'max_tokens')]);
    await expect(
      runAgent({ deps, chatJid: 'chat@s.whatsapp.net', text: 'היי', client }),
    ).rejects.toThrowError(AgentError);
  });
});


describe('describeToolError', () => {
  it('keeps the first line and drops the rest of a fat API body', () => {
    const err = new Error(
      'Places API responded 403: {\n  "error": {\n    "code": 403,\n    "message": "..."',
    );
    expect(describeToolError(err)).toBe('Places API responded 403: {');
  });

  it('passes a short message through', () => {
    expect(describeToolError(new Error('Invalid id value'))).toBe('Invalid id value');
  });

  it('truncates a very long single line', () => {
    const out = describeToolError(new Error('x'.repeat(500)));
    expect(out).toHaveLength(201);
    expect(out.endsWith('…')).toBe(true);
  });

  it('handles a non-Error throw', () => {
    expect(describeToolError('boom')).toBe('boom');
  });
});


describe('supportsEffort', () => {
  it('is true for the Claude 5 family', () => {
    expect(supportsEffort('claude-sonnet-5')).toBe(true);
    expect(supportsEffort('claude-opus-5')).toBe(true);
    expect(supportsEffort('claude-fable-5')).toBe(true);
  });

  it('is false for Haiku 4.5, which 400s on the parameter', () => {
    expect(supportsEffort('claude-haiku-4-5-20251001')).toBe(false);
  });

  it('is false for anything unrecognized — dropping effort beats a 400', () => {
    expect(supportsEffort('some-future-model')).toBe(false);
  });
});
