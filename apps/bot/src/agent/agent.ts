// The agent loop. One WhatsApp message in → tool-calling loop on
// claude-sonnet-5 via the SDK's tool runner → one Hebrew reply out.
//
// The system prompt + tool schemas are static and cached; the per-message
// context is a single user turn. No prefill, no sampling params, no explicit
// thinking config (Sonnet 5 runs adaptive thinking by default, and it counts
// against max_tokens — hence the generous budget).

import Anthropic from '@anthropic-ai/sdk';
import { nowIsoInJerusalem } from '@personal-assistant/shared';
import { SYSTEM_PROMPT } from './prompt.js';
import { renderAgentContext, type ConversationTurn, type RecentReminderFire } from './context.js';
import { buildTools } from './tools.js';
import { previewResult, type TranscriptToolCall } from '../log/transcripts.js';
import type { RecurringItem } from '../sheets.js';
import type {
  AgentDeps,
  PendingEmailDraft,
  TouchedEvent,
  TurnState,
  UndoableAction,
} from './types.js';

// Adaptive thinking counts against this, so it is a reasoning budget as much
// as a reply budget — at 2048 a multi-step turn could hit max_tokens and die
// with no reply at all. Replies average ~400 tokens; the headroom is for
// thinking, not for length.
const MAX_TOKENS = 4096;

// Anthropic's server-side web search — executes on Anthropic's infra, so
// there's no run() and no client-side plumbing. Declared as a static constant
// because the serialized tool list is part of the cached prompt prefix.
// Capped per message to bound cost ($10/1K searches). No user_location: the
// API rejects country "IL" ("Country code IL is not supported"), and since
// this tool rides on EVERY request, an invalid field here breaks the whole
// bot — Hebrew queries localize results well enough on their own.
const WEB_SEARCH_TOOL = {
  type: 'web_search_20260209' as const,
  name: 'web_search' as const,
  max_uses: 5,
};

// Only the Claude 5 family accepts output_config.effort; Haiku 4.5 answers a
// request carrying it with a 400, which would fail EVERY message rather than
// degrade. Since the model id is a plain env var, a one-line config change
// could otherwise take the whole bot down — so the parameter is sent only
// where it is known to work, and quietly dropped everywhere else.
// Exported for tests.
export function supportsEffort(model: string): boolean {
  return /(?:opus|sonnet|fable)-5/.test(model);
}

// A short, model-readable description of a thrown tool error. Upstream API
// errors carry their whole response body; only the first line is useful to
// the model and the rest just burns context. Exported for tests.
export function describeToolError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const firstLine = raw.split('\n')[0]!.trim();
  return firstLine.length > 200 ? `${firstLine.slice(0, 200)}…` : firstLine;
}

export class AgentError extends Error {
  constructor(
    public readonly reason: 'empty_reply' | 'max_tokens' | 'no_response',
    message: string,
    // Tool calls made before the failure — so the transcript log keeps them.
    public readonly toolCalls: TranscriptToolCall[] = [],
  ) {
    super(message);
    this.name = 'AgentError';
  }
}

export interface AgentResult {
  replyHe: string;
  touchedEvents: TouchedEvent[];
  // undefined = no change this turn; null = cleared; value = replace.
  undoable?: UndoableAction | null | undefined;
  // Same tri-state for the outgoing email draft.
  pendingEmail?: PendingEmailDraft | null | undefined;
  todosMutated: boolean;
  budgetsMutated: boolean;
  financesMutated: boolean;
  // Every tool call this turn, in order — for the transcript log.
  toolCalls: TranscriptToolCall[];
  usage: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    iterations: number;
    webSearches: number;
  };
}

export interface AgentImage {
  base64: string;
  mediaType: 'image/jpeg' | 'image/png' | 'image/webp';
}

export interface RunAgentOptions {
  deps: AgentDeps;
  chatJid: string;
  text: string;
  // Attached photo (receipt etc.) — appended to the user turn as an image block.
  image?: AgentImage | undefined;
  now?: Date | undefined;
  senderName?: string | undefined;
  recentTurns?: ConversationTurn[] | undefined;
  recentReminderFires?: RecentReminderFire[] | undefined;
  openTodos?: string[] | undefined;
  expenseCategories?: string[] | undefined;
  recurringCosts?: RecurringItem[] | undefined;
  recentEmailAlerts?: { id: string; from: string; subject: string }[] | undefined;
  client?: Anthropic; // injectable for tests
}

export async function runAgent(opts: RunAgentOptions): Promise<AgentResult> {
  const { deps } = opts;
  const now = opts.now ?? new Date();
  const client = opts.client ?? new Anthropic({ apiKey: deps.env.ANTHROPIC_API_KEY });

  const turn: TurnState = {
    chatJid: opts.chatJid,
    now,
    touchedEvents: [],
    todosMutated: false,
    budgetsMutated: false,
    financesMutated: false,
  };

  const contextBlock = renderAgentContext({
    currentIsoJerusalem: nowIsoInJerusalem(now),
    senderName: opts.senderName,
    message: opts.text,
    memoryFacts: deps.memory.list(),
    knownEvents: deps.state.knownEvents(opts.chatJid),
    openTodos: opts.openTodos ?? [],
    expenseCategories: opts.expenseCategories ?? [],
    recurringCosts: opts.recurringCosts ?? [],
    pendingEmail: deps.state.pendingEmail(opts.chatJid),
    recentEmailAlerts: opts.recentEmailAlerts ?? deps.state.recentEmails(),
    recentTurns: opts.recentTurns ?? [],
    recentReminderFires: opts.recentReminderFires ?? [],
  });

  // Record every tool call for the transcript log by wrapping run().
  //
  // A throwing tool is turned into a structured result rather than being
  // rethrown. Raw exceptions reach the model as a stack-trace fragment
  // ("Invalid id value"), which says nothing about what went wrong or what to
  // do next — so it retries the same call with another guess. A tagged object
  // with the tool name and a recovery hint gives it something to act on, and
  // keeps one failing integration from taking down the whole turn.
  const toolCalls: TranscriptToolCall[] = [];
  const tools = buildTools(deps, turn).map((t) => ({
    ...t,
    run: async (input: never, runnerArg: never) => {
      try {
        const result = await (t.run as (i: never, r: never) => Promise<unknown>)(input, runnerArg);
        toolCalls.push({ name: t.name, input, result: previewResult(result) });
        return result as string;
      } catch (err) {
        toolCalls.push({ name: t.name, input, result: `<error: ${String(err)}>` });
        deps.log.warn({ err, tool: t.name }, 'Tool threw — returning a structured failure.');
        return JSON.stringify({
          status: 'tool_failed',
          tool: t.name,
          error: describeToolError(err),
          hint: 'The call itself failed — this is not a "no results" answer. Do not repeat it with a guessed or altered identifier. Look the value up with a search tool, or tell the user plainly what did not work.',
        });
      }
    },
  }));

  const userContent: Anthropic.Beta.Messages.BetaContentBlockParam[] = [
    { type: 'text', text: contextBlock },
  ];
  if (opts.image) {
    userContent.push({
      type: 'image',
      source: { type: 'base64', media_type: opts.image.mediaType, data: opts.image.base64 },
    });
  }

  const runner = client.beta.messages.toolRunner({
    model: deps.env.ANTHROPIC_MODEL,
    max_tokens: MAX_TOKENS,
    ...(supportsEffort(deps.env.ANTHROPIC_MODEL)
      ? { output_config: { effort: deps.env.AGENT_EFFORT } }
      : {}),
    max_iterations: deps.env.AGENT_MAX_ITERATIONS,
    // 1h rather than the default 5m. Measured over ~190 real turns: 54% of
    // them started cold on the 5m cache (88% warm when the previous message
    // was <5min earlier, 8% at 5-60min), because a personal bot is used in
    // bursts with long gaps. The 1h window converts most of those to reads at
    // the cost of a 2x rather than 1.25x write. Worth re-measuring from the
    // transcript log's usage figures if the usage pattern changes.
    system: [
      { type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral', ttl: '1h' } },
    ],
    tools: [...tools, WEB_SEARCH_TOOL],
    messages: [{ role: 'user', content: userContent }],
  });

  const usage = {
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    iterations: 0,
    webSearches: 0,
  };
  let final: Anthropic.Beta.Messages.BetaMessage | null = null;
  for await (const message of runner) {
    usage.iterations += 1;
    usage.inputTokens += message.usage.input_tokens;
    usage.cachedInputTokens += message.usage.cache_read_input_tokens ?? 0;
    usage.outputTokens += message.usage.output_tokens;
    usage.webSearches += message.usage.server_tool_use?.web_search_requests ?? 0;
    final = message;
    // A long server-side web-search turn can stop with "pause_turn"; the tool
    // runner doesn't auto-resume it — push the paused assistant turn back so
    // the next iteration continues where the server left off.
    if (message.stop_reason === 'pause_turn') {
      runner.pushMessages({ role: 'assistant', content: message.content });
    }
  }

  if (!final) throw new AgentError('no_response', 'Tool runner yielded no messages.', toolCalls);
  if (final.stop_reason === 'max_tokens') {
    throw new AgentError('max_tokens', 'Reply truncated by max_tokens.', toolCalls);
  }

  const replyHe = final.content
    .filter((b): b is Anthropic.Beta.Messages.BetaTextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim();
  if (!replyHe) throw new AgentError('empty_reply', 'Agent produced no text reply.', toolCalls);

  return {
    replyHe,
    touchedEvents: turn.touchedEvents,
    undoable: turn.undoable,
    pendingEmail: turn.pendingEmail,
    todosMutated: turn.todosMutated,
    budgetsMutated: turn.budgetsMutated,
    financesMutated: turn.financesMutated,
    toolCalls,
    usage,
  };
}
