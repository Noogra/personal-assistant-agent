import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildTools, findRecentDuplicate, isEmailAddress } from './tools.js';
import type { AgentDeps, TurnState } from './types.js';
import type { GcalEvent, GoogleCalendar } from '../gcal.js';
import type { GoogleTasks } from '../tasks.js';
import type { GoogleGmail } from '../gmail.js';
import type { GoogleContacts } from '../contacts.js';
import type { MarketData } from '../market.js';
import type { NotionClient } from '../notion.js';
import type { GoogleSheets, Expense, ExpenseRow, Income, IncomeRow } from '../sheets.js';
import type { Logger } from '../log/logger.js';
import { MemoryStore } from '../memory.js';
import { RemindersStore } from '../reminders.js';
import { StateStore } from '../state.js';
import type { Env } from '../env.js';

const NOW = new Date('2026-08-03T10:00:00+03:00');

const log = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  child: () => log,
} as unknown as Logger;

function gcalEvent(overrides: Partial<GcalEvent> = {}): GcalEvent {
  return {
    id: 'ev1',
    title: 'רופא שיניים',
    start: new Date('2026-08-04T10:00:00+03:00'),
    end: new Date('2026-08-04T11:00:00+03:00'),
    allDay: false,
    location: null,
    attendees: [],
    ...overrides,
  };
}

interface StubServices {
  gcal?: Partial<Record<keyof GoogleCalendar, unknown>>;
  tasks?: Partial<Record<keyof GoogleTasks, unknown>> | null;
  sheets?: Partial<Record<keyof GoogleSheets, unknown>> | null;
  gmail?: Partial<Record<keyof GoogleGmail, unknown>> | null;
  contacts?: Partial<Record<keyof GoogleContacts, unknown>> | null;
  market?: Partial<Record<keyof MarketData, unknown>> | null;
  notion?: Partial<Record<keyof NotionClient, unknown>> | null;
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tools-test-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makeDeps(stubs: StubServices = {}): { deps: AgentDeps; turn: TurnState } {
  const deps: AgentDeps = {
    env: {
      ANTHROPIC_MODEL: 'claude-sonnet-5',
      AGENT_EFFORT: 'low',
      AGENT_MAX_ITERATIONS: 8,
      MONTH_START_DAY: 1,
    } as Env,
    log,
    gcal: (stubs.gcal ?? {}) as unknown as GoogleCalendar,
    sheets:
      stubs.sheets === undefined
        ? null
        : // expenses_add/incomes_add read recent rows back for the duplicate
          // guard; default them to "nothing recorded yet".
          ({ listExpenseRows: async () => [], listIncomeRows: async () => [], listRecurring: async () => [], ...stubs.sheets } as unknown as GoogleSheets),
    tasks: stubs.tasks === undefined ? null : (stubs.tasks as unknown as GoogleTasks),
    contacts: stubs.contacts === undefined ? null : (stubs.contacts as unknown as GoogleContacts),
    gmail: stubs.gmail === undefined ? null : (stubs.gmail as unknown as GoogleGmail),
    market: stubs.market === undefined ? null : (stubs.market as unknown as MarketData),
    notion: stubs.notion === undefined ? null : (stubs.notion as unknown as NotionClient),
    reminders: new RemindersStore(dir),
    memory: new MemoryStore(dir),
    state: new StateStore(dir),
  };
  const turn: TurnState = {
    chatJid: 'chat@s.whatsapp.net',
    now: NOW,
    touchedEvents: [],
    todosMutated: false,
    budgetsMutated: false,
    financesMutated: false,
  };
  return { deps, turn };
}

function tool(deps: AgentDeps, turn: TurnState, name: string) {
  const t = buildTools(deps, turn).find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

describe('calendar tools', () => {
  it('calendar_create records undoable + touched and reports conflicts', async () => {
    const created = gcalEvent();
    const conflict = gcalEvent({ id: 'ev2', title: 'פגישה' });
    const { deps, turn } = makeDeps({
      gcal: { createEvent: async () => created, listEvents: async () => [conflict] },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'calendar_create').run(
        { title: 'רופא שיניים', starts_at_iso: '2026-08-04T10:00:00+03:00', all_day: false },
        undefined as never,
      ) as string,
    );
    expect(result.created.id).toBe('ev1');
    expect(result.conflicts).toHaveLength(1);
    expect(turn.undoable).toEqual({ kind: 'create', eventId: 'ev1', title: 'רופא שיניים' });
    expect(turn.touchedEvents).toHaveLength(1);
  });

  it('calendar_create passes yearly repeat through to gcal', async () => {
    const created = gcalEvent({ title: 'יום הולדת לסמי', allDay: true });
    let seenInput: { repeat?: string | null } | undefined;
    const { deps, turn } = makeDeps({
      gcal: {
        createEvent: async (input: { repeat?: string | null }) => {
          seenInput = input;
          return created;
        },
        listEvents: async () => [],
      },
    });
    await tool(deps, turn, 'calendar_create').run(
      {
        title: 'יום הולדת לסמי',
        starts_at_iso: '2026-11-20T00:00:00+02:00',
        all_day: true,
        repeat: 'yearly',
      },
      undefined as never,
    );
    expect(seenInput?.repeat).toBe('yearly');
  });

  it('calendar_search passes the query with a default 12-month range and touches results', async () => {
    const birthday = gcalEvent({
      id: 'ev3',
      title: "Sammy's birthday",
      start: new Date('2026-11-20T00:00:00+02:00'),
      end: null,
      allDay: true,
    });
    let seen: { query: string; fromIso: string; toIso: string } | undefined;
    const { deps, turn } = makeDeps({
      gcal: {
        searchEvents: async (opts: { query: string; fromIso: string; toIso: string }) => {
          seen = opts;
          return [birthday];
        },
      },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'calendar_search').run({ query: 'Sammy' }, undefined as never) as string,
    );
    expect(seen?.query).toBe('Sammy');
    expect(new Date(seen!.fromIso).getTime()).toBe(NOW.getTime());
    expect(new Date(seen!.toIso).getTime()).toBe(NOW.getTime() + 366 * 24 * 60 * 60 * 1000);
    expect(result.events).toHaveLength(1);
    expect(result.events[0].title).toBe("Sammy's birthday");
    expect(result.events[0].all_day).toBe(true);
    expect(result.events[0].weekday).toBe('יום שישי');
    expect(turn.touchedEvents).toHaveLength(1);
  });

  it('calendar_delete resolves ambiguity into candidates without deleting', async () => {
    const events = [gcalEvent(), gcalEvent({ id: 'ev2' })];
    let deleted = false;
    const { deps, turn } = makeDeps({
      gcal: {
        listEvents: async () => events,
        deleteEvent: async () => {
          deleted = true;
        },
      },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'calendar_delete').run({ title_match: 'רופא' }, undefined as never) as string,
    );
    expect(result.status).toBe('ambiguous');
    expect(result.candidates).toHaveLength(2);
    expect(deleted).toBe(false);
    expect(turn.undoable).toBeUndefined();
  });

  it('calendar_update returns not_found when nothing matches', async () => {
    const { deps, turn } = makeDeps({ gcal: { listEvents: async () => [] } });
    const result = JSON.parse(
      await tool(deps, turn, 'calendar_update').run(
        { title_match: 'לא קיים', new_title: 'חדש' },
        undefined as never,
      ) as string,
    );
    expect(result.status).toBe('not_found');
  });

  it('undo_last reports nothing_to_undo on a clean state', async () => {
    const { deps, turn } = makeDeps();
    const result = JSON.parse(
      await tool(deps, turn, 'undo_last').run({}, undefined as never) as string,
    );
    expect(result.status).toBe('nothing_to_undo');
  });

  it('undo_last reverts a stored create and clears the undoable', async () => {
    let deletedId: string | null = null;
    const { deps, turn } = makeDeps({
      gcal: {
        deleteEvent: async (id: string) => {
          deletedId = id;
        },
      },
    });
    deps.state.setUndoable(turn.chatJid, { kind: 'create', eventId: 'ev9', title: 'תספורת' });
    const result = JSON.parse(
      await tool(deps, turn, 'undo_last').run({}, undefined as never) as string,
    );
    expect(result).toEqual({ status: 'reverted', was: 'create', deleted_title: 'תספורת' });
    expect(deletedId).toBe('ev9');
    expect(turn.undoable).toBeNull();
  });
});

describe('todos tools', () => {
  it('returns not_configured when Google Tasks is absent', async () => {
    const { deps, turn } = makeDeps({ tasks: null });
    const result = JSON.parse(
      await tool(deps, turn, 'todos_add').run({ title: 'משהו' }, undefined as never) as string,
    );
    expect(result.error).toBe('not_configured');
    expect(turn.todosMutated).toBe(false);
  });

  it('todos_complete falls back to fuzzy word-overlap matching', async () => {
    let completedId: string | null = null;
    const { deps, turn } = makeDeps({
      tasks: {
        listOpen: async () => [
          { id: 't1', title: 'להגיש קורות חיים' },
          { id: 't2', title: 'לקנות מתנה לאמא' },
        ],
        complete: async (id: string) => {
          completedId = id;
        },
      },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'todos_complete').run(
        { title_match: 'שלחתי קורות חיים' },
        undefined as never,
      ) as string,
    );
    expect(result.status).toBe('ok');
    expect(completedId).toBe('t1');
    expect(turn.todosMutated).toBe(true);
  });
});

describe('shopping tools', () => {
  it('shopping_add forwards items to the shopping list', async () => {
    let added: string[] = [];
    const { deps, turn } = makeDeps({
      tasks: { addShoppingItems: async (items: string[]) => void (added = items) },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'shopping_add').run({ items: ['חלב', 'ביצים'] }, undefined as never) as string,
    );
    expect(result.status).toBe('ok');
    expect(added).toEqual(['חלב', 'ביצים']);
  });

  it('shopping_remove with all=true clears every item', async () => {
    const completed: string[] = [];
    const { deps, turn } = makeDeps({
      tasks: {
        listShopping: async () => [
          { id: 's1', title: 'חלב' },
          { id: 's2', title: 'ביצים' },
        ],
        completeShoppingItem: async (id: string) => void completed.push(id),
      },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'shopping_remove').run({ all: true }, undefined as never) as string,
    );
    expect(result.cleared).toBe(2);
    expect(completed).toEqual(['s1', 's2']);
  });

  it('shopping_remove matches a single item by text', async () => {
    const completed: string[] = [];
    const { deps, turn } = makeDeps({
      tasks: {
        listShopping: async () => [
          { id: 's1', title: 'חלב' },
          { id: 's2', title: 'ביצים' },
        ],
        completeShoppingItem: async (id: string) => void completed.push(id),
      },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'shopping_remove').run({ item_match: 'חלב' }, undefined as never) as string,
    );
    expect(result.status).toBe('ok');
    expect(completed).toEqual(['s1']);
  });
});

describe('expenses tools', () => {
  it('itemizes small result sets and aggregates large ones by category', async () => {
    const many: Expense[] = Array.from({ length: 20 }, (_, i) => ({
      date: '2026-08-01',
      amount: 10,
      category: i % 2 === 0 ? 'מכולת' : 'דלק',
      description: null,
    }));
    const { deps, turn } = makeDeps({ sheets: { listExpenses: async () => many } });
    const result = JSON.parse(
      await tool(deps, turn, 'expenses_list').run({}, undefined as never) as string,
    );
    expect(result.total).toBe(200);
    expect(result.items).toBeUndefined();
    expect(result.by_category).toHaveLength(2);
  });

  it('expenses_add defaults the date to today (Jerusalem)', async () => {
    let added: Expense | null = null;
    const { deps, turn } = makeDeps({
      sheets: {
        addExpense: async (e: Expense) => {
          added = e;
        },
      },
    });
    await tool(deps, turn, 'expenses_add').run({ amount: 50 }, undefined as never);
    expect(added!.date).toBe('2026-08-03');
  });

  it('expenses_add warns about the budget once per threshold per month', async () => {
    const { deps, turn } = makeDeps({
      sheets: {
        addExpense: async () => {},
        listBudgets: async () => [{ category: 'אוכל', monthly: 1000, fixed: false }],
        listExpenses: async () => [
          { date: '2026-08-01', amount: 700, category: 'אוכל', description: null },
        ],
      },
    });
    const run = () =>
      tool(deps, turn, 'expenses_add').run({ amount: 150, category: 'אוכל' }, undefined as never);
    const first = JSON.parse((await run()) as string);
    expect(first.budget_status).toEqual({ monthly: 1000, spent_this_month: 850, used_pct: 85 });
    expect(first.budget_alert).toBe('budget_almost_used_up');
    const second = JSON.parse((await run()) as string);
    expect(second.budget_status).toBeDefined();
    expect(second.budget_alert).toBeUndefined();
  });

  it('expenses_add flags an amount far above the category average', async () => {
    const { deps, turn } = makeDeps({
      sheets: {
        addExpense: async () => {},
        listBudgets: async () => [],
        listExpenses: async () =>
          Array.from({ length: 6 }, (_, i) => ({
            date: '2026-07-15',
            amount: 100,
            category: 'מכולת',
            description: null,
          })),
      },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'expenses_add').run(
        { amount: 500, category: 'מכולת' },
        undefined as never,
      ) as string,
    );
    expect(result.anomaly).toEqual({
      note: 'much larger than usual for this category',
      category_average: 100,
    });
  });
});

describe('expense edit/delete tools', () => {
  const expenseRow = (row: number, over: Partial<ExpenseRow> = {}): ExpenseRow => ({
    row,
    date: '2026-08-01',
    amount: 100,
    category: 'אוכל',
    description: null,
    addedAt: null,
    ...over,
  });

  it('expenses_delete with no identifying fields removes the most recent expense', async () => {
    let deletedRow: number | null = null;
    const { deps, turn } = makeDeps({
      sheets: {
        listExpenseRows: async () => [expenseRow(2), expenseRow(3, { amount: 50 })],
        deleteExpenseRow: async (row: number) => {
          deletedRow = row;
        },
      },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'expenses_delete').run({}, undefined as never) as string,
    );
    expect(result.status).toBe('ok');
    expect(result.deleted.amount).toBe(50);
    expect(deletedRow).toBe(3);
  });

  it('expenses_delete returns candidates when several match, deleting nothing', async () => {
    let deleted = false;
    const { deps, turn } = makeDeps({
      sheets: {
        listExpenseRows: async () => [expenseRow(2), expenseRow(3)],
        deleteExpenseRow: async () => {
          deleted = true;
        },
      },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'expenses_delete').run({ amount: 100 }, undefined as never) as string,
    );
    expect(result.status).toBe('ambiguous');
    expect(result.candidates).toHaveLength(2);
    expect(deleted).toBe(false);
  });

  // A ref carries the row's date+amount, not just its sheet row number: rows
  // shift up when anything below them is deleted, so a bare row number silently
  // addresses a different expense after any delete.
  it('a ref handed out in candidates resolves back to that exact row', async () => {
    let deletedRow: number | null = null;
    const { deps, turn } = makeDeps({
      sheets: {
        listExpenseRows: async () => [expenseRow(2), expenseRow(3)],
        deleteExpenseRow: async (row: number) => {
          deletedRow = row;
        },
      },
    });
    const ambiguous = JSON.parse(
      await tool(deps, turn, 'expenses_delete').run({ amount: 100 }, undefined as never) as string,
    );
    const ref = ambiguous.candidates[0].ref;
    expect(typeof ref).toBe('string');

    const result = JSON.parse(
      await tool(deps, turn, 'expenses_delete').run({ ref }, undefined as never) as string,
    );
    expect(result.status).toBe('ok');
    expect(deletedRow).toBe(2);
  });

  it('refuses a ref whose row now holds a different expense', async () => {
    let deleted = false;
    const { deps, turn } = makeDeps({
      sheets: {
        // Row 3 used to be the ₪100 expense the ref was minted for; something
        // below it was deleted, so row 3 is now a different entry entirely.
        listExpenseRows: async () => [expenseRow(2), expenseRow(3, { amount: 999 })],
        deleteExpenseRow: async () => {
          deleted = true;
        },
      },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'expenses_delete').run(
        { ref: '3|2026-08-01|100' },
        undefined as never,
      ) as string,
    );
    expect(result.status).toBe('stale_ref');
    expect(deleted).toBe(false);
  });

  it('refuses a bare row number as a ref rather than deleting that row', async () => {
    let deleted = false;
    const { deps, turn } = makeDeps({
      sheets: {
        listExpenseRows: async () => [expenseRow(2), expenseRow(3)],
        deleteExpenseRow: async () => {
          deleted = true;
        },
      },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'expenses_delete').run({ ref: '3' }, undefined as never) as string,
    );
    expect(result.status).toBe('stale_ref');
    expect(deleted).toBe(false);
  });

  it('expenses_edit refuses a stale ref rather than editing the wrong row', async () => {
    let updated = false;
    const { deps, turn } = makeDeps({
      sheets: {
        listExpenseRows: async () => [expenseRow(2)],
        updateExpenseRow: async () => {
          updated = true;
        },
      },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'expenses_edit').run(
        { ref: '2|2026-08-01|999', new_amount: 40 },
        undefined as never,
      ) as string,
    );
    expect(result.status).toBe('stale_ref');
    expect(updated).toBe(false);
  });

  it('expenses_edit changes only the new_* fields on the matched row', async () => {
    let updated: { row: number; e: Expense } | null = null;
    const { deps, turn } = makeDeps({
      sheets: {
        listExpenseRows: async () => [expenseRow(5, { amount: 400, description: 'סופר' })],
        updateExpenseRow: async (row: number, e: Expense) => {
          updated = { row, e };
        },
      },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'expenses_edit').run(
        { amount: 400, new_amount: 40 },
        undefined as never,
      ) as string,
    );
    expect(result.status).toBe('ok');
    expect(updated!.row).toBe(5);
    expect(updated!.e).toEqual({ date: '2026-08-01', amount: 40, category: 'אוכל', description: 'סופר' });
  });
});

describe('budget tools', () => {
  it('budgets_list joins budgets with this month\'s spending', async () => {
    const { deps, turn } = makeDeps({
      sheets: {
        listBudgets: async () => [
          { category: 'אוכל', monthly: 2000, fixed: false },
          { category: 'שכירות', monthly: 0, fixed: true },
        ],
        listExpenses: async () => [
          { date: '2026-08-01', amount: 500, category: 'אוכל', description: null },
          { date: '2026-08-01', amount: 3000, category: 'שכירות', description: null },
          { date: '2026-08-02', amount: 80, category: 'קפה', description: null },
        ],
      },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'budgets_list').run({}, undefined as never) as string,
    );
    expect(result.month).toBe('2026-08');
    expect(result.budgets[0]).toEqual({
      category: 'אוכל',
      monthly: 2000,
      fixed: false,
      spent_this_month: 500,
      remaining: 1500,
      used_pct: 25,
      expected_fixed_charge: null,
    });
    expect(result.budgets[1].monthly).toBeNull();
    expect(result.budgets[1].fixed).toBe(true);
    expect(result.unbudgeted_spent).toBe(80);
  });

  it('budgets_set with 0 removes the budget', async () => {
    let removed: string | null = null;
    const { deps, turn } = makeDeps({
      sheets: {
        removeBudget: async (category: string) => {
          removed = category;
          return true;
        },
      },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'budgets_set').run(
        { category: 'אוכל', monthly_amount: 0 },
        undefined as never,
      ) as string,
    );
    expect(result.status).toBe('ok');
    expect(removed).toBe('אוכל');
  });

  it('budgets_set flags the turn so the category cache refreshes', async () => {
    const { deps, turn } = makeDeps({
      sheets: { listBudgets: async () => [], setBudget: async () => {} },
    });
    await tool(deps, turn, 'budgets_set').run(
      { category: 'אוכל', monthly_amount: 1200 },
      undefined as never,
    );
    expect(turn.budgetsMutated).toBe(true);
  });
});

describe('gmail id validation', () => {
  const stubGmail = { getMessage: async () => { throw new Error('should not be called') } };

  it('email_draft refuses a subject line as a reply id, with a hint', async () => {
    const { deps, turn } = makeDeps({ gmail: stubGmail });
    const r = JSON.parse(
      (await tool(deps, turn, 'email_draft').run(
        { reply_to_message_id: 'Re: גורמה 26 - לה טרוף', body: 'שלום' },
        undefined as never,
      )) as string,
    );
    expect(r.status).toBe('invalid_message_id');
    expect(r.hint).toContain('email_search');
  });

  it('email_draft refuses an email address as a reply id', async () => {
    const { deps, turn } = makeDeps({ gmail: stubGmail });
    const r = JSON.parse(
      (await tool(deps, turn, 'email_draft').run(
        { reply_to_message_id: 'idohow7@gmail.com', body: 'שלום' },
        undefined as never,
      )) as string,
    );
    expect(r.status).toBe('invalid_message_id');
  });

  it('email_read refuses a made-up slug', async () => {
    const { deps, turn } = makeDeps({ gmail: stubGmail });
    const r = JSON.parse(
      (await tool(deps, turn, 'email_read').run(
        { message_id: 'GORMA26_LATRUF' },
        undefined as never,
      )) as string,
    );
    expect(r.status).toBe('invalid_message_id');
  });

  it('email_label refuses the batch if any id is malformed', async () => {
    const { deps, turn } = makeDeps({ gmail: { modifyMessages: async () => {} } });
    const r = JSON.parse(
      (await tool(deps, turn, 'email_label').run(
        { message_ids: ['19fd21df991a2f14', 'not-an-id'], archive: true },
        undefined as never,
      )) as string,
    );
    expect(r.status).toBe('invalid_message_id');
    expect(r.given).toBe('not-an-id');
  });

  it('lets a real hex id through to the API', async () => {
    let asked: string | null = null;
    const { deps, turn } = makeDeps({
      gmail: {
        getMessage: async (id: string) => {
          asked = id;
          return { id, from: 'a@b.com', subject: 'x', dateIso: '', snippet: '', bodyText: 'body', attachments: [], rfcMessageId: '<x>', threadId: 't', labelIds: [] };
        },
      },
    });
    await tool(deps, turn, 'email_read').run({ message_id: '19fd21df991a2f14' }, undefined as never);
    expect(asked).toBe('19fd21df991a2f14');
  });
});

describe('categories_add', () => {
  it('registers a new category and refreshes the cached list', async () => {
    const added: string[] = [];
    const { deps, turn } = makeDeps({
      sheets: {
        addCategory: async (name: string) => {
          added.push(name);
          return true;
        },
      },
    });
    const result = JSON.parse(
      (await tool(deps, turn, 'categories_add').run(
        { name: 'קנאביס' },
        undefined as never,
      )) as string,
    );
    expect(result).toEqual({ status: 'ok', category: 'קנאביס' });
    expect(added).toEqual(['קנאביס']);
    expect(turn.budgetsMutated).toBe(true);
  });

  it('reports an existing category instead of duplicating it', async () => {
    const { deps, turn } = makeDeps({ sheets: { addCategory: async () => false } });
    const result = JSON.parse(
      (await tool(deps, turn, 'categories_add').run({ name: 'סופר' }, undefined as never)) as string,
    );
    expect(result.status).toBe('already_exists');
    // Still refreshes: the cache may predate the row that already exists.
    expect(turn.budgetsMutated).toBe(true);
  });

  it('replies with the setup hint when no sheet is configured', async () => {
    const { deps, turn } = makeDeps();
    const result = JSON.parse(
      (await tool(deps, turn, 'categories_add').run({ name: 'קנאביס' }, undefined as never)) as string,
    );
    expect(result.error).toBe('not_configured');
  });
});

describe('financial plan tools', () => {
  it('plan_set with no fields changes nothing', async () => {
    const { deps, turn } = makeDeps({ sheets: {} });
    const result = JSON.parse(
      await tool(deps, turn, 'plan_set').run({}, undefined as never) as string,
    );
    expect(result.status).toBe('nothing_to_change');
  });

  it('plan_set writes income and returns the stored plan', async () => {
    const written: [string, number][] = [];
    const { deps, turn } = makeDeps({
      sheets: {
        setPlanValue: async (key: string, value: number) => {
          written.push([key, value]);
        },
        getPlan: async () => ({ income: 9000, savingsGoal: 900 }),
      },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'plan_set').run({ monthly_income: 9000 }, undefined as never) as string,
    );
    expect(written).toEqual([['income', 9000]]);
    expect(result).toEqual({ status: 'ok', income: 9000, savings_goal: 900 });
  });

  it('finance_status hints at plan_set when no plan is configured', async () => {
    const { deps, turn } = makeDeps({
      sheets: { getPlan: async () => ({ income: null, savingsGoal: null }) },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'finance_status').run({}, undefined as never) as string,
    );
    expect(result.error).toBe('not_configured');
    expect(result.hint).toContain('plan_set');
  });

  it('finance_status computes the month standing from plan, budgets and expenses', async () => {
    const { deps, turn } = makeDeps({
      sheets: {
        getPlan: async () => ({ income: 9000, savingsGoal: 900 }),
        listBudgets: async () => [{ category: 'שכירות', monthly: 3000, fixed: true }],
        listRecurring: async () => [],
        listIncomes: async () => [],
        listExpenses: async () => [
          { date: '2026-08-01', amount: 3000, category: 'שכירות', description: null },
          { date: '2026-08-02', amount: 300, category: 'אוכל', description: null },
        ],
      },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'finance_status').run({}, undefined as never) as string,
    );
    // NOW is 2026-08-03: 9000 − 900 − 3000 = 5100 pool, 300 spent, 29 days left.
    expect(result.monthIso).toBe('2026-08');
    expect(result.committedFixed).toBe(3000);
    expect(result.discretionaryRemaining).toBe(4800);
    expect(result.daysLeft).toBe(29);
    expect(result.safeToSpendToday).toBe(Math.floor(4800 / 29));
    expect(result.overBudget).toBe(false);
  });

  it('recurring_set upserts an item, keeping unspecified fields', async () => {
    let saved: unknown = null;
    const { deps, turn } = makeDeps({
      sheets: {
        listRecurring: async () => [
          { name: 'נטפליקס', amount: 30, category: 'מנויים', note: null, until: null },
        ],
        setRecurring: async (item: unknown) => {
          saved = item;
        },
      },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'recurring_set').run(
        { name: 'נטפליקס', amount: 40 },
        undefined as never,
      ) as string,
    );
    expect(result.status).toBe('ok');
    expect(saved).toEqual({
      name: 'נטפליקס',
      amount: 40,
      category: 'מנויים',
      note: null,
      until: null,
    });
    expect(turn.budgetsMutated).toBe(true);
  });

  it('recurring_set stores an installment with its last month', async () => {
    let saved: { until: string | null } | null = null;
    const { deps, turn } = makeDeps({
      sheets: {
        listRecurring: async () => [],
        setRecurring: async (item: { until: string | null }) => {
          saved = item;
        },
      },
    });
    await tool(deps, turn, 'recurring_set').run(
      { name: 'מחשב מ-KSP', amount: 601, category: 'תשלומים', until: '2027-03' },
      undefined as never,
    );
    expect(saved!.until).toBe('2027-03');
  });

  it('incomes_add defaults the date to today and incomes_list totals the cycle', async () => {
    let added: unknown = null;
    const { deps, turn } = makeDeps({
      sheets: {
        addIncome: async (inc: unknown) => {
          added = inc;
        },
        listIncomes: async () => [
          { date: '2026-08-01', amount: 9000, source: 'משכורת', note: null },
          { date: '2026-08-02', amount: 350, source: 'וולט', note: null },
        ],
      },
    });
    await tool(deps, turn, 'incomes_add').run(
      { amount: 350, source: 'וולט' },
      undefined as never,
    );
    expect(added).toEqual({ date: '2026-08-03', amount: 350, source: 'וולט', note: null });

    const listed = JSON.parse(
      await tool(deps, turn, 'incomes_list').run({}, undefined as never) as string,
    );
    expect(listed.total).toBe(9350);
    expect(listed.count).toBe(2);
  });

  it('recurring_set with amount 0 removes the item', async () => {
    let removed: string | null = null;
    const { deps, turn } = makeDeps({
      sheets: {
        removeRecurring: async (name: string) => {
          removed = name;
          return true;
        },
      },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'recurring_set').run(
        { name: 'פריים', amount: 0 },
        undefined as never,
      ) as string,
    );
    expect(result).toEqual({ status: 'ok', removed: 'פריים' });
    expect(removed).toBe('פריים');
  });
});

describe('memory + reminder tools', () => {
  it('memory_save then memory_delete round-trips through the store', async () => {
    const { deps, turn } = makeDeps();
    const saved = JSON.parse(
      await tool(deps, turn, 'memory_save').run(
        { fact: 'מעדיף להתאמן בבוקר' },
        undefined as never,
      ) as string,
    );
    expect(deps.memory.list()).toHaveLength(1);
    const removed = JSON.parse(
      await tool(deps, turn, 'memory_delete').run({ id: saved.id }, undefined as never) as string,
    );
    expect(removed.status).toBe('ok');
    expect(deps.memory.list()).toHaveLength(0);
  });

  it('reminders_cancel matches by text fragment', async () => {
    const { deps, turn } = makeDeps();
    deps.reminders.add({ text: 'לקחת כדור', fireAtIso: '2026-08-04T08:00:00+03:00', recurrence: 'daily' });
    deps.reminders.add({ text: 'לאכול תפוח', fireAtIso: '2026-08-03T16:00:00+03:00', recurrence: 'none' });
    const result = JSON.parse(
      await tool(deps, turn, 'reminders_cancel').run({ text_match: 'כדור' }, undefined as never) as string,
    );
    expect(result.status).toBe('ok');
    expect(deps.reminders.list()).toHaveLength(1);
  });
});

describe('email tools', () => {
  const EMAIL_TOOLS = [
    'email_search',
    'email_read',
    'email_draft',
    'email_send_confirmed',
    'email_labels_list',
    'email_label',
    'email_filter_create',
  ];

  it('the tool array ends with email and notion tools, in order (append-only cache rule)', () => {
    const { deps, turn } = makeDeps();
    const names = buildTools(deps, turn).map((t) => t.name);
    const tail = [
      ...EMAIL_TOOLS,
      'notion_note_add',
      'notion_notes_list',
      'notion_search',
      'notion_page_create',
      'notion_page_read',
      'notion_page_append',
      'stock_quote',
      'market_overview',
      'categories_add',
      'incomes_edit',
      'incomes_delete',
      'todos_delete',
      'todos_edit',
      'reminders_edit',
      'categories_rename',
      'expenses_recategorize',
      'contacts_search',
      'places_search',
    ];
    expect(names.slice(-tail.length)).toEqual(tail);
  });

  it('every email tool returns not_configured when gmail is null', async () => {
    const { deps, turn } = makeDeps();
    const inputs: Record<string, unknown> = {
      email_read: { message_id: 'x' },
      email_draft: { to: 'a@b.com', subject: 'hi', body: 'hey' },
      email_label: { message_ids: ['x'], archive: true },
      email_filter_create: { from_match: 'a@b.com', label: 'קניות' },
    };
    for (const name of EMAIL_TOOLS) {
      const result = JSON.parse(
        await tool(deps, turn, name).run(inputs[name] ?? {}, undefined as never) as string,
      );
      expect(result.error).toBe('not_configured');
    }
  });

  it('email_search maps metas and uses the default query', async () => {
    let seenQuery = '';
    const { deps, turn } = makeDeps({
      gmail: {
        search: async (q: string) => {
          seenQuery = q;
          return [
            {
              id: 'm1', threadId: 't1', from: 'בנק <bank@bank.co.il>', to: 'me',
              subject: 'עדכון', dateIso: '2026-08-03T09:00:00.000Z',
              snippet: 'תנועה חדשה', unread: true, labelIds: ['INBOX', 'UNREAD'],
            },
          ];
        },
      },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'email_search').run({}, undefined as never) as string,
    );
    expect(seenQuery).toBe('in:inbox newer_than:2d');
    expect(result.count).toBe(1);
    expect(result.emails[0]).toMatchObject({ id: 'm1', from: 'בנק <bank@bank.co.il>', unread: true });
  });

  it('email_draft stages the draft on the turn without sending', async () => {
    let sendCalled = false;
    const { deps, turn } = makeDeps({
      gmail: { sendMessage: async () => { sendCalled = true; return { id: 's', threadId: 't' }; } },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'email_draft').run(
        { to: 'a@b.com', subject: 'שלום', body: 'תוכן' },
        undefined as never,
      ) as string,
    );
    expect(result.status).toBe('pending_confirmation');
    expect(turn.pendingEmail).toMatchObject({ to: 'a@b.com', subject: 'שלום', bodyText: 'תוכן' });
    expect(sendCalled).toBe(false);
  });

  it('email_draft derives reply fields from the original message', async () => {
    const { deps, turn } = makeDeps({
      gmail: {
        getMessage: async () => ({
          id: 'm1', threadId: 't9', from: 'Dana <dana@example.com>', to: 'me',
          subject: 'Invoice', dateIso: '', snippet: '', unread: false, labelIds: [],
          bodyText: '', attachments: [], rfcMessageId: '<orig@mail>',
        }),
      },
    });
    await tool(deps, turn, 'email_draft').run(
      { reply_to_message_id: '19fd21df991a2f14', body: 'thanks' },
      undefined as never,
    );
    expect(turn.pendingEmail).toMatchObject({
      to: 'Dana <dana@example.com>',
      subject: 'Re: Invoice',
      threadId: 't9',
      inReplyTo: '<orig@mail>',
    });
  });

  it('email_send_confirmed refuses without a persisted draft', async () => {
    const { deps, turn } = makeDeps({ gmail: {} });
    const result = JSON.parse(
      await tool(deps, turn, 'email_send_confirmed').run({}, undefined as never) as string,
    );
    expect(result.status).toBe('no_pending_draft');
  });

  it('email_send_confirmed sends the persisted draft and clears it', async () => {
    let sent: unknown = null;
    const { deps, turn } = makeDeps({
      gmail: { sendMessage: async (d: unknown) => { sent = d; return { id: 's1', threadId: 't1' }; } },
    });
    deps.state.setPendingEmail(turn.chatJid, { to: 'a@b.com', subject: 'שלום', bodyText: 'תוכן' });
    const result = JSON.parse(
      await tool(deps, turn, 'email_send_confirmed').run({}, undefined as never) as string,
    );
    expect(result.status).toBe('sent');
    expect(sent).toMatchObject({ to: 'a@b.com' });
    expect(turn.pendingEmail).toBeNull();
  });

  it('email_label ensures the label and batch-modifies once', async () => {
    let modified: unknown[] = [];
    const { deps, turn } = makeDeps({
      gmail: {
        ensureLabel: async (name: string) => ({ id: 'L1', name }),
        modifyMessages: async (...args: unknown[]) => { modified = args; },
      },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'email_label').run(
        { message_ids: ['19fd21df991a2f14', '19fe003861907aa8'], label: 'קניות', archive: true, mark_read: true },
        undefined as never,
      ) as string,
    );
    expect(result.status).toBe('ok');
    expect(modified[0]).toEqual(['19fd21df991a2f14', '19fe003861907aa8']);
    expect(modified[1]).toEqual({ addLabelIds: ['L1'], removeLabelIds: ['INBOX', 'UNREAD'] });
  });

  it('email_filter_create creates the filter and retro-labels when asked', async () => {
    let filter: unknown = null;
    let modified: unknown[] = [];
    const { deps, turn } = makeDeps({
      gmail: {
        ensureLabel: async (name: string) => ({ id: 'L2', name }),
        createFilter: async (f: unknown) => { filter = f; return 'f1'; },
        search: async () => [
          { id: 'm1', threadId: 't', from: '', to: '', subject: '', dateIso: '', snippet: '', unread: false, labelIds: [] },
        ],
        modifyMessages: async (...args: unknown[]) => { modified = args; },
      },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'email_filter_create').run(
        { from_match: 'amazon.com', label: 'קניות', archive_from_inbox: true, apply_to_existing: true },
        undefined as never,
      ) as string,
    );
    expect(result).toMatchObject({ status: 'ok', filter_id: 'f1', applied_to_existing: 1 });
    expect(filter).toMatchObject({ from: 'amazon.com', addLabelId: 'L2', skipInbox: true });
    expect(modified[0]).toEqual(['m1']);
  });

  it('email_filter_create requires at least one criterion', async () => {
    const { deps, turn } = makeDeps({ gmail: {} });
    const result = JSON.parse(
      await tool(deps, turn, 'email_filter_create').run(
        { label: 'קניות' },
        undefined as never,
      ) as string,
    );
    expect(result.status).toBe('missing_criteria');
  });
});

describe('notion tools', () => {
  it('notion_note_add reports not_configured without a token', async () => {
    const { deps, turn } = makeDeps();
    const result = JSON.parse(
      await tool(deps, turn, 'notion_note_add').run(
        { title: 'רעיון', content: 'תוכן' },
        undefined as never,
      ) as string,
    );
    expect(result.error).toBe('not_configured');
  });

  it('notion_note_add saves with defaults and returns the page url', async () => {
    let seen: unknown;
    const { deps, turn } = makeDeps({
      notion: {
        addNote: async (_state: unknown, note: unknown) => {
          seen = note;
          return { url: 'https://notion.so/abc' };
        },
      },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'notion_note_add').run(
        { title: 'אפליקציה לחניות', content: 'רעיון: אפליקציה שמוצאת חניות' },
        undefined as never,
      ) as string,
    );
    expect(result).toMatchObject({ status: 'ok', title: 'אפליקציה לחניות' });
    expect(seen).toMatchObject({ kind: 'פתק', tags: [] });
  });

  it('expenses_add marks financesMutated so the cached category list is dropped', async () => {
    const { deps, turn } = makeDeps({ sheets: { addExpense: async () => {}, listBudgets: async () => [], listExpenses: async () => [] } });
    await tool(deps, turn, 'expenses_add').run({ amount: 50 }, undefined as never);
    expect(turn.financesMutated).toBe(true);
  });
});

describe('duplicate guard', () => {
  const incomeRow = (over: Partial<IncomeRow> = {}): IncomeRow => ({
    row: 2,
    date: '2026-08-03',
    amount: 1400,
    source: 'קנאביס',
    note: null,
    // Two minutes before NOW — the shape of the real double-entry.
    addedAt: '2026-08-03T06:58:00.000Z',
    ...over,
  });

  it('refuses a second identical income minutes after the first, without writing', async () => {
    let added: Income | null = null;
    const { deps, turn } = makeDeps({
      sheets: {
        addIncome: async (inc: Income) => {
          added = inc;
        },
        listIncomeRows: async () => [incomeRow()],
      },
    });
    const result = JSON.parse(
      (await tool(deps, turn, 'incomes_add').run(
        { amount: 1400, source: 'קנאביס' },
        undefined as never,
      )) as string,
    );
    expect(result.status).toBe('duplicate_suspected');
    expect(result.existing).toMatchObject({ amount: 1400, source: 'קנאביס' });
    expect(added).toBeNull();
    expect(turn.financesMutated).toBe(false);
  });

  it('writes it anyway once the user has confirmed it is a separate one', async () => {
    let added: Income | null = null;
    const { deps, turn } = makeDeps({
      sheets: {
        addIncome: async (inc: Income) => {
          added = inc;
        },
        listIncomeRows: async () => [incomeRow()],
      },
    });
    const result = JSON.parse(
      (await tool(deps, turn, 'incomes_add').run(
        { amount: 1400, source: 'קנאביס', confirm_duplicate: true },
        undefined as never,
      )) as string,
    );
    expect(result.status).toBe('ok');
    expect(added).toMatchObject({ amount: 1400, source: 'קנאביס' });
  });

  it('lets an identical expense through once the window has passed', async () => {
    let added: Expense | null = null;
    const { deps, turn } = makeDeps({
      sheets: {
        addExpense: async (e: Expense) => {
          added = e;
        },
        listBudgets: async () => [],
        listExpenses: async () => [],
        // Same day, same amount, same category — but recorded hours ago, so
        // it's a second fuel stop, not a repeated message.
        listExpenseRows: async () => [
          {
            row: 2,
            date: '2026-08-03',
            amount: 82,
            category: 'קטנוע',
            description: null,
            addedAt: '2026-08-03T03:00:00.000Z',
          },
        ],
      },
    });
    const result = JSON.parse(
      (await tool(deps, turn, 'expenses_add').run(
        { amount: 82, category: 'קטנוע' },
        undefined as never,
      )) as string,
    );
    expect(result.status).toBe('ok');
    expect(added).toMatchObject({ amount: 82 });
  });

  it('ignores rows with no AddedAt — a hand-typed sheet row is not the bot repeating itself', () => {
    const rows = [{ date: '2026-08-03', amount: 1400, source: 'קנאביס', addedAt: null }];
    expect(
      findRecentDuplicate(rows, NOW, { date: '2026-08-03', amount: 1400, label: 'קנאביס' }, (r) => r.source),
    ).toBeNull();
  });

  it('does not match a different source at the same amount', () => {
    const rows = [
      { date: '2026-08-03', amount: 1400, source: 'וולט', addedAt: '2026-08-03T06:58:00.000Z' },
    ];
    expect(
      findRecentDuplicate(rows, NOW, { date: '2026-08-03', amount: 1400, label: 'קנאביס' }, (r) => r.source),
    ).toBeNull();
  });
});

describe('income edit/delete tools', () => {
  const incomeRow = (row: number, over: Partial<IncomeRow> = {}): IncomeRow => ({
    row,
    date: '2026-08-03',
    amount: 1400,
    source: 'קנאביס',
    note: null,
    addedAt: null,
    ...over,
  });

  it('incomes_delete with no details deletes the most recent income', async () => {
    let deleted: number | null = null;
    const { deps, turn } = makeDeps({
      sheets: {
        listIncomeRows: async () => [incomeRow(2), incomeRow(3)],
        deleteIncomeRow: async (row: number) => {
          deleted = row;
        },
      },
    });
    const result = JSON.parse(
      (await tool(deps, turn, 'incomes_delete').run({}, undefined as never)) as string,
    );
    expect(result.status).toBe('ok');
    expect(deleted).toBe(3);
    expect(turn.financesMutated).toBe(true);
  });

  it('incomes_delete asks which one when several match the given details', async () => {
    const { deps, turn } = makeDeps({
      sheets: {
        listIncomeRows: async () => [incomeRow(2), incomeRow(3)],
        deleteIncomeRow: async () => {
          throw new Error('must not delete an ambiguous match');
        },
      },
    });
    const result = JSON.parse(
      (await tool(deps, turn, 'incomes_delete').run(
        { amount: 1400 },
        undefined as never,
      )) as string,
    );
    expect(result.status).toBe('ambiguous');
    expect(result.candidates).toHaveLength(2);
  });

  it('incomes_edit changes only the fields it was given', async () => {
    let saved: { row: number; income: Income } | null = null;
    const { deps, turn } = makeDeps({
      sheets: {
        listIncomeRows: async () => [incomeRow(2, { note: 'מכירה' })],
        updateIncomeRow: async (row: number, income: Income) => {
          saved = { row, income };
        },
      },
    });
    const result = JSON.parse(
      (await tool(deps, turn, 'incomes_edit').run(
        { new_amount: 1200 },
        undefined as never,
      )) as string,
    );
    expect(result.status).toBe('ok');
    expect(saved).toEqual({
      row: 2,
      income: { date: '2026-08-03', amount: 1200, source: 'קנאביס', note: 'מכירה' },
    });
  });

  it('incomes_edit refuses a ref whose row has shifted underneath it', async () => {
    const { deps, turn } = makeDeps({
      sheets: {
        listIncomeRows: async () => [incomeRow(2, { amount: 525 })],
        updateIncomeRow: async () => {
          throw new Error('must not edit on a stale ref');
        },
      },
    });
    const result = JSON.parse(
      (await tool(deps, turn, 'incomes_edit').run(
        { ref: '2|2026-08-03|1400', new_amount: 100 },
        undefined as never,
      )) as string,
    );
    expect(result.status).toBe('stale_ref');
  });
});

describe('todo tools', () => {
  const task = (id: string, title: string, due: string | null = null) => ({ id, title, due });

  it('todos_list flags overdue tasks against today and can filter by deadline', async () => {
    const { deps, turn } = makeDeps({
      tasks: {
        listOpen: async () => [
          task('t1', 'לשלם ארנונה', '2026-08-01'),
          task('t2', 'להתקשר לרופא', '2026-08-03'),
          task('t3', 'לקנות מתנה', null),
        ],
      },
    });
    const all = JSON.parse((await tool(deps, turn, 'todos_list').run({}, undefined as never)) as string);
    expect(all.today).toBe('2026-08-03');
    expect(all.todos).toEqual([
      { id: 't1', title: 'לשלם ארנונה', due: '2026-08-01', overdue: true },
      { id: 't2', title: 'להתקשר לרופא', due: '2026-08-03', overdue: false },
      { id: 't3', title: 'לקנות מתנה', due: null, overdue: false },
    ]);

    // "what's on for today" — undated work is not due today.
    const today = JSON.parse(
      (await tool(deps, turn, 'todos_list').run({ due_before: '2026-08-04' }, undefined as never)) as string,
    );
    expect(today.todos.map((t: { id: string }) => t.id)).toEqual(['t1', 't2']);
  });

  it('todos_add passes the deadline through', async () => {
    let added: [string, string | null] | null = null;
    const { deps, turn } = makeDeps({
      tasks: {
        addTodo: async (title: string, due: string | null) => {
          added = [title, due];
          return task('t9', title, due);
        },
      },
    });
    await tool(deps, turn, 'todos_add').run(
      { title: 'לשלם ארנונה', due_date: '2026-08-09' },
      undefined as never,
    );
    expect(added).toEqual(['לשלם ארנונה', '2026-08-09']);
  });

  it('todos_delete removes rather than completes, and prefers an id over fuzzy text', async () => {
    let deleted: string | null = null;
    const { deps, turn } = makeDeps({
      tasks: {
        listOpen: async () => [task('t1', 'לקנות חלב'), task('t2', 'לקנות לחם')],
        deleteTodo: async (id: string) => {
          deleted = id;
        },
        complete: async () => {
          throw new Error('todos_delete must not complete the task');
        },
      },
    });
    const result = JSON.parse(
      (await tool(deps, turn, 'todos_delete').run({ id: 't2' }, undefined as never)) as string,
    );
    expect(result).toEqual({ status: 'ok', deleted: 'לקנות לחם' });
    expect(deleted).toBe('t2');
    expect(turn.todosMutated).toBe(true);
  });

  it('todos_delete refuses to guess between two matches', async () => {
    const { deps, turn } = makeDeps({
      tasks: {
        listOpen: async () => [task('t1', 'לקנות חלב'), task('t2', 'לקנות לחם')],
        deleteTodo: async () => {
          throw new Error('must not delete an ambiguous match');
        },
      },
    });
    const result = JSON.parse(
      (await tool(deps, turn, 'todos_delete').run({ title_match: 'לקנות' }, undefined as never)) as string,
    );
    expect(result.status).toBe('ambiguous');
    expect(result.candidates).toHaveLength(2);
  });

  it('todos_edit clears a deadline when asked, rather than leaving it', async () => {
    let patch: unknown = null;
    const { deps, turn } = makeDeps({
      tasks: {
        listOpen: async () => [task('t1', 'לשלם ארנונה', '2026-08-09')],
        updateTodo: async (_id: string, p: unknown) => {
          patch = p;
          return task('t1', 'לשלם ארנונה', null);
        },
      },
    });
    const result = JSON.parse(
      (await tool(deps, turn, 'todos_edit').run(
        { id: 't1', clear_due_date: true },
        undefined as never,
      )) as string,
    );
    expect(patch).toEqual({ due: null });
    expect(result.now).toEqual({ title: 'לשלם ארנונה', due: null });
  });
});

describe('reminders_edit', () => {
  it('changes the time while keeping the recurrence the user never restated', () => {
    const { deps, turn } = makeDeps();
    const added = deps.reminders.add({
      text: 'לקחת תרופה',
      fireAtIso: '2026-08-03T16:00:00+03:00',
      recurrence: 'daily',
    });
    const result = JSON.parse(
      tool(deps, turn, 'reminders_edit').run(
        { id: added.id, new_fire_at_iso: '2026-08-03T20:00:00+03:00' },
        undefined as never,
      ) as string,
    );
    expect(result.status).toBe('ok');
    expect(result.now).toEqual({
      text: 'לקחת תרופה',
      fire_at_iso: '2026-08-03T20:00:00+03:00',
      recurrence: 'daily',
    });
    expect(deps.reminders.list()).toHaveLength(1);
  });

  it('does nothing when no new value was given', () => {
    const { deps, turn } = makeDeps();
    deps.reminders.add({ text: 'x', fireAtIso: '2026-08-03T16:00:00+03:00', recurrence: 'none' });
    const result = JSON.parse(
      tool(deps, turn, 'reminders_edit').run({ text_match: 'x' }, undefined as never) as string,
    );
    expect(result.status).toBe('nothing_to_change');
  });
});

describe('category tools', () => {
  it('categories_rename reports how many expenses came along', async () => {
    let renamed: [string, string] | null = null;
    const { deps, turn } = makeDeps({
      sheets: {
        renameCategory: async (from: string, to: string) => {
          renamed = [from, to];
          return { found: true, expensesMoved: 4 };
        },
      },
    });
    const result = JSON.parse(
      (await tool(deps, turn, 'categories_rename').run(
        { from: 'קנאביס רפואי', to: 'קנאביס' },
        undefined as never,
      )) as string,
    );
    expect(renamed).toEqual(['קנאביס רפואי', 'קנאביס']);
    expect(result).toEqual({ status: 'ok', from: 'קנאביס רפואי', to: 'קנאביס', expenses_moved: 4 });
    expect(turn.budgetsMutated).toBe(true);
  });

  it('categories_rename is a no-op when only the casing differs', async () => {
    const { deps, turn } = makeDeps({
      sheets: {
        renameCategory: async () => {
          throw new Error('must not touch the sheet for a same-name rename');
        },
      },
    });
    const result = JSON.parse(
      (await tool(deps, turn, 'categories_rename').run(
        { from: 'Food', to: 'food' },
        undefined as never,
      )) as string,
    );
    expect(result.status).toBe('nothing_to_change');
  });

  it('expenses_recategorize defaults to the current cycle and says nothing matched', async () => {
    let seen: unknown = null;
    const { deps, turn } = makeDeps({
      sheets: {
        recategorizeExpenses: async (opts: unknown) => {
          seen = opts;
          return 0;
        },
      },
    });
    const result = JSON.parse(
      (await tool(deps, turn, 'expenses_recategorize').run(
        { from: 'אחר', to: 'דלק' },
        undefined as never,
      )) as string,
    );
    // MONTH_START_DAY is 1 in these tests, so the cycle is the calendar month.
    expect(seen).toEqual({ fromIso: '2026-08-01', toIso: '2026-09-01', from: 'אחר', to: 'דלק' });
    expect(result.status).toBe('not_found');
    expect(turn.financesMutated).toBe(false);
  });
});

describe('contacts and invitations', () => {
  it('isEmailAddress rejects the things the agent tends to pass instead', () => {
    expect(isEmailAddress('yaniv@gmail.com')).toBe(true);
    expect(isEmailAddress('  a.b@sub.example.co.il ')).toBe(true);
    expect(isEmailAddress('אמא')).toBe(false);
    expect(isEmailAddress('yaniv')).toBe(false);
    expect(isEmailAddress('yaniv@gmail')).toBe(false);
    expect(isEmailAddress('two people@x.com')).toBe(false);
  });

  it('calendar_create refuses a name passed as an attendee, without creating anything', async () => {
    const { deps, turn } = makeDeps({
      gcal: {
        createEvent: async () => {
          throw new Error('must not create an event with a bogus attendee');
        },
        listEvents: async () => [],
      },
    });
    const result = JSON.parse(
      (await tool(deps, turn, 'calendar_create').run(
        { title: 'פגישה', starts_at_iso: '2026-08-05T10:00:00+03:00', all_day: false, attendees: ['אמא'] },
        undefined as never,
      )) as string,
    );
    expect(result.error).toBe('invalid_email_address');
  });

  it('calendar_create says invitations are not configured instead of failing at Google', async () => {
    const { deps, turn } = makeDeps({
      gcal: {
        canInvite: false,
        createEvent: async () => {
          throw new Error('must not reach the API without invite credentials');
        },
        listEvents: async () => [],
      },
    });
    const result = JSON.parse(
      (await tool(deps, turn, 'calendar_create').run(
        {
          title: 'פגישה',
          starts_at_iso: '2026-08-05T10:00:00+03:00',
          all_day: false,
          attendees: ['yaniv@gmail.com'],
        },
        undefined as never,
      )) as string,
    );
    expect(result.error).toBe('not_configured');
  });

  it('contacts_search returns matches, and says so plainly when there are none', async () => {
    const { deps, turn } = makeDeps({
      contacts: { search: async () => [{ name: 'אמא', emails: ['mom@gmail.com'], phones: [] }] },
    });
    const found = JSON.parse(
      (await tool(deps, turn, 'contacts_search').run({ query: 'אמא' }, undefined as never)) as string,
    );
    expect(found.contacts).toEqual([{ name: 'אמא', emails: ['mom@gmail.com'], phones: [] }]);

    const { deps: empty, turn: t2 } = makeDeps({ contacts: { search: async () => [] } });
    const none = JSON.parse(
      (await tool(empty, t2, 'contacts_search').run({ query: 'מישהו' }, undefined as never)) as string,
    );
    expect(none.status).toBe('not_found');
  });
});

describe('market tools', () => {
  it('both market tools report not_configured without API keys', async () => {
    const { deps, turn } = makeDeps();
    for (const [name, input] of [
      ['stock_quote', { symbols: ['AAPL'] }],
      ['market_overview', {}],
    ] as const) {
      const result = JSON.parse(await tool(deps, turn, name).run(input, undefined as never) as string);
      expect(result.error).toBe('not_configured');
    }
  });

  it('stock_quote returns price, profile and headlines per symbol', async () => {
    const { deps, turn } = makeDeps({
      market: {
        quote: async (s: string) => ({ symbol: s, price: 230.5, change: 2.3, changePercent: 1.01, previousClose: 228.2 }),
        profile: async () => ({ name: 'Apple Inc', industry: 'Technology', marketCapB: 3456.8 }),
        companyNews: async () => [{ headline: 'Apple beats estimates', source: 'CNBC', dateIso: '2026-08-04', url: null }],
      },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'stock_quote').run(
        { symbols: ['aapl'], include_news: true },
        undefined as never,
      ) as string,
    );
    expect(result.quotes).toHaveLength(1);
    expect(result.quotes[0]).toMatchObject({
      symbol: 'AAPL',
      price_usd: 230.5,
      change_percent: 1.01,
      name: 'Apple Inc',
    });
    expect(result.quotes[0].headlines[0].headline).toBe('Apple beats estimates');
  });

  it('market_overview assembles indexes, crypto, movers, headlines and USD/ILS', async () => {
    const { deps, turn } = makeDeps({
      market: {
        hasFmp: true,
        hasFinnhub: true,
        fmpQuote: async (s: string) => ({ symbol: s, price: 6123.4, change: 45.1, changePercent: 0.74, previousClose: 6078.3 }),
        gainersLosers: async () => ({
          gainers: [{ symbol: 'PLTR', name: 'Palantir', price: 45.2, changePercent: 8.4 }],
          losers: [],
        }),
        mostActives: async () => [{ symbol: 'NVDA', name: 'NVIDIA', price: 182.5, changePercent: -1.2 }],
        marketNews: async () => [{ headline: 'Fed holds rates', source: 'Reuters', dateIso: '2026-08-04', url: null }],
        usdIls: async () => 3.42,
      },
    });
    const result = JSON.parse(
      await tool(deps, turn, 'market_overview').run({}, undefined as never) as string,
    );
    expect(result.indexes.map((i: { name: string }) => i.name)).toEqual(['S&P 500', 'NASDAQ']);
    expect(result.crypto.map((c: { name: string }) => c.name)).toEqual(['Bitcoin', 'Ethereum']);
    expect(result.gainers[0]).toMatchObject({ symbol: 'PLTR', change_percent: 8.4 });
    expect(result.most_traded[0]).toMatchObject({ symbol: 'NVDA', change_percent: -1.2 });
    expect(result.headlines[0].headline).toBe('Fed holds rates');
    expect(result.usd_ils).toBe(3.42);
  });
});
