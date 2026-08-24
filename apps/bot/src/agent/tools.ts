// The agent's tool surface. Built fresh per message (the closures capture the
// per-turn state), but the schemas serialize byte-identically every time —
// tool order and shape must stay fixed, since the tools render at the very
// front of the cached prompt prefix.
//
// All tools are always registered, even when the backing integration is
// missing (sheets/tasks are optional) — a varying tool list would invalidate
// the prompt cache. Unconfigured integrations return {"error":"not_configured"}.

import { z } from 'zod/v4';
import { betaZodTool } from '@anthropic-ai/sdk/helpers/beta/zod';
import type { BetaRunnableTool } from '@anthropic-ai/sdk/lib/tools/BetaRunnableTool';
import { hebrewWeekday, isoDateInJerusalem, nowIsoInJerusalem } from '@personal-assistant/shared';
import { isGoneError, type GcalEvent } from '../gcal.js';
import { findFreeSlots } from '../free-slots.js';
import {
  endOfDayIso,
  findConflicts,
  resolveEventRef,
  revertPatchFor,
  toSnapshot,
  toTouched,
} from './calendar-ops.js';
import { matchByText } from './fuzzy.js';
import { financeCycleRange } from '../finance.js';
import { getBudgetBreakdown, getFinanceStatus } from '../finance-service.js';
import { DEFAULT_RADIUS_KM, geocode, searchPlacesNearby } from '../places.js';
import { collectMarketSnapshot, isCryptoSymbol, labelFor } from '../market.js';
import { isGmailMessageId } from '../gmail.js';
import type { GoogleTasks, Task } from '../tasks.js';
import type { AgentDeps, TurnState } from './types.js';
import type { Budget, ExpenseRow, GoogleSheets, IncomeRow } from '../sheets.js';

const LIST_EVENTS_CAP = 25;
const FREE_SLOTS_CAP = 8;
const EXPENSES_ITEMIZE_CAP = 15;
// Edit/delete look back this far for the target expense or income.
const EXPENSE_LOOKBACK_DAYS = 90;
const EXPENSE_CANDIDATES_CAP = 8;
// Two identical money entries recorded this close together are almost always
// one event said twice — the user repeats themselves when a confirmation
// feels like it never landed. Caught on the way in and handed back to the
// agent to confirm, rather than silently appended a second time.
const DUPLICATE_WINDOW_MINUTES = 10;
// An expense is flagged as unusual when it's ≥3× the category's average
// (with enough history to make an average meaningful).
const ANOMALY_MIN_HISTORY = 5;
const ANOMALY_FACTOR = 3;
const ANOMALY_MIN_AMOUNT = 50;
const BUDGET_NEAR_PCT = 80;

function json(value: unknown): string {
  return JSON.stringify(value);
}

const NOT_CONFIGURED_TODOS = json({
  error: 'not_configured',
  hint: 'Google Tasks is not connected yet; the user should ask Claude to complete the setup.',
});
const NOT_CONFIGURED_EXPENSES = json({
  error: 'not_configured',
  hint: 'Expense tracking (Google Sheets) is not connected yet; the user should ask Claude to complete the setup.',
});
// The agent has been observed inventing Gmail ids (a subject line, an email
// address, a slug) and then retrying with a different invention. Say what a
// valid id is and where to get one, so the next attempt is a lookup.
const INVALID_MESSAGE_ID = (given: string) =>
  json({
    status: 'invalid_message_id',
    given,
    hint: 'Not a Gmail message id (those are hex, like "19fe003861907aa8"). Never guess one from a subject or an address — call email_search and use the id field from its results, or take one from the recent-alerts context block.',
  });

const NOT_CONFIGURED_EMAIL = json({
  error: 'not_configured',
  hint: 'Gmail is not connected yet; the user should mint a token with scripts/get-google-refresh-token.ts gmail and set GOOGLE_GMAIL_REFRESH_TOKEN.',
});
const NOT_CONFIGURED_NOTION = json({
  error: 'not_configured',
  hint: 'Notion is not connected yet; the user should create an internal integration at notion.so/profile/integrations, share a page with it, and set NOTION_API_KEY + NOTION_PARENT_PAGE_ID.',
});
const NOT_CONFIGURED_MARKET = json({
  error: 'not_configured',
  hint: 'Market data is not connected yet; the user should get free API keys from finnhub.io and financialmodelingprep.com and set FINNHUB_API_KEY + FMP_API_KEY.',
});

// A ref that no longer addresses the expense it was minted for — the row moved
// (something below it was deleted) or the ref was mangled. Never fall back to
// "closest match": that is exactly how the wrong expense gets deleted.
const STALE_EXPENSE_REF = {
  status: 'stale_ref',
  hint: 'That ref no longer points at the expense it was taken from — the list shifted since it was issued. Retry this call identifying the expense by amount/date/category instead of ref; if several match you will get a fresh candidate list with usable refs.',
};

const CONTACTS_RESULTS_CAP = 5;

// Deliberately loose — Gmail accepts more than any short regex allows, and
// the job here is only to catch a name or a phrase passed where an address
// belongs, which is the failure the agent actually makes.
export function isEmailAddress(v: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v.trim());
}

const INVALID_EMAIL_ADDRESS = (given: string) =>
  json({
    error: 'invalid_email_address',
    given,
    hint: 'That is not an email address. Get a real one from contacts_search or from the user — never guess one from a name.',
  });

const NOT_CONFIGURED_INVITES = json({
  error: 'not_configured',
  hint: 'Sending calendar invitations needs GOOGLE_CALENDAR_REFRESH_TOKEN (the service account cannot invite guests). The event can still be created without attendees — offer that.',
});

const NOT_CONFIGURED_CONTACTS = json({
  error: 'not_configured',
  hint: 'Contacts lookup is not connected yet; the user should ask Claude to complete the setup. Ask them for the address directly this time.',
});

const EMAIL_SEARCH_CAP = 10;
const EMAIL_FILTER_RETRO_CAP = 50;

function eventJson(e: GcalEvent) {
  return {
    id: e.id,
    title: e.title,
    start: nowIsoInJerusalem(e.start),
    weekday: hebrewWeekday(e.start),
    end: e.end ? nowIsoInJerusalem(e.end) : null,
    all_day: e.allDay,
    location: e.location,
    // Omitted entirely for the ordinary guest-less event, so the common case
    // costs no tokens.
    ...(e.attendees.length > 0
      ? { attendees: e.attendees.map((a) => ({ email: a.email, response: a.response })) }
      : {}),
  };
}

const eventRefFields = {
  event_id: z
    .string()
    .optional()
    .describe('Exact id from the known-events context block. Wins over the other fields.'),
  title_match: z
    .string()
    .optional()
    .describe('Hebrew substring of the event title, e.g. "רופא שיניים".'),
  day_iso: z
    .string()
    .optional()
    .describe('YYYY-MM-DD the user pointed at ("מחר", "בשבת"); narrows the search to that day.'),
};

const expenseRefFields = {
  ref: z
    .string()
    .optional()
    .describe('Exact ref string from a previous ambiguous result, copied verbatim. Wins over the other fields.'),
  date: z.string().optional().describe('YYYY-MM-DD the expense was recorded for.'),
  amount: z.number().optional().describe('Exact amount in shekels, as recorded.'),
  category_match: z.string().optional().describe('Category substring, e.g. "דלק".'),
  description_match: z.string().optional().describe('Description substring.'),
};

const incomeRefFields = {
  ref: z
    .string()
    .optional()
    .describe('Exact ref string from a previous ambiguous result, copied verbatim. Wins over the other fields.'),
  date: z.string().optional().describe('YYYY-MM-DD the income was recorded for.'),
  amount: z.number().optional().describe('Exact amount in shekels, as recorded.'),
  source_match: z.string().optional().describe('Source substring, e.g. "וולט".'),
  note_match: z.string().optional().describe('Note substring.'),
};

function isoDaysFrom(now: Date, days: number): string {
  return isoDateInJerusalem(new Date(now.getTime() + days * 24 * 60 * 60 * 1000));
}

function budgetFor(budgets: Budget[], category: string | null): Budget | undefined {
  if (!category) return undefined;
  const needle = category.trim().toLowerCase();
  return budgets.find((b) => b.category.trim().toLowerCase() === needle);
}

// A ref is a sheet row number plus a fingerprint of the row's contents.
//
// The row number alone is not a stable handle: deleting a row shifts every row
// below it up by one, so a ref handed out before a delete silently addresses a
// DIFFERENT expense afterwards — and the tools that take a ref are exactly the
// ones that delete. Carrying date+amount alongside lets the resolver notice
// that the row it landed on is not the row the ref was minted for, and refuse
// instead of editing or deleting the wrong entry.
function encodeRowRef(e: { row: number; date: string; amount: number }): string {
  return `${e.row}|${e.date}|${e.amount}`;
}

// Exported for tests.
export function decodeRowRef(
  raw: string,
): { row: number; date: string; amount: number } | null {
  const [rowRaw, date, amountRaw] = raw.trim().split('|');
  const row = Number(rowRaw);
  const amount = Number(amountRaw);
  if (!Number.isInteger(row) || row < 2) return null;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  if (!Number.isFinite(amount)) return null;
  return { row, date, amount };
}

function expenseRefJson(e: ExpenseRow) {
  return {
    ref: encodeRowRef(e),
    date: e.date,
    amount: e.amount,
    category: e.category,
    description: e.description,
  };
}

function incomeRefJson(i: IncomeRow) {
  return {
    ref: encodeRowRef(i),
    date: i.date,
    amount: i.amount,
    source: i.source,
    note: i.note,
  };
}

interface ExpenseRefInput {
  ref?: string | undefined;
  date?: string | undefined;
  amount?: number | undefined;
  category_match?: string | undefined;
  description_match?: string | undefined;
}

// Find the expense the user means among the recent ones. With no identifying
// fields at all, "the last recorded expense" is the natural reading.
async function resolveExpenseRef(
  sheets: GoogleSheets,
  now: Date,
  f: ExpenseRefInput,
): Promise<
  | { kind: 'none' }
  | { kind: 'stale' }
  | { kind: 'one'; expense: ExpenseRow }
  | { kind: 'many'; candidates: ExpenseRow[] }
> {
  const rows = await sheets.listExpenseRows({
    fromIso: isoDaysFrom(now, -EXPENSE_LOOKBACK_DAYS),
    toIso: isoDaysFrom(now, 1),
    category: f.category_match ?? null,
  });
  if (f.ref != null) {
    const decoded = decodeRowRef(f.ref);
    if (!decoded) return { kind: 'stale' };
    // The row must still hold the expense this ref was minted for.
    const found = rows.find(
      (e) => e.row === decoded.row && e.date === decoded.date && e.amount === decoded.amount,
    );
    return found ? { kind: 'one', expense: found } : { kind: 'stale' };
  }

  let hits = rows;
  if (f.date) hits = hits.filter((e) => e.date === f.date);
  if (f.amount != null) hits = hits.filter((e) => e.amount === f.amount);
  if (f.description_match) {
    const needle = f.description_match.toLowerCase();
    hits = hits.filter((e) => (e.description ?? '').toLowerCase().includes(needle));
  }
  const noFilters = !f.date && f.amount == null && !f.category_match && !f.description_match;
  if (noFilters && hits.length > 1) hits = hits.slice(-1);

  if (hits.length === 0) return { kind: 'none' };
  if (hits.length === 1) return { kind: 'one', expense: hits[0]! };
  return { kind: 'many', candidates: hits.slice(-EXPENSE_CANDIDATES_CAP) };
}

interface IncomeRefInput {
  ref?: string | undefined;
  date?: string | undefined;
  amount?: number | undefined;
  source_match?: string | undefined;
  note_match?: string | undefined;
}

// resolveExpenseRef's twin for incomes, down to the stale-ref refusal: the
// row number alone is not a stable handle once a row above it is deleted.
async function resolveIncomeRef(
  sheets: GoogleSheets,
  now: Date,
  f: IncomeRefInput,
): Promise<
  | { kind: 'none' }
  | { kind: 'stale' }
  | { kind: 'one'; income: IncomeRow }
  | { kind: 'many'; candidates: IncomeRow[] }
> {
  const rows = await sheets.listIncomeRows({
    fromIso: isoDaysFrom(now, -EXPENSE_LOOKBACK_DAYS),
    toIso: isoDaysFrom(now, 1),
  });
  if (f.ref != null) {
    const decoded = decodeRowRef(f.ref);
    if (!decoded) return { kind: 'stale' };
    const found = rows.find(
      (i) => i.row === decoded.row && i.date === decoded.date && i.amount === decoded.amount,
    );
    return found ? { kind: 'one', income: found } : { kind: 'stale' };
  }

  let hits = rows;
  if (f.date) hits = hits.filter((i) => i.date === f.date);
  if (f.amount != null) hits = hits.filter((i) => i.amount === f.amount);
  if (f.source_match) {
    const needle = f.source_match.toLowerCase();
    hits = hits.filter((i) => (i.source ?? '').toLowerCase().includes(needle));
  }
  if (f.note_match) {
    const needle = f.note_match.toLowerCase();
    hits = hits.filter((i) => (i.note ?? '').toLowerCase().includes(needle));
  }
  const noFilters = !f.date && f.amount == null && !f.source_match && !f.note_match;
  if (noFilters && hits.length > 1) hits = hits.slice(-1);

  if (hits.length === 0) return { kind: 'none' };
  if (hits.length === 1) return { kind: 'one', income: hits[0]! };
  return { kind: 'many', candidates: hits.slice(-EXPENSE_CANDIDATES_CAP) };
}

// The most recent already-recorded row that looks like the entry about to be
// written: same day, same amount, same category/source, appended within the
// last few minutes. Rows with no AddedAt (typed straight into the sheet) can't
// be dated, so they never count — the guard is for the bot's own repeats.
//
// Exported for tests.
export function findRecentDuplicate<
  T extends { date: string; amount: number; addedAt: string | null },
>(
  rows: T[],
  now: Date,
  candidate: { date: string; amount: number; label: string | null },
  labelOf: (row: T) => string | null,
): T | null {
  const cutoff = now.getTime() - DUPLICATE_WINDOW_MINUTES * 60_000;
  const norm = (v: string | null) => (v ?? '').trim().toLowerCase();
  const hits = rows.filter((r) => {
    if (r.date !== candidate.date || r.amount !== candidate.amount) return false;
    if (norm(labelOf(r)) !== norm(candidate.label)) return false;
    const at = r.addedAt ? Date.parse(r.addedAt) : NaN;
    return Number.isFinite(at) && at >= cutoff && at <= now.getTime();
  });
  return hits.length > 0 ? hits[hits.length - 1]! : null;
}

// What a suspected duplicate hands back instead of writing the row. The agent
// asks; a genuine second entry comes back with confirm_duplicate=true.
const DUPLICATE_SUSPECTED = (existing: Record<string, unknown>) =>
  json({
    status: 'duplicate_suspected',
    existing,
    hint: 'An identical entry was recorded minutes ago — most likely this is the same one said twice, and nothing has been written. Ask the user whether it is a second, separate entry. Only if they confirm it is, call this tool again with confirm_duplicate=true.',
  });

// One place for "which todo did they mean" — an exact id when the agent has
// one from todos_list, the fuzzy Hebrew matcher when it only has the user's
// phrasing. Never guesses between several hits.
async function resolveTodo(
  tasks: GoogleTasks,
  f: { id?: string | undefined; title_match?: string | undefined },
): Promise<
  { kind: 'one'; todo: Task } | { kind: 'other'; result: Record<string, unknown> }
> {
  const todos = await tasks.listOpen();
  if (f.id) {
    const found = todos.find((t) => t.id === f.id);
    return found
      ? { kind: 'one', todo: found }
      : { kind: 'other', result: { status: 'not_found', hint: 'That id is not on the open list any more — call todos_list again.' } };
  }
  if (!f.title_match) {
    return { kind: 'other', result: { status: 'not_found', hint: 'Pass an id or the user\'s wording of the task.' } };
  }
  const hits = matchByText(f.title_match, todos, (t) => t.title);
  if (hits.length === 0) return { kind: 'other', result: { status: 'not_found' } };
  if (hits.length > 1) {
    return {
      kind: 'other',
      result: {
        status: 'ambiguous',
        candidates: hits.map((t) => ({ id: t.id, title: t.title, due: t.due })),
      },
    };
  }
  return { kind: 'one', todo: hits[0]! };
}

// Budget standing + anomaly check for a new expense. Runs before the append,
// so the history stats exclude the expense being added.
async function expenseInsight(
  deps: AgentDeps,
  turn: TurnState,
  amount: number,
  category: string | null,
): Promise<Record<string, unknown>> {
  if (!deps.sheets || !category) return {};
  const monthFromIso = financeCycleRange(
    isoDateInJerusalem(turn.now),
    deps.env.MONTH_START_DAY,
  ).fromIso;
  const [budgets, history] = await Promise.all([
    deps.sheets.listBudgets(),
    deps.sheets.listExpenses({
      fromIso: isoDaysFrom(turn.now, -EXPENSE_LOOKBACK_DAYS),
      toIso: isoDaysFrom(turn.now, 1),
      category,
    }),
  ]);
  const out: Record<string, unknown> = {};

  const budget = budgetFor(budgets, category);
  if (budget && budget.monthly > 0) {
    const spent =
      history.filter((e) => e.date >= monthFromIso).reduce((s, e) => s + e.amount, 0) + amount;
    const usedPct = Math.round((spent / budget.monthly) * 100);
    out.budget_status = { monthly: budget.monthly, spent_this_month: spent, used_pct: usedPct };
    const level = spent >= budget.monthly ? 100 : usedPct >= BUDGET_NEAR_PCT ? BUDGET_NEAR_PCT : null;
    if (level !== null) {
      const key = `${monthFromIso.slice(0, 7)}|${budget.category.trim().toLowerCase()}|${level}`;
      if (!deps.state.wasBudgetAlerted(key)) {
        deps.state.markBudgetAlerted(key);
        out.budget_alert = level === 100 ? 'budget_exceeded' : 'budget_almost_used_up';
      }
    }
  }

  if (history.length >= ANOMALY_MIN_HISTORY && amount >= ANOMALY_MIN_AMOUNT) {
    const avg = history.reduce((s, e) => s + e.amount, 0) / history.length;
    if (amount >= ANOMALY_FACTOR * avg) {
      out.anomaly = {
        note: 'much larger than usual for this category',
        category_average: Math.round(avg),
      };
    }
  }
  return out;
}

// zod's JSON Schema output stamps every schema with the dialect it targets:
//   "$schema": "https://json-schema.org/draft/2020-12/schema"
// The API doesn't need it and the model learns nothing from it, but it rides
// in the cached prefix once per tool. Dropping it costs nothing — zod still
// validates from the zod object, not from the emitted JSON Schema.
function stripSchemaDialect(tools: BetaRunnableTool<any>[]): BetaRunnableTool<any>[] {
  for (const tool of tools) {
    const schema = (tool as { input_schema?: Record<string, unknown> }).input_schema;
    if (schema) delete schema.$schema;
  }
  return tools;
}

export function buildTools(deps: AgentDeps, turn: TurnState): BetaRunnableTool<any>[] {
  const { gcal, log } = deps;

  const calendarList = betaZodTool({
    name: 'calendar_list',
    description:
      'List calendar events in a time range. Use for "מה יש לי היום/מחר/השבוע" and before deleting/updating when the target is unclear.',
    inputSchema: z.object({
      from_iso: z.string().describe('Range start, ISO 8601 with offset.'),
      to_iso: z.string().describe('Range end (exclusive), ISO 8601 with offset.'),
    }),
    run: async ({ from_iso, to_iso }) => {
      const events = await gcal.listEvents({ fromIso: from_iso, toIso: to_iso });
      turn.touchedEvents.push(...events.map(toTouched));
      return json({
        events: events.slice(0, LIST_EVENTS_CAP).map(eventJson),
        truncated: events.length > LIST_EVENTS_CAP ? events.length - LIST_EVENTS_CAP : undefined,
      });
    },
  });

  const calendarSearch = betaZodTool({
    name: 'calendar_search',
    description:
      'Find events by name/text when the date is unknown ("מתי יום ההולדת של סמי", "מתי התור לרופא עיניים"). Searches title, description and location; defaults to the next 12 months. Matching tolerates Hebrew prefixes ("סמי" finds "יום הולדת לסמי") — pass the bare name. Titles may be stored in a different language than the question — if a Hebrew query finds nothing, retry once with the English name (and vice versa).',
    inputSchema: z.object({
      query: z
        .string()
        .describe('A distinctive word or two from the event title, e.g. the person\'s name: "סמי" or "Sammy".'),
      from_iso: z.string().optional().describe('Range start, ISO 8601 with offset. Omit for now; pass a past date to search back.'),
      to_iso: z.string().optional().describe('Range end (exclusive), ISO 8601 with offset. Omit for 12 months ahead.'),
    }),
    run: async ({ query, from_iso, to_iso }) => {
      const events = await gcal.searchEvents({
        query,
        fromIso: from_iso ?? nowIsoInJerusalem(turn.now),
        toIso: to_iso ?? nowIsoInJerusalem(new Date(turn.now.getTime() + 366 * 24 * 60 * 60 * 1000)),
      });
      turn.touchedEvents.push(...events.map(toTouched));
      return json({
        events: events.slice(0, LIST_EVENTS_CAP).map(eventJson),
        truncated: events.length > LIST_EVENTS_CAP ? events.length - LIST_EVENTS_CAP : undefined,
      });
    },
  });

  const calendarCreate = betaZodTool({
    name: 'calendar_create',
    description:
      'Create a calendar event. Returns the created event plus any overlapping timed events (conflicts) — mention conflicts briefly in the confirmation.',
    inputSchema: z.object({
      title: z.string().describe('Short Hebrew title, e.g. "רופא שיניים".'),
      starts_at_iso: z.string().describe('Start, ISO 8601 with offset. For all-day: the date at 00:00.'),
      ends_at_iso: z.string().optional().describe('End, ISO 8601. Omit for the default one hour.'),
      all_day: z.boolean().describe('true for date-only items: birthdays, day off, deadlines.'),
      location: z.string().optional(),
      repeat: z
        .enum(['none', 'daily', 'weekly', 'monthly', 'yearly'])
        .optional()
        .describe('Recurrence. Birthdays/anniversaries: "yearly". "כל יום שלישי": "weekly". Omit for one-off.'),
      attendees: z
        .array(z.string())
        .optional()
        .describe('Email addresses to invite — Google emails each of them an invitation, so only ever pass addresses the user gave or contacts_search returned. Never invent one. Omit unless the user actually asked to invite someone.'),
    }),
    run: async ({ title, starts_at_iso, ends_at_iso, all_day, location, repeat, attendees }) => {
      const guests = attendees ?? [];
      const badAddress = guests.find((a) => !isEmailAddress(a));
      if (badAddress !== undefined) return INVALID_EMAIL_ADDRESS(badAddress);
      if (guests.length > 0 && !gcal.canInvite) return NOT_CONFIGURED_INVITES;
      const conflicts = await findConflicts(gcal, log, starts_at_iso, ends_at_iso ?? null, all_day);
      const created = await gcal.createEvent({
        title,
        startsAtIso: starts_at_iso,
        endsAtIso: ends_at_iso ?? null,
        allDay: all_day,
        location: location ?? null,
        repeat: repeat && repeat !== 'none' ? repeat : null,
        attendees: guests.length > 0 ? guests : null,
      });
      turn.touchedEvents.push(toTouched(created));
      turn.undoable = { kind: 'create', eventId: created.id, title: created.title };
      return json({ created: eventJson(created), conflicts: conflicts.map(eventJson) });
    },
  });

  const calendarUpdate = betaZodTool({
    name: 'calendar_update',
    description:
      'Change an existing event (move, rename, relocate). Identify it by event_id, or by title_match/day_iso. Only pass the new_* fields being changed.',
    inputSchema: z.object({
      ...eventRefFields,
      new_title: z.string().optional(),
      new_starts_at_iso: z.string().optional().describe('New start; duration is preserved when the end is not given.'),
      new_ends_at_iso: z.string().optional(),
      new_location: z.string().optional(),
    }),
    run: async ({ event_id, title_match, day_iso, new_title, new_starts_at_iso, new_ends_at_iso, new_location }) => {
      const patch: import('../gcal.js').UpdateEventPatch = {};
      if (new_title) patch.title = new_title;
      if (new_location) patch.location = new_location;
      if (new_starts_at_iso) patch.startsAtIso = new_starts_at_iso;
      if (new_ends_at_iso) patch.endsAtIso = new_ends_at_iso;
      if (Object.keys(patch).length === 0) return json({ status: 'nothing_to_change' });

      const resolved = await resolveEventRef(gcal, turn.now, {
        eventId: event_id,
        titleMatch: title_match,
        dayIso: day_iso,
      });
      if (resolved.kind === 'gone') return json({ status: 'gone' });
      if (resolved.kind === 'none') return json({ status: 'not_found' });
      if (resolved.kind === 'ambiguous') {
        turn.touchedEvents.push(...resolved.events.map(toTouched));
        return json({ status: 'ambiguous', candidates: resolved.events.map(eventJson) });
      }

      const revert = revertPatchFor(resolved.event, patch);
      const updated = await gcal.updateEvent(resolved.event.id, patch);
      turn.touchedEvents.push(toTouched(updated));
      turn.undoable = { kind: 'update', eventId: updated.id, title: updated.title, revert };
      return json({ status: 'ok', event: eventJson(updated) });
    },
  });

  const calendarDelete = betaZodTool({
    name: 'calendar_delete',
    description:
      'Delete/cancel a calendar event. Identify it by event_id, or by title_match/day_iso. On "ambiguous", ask the user which one.',
    inputSchema: z.object({ ...eventRefFields }),
    run: async ({ event_id, title_match, day_iso }) => {
      const resolved = await resolveEventRef(gcal, turn.now, {
        eventId: event_id,
        titleMatch: title_match,
        dayIso: day_iso,
      });
      if (resolved.kind === 'gone') return json({ status: 'gone' });
      if (resolved.kind === 'none') return json({ status: 'not_found' });
      if (resolved.kind === 'ambiguous') {
        turn.touchedEvents.push(...resolved.events.map(toTouched));
        return json({ status: 'ambiguous', candidates: resolved.events.map(eventJson) });
      }
      await gcal.deleteEvent(resolved.event.id);
      turn.undoable = { kind: 'delete', snapshot: toSnapshot(resolved.event) };
      return json({ status: 'ok', deleted: eventJson(resolved.event) });
    },
  });

  const calendarFindFreeSlots = betaZodTool({
    name: 'calendar_find_free_slots',
    description:
      'Find open time slots of at least the given duration, within waking hours (08:00–22:00). Use for "מתי אני פנוי" and before booking "תמצא לי זמן ל...".',
    inputSchema: z.object({
      from_iso: z.string().describe('Search range start, ISO 8601 with offset.'),
      to_iso: z.string().describe('Search range end, ISO 8601 with offset.'),
      duration_minutes: z.number().int().positive().describe('Minimum slot length in minutes.'),
    }),
    run: async ({ from_iso, to_iso, duration_minutes }) => {
      const events = await gcal.listEvents({ fromIso: from_iso, toIso: to_iso });
      const slots = findFreeSlots({
        events,
        fromIso: from_iso,
        toIso: to_iso,
        durationMinutes: duration_minutes,
      });
      return json({
        slots: slots.slice(0, FREE_SLOTS_CAP),
        truncated: slots.length > FREE_SLOTS_CAP ? slots.length - FREE_SLOTS_CAP : undefined,
      });
    },
  });

  const undoLast = betaZodTool({
    name: 'undo_last',
    description:
      "Reverse the bot's own last calendar action (create/move/delete). Use for \"בטל את מה שעשית\", \"טעות, תחזיר\". Restoring a deleted event is always this, never calendar_create.",
    inputSchema: z.object({}),
    run: async () => {
      const action = deps.state.lastUndoable(turn.chatJid);
      if (!action) return json({ status: 'nothing_to_undo' });
      switch (action.kind) {
        case 'create':
          await gcal.deleteEvent(action.eventId);
          turn.undoable = null;
          return json({ status: 'reverted', was: 'create', deleted_title: action.title });
        case 'delete': {
          const restored = await gcal.createEvent(action.snapshot);
          turn.touchedEvents.push(toTouched(restored));
          turn.undoable = null;
          return json({ status: 'reverted', was: 'delete', restored: eventJson(restored) });
        }
        case 'update':
          try {
            const reverted = await gcal.updateEvent(action.eventId, action.revert);
            turn.touchedEvents.push(toTouched(reverted));
            turn.undoable = null;
            return json({ status: 'reverted', was: 'update', event: eventJson(reverted) });
          } catch (err) {
            if (isGoneError(err)) {
              turn.undoable = null;
              return json({ status: 'gone' });
            }
            throw err;
          }
      }
    },
  });

  const remindersAdd = betaZodTool({
    name: 'reminders_add',
    description:
      'Schedule a WhatsApp ping at a specific time ("תזכיר לי ב-16 לאכול תפוח"). Not for events the user attends — those go on the calendar.',
    inputSchema: z.object({
      text: z.string().describe('What to remind, concise, without "תזכיר לי": "לאכול תפוח".'),
      fire_at_iso: z.string().describe('When to ping, ISO 8601 with offset.'),
      recurrence: z.enum(['none', 'daily', 'weekly', 'monthly']),
    }),
    run: ({ text, fire_at_iso, recurrence }) => {
      const r = deps.reminders.add({ text, fireAtIso: fire_at_iso, recurrence });
      return json({ added: { id: r.id, text: r.text, fire_at_iso: r.fireAtIso, recurrence: r.recurrence } });
    },
  });

  const remindersList = betaZodTool({
    name: 'reminders_list',
    description: 'List all scheduled reminders.',
    inputSchema: z.object({}),
    run: () =>
      json({
        reminders: deps.reminders
          .list()
          .map((r) => ({ id: r.id, text: r.text, fire_at_iso: r.fireAtIso, recurrence: r.recurrence })),
      }),
  });

  const remindersCancel = betaZodTool({
    name: 'reminders_cancel',
    description: 'Cancel a scheduled reminder, by id or by a Hebrew text fragment.',
    inputSchema: z.object({
      id: z.string().optional(),
      text_match: z.string().optional().describe('Fragment of the reminder text.'),
    }),
    run: ({ id, text_match }) => {
      const all = deps.reminders.list();
      let hits = id ? all.filter((r) => r.id === id) : [];
      if (hits.length === 0 && text_match) hits = matchByText(text_match, all, (r) => r.text);
      if (hits.length === 0) return json({ status: 'not_found' });
      if (hits.length > 1) {
        return json({
          status: 'ambiguous',
          candidates: hits.map((r) => ({ id: r.id, text: r.text, fire_at_iso: r.fireAtIso })),
        });
      }
      deps.reminders.remove([hits[0]!.id]);
      return json({ status: 'ok', cancelled: hits[0]!.text });
    },
  });

  const todosAdd = betaZodTool({
    name: 'todos_add',
    description:
      'Add a task to the todo list ("צריך לקנות מתנה לאמא"). A task the user attends at a set time is a calendar event instead; a task with a deadline ("עד יום ראשון", "לפני סוף החודש") is a todo with due_date.',
    inputSchema: z.object({
      title: z.string().describe('The task, concise, without "תוסיף משימה".'),
      due_date: z
        .string()
        .optional()
        .describe('YYYY-MM-DD deadline, if the user named one. Resolve "עד ראשון" yourself. Omit when there is no deadline.'),
    }),
    run: async ({ title, due_date }) => {
      if (!deps.tasks) return NOT_CONFIGURED_TODOS;
      const added = await deps.tasks.addTodo(title, due_date ?? null);
      turn.todosMutated = true;
      return json({ status: 'ok', added: added.title, due: added.due });
    },
  });

  const todosList = betaZodTool({
    name: 'todos_list',
    description:
      'List open todos, soonest deadline first, each with an id, its due date and whether it is overdue. Use it for "מה יש לי לעשות", "מה דחוף", "מה עבר את התאריך".',
    inputSchema: z.object({
      due_before: z
        .string()
        .optional()
        .describe('YYYY-MM-DD — only tasks due strictly before this date ("מה יש להיום" → tomorrow). Undated tasks are excluded when this is set.'),
    }),
    run: async ({ due_before }) => {
      if (!deps.tasks) return NOT_CONFIGURED_TODOS;
      const today = isoDateInJerusalem(turn.now);
      const todos = (await deps.tasks.listOpen()).filter(
        (t) => !due_before || (t.due != null && t.due < due_before),
      );
      return json({
        today,
        todos: todos.map((t) => ({
          id: t.id,
          title: t.title,
          due: t.due,
          overdue: t.due != null && t.due < today,
        })),
      });
    },
  });

  const todosComplete = betaZodTool({
    name: 'todos_complete',
    description:
      'Mark a todo as done. Matches by substring, then by shared words (Hebrew morphology tolerant) — pass the user\'s phrasing as-is.',
    inputSchema: z.object({
      title_match: z.string().optional().describe("The user's phrasing of the task."),
      id: z.string().optional().describe('Exact id from todos_list. Wins over title_match — use it whenever you have one.'),
    }),
    run: async ({ title_match, id }) => {
      if (!deps.tasks) return NOT_CONFIGURED_TODOS;
      const resolved = await resolveTodo(deps.tasks, { id, title_match });
      if (resolved.kind !== 'one') return json(resolved.result);
      await deps.tasks.complete(resolved.todo.id);
      turn.todosMutated = true;
      return json({ status: 'ok', completed: resolved.todo.title });
    },
  });

  const expensesAdd = betaZodTool({
    name: 'expenses_add',
    description: 'Record spending ("קניתי דלק ב-250"). Amount in shekels.',
    inputSchema: z.object({
      amount: z.number().positive().describe('Shekels: "חמישים שקל" → 50.'),
      category: z.string().optional().describe('Short Hebrew category: "מכולת", "דלק", "מסעדות".'),
      description: z.string().optional().describe('What was bought, if said.'),
      date: z.string().optional().describe('YYYY-MM-DD; omit for today. Resolve "אתמול" etc.'),
      confirm_duplicate: z
        .boolean()
        .optional()
        .describe('Only after a duplicate_suspected result and the user confirming it really is a second, separate expense.'),
    }),
    run: async ({ amount, category, description, date, confirm_duplicate }) => {
      if (!deps.sheets) return NOT_CONFIGURED_EXPENSES;
      const occurredOn = date ?? isoDateInJerusalem(turn.now);
      if (!confirm_duplicate) {
        const twin = findRecentDuplicate(
          await deps.sheets.listExpenseRows({
            fromIso: occurredOn,
            toIso: isoDaysFrom(turn.now, 1),
            category: null,
          }),
          turn.now,
          { date: occurredOn, amount, label: category ?? null },
          (e) => e.category,
        );
        if (twin) return DUPLICATE_SUSPECTED(expenseRefJson(twin));
      }
      let insight: Record<string, unknown> = {};
      try {
        insight = await expenseInsight(deps, turn, amount, category ?? null);
      } catch (err) {
        log.warn({ err }, 'Expense insight failed — recording the expense without it.');
      }
      await deps.sheets.addExpense({
        date: occurredOn,
        amount,
        category: category ?? null,
        description: description ?? null,
      });
      turn.financesMutated = true;
      return json({ status: 'ok', amount, category: category ?? null, date: occurredOn, ...insight });
    },
  });

  const expensesList = betaZodTool({
    name: 'expenses_list',
    description:
      'List/summarize expenses in a date range. Defaults to the current financial month (billing cycle). Use it for any question about spending — never answer from memory.',
    inputSchema: z.object({
      from_iso: z.string().optional().describe('YYYY-MM-DD inclusive; omit for the start of the current financial month.'),
      to_iso: z.string().optional().describe('YYYY-MM-DD exclusive; omit for the start of the next one.'),
      category: z.string().optional(),
      text_match: z
        .string()
        .optional()
        .describe('Substring of the description or category ("נאפיס", "דלק") — for "כמה הוצאתי על X" when X is a thing bought, not a category. Widen the date range when the user does not say a period.'),
    }),
    run: async ({ from_iso, to_iso, category, text_match }) => {
      if (!deps.sheets) return NOT_CONFIGURED_EXPENSES;
      const defaults = financeCycleRange(isoDateInJerusalem(turn.now), deps.env.MONTH_START_DAY);
      const all = await deps.sheets.listExpenses({
        fromIso: from_iso ?? defaults.fromIso,
        toIso: to_iso ?? defaults.toIso,
        category: category ?? null,
      });
      const needle = text_match?.trim().toLowerCase();
      const expenses = needle
        ? all.filter(
            (e) =>
              (e.description ?? '').toLowerCase().includes(needle) ||
              (e.category ?? '').toLowerCase().includes(needle),
          )
        : all;
      const total = expenses.reduce((s, e) => s + e.amount, 0);
      if (expenses.length <= EXPENSES_ITEMIZE_CAP) {
        return json({ total, count: expenses.length, items: expenses });
      }
      const byCategory = new Map<string, number>();
      for (const e of expenses) {
        const key = e.category ?? 'אחר';
        byCategory.set(key, (byCategory.get(key) ?? 0) + e.amount);
      }
      return json({
        total,
        count: expenses.length,
        by_category: [...byCategory.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([cat, sum]) => ({ category: cat, total: sum })),
      });
    },
  });

  const expensesEdit = betaZodTool({
    name: 'expenses_edit',
    description:
      'Fix a recorded expense ("טעיתי, זה היה 40 ולא 400"). Identify it by the fields below; with none given, the most recent expense is targeted. Only pass the new_* fields being changed.',
    inputSchema: z.object({
      ...expenseRefFields,
      new_amount: z.number().positive().optional(),
      new_category: z.string().optional(),
      new_description: z.string().optional(),
      new_date: z.string().optional().describe('YYYY-MM-DD.'),
    }),
    run: async ({ ref, date, amount, category_match, description_match, new_amount, new_category, new_description, new_date }) => {
      if (!deps.sheets) return NOT_CONFIGURED_EXPENSES;
      if (new_amount == null && !new_category && !new_description && !new_date) {
        return json({ status: 'nothing_to_change' });
      }
      const resolved = await resolveExpenseRef(deps.sheets, turn.now, {
        ref,
        date,
        amount,
        category_match,
        description_match,
      });
      if (resolved.kind === 'none') return json({ status: 'not_found' });
      if (resolved.kind === 'stale') return json(STALE_EXPENSE_REF);
      if (resolved.kind === 'many') {
        return json({ status: 'ambiguous', candidates: resolved.candidates.map(expenseRefJson) });
      }
      const updated = {
        date: new_date ?? resolved.expense.date,
        amount: new_amount ?? resolved.expense.amount,
        category: new_category ?? resolved.expense.category,
        description: new_description ?? resolved.expense.description,
      };
      await deps.sheets.updateExpenseRow(resolved.expense.row, updated);
      turn.financesMutated = true;
      return json({ status: 'ok', was: expenseRefJson(resolved.expense), now: updated });
    },
  });

  const expensesDelete = betaZodTool({
    name: 'expenses_delete',
    description:
      'Delete a recorded expense ("תמחק את ההוצאה האחרונה", "מחק את ה-250 על דלק"). Identify it by the fields below; with none given, the most recent expense is deleted. On "ambiguous", ask the user which one.',
    inputSchema: z.object({ ...expenseRefFields }),
    run: async ({ ref, date, amount, category_match, description_match }) => {
      if (!deps.sheets) return NOT_CONFIGURED_EXPENSES;
      const resolved = await resolveExpenseRef(deps.sheets, turn.now, {
        ref,
        date,
        amount,
        category_match,
        description_match,
      });
      if (resolved.kind === 'none') return json({ status: 'not_found' });
      if (resolved.kind === 'stale') return json(STALE_EXPENSE_REF);
      if (resolved.kind === 'many') {
        return json({ status: 'ambiguous', candidates: resolved.candidates.map(expenseRefJson) });
      }
      await deps.sheets.deleteExpenseRow(resolved.expense.row);
      turn.financesMutated = true;
      return json({ status: 'ok', deleted: expenseRefJson(resolved.expense) });
    },
  });

  const categoriesAdd = betaZodTool({
    name: 'categories_add',
    description:
      'Create a new expense category ("תפתח קטגוריה קנאביס", "תוסיף קטגוריה חופשות"). Registers the name so it appears in the category list and expenses_add can use it — with no budget attached. Use budgets_set instead when the user names a monthly amount; there is no need to call this first.',
    inputSchema: z.object({
      name: z.string().min(1).describe('Short Hebrew category name, as the user said it.'),
    }),
    run: async ({ name }) => {
      if (!deps.sheets) return NOT_CONFIGURED_EXPENSES;
      const created = await deps.sheets.addCategory(name);
      // Either way the cached category list is now wrong for this name.
      turn.budgetsMutated = true;
      return json({ status: created ? 'ok' : 'already_exists', category: name.trim() });
    },
  });

  const budgetsSet = betaZodTool({
    name: 'budgets_set',
    description:
      'Set a monthly budget for an expense category ("שים תקציב 2500 לאוכל"); monthly_amount=0 removes it. fixed=true marks a fixed cost (שכירות, מנויים) that summaries keep apart from day-to-day spending.',
    inputSchema: z.object({
      category: z.string().describe('Category, spelled the way expenses are recorded: "מכולת", "דלק".'),
      monthly_amount: z.number().min(0).describe('Shekels per month; 0 removes the budget.'),
      fixed: z.boolean().optional().describe('Omit to keep the current flag.'),
    }),
    run: async ({ category, monthly_amount, fixed }) => {
      if (!deps.sheets) return NOT_CONFIGURED_EXPENSES;
      if (monthly_amount === 0 && fixed !== true) {
        const removed = await deps.sheets.removeBudget(category);
        if (removed) turn.budgetsMutated = true;
        return json(removed ? { status: 'ok', removed: category } : { status: 'not_found' });
      }
      const existing = budgetFor(await deps.sheets.listBudgets(), category);
      const budget = { category, monthly: monthly_amount, fixed: fixed ?? existing?.fixed ?? false };
      await deps.sheets.setBudget(budget);
      turn.budgetsMutated = true;
      return json({ status: 'ok', ...budget });
    },
  });

  const budgetsList = betaZodTool({
    name: 'budgets_list',
    description:
      'List budgets with this month\'s spending against each. Use for "כמה נשאר לי בתקציב", "איפה אני עומד החודש".',
    inputSchema: z.object({}),
    run: async () => {
      if (!deps.sheets) return NOT_CONFIGURED_EXPENSES;
      const breakdown = await getBudgetBreakdown(deps.sheets, {
        now: turn.now,
        monthStartDay: deps.env.MONTH_START_DAY,
      });
      if (breakdown.budgets.length === 0) {
        return json({ budgets: [], hint: 'No budgets set yet — the user can set one per category.' });
      }
      return json({
        month: breakdown.month,
        budgets: breakdown.budgets.map((b) => ({
          category: b.category,
          monthly: b.monthly,
          fixed: b.fixed,
          spent_this_month: b.spent,
          remaining: b.remaining,
          used_pct: b.usedPct,
          // Fixed categories: the amount the plan reserves up front
          // (recurring items sum, else the Budgets expected charge).
          expected_fixed_charge: b.expected,
        })),
        unbudgeted_spent: breakdown.unbudgetedSpent,
      });
    },
  });

  const planSet = betaZodTool({
    name: 'plan_set',
    description:
      'Set or update the monthly financial plan, in shekels: net income and/or savings goal ("המשכורת שלי 9000", "רוצה לחסוך 900 בחודש"). Recurring fixed costs are budgets_set with fixed=true.',
    inputSchema: z.object({
      monthly_income: z.number().positive().optional().describe('Net income, shekels per month.'),
      monthly_savings_goal: z.number().positive().optional().describe('Shekels to put aside per month.'),
    }),
    run: async ({ monthly_income, monthly_savings_goal }) => {
      if (!deps.sheets) return NOT_CONFIGURED_EXPENSES;
      if (monthly_income == null && monthly_savings_goal == null) {
        return json({ status: 'nothing_to_change' });
      }
      if (monthly_income != null) await deps.sheets.setPlanValue('income', monthly_income);
      if (monthly_savings_goal != null) {
        await deps.sheets.setPlanValue('savingsGoal', monthly_savings_goal);
      }
      const plan = await deps.sheets.getPlan();
      return json({ status: 'ok', income: plan.income, savings_goal: plan.savingsGoal });
    },
  });

  const financeStatus = betaZodTool({
    name: 'finance_status',
    description:
      'Month-to-date standing against the financial plan: fixed vs discretionary spend, remaining budget, safe-to-spend today, projected month end, savings on track. Use for "כמה מותר לי להוציא היום", "איך אני עומד החודש מול התוכנית".',
    inputSchema: z.object({}),
    run: async () => {
      if (!deps.sheets) return NOT_CONFIGURED_EXPENSES;
      const status = await getFinanceStatus(deps.sheets, {
        now: turn.now,
        monthStartDay: deps.env.MONTH_START_DAY,
      });
      if (status == null) {
        return json({
          error: 'not_configured',
          hint: 'No financial plan yet — ask the user for net monthly income (and savings goal), then call plan_set.',
        });
      }
      return json(status);
    },
  });

  const recurringSet = betaZodTool({
    name: 'recurring_set',
    description:
      'Add or update a recurring monthly cost — a subscription, bill or installment plan ("עשיתי מנוי לנטפליקס ב-30", "קניתי מחשב ב-24 תשלומים של 601"); amount=0 removes it ("ביטלתי את הפריים"). The current list is in the context block.',
    inputSchema: z.object({
      name: z.string().describe('The item, as the user calls it: "נטפליקס", "מחשב מ-KSP".'),
      amount: z.number().min(0).describe('Shekels per month; 0 removes the item.'),
      category: z
        .string()
        .optional()
        .describe('Fixed category, e.g. "מנויים" or "תשלומים" for installments. Omit to keep the current one.'),
      until: z
        .string()
        .optional()
        .describe('Last payment month, "YYYY-MM" — for installments ("עד מאי 2027" → "2027-05", "24 תשלומים מהיום" → count months). Omit for open-ended costs.'),
      note: z.string().optional(),
    }),
    run: async ({ name, amount, category, until, note }) => {
      if (!deps.sheets) return NOT_CONFIGURED_EXPENSES;
      if (amount === 0) {
        const removed = await deps.sheets.removeRecurring(name);
        if (removed) turn.budgetsMutated = true;
        return json(removed ? { status: 'ok', removed: name } : { status: 'not_found' });
      }
      const existing = (await deps.sheets.listRecurring()).find(
        (r) => r.name.trim().toLowerCase() === name.trim().toLowerCase(),
      );
      const item = {
        name,
        amount,
        category: category ?? existing?.category ?? null,
        until: until ?? existing?.until ?? null,
        note: note ?? existing?.note ?? null,
      };
      await deps.sheets.setRecurring(item);
      turn.budgetsMutated = true;
      return json({ status: 'ok', ...item });
    },
  });

  const shoppingAdd = betaZodTool({
    name: 'shopping_add',
    description:
      'Add items to the shopping list ("תוסיף חלב לקניות", "צריך ביצים ולחם"). Groceries and household items go here, not to todos.',
    inputSchema: z.object({
      items: z.array(z.string()).min(1).describe('Item names, one per entry: ["חלב", "ביצים"].'),
    }),
    run: async ({ items }) => {
      if (!deps.tasks) return NOT_CONFIGURED_TODOS;
      await deps.tasks.addShoppingItems(items);
      return json({ status: 'ok', added: items });
    },
  });

  const shoppingList = betaZodTool({
    name: 'shopping_list',
    description: 'List what\'s on the shopping list ("מה חסר?", "מה ברשימת קניות?").',
    inputSchema: z.object({}),
    run: async () => {
      if (!deps.tasks) return NOT_CONFIGURED_TODOS;
      const items = await deps.tasks.listShopping();
      return json({ items: items.map((t) => t.title) });
    },
  });

  const shoppingRemove = betaZodTool({
    name: 'shopping_remove',
    description:
      'Remove items from the shopping list — bought or no longer needed. all=true clears the whole list ("קניתי הכל").',
    inputSchema: z.object({
      item_match: z.string().optional().describe("The item, in the user's phrasing."),
      all: z.boolean().optional().describe('true to clear the entire list.'),
    }),
    run: async ({ item_match, all }) => {
      if (!deps.tasks) return NOT_CONFIGURED_TODOS;
      const items = await deps.tasks.listShopping();
      if (all) {
        for (const t of items) await deps.tasks.completeShoppingItem(t.id);
        return json({ status: 'ok', cleared: items.length });
      }
      if (!item_match) return json({ status: 'nothing_to_remove' });
      const hits = matchByText(item_match, items, (t) => t.title);
      if (hits.length === 0) return json({ status: 'not_found' });
      if (hits.length > 1) {
        return json({ status: 'ambiguous', candidates: hits.map((t) => t.title) });
      }
      await deps.tasks.completeShoppingItem(hits[0]!.id);
      return json({ status: 'ok', removed: hits[0]!.title });
    },
  });

  const memorySave = betaZodTool({
    name: 'memory_save',
    description:
      'Save a stable long-term fact about the user (people, preferences, recurring patterns). Not for one-off plans or anything already on the calendar.',
    inputSchema: z.object({
      fact: z.string().describe('The fact, one short Hebrew sentence.'),
      tags: z.array(z.string()).optional(),
      valid_until: z
        .string()
        .optional()
        .describe(
          'YYYY-MM-DD, the LAST day the fact applies — set it whenever the user bounds the rule in time ("רק החודש", "עד סוף אוגוסט", "בזמן החופשה שנגמרת ב-31.8"). The fact is dropped the day after. Omit for permanent facts.',
        ),
    }),
    run: ({ fact, tags, valid_until }) => {
      const saved = deps.memory.add(fact, tags ?? [], valid_until ?? null);
      return json({
        status: 'ok',
        id: saved.id,
        fact: saved.text,
        valid_until: saved.validUntilIso ?? null,
      });
    },
  });

  const memoryDelete = betaZodTool({
    name: 'memory_delete',
    description: 'Delete a saved fact by id (listed in the context block) when it is wrong or superseded.',
    inputSchema: z.object({ id: z.string() }),
    run: ({ id }) => json({ status: deps.memory.remove(id) ? 'ok' : 'not_found' }),
  });

  const incomesAdd = betaZodTool({
    name: 'incomes_add',
    description:
      'Record income ("קיבלתי 350 מוולט", "נכנסה משכורת 9200"). Salary entries must use source "משכורת" — they replace the plan\'s expected income for the cycle; any other source adds on top of it.',
    inputSchema: z.object({
      amount: z.number().positive().describe('Shekels.'),
      source: z.string().optional().describe('Short Hebrew source: "משכורת", "וולט", "בונוס".'),
      note: z.string().optional(),
      date: z.string().optional().describe('YYYY-MM-DD; omit for today. Resolve "אתמול" etc.'),
      confirm_duplicate: z
        .boolean()
        .optional()
        .describe('Only after a duplicate_suspected result and the user confirming it really is a second, separate income.'),
    }),
    run: async ({ amount, source, note, date, confirm_duplicate }) => {
      if (!deps.sheets) return NOT_CONFIGURED_EXPENSES;
      const occurredOn = date ?? isoDateInJerusalem(turn.now);
      if (!confirm_duplicate) {
        const twin = findRecentDuplicate(
          await deps.sheets.listIncomeRows({ fromIso: occurredOn, toIso: isoDaysFrom(turn.now, 1) }),
          turn.now,
          { date: occurredOn, amount, label: source ?? null },
          (i) => i.source,
        );
        if (twin) return DUPLICATE_SUSPECTED(incomeRefJson(twin));
      }
      await deps.sheets.addIncome({
        date: occurredOn,
        amount,
        source: source ?? null,
        note: note ?? null,
      });
      turn.financesMutated = true;
      return json({ status: 'ok', amount, source: source ?? null, date: occurredOn });
    },
  });

  const incomesList = betaZodTool({
    name: 'incomes_list',
    description:
      'List incomes in a date range with a total. Defaults to the current financial month. Use for "כמה הכנסתי החודש", "כמה עשיתי בוולט".',
    inputSchema: z.object({
      from_iso: z.string().optional().describe('YYYY-MM-DD inclusive; omit for the start of the current financial month.'),
      to_iso: z.string().optional().describe('YYYY-MM-DD exclusive; omit for the start of the next one.'),
    }),
    run: async ({ from_iso, to_iso }) => {
      if (!deps.sheets) return NOT_CONFIGURED_EXPENSES;
      const defaults = financeCycleRange(isoDateInJerusalem(turn.now), deps.env.MONTH_START_DAY);
      const incomes = await deps.sheets.listIncomes({
        fromIso: from_iso ?? defaults.fromIso,
        toIso: to_iso ?? defaults.toIso,
      });
      return json({
        total: incomes.reduce((s, i) => s + i.amount, 0),
        count: incomes.length,
        items: incomes,
      });
    },
  });

  const incomesEdit = betaZodTool({
    name: 'incomes_edit',
    description:
      'Fix a recorded income ("זה היה 350 ולא 250", "זה היה מוולט לא בונוס"). Identify it by the fields below; with none given, the most recent income is targeted. Only pass the new_* fields being changed.',
    inputSchema: z.object({
      ...incomeRefFields,
      new_amount: z.number().positive().optional(),
      new_source: z.string().optional(),
      new_note: z.string().optional(),
      new_date: z.string().optional().describe('YYYY-MM-DD.'),
    }),
    run: async ({ ref, date, amount, source_match, note_match, new_amount, new_source, new_note, new_date }) => {
      if (!deps.sheets) return NOT_CONFIGURED_EXPENSES;
      if (new_amount == null && !new_source && !new_note && !new_date) {
        return json({ status: 'nothing_to_change' });
      }
      const resolved = await resolveIncomeRef(deps.sheets, turn.now, {
        ref,
        date,
        amount,
        source_match,
        note_match,
      });
      if (resolved.kind === 'none') return json({ status: 'not_found' });
      if (resolved.kind === 'stale') return json(STALE_EXPENSE_REF);
      if (resolved.kind === 'many') {
        return json({ status: 'ambiguous', candidates: resolved.candidates.map(incomeRefJson) });
      }
      const updated = {
        date: new_date ?? resolved.income.date,
        amount: new_amount ?? resolved.income.amount,
        source: new_source ?? resolved.income.source,
        note: new_note ?? resolved.income.note,
      };
      await deps.sheets.updateIncomeRow(resolved.income.row, updated);
      turn.financesMutated = true;
      return json({ status: 'ok', was: incomeRefJson(resolved.income), now: updated });
    },
  });

  const incomesDelete = betaZodTool({
    name: 'incomes_delete',
    description:
      'Delete a recorded income ("תמחק את ההכנסה הכפולה", "תמחק את ה-350 מוולט"). Identify it by the fields below; with none given, the most recent income is deleted. On "ambiguous", ask the user which one.',
    inputSchema: z.object({ ...incomeRefFields }),
    run: async ({ ref, date, amount, source_match, note_match }) => {
      if (!deps.sheets) return NOT_CONFIGURED_EXPENSES;
      const resolved = await resolveIncomeRef(deps.sheets, turn.now, {
        ref,
        date,
        amount,
        source_match,
        note_match,
      });
      if (resolved.kind === 'none') return json({ status: 'not_found' });
      if (resolved.kind === 'stale') return json(STALE_EXPENSE_REF);
      if (resolved.kind === 'many') {
        return json({ status: 'ambiguous', candidates: resolved.candidates.map(incomeRefJson) });
      }
      await deps.sheets.deleteIncomeRow(resolved.income.row);
      turn.financesMutated = true;
      return json({ status: 'ok', deleted: incomeRefJson(resolved.income) });
    },
  });

  // ---- Email (Gmail) ----

  const emailMetaJson = (m: {
    id: string;
    threadId: string;
    from: string;
    subject: string;
    dateIso: string;
    snippet: string;
    unread: boolean;
  }) => ({
    id: m.id,
    thread_id: m.threadId,
    from: m.from,
    subject: m.subject,
    date: m.dateIso,
    snippet: m.snippet,
    unread: m.unread,
  });

  const emailSearch = betaZodTool({
    name: 'email_search',
    description:
      'Search the user\'s Gmail inbox ("יש מיילים חשובים היום?", "מה קיבלתי מהבנק?"). Uses Gmail query syntax: "is:unread newer_than:1d", "from:חברת חשמל", "subject:חשבונית". Always search before answering any question about email — never from memory. Returns metadata + snippet; use email_read for the full body.',
    inputSchema: z.object({
      query: z
        .string()
        .optional()
        .describe('Gmail search query. Default: "in:inbox newer_than:2d".'),
      max_results: z.number().int().min(1).max(EMAIL_SEARCH_CAP).optional(),
    }),
    run: async ({ query, max_results }) => {
      if (!deps.gmail) return NOT_CONFIGURED_EMAIL;
      const metas = await deps.gmail.search(
        query?.trim() || 'in:inbox newer_than:2d',
        max_results ?? EMAIL_SEARCH_CAP,
      );
      return json({ count: metas.length, emails: metas.map(emailMetaJson) });
    },
  });

  const emailRead = betaZodTool({
    name: 'email_read',
    description:
      'Read one email\'s full body by id (from email_search or the recent-alerts context). Summarize it for the user — never paste the raw body. If it\'s a bill or receipt with an amount, offer once to record it with expenses_add.',
    inputSchema: z.object({
      message_id: z.string().describe('Gmail message id.'),
    }),
    run: async ({ message_id }) => {
      if (!deps.gmail) return NOT_CONFIGURED_EMAIL;
      if (!isGmailMessageId(message_id)) return INVALID_MESSAGE_ID(message_id);
      const m = await deps.gmail.getMessage(message_id);
      return json({
        ...emailMetaJson(m),
        body: m.bodyText,
        attachments: m.attachments,
        rfc_message_id: m.rfcMessageId,
      });
    },
  });

  const emailDraft = betaZodTool({
    name: 'email_draft',
    description:
      'Draft an outgoing email or reply. Does NOT send — show the user the draft verbatim (נמען · נושא · גוף) and ask for confirmation; email_send_confirmed only works after the user confirms in their NEXT message. Never invent an email address: for a new email, "to" must come from the user; for a reply pass reply_to_message_id instead.',
    inputSchema: z.object({
      to: z.string().optional().describe('Recipient address, exactly as the user gave it.'),
      reply_to_message_id: z
        .string()
        .optional()
        .describe('Gmail message id to reply to — recipient/subject/threading are derived.'),
      subject: z.string().optional().describe('Subject. Ignored for replies (Re: is derived).'),
      body: z.string().describe('The email body, in the language of the recipient/thread.'),
    }),
    run: async ({ to, reply_to_message_id, subject, body }) => {
      if (!deps.gmail) return NOT_CONFIGURED_EMAIL;
      let draft;
      if (reply_to_message_id) {
        if (!isGmailMessageId(reply_to_message_id)) return INVALID_MESSAGE_ID(reply_to_message_id);
        const original = await deps.gmail.getMessage(reply_to_message_id);
        const origSubject = original.subject.trim();
        draft = {
          to: original.from,
          subject: /^re:/i.test(origSubject) ? origSubject : `Re: ${origSubject}`,
          bodyText: body,
          threadId: original.threadId,
          inReplyTo: original.rfcMessageId,
          references: original.rfcMessageId,
        };
      } else {
        if (!to) return json({ status: 'missing_recipient', hint: 'Ask the user for the address.' });
        if (!subject) return json({ status: 'missing_subject', hint: 'Ask the user for a subject.' });
        draft = { to, subject, bodyText: body };
      }
      turn.pendingEmail = draft;
      return json({
        status: 'pending_confirmation',
        draft: { to: draft.to, subject: draft.subject, body: draft.bodyText },
        hint: 'Show this draft to the user and ask whether to send. Do NOT call email_send_confirmed now — it only works after the user confirms in a later message.',
      });
    },
  });

  const emailSendConfirmed = betaZodTool({
    name: 'email_send_confirmed',
    description:
      'Send the pending email draft — only after the user explicitly confirmed it in this message (the draft appears in the context block). If there is no pending draft, use email_draft first.',
    inputSchema: z.object({}),
    run: async () => {
      if (!deps.gmail) return NOT_CONFIGURED_EMAIL;
      const draft = deps.state.pendingEmail(turn.chatJid);
      if (!draft) {
        return json({
          status: 'no_pending_draft',
          hint: 'Draft first with email_draft and ask the user to confirm.',
        });
      }
      const sent = await deps.gmail.sendMessage(draft);
      turn.pendingEmail = null;
      return json({ status: 'sent', to: draft.to, subject: draft.subject, id: sent.id });
    },
  });

  const emailLabelsList = betaZodTool({
    name: 'email_labels_list',
    description: 'List the user\'s Gmail labels (folders) — e.g. before organizing mail.',
    inputSchema: z.object({}),
    run: async () => {
      if (!deps.gmail) return NOT_CONFIGURED_EMAIL;
      const labels = await deps.gmail.listLabels();
      return json({ labels: labels.map((l) => l.name) });
    },
  });

  const emailLabel = betaZodTool({
    name: 'email_label',
    description:
      'Organize specific emails: move to a label/folder (created if missing), archive out of the inbox, or mark as read ("תעביר את המייל מאמזון לתיקיית קניות", "תסמן את הכל כנקרא").',
    inputSchema: z.object({
      message_ids: z.array(z.string()).min(1).describe('Gmail message ids from email_search.'),
      label: z.string().optional().describe('Label (folder) name, e.g. "קניות". Created if missing.'),
      archive: z.boolean().optional().describe('true to remove from the inbox.'),
      mark_read: z.boolean().optional().describe('true to mark as read.'),
    }),
    run: async ({ message_ids, label, archive, mark_read }) => {
      if (!deps.gmail) return NOT_CONFIGURED_EMAIL;
      const badId = message_ids.find((id) => !isGmailMessageId(id));
      if (badId !== undefined) return INVALID_MESSAGE_ID(badId);
      if (!label && !archive && !mark_read) return json({ status: 'nothing_to_do' });
      const addLabelIds: string[] = [];
      const removeLabelIds: string[] = [];
      if (label) addLabelIds.push((await deps.gmail.ensureLabel(label)).id);
      if (archive) removeLabelIds.push('INBOX');
      if (mark_read) removeLabelIds.push('UNREAD');
      await deps.gmail.modifyMessages(message_ids, { addLabelIds, removeLabelIds });
      return json({
        status: 'ok',
        modified: message_ids.length,
        label: label ?? null,
        archived: !!archive,
        marked_read: !!mark_read,
      });
    },
  });

  const emailFilterCreate = betaZodTool({
    name: 'email_filter_create',
    description:
      'Create a Gmail filter so future mail auto-sorts into a label ("שכל המיילים מאמזון ילכו לתיקיית קניות"). At least one criterion required. apply_to_existing also moves current matching mail.',
    inputSchema: z.object({
      from_match: z.string().optional().describe('Sender address or domain, e.g. "amazon.com".'),
      subject_match: z.string().optional().describe('Subject contains this text.'),
      query: z.string().optional().describe('Raw Gmail query for advanced cases.'),
      label: z.string().describe('Target label (folder) name. Created if missing.'),
      archive_from_inbox: z
        .boolean()
        .optional()
        .describe('true to also skip the inbox (mail goes straight to the label).'),
      apply_to_existing: z
        .boolean()
        .optional()
        .describe('true to also label existing matching emails.'),
    }),
    run: async ({ from_match, subject_match, query, label, archive_from_inbox, apply_to_existing }) => {
      if (!deps.gmail) return NOT_CONFIGURED_EMAIL;
      if (!from_match && !subject_match && !query) {
        return json({ status: 'missing_criteria', hint: 'Need from/subject/query.' });
      }
      const target = await deps.gmail.ensureLabel(label);
      const filterId = await deps.gmail.createFilter({
        from: from_match,
        subject: subject_match,
        query,
        addLabelId: target.id,
        skipInbox: !!archive_from_inbox,
      });
      let retroCount = 0;
      if (apply_to_existing) {
        const parts = [
          from_match ? `from:${from_match}` : '',
          subject_match ? `subject:${subject_match}` : '',
          query ?? '',
        ].filter(Boolean);
        const existing = await deps.gmail.search(parts.join(' '), EMAIL_FILTER_RETRO_CAP);
        await deps.gmail.modifyMessages(existing.map((m) => m.id), {
          addLabelIds: [target.id],
          removeLabelIds: archive_from_inbox ? ['INBOX'] : [],
        });
        retroCount = existing.length;
      }
      return json({ status: 'ok', filter_id: filterId, label: target.name, applied_to_existing: retroCount });
    },
  });

  const notionNoteAdd = betaZodTool({
    name: 'notion_note_add',
    description:
      'Save an idea, note or thought to the user\'s Notion ("יש לי רעיון...", "תרשום לך ש...", "תשמור את זה"). Not for tasks (todos_add), groceries (shopping_add) or money (expenses_add) — only things worth keeping as written knowledge. Returns the Notion page URL — do not include it in the reply unless asked.',
    inputSchema: z.object({
      title: z.string().describe('Short Hebrew title, a few words: "אפליקציה לחניות בתל אביב".'),
      content: z
        .string()
        .describe('The note body — the user\'s idea in full, cleaned up from dictation noise but preserving their wording and every detail. Newlines become paragraphs.'),
      kind: z
        .enum(['רעיון', 'פתק', 'קישור', 'ציטוט'])
        .optional()
        .describe('Omit for פתק. An idea the user wants to develop is רעיון.'),
      tags: z
        .array(z.string())
        .optional()
        .describe('1-3 short Hebrew topic tags when obvious: ["אפליקציה", "עסקים"]. Omit otherwise.'),
    }),
    run: async ({ title, content, kind, tags }) => {
      if (!deps.notion) return NOT_CONFIGURED_NOTION;
      const created = await deps.notion.addNote(deps.state, {
        title,
        content,
        kind: kind ?? 'פתק',
        tags: tags ?? [],
      });
      return json({ status: 'ok', title, url: created.url });
    },
  });

  const notionNotesList = betaZodTool({
    name: 'notion_notes_list',
    description:
      'List recent notes/ideas from the user\'s Notion, newest first ("מה הרעיונות שרשמתי?", "מה היה הפתק על ה..."). Optional title filter.',
    inputSchema: z.object({
      title_match: z.string().optional().describe('Substring of the note title, e.g. "חניות".'),
      limit: z.number().int().min(1).max(10).optional().describe('Default 10.'),
    }),
    run: async ({ title_match, limit }) => {
      if (!deps.notion) return NOT_CONFIGURED_NOTION;
      const notes = await deps.notion.listNotes(deps.state, {
        titleMatch: title_match,
        limit,
      });
      return json({
        notes: notes.map((n) => ({
          title: n.title,
          kind: n.kind,
          created: n.createdIso.slice(0, 10),
          url: n.url,
        })),
      });
    },
  });

  // ---- Notion pages (free-form workspace: "תפתח דף", sub-pages per idea) ----

  const notionSearch = betaZodTool({
    name: 'notion_search',
    description:
      'Search the user\'s Notion workspace by title for pages and databases ("יש לי דף בנושן...", "תוסיף לדף הרעיונות"). Returns ids to use with notion_page_read / notion_page_create / notion_page_append. Only content shared with the integration is visible.',
    inputSchema: z.object({
      query: z.string().describe('The page or database title, or part of it: "רעיונות".'),
    }),
    run: async ({ query }) => {
      if (!deps.notion) return NOT_CONFIGURED_NOTION;
      const results = await deps.notion.search(query);
      return json({ results });
    },
  });

  const notionPageCreate = betaZodTool({
    name: 'notion_page_create',
    description:
      'Create a Notion page, optionally as a sub-page of an existing page — e.g. one page per idea inside a "רעיונות" parent page. Find the parent with notion_search first; if the parent doesn\'t exist yet, create it (no parent_page_id → it lands under the bot\'s root page), then create children under it. For a quick standalone note prefer notion_note_add. Returns the page URL — don\'t include it in the reply unless asked.',
    inputSchema: z.object({
      title: z.string().describe('The page title: "אפליקציה לחניות בתל אביב".'),
      content: z
        .string()
        .optional()
        .describe('Page body. Lines starting with "- " become bullets, "# "/"## "/"### " headings, other lines paragraphs.'),
      parent_page_id: z
        .string()
        .optional()
        .describe('Id of the parent page (from notion_search or notion_page_read). Omit to create under the bot\'s root page.'),
    }),
    run: async ({ title, content, parent_page_id }) => {
      if (!deps.notion) return NOT_CONFIGURED_NOTION;
      const page = await deps.notion.createSubPage({
        parentPageId: parent_page_id ?? null,
        title,
        content: content ?? '',
      });
      return json({ status: 'ok', page_id: page.id, url: page.url });
    },
  });

  const notionPageRead = betaZodTool({
    name: 'notion_page_read',
    description:
      'Read a Notion page: its text content plus the list of sub-pages (with ids). Use after notion_search to see what\'s inside a page, find a sub-page, or pick where to append.',
    inputSchema: z.object({
      page_id: z.string().describe('Page id from notion_search or a previous read.'),
    }),
    run: async ({ page_id }) => {
      if (!deps.notion) return NOT_CONFIGURED_NOTION;
      const page = await deps.notion.readPage(page_id);
      return json({
        title: page.title,
        content: page.lines.join('\n'),
        sub_pages: page.childPages,
        ...(page.truncated ? { truncated: true } : {}),
      });
    },
  });

  const notionPageAppend = betaZodTool({
    name: 'notion_page_append',
    description:
      'Append text to the end of an existing Notion page ("תוסיף לדף ש...") — same formatting rules as notion_page_create content. Never for money — expenses and incomes belong in the sheet, via the expenses_*/incomes_* tools.',
    inputSchema: z.object({
      page_id: z.string().describe('Page id from notion_search or notion_page_read.'),
      content: z.string().describe('The text to append.'),
    }),
    run: async ({ page_id, content }) => {
      if (!deps.notion) return NOT_CONFIGURED_NOTION;
      await deps.notion.appendToPage(page_id, content);
      return json({ status: 'ok' });
    },
  });

  const stockQuote = betaZodTool({
    name: 'stock_quote',
    description:
      'Current price and daily change for stocks or crypto, plus company info and recent headlines ("מה עם המניה של אפל?", "כמה עומד ביטקוין?"). Resolve names to symbols yourself: אפל → AAPL, ביטקוין → BTCUSD.',
    inputSchema: z.object({
      symbols: z
        .array(z.string())
        .min(1)
        .max(3)
        .describe('1-3 symbols, uppercase: US tickers ("AAPL", "TSLA") or crypto pairs ending in USD ("BTCUSD", "ETHUSD").'),
      include_news: z
        .boolean()
        .optional()
        .describe('true to also fetch recent headlines per stock — for "מה קורה עם X" or before recommending one.'),
    }),
    run: async ({ symbols, include_news }) => {
      const market = deps.market;
      if (!market) return NOT_CONFIGURED_MARKET;
      const todayIso = isoDateInJerusalem(turn.now);
      const quotes = await Promise.all(
        symbols.map(async (raw) => {
          const symbol = raw.toUpperCase();
          try {
            const [quote, profile, news] = await Promise.all([
              market.quote(symbol),
              isCryptoSymbol(symbol) ? Promise.resolve(null) : market.profile(symbol).catch(() => null),
              include_news && !isCryptoSymbol(symbol)
                ? market.companyNews(symbol, todayIso).catch(() => [])
                : Promise.resolve([]),
            ]);
            if (!quote) return { symbol, error: 'not_found', hint: 'Unknown symbol — check the ticker.' };
            return {
              symbol,
              price_usd: quote.price,
              change_percent: quote.changePercent,
              previous_close: quote.previousClose,
              ...(profile
                ? {
                    name: profile.name,
                    industry: profile.industry,
                    market_cap_billions_usd: profile.marketCapB,
                  }
                : {}),
              ...(news.length > 0
                ? { headlines: news.map((n) => ({ headline: n.headline, source: n.source, date: n.dateIso })) }
                : {}),
            };
          } catch (err) {
            return { symbol, error: String(err) };
          }
        }),
      );
      return json({ quotes });
    },
  });

  const marketOverview = betaZodTool({
    name: 'market_overview',
    description:
      'Snapshot of the market: US indexes, Bitcoin/Ethereum, biggest gainers/losers, top headlines and the USD/ILS rate ("מה קורה בשוק?", "איך נסגר וול סטריט?", "תמליץ על מניה"). The movers and headlines are the raw material for suggesting stocks worth researching.',
    inputSchema: z.object({}),
    run: async () => {
      if (!deps.market) return NOT_CONFIGURED_MARKET;
      const s = await collectMarketSnapshot(deps.market);
      const mover = (m: { symbol: string; name: string | null; price: number; changePercent: number | null }) => ({
        symbol: m.symbol,
        name: m.name,
        price_usd: m.price,
        change_percent: m.changePercent,
      });
      return json({
        indexes: s.indices.map((q) => ({ name: labelFor(q.symbol), value: q.price, change_percent: q.changePercent })),
        crypto: s.crypto.map((q) => ({ name: labelFor(q.symbol), price_usd: q.price, change_percent: q.changePercent })),
        gainers: s.gainers.map(mover),
        losers: s.losers.map(mover),
        most_traded: s.active.map(mover),
        headlines: s.news.map((n) => ({ headline: n.headline, source: n.source, date: n.dateIso })),
        usd_ils: s.usdIls,
      });
    },
  });

  const todosDelete = betaZodTool({
    name: 'todos_delete',
    description:
      'Remove a todo from the list entirely ("תמחק את המשימה", "לא התכוונתי להוסיף את זה"). Different from todos_complete: use this when the task should never have been there — a mis-heard voice note, a duplicate, something no longer relevant. A task the user actually did is todos_complete.',
    inputSchema: z.object({
      title_match: z.string().optional().describe("The user's phrasing of the task."),
      id: z.string().optional().describe('Exact id from todos_list. Wins over title_match.'),
    }),
    run: async ({ title_match, id }) => {
      if (!deps.tasks) return NOT_CONFIGURED_TODOS;
      const resolved = await resolveTodo(deps.tasks, { id, title_match });
      if (resolved.kind !== 'one') return json(resolved.result);
      await deps.tasks.deleteTodo(resolved.todo.id);
      turn.todosMutated = true;
      return json({ status: 'ok', deleted: resolved.todo.title });
    },
  });

  const todosEdit = betaZodTool({
    name: 'todos_edit',
    description:
      'Change a todo: reword it, or set/move/clear its deadline ("תעביר את זה למחר", "זה עד ראשון", "תוריד את התאריך"). Pass only what changes.',
    inputSchema: z.object({
      title_match: z.string().optional().describe("The user's phrasing of the task."),
      id: z.string().optional().describe('Exact id from todos_list. Wins over title_match.'),
      new_title: z.string().optional(),
      new_due_date: z.string().optional().describe('YYYY-MM-DD.'),
      clear_due_date: z.boolean().optional().describe('true to remove the deadline entirely.'),
    }),
    run: async ({ title_match, id, new_title, new_due_date, clear_due_date }) => {
      if (!deps.tasks) return NOT_CONFIGURED_TODOS;
      if (!new_title && !new_due_date && !clear_due_date) return json({ status: 'nothing_to_change' });
      const resolved = await resolveTodo(deps.tasks, { id, title_match });
      if (resolved.kind !== 'one') return json(resolved.result);
      const updated = await deps.tasks.updateTodo(resolved.todo.id, {
        ...(new_title ? { title: new_title } : {}),
        ...(clear_due_date ? { due: null } : new_due_date ? { due: new_due_date } : {}),
      });
      turn.todosMutated = true;
      return json({
        status: 'ok',
        was: { title: resolved.todo.title, due: resolved.todo.due },
        now: { title: updated.title, due: updated.due },
      });
    },
  });

  const remindersEdit = betaZodTool({
    name: 'reminders_edit',
    description:
      'Change a scheduled reminder in place ("תזיז את התזכורת לשמונה", "תעשה את זה כל יום"). Identify it by id or text fragment; pass only what changes. Never cancel and re-add for a change — that loses the recurrence.',
    inputSchema: z.object({
      id: z.string().optional(),
      text_match: z.string().optional().describe('Fragment of the reminder text.'),
      new_text: z.string().optional(),
      new_fire_at_iso: z.string().optional().describe('ISO 8601 with offset.'),
      new_recurrence: z.enum(['none', 'daily', 'weekly', 'monthly']).optional(),
    }),
    run: ({ id, text_match, new_text, new_fire_at_iso, new_recurrence }) => {
      if (!new_text && !new_fire_at_iso && !new_recurrence) return json({ status: 'nothing_to_change' });
      const all = deps.reminders.list();
      let hits = id ? all.filter((r) => r.id === id) : [];
      if (hits.length === 0 && text_match) hits = matchByText(text_match, all, (r) => r.text);
      if (hits.length === 0) return json({ status: 'not_found' });
      if (hits.length > 1) {
        return json({
          status: 'ambiguous',
          candidates: hits.map((r) => ({ id: r.id, text: r.text, fire_at_iso: r.fireAtIso })),
        });
      }
      const before = hits[0]!;
      const updated = deps.reminders.update(before.id, {
        ...(new_text ? { text: new_text } : {}),
        ...(new_fire_at_iso ? { fireAtIso: new_fire_at_iso } : {}),
        ...(new_recurrence ? { recurrence: new_recurrence } : {}),
      });
      if (!updated) return json({ status: 'not_found' });
      return json({
        status: 'ok',
        was: { text: before.text, fire_at_iso: before.fireAtIso, recurrence: before.recurrence },
        now: { text: updated.text, fire_at_iso: updated.fireAtIso, recurrence: updated.recurrence },
      });
    },
  });

  const categoriesRename = betaZodTool({
    name: 'categories_rename',
    description:
      'Rename an expense category everywhere at once ("תשנה את קנאביס רפואי לקנאביס") — the category itself and every past expense filed under it move together. Renaming onto a category that already exists merges the two. Say how many expenses moved.',
    inputSchema: z.object({
      from: z.string().describe('Current category name, as it appears in the category list.'),
      to: z.string().describe('New name.'),
    }),
    run: async ({ from, to }) => {
      if (!deps.sheets) return NOT_CONFIGURED_EXPENSES;
      if (from.trim().toLowerCase() === to.trim().toLowerCase()) {
        return json({ status: 'nothing_to_change' });
      }
      const result = await deps.sheets.renameCategory(from, to);
      if (!result.found) return json({ status: 'not_found' });
      turn.budgetsMutated = true;
      return json({ status: 'ok', from, to, expenses_moved: result.expensesMoved });
    },
  });

  const expensesRecategorize = betaZodTool({
    name: 'expenses_recategorize',
    description:
      'Move a batch of past expenses from one category to another, leaving the categories themselves alone ("כל מה שרשמת באחר החודש זה בעצם דלק"). Defaults to the current financial month. For a single expense use expenses_edit; to rename a category outright use categories_rename.',
    inputSchema: z.object({
      from: z.string().describe('Category the expenses are filed under now.'),
      to: z.string().describe('Category to move them to.'),
      from_iso: z.string().optional().describe('YYYY-MM-DD inclusive; omit for the start of the current financial month.'),
      to_iso: z.string().optional().describe('YYYY-MM-DD exclusive; omit for the start of the next one.'),
    }),
    run: async ({ from, to, from_iso, to_iso }) => {
      if (!deps.sheets) return NOT_CONFIGURED_EXPENSES;
      const defaults = financeCycleRange(isoDateInJerusalem(turn.now), deps.env.MONTH_START_DAY);
      const moved = await deps.sheets.recategorizeExpenses({
        fromIso: from_iso ?? defaults.fromIso,
        toIso: to_iso ?? defaults.toIso,
        from,
        to,
      });
      if (moved === 0) return json({ status: 'not_found', hint: 'No expenses in that range are filed under that category.' });
      turn.financesMutated = true;
      return json({ status: 'ok', from, to, expenses_moved: moved });
    },
  });

  const contactsSearch = betaZodTool({
    name: 'contacts_search',
    description:
      'Look up someone in the user\'s Google Contacts by name, to get their email or phone ("תשלח מייל לאמא", "מה המספר של יניב"). Covers saved contacts and people the user has corresponded with. Use it BEFORE email_draft or calendar_create whenever the user names a person instead of giving an address — never guess an address from a name. On several matches, ask which one.',
    inputSchema: z.object({
      query: z.string().describe('The name as the user said it: "אמא", "יניב", "Dr. Cohen".'),
    }),
    run: async ({ query }) => {
      if (!deps.contacts) return NOT_CONFIGURED_CONTACTS;
      const found = await deps.contacts.search(query);
      if (found.length === 0) {
        return json({ status: 'not_found', hint: 'Ask the user for the address or number directly.' });
      }
      return json({
        contacts: found.slice(0, CONTACTS_RESULTS_CAP).map((c) => ({
          name: c.name,
          emails: c.emails,
          phones: c.phones,
        })),
      });
    },
  });

  const placesSearch = betaZodTool({
    name: 'places_search',
    description:
      'Find nearby places — bars, malls, pharmacies, supermarkets, restaurants, beaches ("איפה יש בר קרוב?", "קניון ליד המלון"). Keyless OpenStreetMap data; results carry distance and a Google Maps link worth including in the reply.',
    inputSchema: z.object({
      query: z
        .string()
        .describe(
          'What to find: a category word, preferably in English ("bar", "mall", "pharmacy", "supermarket", "restaurant", "cafe", "beach", "atm", "fuel", "museum"), or a business name ("Lidl").',
        ),
      near: z
        .string()
        .describe(
          'Where to search around — city/area/hotel/landmark in English or the local language, ALWAYS with the country or region appended to disambiguate ("Faliraki, Greece", "Rhodes old town, Greece" — bare "Rhodes town" lands in Tennessee). "lat,lon" coordinates also work. Ask the user where they are if the conversation does not say.',
        ),
      radius_km: z.number().min(0.2).max(30).optional().describe('Search radius in km; default 3.'),
    }),
    run: async ({ query, near, radius_km }) => {
      const origin = await geocode(near);
      if (!origin) {
        return json({
          status: 'location_not_found',
          given: near,
          hint: 'Could not geocode that location — retry with a simpler or more official place name, in English or the local language.',
        });
      }
      const { places, byName } = await searchPlacesNearby({
        query,
        origin,
        ...(radius_km != null ? { radiusKm: radius_km } : {}),
      });
      if (places.length === 0) {
        return json({
          status: 'no_results',
          searched_around: origin.label,
          hint: byName
            ? 'No place with a matching name in this radius — try a category word instead, or a bigger radius_km.'
            : 'Nothing in this radius — try a bigger radius_km or a nearby town center.',
        });
      }
      return json({ searched_around: origin.label, radius_km: radius_km ?? DEFAULT_RADIUS_KM, places });
    },
  });

  // Fixed order — the serialized schemas are part of the cached prompt prefix.
  return stripSchemaDialect([
    calendarList,
    calendarCreate,
    calendarUpdate,
    calendarDelete,
    calendarFindFreeSlots,
    undoLast,
    remindersAdd,
    remindersList,
    remindersCancel,
    todosAdd,
    todosList,
    todosComplete,
    expensesAdd,
    expensesList,
    memorySave,
    memoryDelete,
    // Appended after the original set — order is part of the cached prefix.
    expensesEdit,
    expensesDelete,
    budgetsSet,
    budgetsList,
    planSet,
    financeStatus,
    recurringSet,
    incomesAdd,
    incomesList,
    calendarSearch,
    shoppingAdd,
    shoppingList,
    shoppingRemove,
    // Appended after the original set — order is part of the cached prefix.
    emailSearch,
    emailRead,
    emailDraft,
    emailSendConfirmed,
    emailLabelsList,
    emailLabel,
    emailFilterCreate,
    // Appended after the original set — order is part of the cached prefix.
    notionNoteAdd,
    notionNotesList,
    // Appended after the original set — order is part of the cached prefix.
    notionSearch,
    notionPageCreate,
    notionPageRead,
    notionPageAppend,
    // Appended after the original set — order is part of the cached prefix.
    stockQuote,
    marketOverview,
    // Appended after the original set — order is part of the cached prefix.
    categoriesAdd,
    // Appended after the original set — order is part of the cached prefix.
    incomesEdit,
    incomesDelete,
    // Appended after the original set — order is part of the cached prefix.
    todosDelete,
    todosEdit,
    remindersEdit,
    categoriesRename,
    expensesRecategorize,
    // Appended after the original set — order is part of the cached prefix.
    contactsSearch,
    // Appended after the original set — order is part of the cached prefix.
    placesSearch,
  ]);
}
