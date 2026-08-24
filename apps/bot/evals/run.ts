// Eval runner: replays the golden set through the real agent loop against the
// real model, and reports which cases picked the wrong tools.
//
//   pnpm --filter @personal-assistant/bot eval            # everything
//   pnpm --filter @personal-assistant/bot eval email      # ids containing "email"
//
// Costs real tokens (a few cents for the full set), so it is never part of
// `pnpm test` — run it after touching the system prompt, a tool description,
// the context block, or the model/effort settings.
//
// SAFETY: every service is a stub. Nothing here can touch the real calendar,
// sheet, inbox or Notion workspace, and the stores write to a throwaway temp
// directory. The only real network call is to the Anthropic API.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv } from '../src/env.js';
import { createLogger } from '../src/log/logger.js';
import { runAgent } from '../src/agent/agent.js';
import { MemoryStore } from '../src/memory.js';
import { RemindersStore } from '../src/reminders.js';
import { StateStore } from '../src/state.js';
import { CASES, type EvalCase } from './cases.js';
import type { AgentDeps } from '../src/agent/types.js';

const CONCURRENCY = 4;

// Plausible read data, so the agent's first tool call gets a realistic answer
// and the turn proceeds the way it would in production.
const STUB_EVENT = {
  id: 'ev_stub_1',
  title: 'פגישה עם רונית',
  start: new Date('2026-08-20T13:00:00+03:00'),
  end: new Date('2026-08-20T14:00:00+03:00'),
  allDay: false,
  location: null,
};
const STUB_EMAIL = {
  id: '19fd21df991a2f14',
  threadId: 't1',
  from: 'עידו <ido@example.com>',
  to: 'me@example.com',
  subject: 'גורמה 26 - לה טרוף',
  dateIso: '2026-08-15T10:00:00+03:00',
  snippet: 'מזמין אותך לערב יין',
  bodyText: 'היי, מזמין אותך לגורמה 26 בלה טרוף. מאשר?',
  attachments: [],
  rfcMessageId: '<abc@mail>',
  labelIds: ['INBOX'],
};

// Any method not named below resolves to an empty list — the shape almost
// every unlisted reader returns. A stub that throws would still be safe (the
// agent turns throws into tool_failed) but would muddy the results.
function service<T extends object>(methods: Record<string, unknown>): T {
  return new Proxy(methods, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      return async () => [];
    },
  }) as T;
}

function stubDeps(dir: string, env: ReturnType<typeof loadEnv>): AgentDeps {
  const log = createLogger({ level: 'error' });
  return {
    env,
    log,
    gcal: service({
      listEvents: async () => [STUB_EVENT],
      searchEvents: async () => [STUB_EVENT],
      getEvent: async () => STUB_EVENT,
      createEvent: async () => STUB_EVENT,
      updateEvent: async () => STUB_EVENT,
      deleteEvent: async () => {},
    }),
    sheets: service({
      listExpenses: async () => [],
      listExpenseRows: async () => [],
      addExpense: async () => {},
      listBudgets: async () => [
        { category: 'סופר', monthly: 900, fixed: false },
        { category: 'אוכל בחוץ', monthly: 250, fixed: false },
        { category: 'קטנוע', monthly: 0, fixed: true },
      ],
      listCategories: async () => ['סופר', 'אוכל בחוץ', 'קטנוע', 'בילויים'],
      addCategory: async () => true,
      setBudget: async () => {},
      getPlan: async () => ({ income: 9000, savingsGoal: 900 }),
      listRecurring: async () => [],
      listIncomes: async () => [],
      listIncomeRows: async () => [],
      addIncome: async () => {},
      updateIncomeRow: async () => {},
      deleteIncomeRow: async () => {},
    }),
    tasks: service({ listOpen: async () => [], add: async () => ({ id: 't1', title: 'x' }) }),
    gmail: service({
      search: async () => [STUB_EMAIL],
      getMessage: async () => STUB_EMAIL,
      listLabels: async () => [{ id: 'L1', name: 'קניות' }],
      ensureLabel: async () => ({ id: 'L1', name: 'קניות' }),
      modifyMessages: async () => {},
      sendMessage: async () => ({ id: 's1', threadId: 't1' }),
    }),
    places: service({
      search: async () => [{ name: 'פז', address: 'הרצל 1', rating: 4.2, openNow: true }],
    }),
    market: service({
      hasFmp: true,
      fmpQuote: async () => ({ symbol: 'AAPL', price: 230, change: 2, changePercent: 0.9, previousClose: 228 }),
      quote: async () => ({ symbol: 'AAPL', price: 230, change: 2, changePercent: 0.9, previousClose: 228 }),
      usdIls: async () => 3.4,
    }),
    notion: service({
      addNote: async () => ({ url: 'https://notion.so/stub' }),
      listNotes: async () => [],
      search: async () => [],
    }),
    reminders: new RemindersStore(dir),
    memory: new MemoryStore(dir),
    state: new StateStore(dir),
  } as unknown as AgentDeps;
}

interface Outcome {
  id: string;
  ok: boolean;
  called: string[];
  problems: string[];
  outputTokens: number;
}

async function runCase(c: EvalCase, env: ReturnType<typeof loadEnv>): Promise<Outcome> {
  const dir = mkdtempSync(join(tmpdir(), 'eval-'));
  try {
    const result = await runAgent({
      deps: stubDeps(dir, env),
      chatJid: 'eval@s.whatsapp.net',
      text: c.message,
      senderName: 'ניר',
      recentTurns: c.history ?? [],
      expenseCategories: ['סופר', 'אוכל בחוץ', 'קטנוע', 'בילויים'],
    });
    const called = result.toolCalls.map((t) => t.name);
    const problems: string[] = [];
    for (const want of c.expect ?? []) {
      if (!called.includes(want)) problems.push(`missing ${want}`);
    }
    for (const bad of c.reject ?? []) {
      if (called.includes(bad)) problems.push(`called ${bad}`);
    }
    if (c.expectOneOf && !c.expectOneOf.some((t) => called.includes(t))) {
      problems.push(`none of ${c.expectOneOf.join('/')}`);
    }
    if (c.expectArgKeys) {
      const call = result.toolCalls.find((t) => t.name === c.expectArgKeys!.tool);
      const input = (call?.input ?? {}) as Record<string, unknown>;
      for (const key of c.expectArgKeys.keys) {
        if (input[key] === undefined) problems.push(`${c.expectArgKeys.tool} without ${key}`);
      }
    }
    return { id: c.id, ok: problems.length === 0, called, problems, outputTokens: result.usage.outputTokens };
  } catch (err) {
    return {
      id: c.id,
      ok: false,
      called: [],
      problems: [`threw: ${err instanceof Error ? err.message : String(err)}`],
      outputTokens: 0,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const env = loadEnv();
  const filter = process.argv[2];
  const cases = filter ? CASES.filter((c) => c.id.includes(filter)) : CASES;
  if (cases.length === 0) {
    console.error(`No cases match "${filter}".`);
    process.exit(1);
  }

  // Results are only meaningful against the model production actually runs.
  // The local .env has been seen pinned to an older model, which makes every
  // case fail (or pass) for reasons that have nothing to do with the prompt.
  const prodModel = 'claude-sonnet-5';
  if (env.ANTHROPIC_MODEL !== prodModel) {
    console.log(
      `\x1b[33mWarning:\x1b[0m ANTHROPIC_MODEL is "${env.ANTHROPIC_MODEL}", but production runs "${prodModel}".\n` +
        `Results below describe that model, not the deployed bot. To match production:\n` +
        `  ANTHROPIC_MODEL=${prodModel} pnpm --filter @personal-assistant/bot eval\n`,
    );
  }
  console.log(`Running ${cases.length} cases · model ${env.ANTHROPIC_MODEL} · effort ${env.AGENT_EFFORT}\n`);

  const outcomes: Outcome[] = [];
  const queue = [...cases];
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
      for (let c = queue.shift(); c; c = queue.shift()) {
        const outcome = await runCase(c, env);
        outcomes.push(outcome);
        const mark = outcome.ok ? '\x1b[32mPASS\x1b[0m' : '\x1b[31mFAIL\x1b[0m';
        console.log(`${mark}  ${outcome.id}`);
        if (!outcome.ok) {
          console.log(`      ${outcome.problems.join('; ')}`);
          console.log(`      called: ${outcome.called.join(', ') || '(none)'}`);
        }
      }
    }),
  );

  const failed = outcomes.filter((o) => !o.ok);
  const tokens = outcomes.reduce((a, o) => a + o.outputTokens, 0);
  console.log(
    `\n${outcomes.length - failed.length}/${outcomes.length} passed · ${tokens.toLocaleString()} output tokens`,
  );
  if (failed.length > 0) {
    console.log(`\nFailed: ${failed.map((f) => f.id).join(', ')}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
