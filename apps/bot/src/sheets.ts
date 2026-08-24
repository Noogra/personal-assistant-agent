// Google Sheets backend for expenses, authenticated as the same service
// account as the calendar. (Todos live in Google Tasks — see tasks.ts.)
//
// Setup (one-time): enable the "Google Sheets API" in the Google Cloud
// project, create a spreadsheet, share it with the service account's email
// as Editor, and set GOOGLE_SHEET_ID to the id from the sheet's URL
// (docs.google.com/spreadsheets/d/<THIS PART>/edit). The bot creates the
// "Expenses", "Budgets", "Plan" and "Recurring" tabs with headers on first use.

import { JWT } from 'google-auth-library';
import { loadServiceAccountKey } from './gcal.js';
import type { Env } from './env.js';

const SCOPES = ['https://www.googleapis.com/auth/spreadsheets'];
const API = 'https://sheets.googleapis.com/v4/spreadsheets';

const EXPENSES_TAB = 'Expenses';
const BUDGETS_TAB = 'Budgets';
const PLAN_TAB = 'Plan';
const RECURRING_TAB = 'Recurring';
const INCOMES_TAB = 'Incomes';

export interface Expense {
  date: string; // YYYY-MM-DD
  amount: number; // shekels
  category: string | null;
  description: string | null;
}

// One income entry — salary, a Wolt delivery shift, a bonus. Source
// "משכורת" is special: it replaces the plan's expected income for the cycle
// instead of adding to it.
export interface Income {
  date: string; // YYYY-MM-DD
  amount: number; // shekels
  source: string | null;
  note: string | null;
}

// An expense plus its sheet row number (2-based; row 1 is the header) — the
// handle for edits/deletes. Row numbers shift when a row above is deleted,
// so treat them as valid only briefly.
//
// `addedAt` is the AddedAt column: when the row was appended, not when the
// money moved. Only the duplicate guard reads it; null for hand-typed rows
// and anything written before the column existed.
export interface ExpenseRow extends Expense {
  row: number;
  addedAt: string | null;
}

// The same handle for an income row.
export interface IncomeRow extends Income {
  row: number;
  addedAt: string | null;
}

// A monthly budget per category. For fixed=true rows, `monthly` is the
// expected monthly charge (rent, subscriptions — the plan math reserves it
// until the real bill is logged), not a cap; monthly=0 with fixed=true marks
// a fixed cost with no known amount.
export interface Budget {
  category: string;
  monthly: number; // shekels per month
  fixed: boolean;
}

// The financial plan, stored as key/value rows in the Plan tab. null =
// not configured yet.
export interface PlanValues {
  income: number | null;
  savingsGoal: number | null;
}

const PLAN_KEYS = { income: 'income', savingsGoal: 'savings_goal' } as const;

// One recurring cost — a subscription, bill or installment plan living inside
// a fixed category (Claude Code inside מנויים, a KSP computer inside
// תשלומים). Reserved by the plan math every month; never logged as an
// expense unless a real bill arrives.
export interface RecurringItem {
  name: string;
  amount: number; // shekels per month (an estimate for variable bills)
  category: string | null;
  note: string | null;
  // Last month the cost applies, "YYYY-MM" — for installments (תשלומים).
  // null = open-ended (subscriptions, bills).
  until: string | null;
}

function sameCategory(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

// The user's full category list, from the two places a category can come
// from: registered in the Budgets tab (whether or not it carries a budget),
// or simply used on an expense. Registry order first — those were named
// deliberately — then expense-only names by how often they were used, so a
// one-off never crowds out a real category if the list gets truncated.
// Deduplicated case-insensitively; the first spelling seen wins.
export function mergeCategoryNames(budgetNames: string[], expenseNames: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string): void => {
    const name = raw.trim();
    const key = name.toLowerCase();
    if (!name || seen.has(key)) return;
    seen.add(key);
    out.push(name);
  };
  for (const name of budgetNames) push(name);
  const usage = new Map<string, { name: string; count: number }>();
  for (const raw of expenseNames) {
    const name = raw.trim();
    if (!name) continue;
    const entry = usage.get(name.toLowerCase());
    if (entry) entry.count += 1;
    else usage.set(name.toLowerCase(), { name, count: 1 });
  }
  for (const { name } of [...usage.values()].sort((a, b) => b.count - a.count)) push(name);
  return out;
}

// What humans (and Sheets' locale formatting) put in the Until column:
// "2027-03", "2027-03-15", Israeli-style "1/12/26" / "15.11.2027" (day
// first), or "03/2027". Normalized to "YYYY-MM"; anything unparseable is
// treated as open-ended rather than expired.
export function parseUntilMonth(raw: string): string | null {
  const s = raw.trim();
  const iso = /^(\d{4})-(\d{1,2})/.exec(s);
  const monthYear = /^(\d{1,2})[./](\d{4})$/.exec(s);
  const dayFirst = /^(\d{1,2})[./](\d{1,2})[./](\d{2,4})$/.exec(s);
  const [year, month] = iso
    ? [Number(iso[1]), Number(iso[2])]
    : monthYear
      ? [Number(monthYear[2]), Number(monthYear[1])]
      : dayFirst
        ? [Number(dayFirst[3]!.length === 2 ? `20${dayFirst[3]}` : dayFirst[3]), Number(dayFirst[2])]
        : [0, 0];
  if (month < 1 || month > 12 || year < 2000 || year > 2100) return null;
  return `${year}-${String(month).padStart(2, '0')}`;
}

export class GoogleSheets {
  private readonly client: JWT;
  private readonly id: string;
  private readonly sheetIds = new Map<string, number>();
  private ensured = false;

  constructor(opts: { clientEmail: string; privateKey: string; spreadsheetId: string }) {
    this.client = new JWT({ email: opts.clientEmail, key: opts.privateKey, scopes: SCOPES });
    this.id = opts.spreadsheetId;
  }

  // ---- Expenses ----

  async addExpense(e: Expense): Promise<void> {
    await this.ensureTabs();
    await this.append(EXPENSES_TAB, [
      [e.date, e.amount, e.category ?? '', e.description ?? '', new Date().toISOString()],
    ]);
  }

  // Rows within [fromIso, toIso) (dates compare lexicographically), optionally
  // filtered by category substring.
  async listExpenses(opts: {
    fromIso: string;
    toIso: string;
    category: string | null;
  }): Promise<Expense[]> {
    return (await this.listExpenseRows(opts)).map(({ row: _row, addedAt: _addedAt, ...e }) => e);
  }

  // Same filter, but keeping each expense's sheet row — for edits/deletes.
  async listExpenseRows(opts: {
    fromIso: string;
    toIso: string;
    category: string | null;
  }): Promise<ExpenseRow[]> {
    await this.ensureTabs();
    const rows = await this.getValues(`${EXPENSES_TAB}!A2:E`);
    const needle = opts.category?.toLowerCase();
    return rows
      .map((r, i) => ({
        row: i + 2,
        date: r[0] ?? '',
        amount: Number(r[1] ?? 0),
        category: r[2] || null,
        description: r[3] || null,
        addedAt: r[4] || null,
      }))
      .filter((e) => e.date >= opts.fromIso && e.date < opts.toIso)
      .filter((e) => !needle || (e.category ?? '').toLowerCase().includes(needle));
  }

  async updateExpenseRow(row: number, e: Expense): Promise<void> {
    await this.ensureTabs();
    // Columns A:D only — AddedAt keeps recording the original entry time.
    await this.setValues(`${EXPENSES_TAB}!A${row}:D${row}`, [
      [e.date, e.amount, e.category ?? '', e.description ?? ''],
    ]);
  }

  async deleteExpenseRow(row: number): Promise<void> {
    await this.ensureTabs();
    await this.deleteRow(EXPENSES_TAB, row);
  }

  // ---- Budgets ----

  async listBudgets(): Promise<Budget[]> {
    await this.ensureTabs();
    const rows = await this.getValues(`${BUDGETS_TAB}!A2:C`);
    return rows
      .map((r) => ({
        category: (r[0] ?? '').trim(),
        monthly: Number(r[1] ?? 0),
        fixed: /^(yes|true)$/i.test((r[2] ?? '').trim()),
      }))
      .filter((b) => b.category && (b.monthly > 0 || b.fixed));
  }

  // ---- Categories ----
  // The Budgets tab doubles as the category registry: a row with no budget
  // and no fixed flag is a category that simply exists. listBudgets filters
  // those out (they carry no money), so category questions come through here.

  // Every category the user has, ordered: the registry first (the order they
  // were added), then categories that only ever appeared on an expense,
  // most-used first. Deduplicated case-insensitively.
  async listCategories(): Promise<string[]> {
    await this.ensureTabs();
    const [budgetNames, expenseNames] = await Promise.all([
      this.getValues(`${BUDGETS_TAB}!A2:A`),
      this.getValues(`${EXPENSES_TAB}!C2:C`),
    ]);
    return mergeCategoryNames(
      budgetNames.map((r) => r[0] ?? ''),
      expenseNames.map((r) => r[0] ?? ''),
    );
  }

  // Register a category with no budget attached. Returns false when the
  // Budgets tab already has a row for it (whatever that row's amount is).
  async addCategory(name: string): Promise<boolean> {
    await this.ensureTabs();
    const rows = await this.getValues(`${BUDGETS_TAB}!A2:C`);
    if (rows.some((r) => sameCategory(r[0] ?? '', name))) return false;
    await this.append(BUDGETS_TAB, [[name.trim(), 0, '']]);
    return true;
  }

  // Rename a category everywhere it appears: the Budgets row that registers
  // it, and the Category cell of every expense filed under it. Both halves
  // matter — renaming only the registry would orphan the history, and
  // renaming only the history would leave the old name in the picker.
  //
  // Merging is allowed: if `to` already exists, the expenses join it and the
  // duplicate registry row is dropped rather than left behind.
  async renameCategory(from: string, to: string): Promise<{ found: boolean; expensesMoved: number }> {
    await this.ensureTabs();
    const trimmed = to.trim();
    const budgetRows = await this.getValues(`${BUDGETS_TAB}!A2:C`);
    const fromIdx = budgetRows.findIndex((r) => sameCategory(r[0] ?? '', from));
    const toIdx = budgetRows.findIndex((r) => sameCategory(r[0] ?? '', trimmed));

    const expenseRows = await this.getValues(`${EXPENSES_TAB}!A2:E`);
    const moves = expenseRows
      .map((r, i) => ({ row: i + 2, category: r[2] ?? '' }))
      .filter((e) => sameCategory(e.category, from));

    if (fromIdx < 0 && moves.length === 0) return { found: false, expensesMoved: 0 };

    if (moves.length > 0) {
      await this.batchSetValues(
        moves.map((m) => ({ range: `${EXPENSES_TAB}!C${m.row}`, values: [[trimmed]] })),
      );
    }
    if (fromIdx >= 0) {
      // Merging into an existing category: drop the old row instead of
      // creating a second registry entry under the new name.
      if (toIdx >= 0 && toIdx !== fromIdx) await this.deleteRow(BUDGETS_TAB, fromIdx + 2);
      else await this.setValues(`${BUDGETS_TAB}!A${fromIdx + 2}`, [[trimmed]]);
    }
    return { found: true, expensesMoved: moves.length };
  }

  // Move the expenses in a window from one category to another, leaving the
  // category registry alone — "the last three אחר ones were actually דלק".
  async recategorizeExpenses(opts: {
    fromIso: string;
    toIso: string;
    from: string;
    to: string;
  }): Promise<number> {
    const rows = (await this.listExpenseRows({
      fromIso: opts.fromIso,
      toIso: opts.toIso,
      category: null,
    })).filter((e) => sameCategory(e.category ?? '', opts.from));
    if (rows.length === 0) return 0;
    await this.batchSetValues(
      rows.map((e) => ({ range: `${EXPENSES_TAB}!C${e.row}`, values: [[opts.to.trim()]] })),
    );
    return rows.length;
  }

  // Upsert by category (case-insensitive).
  async setBudget(b: Budget): Promise<void> {
    await this.ensureTabs();
    const rows = await this.getValues(`${BUDGETS_TAB}!A2:C`);
    const idx = rows.findIndex((r) => sameCategory(r[0] ?? '', b.category));
    const values = [[b.category, b.monthly, b.fixed ? 'yes' : '']];
    if (idx >= 0) await this.setValues(`${BUDGETS_TAB}!A${idx + 2}:C${idx + 2}`, values);
    else await this.append(BUDGETS_TAB, values);
  }

  async removeBudget(category: string): Promise<boolean> {
    await this.ensureTabs();
    const rows = await this.getValues(`${BUDGETS_TAB}!A2:C`);
    const idx = rows.findIndex((r) => sameCategory(r[0] ?? '', category));
    if (idx < 0) return false;
    await this.deleteRow(BUDGETS_TAB, idx + 2);
    return true;
  }

  // ---- Incomes ----

  async addIncome(inc: Income): Promise<void> {
    await this.ensureTabs();
    await this.append(INCOMES_TAB, [
      [inc.date, inc.amount, inc.source ?? '', inc.note ?? '', new Date().toISOString()],
    ]);
  }

  // Rows within [fromIso, toIso), like listExpenses.
  async listIncomes(opts: { fromIso: string; toIso: string }): Promise<Income[]> {
    return (await this.listIncomeRows(opts)).map(({ row: _row, addedAt: _addedAt, ...inc }) => inc);
  }

  // Same filter, but keeping each income's sheet row — for edits/deletes.
  async listIncomeRows(opts: { fromIso: string; toIso: string }): Promise<IncomeRow[]> {
    await this.ensureTabs();
    const rows = await this.getValues(`${INCOMES_TAB}!A2:E`);
    return rows
      .map((r, i) => ({
        row: i + 2,
        date: r[0] ?? '',
        amount: Number(r[1] ?? 0),
        source: (r[2] ?? '').trim() || null,
        note: (r[3] ?? '').trim() || null,
        addedAt: r[4] || null,
      }))
      .filter((inc) => inc.amount > 0 && inc.date >= opts.fromIso && inc.date < opts.toIso);
  }

  async updateIncomeRow(row: number, inc: Income): Promise<void> {
    await this.ensureTabs();
    // Columns A:D only — AddedAt keeps recording the original entry time.
    await this.setValues(`${INCOMES_TAB}!A${row}:D${row}`, [
      [inc.date, inc.amount, inc.source ?? '', inc.note ?? ''],
    ]);
  }

  async deleteIncomeRow(row: number): Promise<void> {
    await this.ensureTabs();
    await this.deleteRow(INCOMES_TAB, row);
  }

  // ---- Recurring costs (per-item breakdown of the fixed categories) ----

  async listRecurring(): Promise<RecurringItem[]> {
    await this.ensureTabs();
    const rows = await this.getValues(`${RECURRING_TAB}!A2:E`);
    return rows
      .map((r) => ({
        name: (r[0] ?? '').trim(),
        amount: Number(r[1] ?? 0),
        category: (r[2] ?? '').trim() || null,
        note: (r[3] ?? '').trim() || null,
        until: parseUntilMonth(r[4] ?? ''),
      }))
      .filter((item) => item.name && item.amount > 0);
  }

  // Upsert by name (case-insensitive), like setBudget upserts by category.
  async setRecurring(item: RecurringItem): Promise<void> {
    await this.ensureTabs();
    const rows = await this.getValues(`${RECURRING_TAB}!A2:E`);
    const idx = rows.findIndex((r) => sameCategory(r[0] ?? '', item.name));
    const values = [
      [item.name, item.amount, item.category ?? '', item.note ?? '', item.until ?? ''],
    ];
    if (idx >= 0) await this.setValues(`${RECURRING_TAB}!A${idx + 2}:E${idx + 2}`, values);
    else await this.append(RECURRING_TAB, values);
  }

  async removeRecurring(name: string): Promise<boolean> {
    await this.ensureTabs();
    const rows = await this.getValues(`${RECURRING_TAB}!A2:E`);
    const idx = rows.findIndex((r) => sameCategory(r[0] ?? '', name));
    if (idx < 0) return false;
    await this.deleteRow(RECURRING_TAB, idx + 2);
    return true;
  }

  // ---- Plan (income + savings goal, key/value rows) ----

  async getPlan(): Promise<PlanValues> {
    await this.ensureTabs();
    const rows = await this.getValues(`${PLAN_TAB}!A2:B`);
    const read = (key: string): number | null => {
      const row = rows.find((r) => (r[0] ?? '').trim().toLowerCase() === key);
      const value = Number(row?.[1] ?? NaN);
      return Number.isFinite(value) && value > 0 ? value : null;
    };
    return { income: read(PLAN_KEYS.income), savingsGoal: read(PLAN_KEYS.savingsGoal) };
  }

  // Upsert by key, like setBudget upserts by category.
  async setPlanValue(key: keyof typeof PLAN_KEYS, value: number): Promise<void> {
    await this.ensureTabs();
    const stored = PLAN_KEYS[key];
    const rows = await this.getValues(`${PLAN_TAB}!A2:B`);
    const idx = rows.findIndex((r) => (r[0] ?? '').trim().toLowerCase() === stored);
    const values = [[stored, value]];
    if (idx >= 0) await this.setValues(`${PLAN_TAB}!A${idx + 2}:B${idx + 2}`, values);
    else await this.append(PLAN_TAB, values);
  }

  // ---- Plumbing ----

  private async ensureTabs(): Promise<void> {
    if (this.ensured) return;
    await this.fetchSheetIds();
    const missing = [
      {
        title: EXPENSES_TAB,
        range: `${EXPENSES_TAB}!A1:E1`,
        headers: ['Date', 'Amount', 'Category', 'Description', 'AddedAt'],
      },
      { title: BUDGETS_TAB, range: `${BUDGETS_TAB}!A1:C1`, headers: ['Category', 'Monthly', 'Fixed'] },
      { title: PLAN_TAB, range: `${PLAN_TAB}!A1:B1`, headers: ['Key', 'Value'] },
      {
        title: RECURRING_TAB,
        range: `${RECURRING_TAB}!A1:E1`,
        headers: ['Name', 'Amount', 'Category', 'Note', 'Until'],
      },
      {
        title: INCOMES_TAB,
        range: `${INCOMES_TAB}!A1:E1`,
        headers: ['Date', 'Amount', 'Source', 'Note', 'AddedAt'],
      },
    ].filter((t) => !this.sheetIds.has(t.title));
    if (missing.length > 0) {
      await this.client.request({
        url: `${API}/${this.id}:batchUpdate`,
        method: 'POST',
        data: { requests: missing.map((t) => ({ addSheet: { properties: { title: t.title } } })) },
      });
      for (const t of missing) await this.setValues(t.range, [t.headers]);
      await this.fetchSheetIds();
    }
    this.ensured = true;
  }

  private async fetchSheetIds(): Promise<void> {
    const res = await this.client.request<{
      sheets?: { properties?: { title?: string; sheetId?: number } }[];
    }>({ url: `${API}/${this.id}?fields=sheets.properties(title,sheetId)` });
    this.sheetIds.clear();
    for (const s of res.data.sheets ?? []) {
      const { title, sheetId } = s.properties ?? {};
      if (title != null && sheetId != null) this.sheetIds.set(title, sheetId);
    }
  }

  private async deleteRow(tab: string, row: number): Promise<void> {
    const sheetId = this.sheetIds.get(tab);
    if (sheetId == null) throw new Error(`Tab "${tab}" not found in spreadsheet.`);
    await this.client.request({
      url: `${API}/${this.id}:batchUpdate`,
      method: 'POST',
      data: {
        requests: [
          {
            deleteDimension: {
              range: { sheetId, dimension: 'ROWS', startIndex: row - 1, endIndex: row },
            },
          },
        ],
      },
    });
  }

  private async getValues(range: string): Promise<string[][]> {
    const res = await this.client.request<{ values?: string[][] }>({
      url: `${API}/${this.id}/values/${encodeURIComponent(range)}`,
    });
    return res.data.values ?? [];
  }

  private async setValues(range: string, values: (string | number)[][]): Promise<void> {
    await this.client.request({
      url: `${API}/${this.id}/values/${encodeURIComponent(range)}?valueInputOption=USER_ENTERED`,
      method: 'PUT',
      data: { values },
    });
  }

  // One request for many scattered single-cell writes — a recategorize can
  // touch dozens of rows, and that must not be dozens of round trips.
  private async batchSetValues(
    updates: { range: string; values: (string | number)[][] }[],
  ): Promise<void> {
    if (updates.length === 0) return;
    await this.client.request({
      url: `${API}/${this.id}/values:batchUpdate`,
      method: 'POST',
      data: { valueInputOption: 'USER_ENTERED', data: updates },
    });
  }

  private async append(tab: string, values: (string | number)[][]): Promise<void> {
    await this.client.request({
      url: `${API}/${this.id}/values/${encodeURIComponent(`${tab}!A:A`)}:append?valueInputOption=USER_ENTERED`,
      method: 'POST',
      data: { values },
    });
  }
}

// Null when GOOGLE_SHEET_ID isn't configured — handlers reply with a setup hint.
export function createGoogleSheets(env: Env): GoogleSheets | null {
  if (!env.GOOGLE_SHEET_ID) return null;
  const key = loadServiceAccountKey(env);
  return new GoogleSheets({
    clientEmail: key.clientEmail,
    privateKey: key.privateKey,
    spreadsheetId: env.GOOGLE_SHEET_ID,
  });
}
