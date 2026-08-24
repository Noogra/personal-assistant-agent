// Finance composition layer — the glue between the Google Sheet and the pure
// math in finance.ts, shared by the agent tools and the dashboard HTTP API.
//
// Two shapes on purpose:
//   - `getFinanceStatus` / `getBudgetBreakdown` are plain functions over a
//     reader — the agent tools call them with the raw GoogleSheets so a
//     mid-conversation read is never stale.
//   - `createFinanceService` wraps one GoogleSheets with a short read cache
//     (the dashboard refetches after every mutation and on every screen; the
//     Sheets quota is 60 reads/min) plus mutations that invalidate it.

import { isoDateInJerusalem } from '@personal-assistant/shared';
import { computeFinanceStatus, financeCycleRange, type FinanceStatus } from './finance.js';
import type {
  Budget,
  Expense,
  GoogleSheets,
  Income,
  PlanValues,
  RecurringItem,
} from './sheets.js';

// The read surface the compositions need. GoogleSheets satisfies it; so does
// the service's caching wrapper.
export interface FinanceReader {
  getPlan(): Promise<PlanValues>;
  listBudgets(): Promise<Budget[]>;
  listExpenses(opts: { fromIso: string; toIso: string; category: string | null }): Promise<Expense[]>;
  listRecurring(): Promise<RecurringItem[]>;
  listIncomes(opts: { fromIso: string; toIso: string }): Promise<Income[]>;
}

function isoDaysFrom(now: Date, days: number): string {
  return isoDateInJerusalem(new Date(now.getTime() + days * 24 * 60 * 60 * 1000));
}

// Sheet dates compare lexicographically, so these bracket everything.
export const ALL_TIME = { fromIso: '0000-01-01', toIso: '9999-12-31' } as const;

// null = no plan configured yet (Plan tab has no income) — callers render
// their own setup hint.
export async function getFinanceStatus(
  reader: FinanceReader,
  opts: { now: Date; monthStartDay: number },
): Promise<FinanceStatus | null> {
  const plan = await reader.getPlan();
  if (plan.income == null) return null;
  const todayIso = isoDateInJerusalem(opts.now);
  const cycle = financeCycleRange(todayIso, opts.monthStartDay);
  const [budgets, expenses, recurring, incomes] = await Promise.all([
    reader.listBudgets(),
    reader.listExpenses({
      fromIso: cycle.fromIso,
      toIso: isoDaysFrom(opts.now, 1),
      category: null,
    }),
    reader.listRecurring().catch(() => []),
    reader.listIncomes({ fromIso: cycle.fromIso, toIso: cycle.toIso }).catch(() => []),
  ]);
  return computeFinanceStatus({
    plan: { income: plan.income, savingsGoal: plan.savingsGoal ?? 0 },
    budgets,
    monthExpenses: expenses,
    todayIso,
    cycleStartDay: opts.monthStartDay,
    incomes,
    recurring,
  });
}

export interface BudgetBreakdownRow {
  category: string;
  monthly: number | null; // null = registered category with no cap
  fixed: boolean;
  spent: number; // this cycle
  remaining: number | null;
  usedPct: number | null;
  // Fixed categories only: the charge the plan reserves up front — the sum of
  // the category's recurring items, falling back to the Budgets `monthly`.
  // Mirrors computeFinanceStatus, so the breakdown shows the same commitments
  // the budget math already subtracts. null for discretionary categories.
  expected: number | null;
}

export interface BudgetBreakdown {
  month: string; // "YYYY-MM" the cycle starts in
  budgets: BudgetBreakdownRow[];
  unbudgetedSpent: number; // cycle spend in categories with no Budgets row
}

export async function getBudgetBreakdown(
  reader: FinanceReader,
  opts: { now: Date; monthStartDay: number },
): Promise<BudgetBreakdown> {
  const range = financeCycleRange(isoDateInJerusalem(opts.now), opts.monthStartDay);
  const monthIso = range.fromIso.slice(0, 7);
  const [budgets, expenses, recurring] = await Promise.all([
    reader.listBudgets(),
    reader.listExpenses({ fromIso: range.fromIso, toIso: range.toIso, category: null }),
    reader.listRecurring().catch(() => []),
  ]);
  const spentByCategory = new Map<string, number>();
  for (const e of expenses) {
    const key = (e.category ?? 'אחר').trim().toLowerCase();
    spentByCategory.set(key, (spentByCategory.get(key) ?? 0) + e.amount);
  }
  // Same rules as computeFinanceStatus: items past their `until` month are
  // finished; a category holding items but absent from Budgets is fixed.
  const itemSumByKey = new Map<string, { name: string; sum: number }>();
  for (const item of recurring) {
    if (item.until && item.until < monthIso) continue;
    const name = (item.category ?? '').trim();
    if (!name) continue;
    const key = name.toLowerCase();
    const cur = itemSumByKey.get(key);
    itemSumByKey.set(key, { name: cur?.name ?? name, sum: (cur?.sum ?? 0) + item.amount });
  }
  const budgetKeys = new Set(budgets.map((b) => b.category.trim().toLowerCase()));
  const knownKeys = new Set([...budgetKeys, ...itemSumByKey.keys()]);
  const unbudgetedSpent = [...spentByCategory.entries()]
    .filter(([k]) => !knownKeys.has(k))
    .reduce((s, [, v]) => s + v, 0);
  const rows: BudgetBreakdownRow[] = budgets.map((b) => {
    const key = b.category.trim().toLowerCase();
    const spent = spentByCategory.get(key) ?? 0;
    return {
      category: b.category,
      monthly: b.monthly > 0 ? b.monthly : null,
      fixed: b.fixed,
      spent,
      remaining: b.monthly > 0 ? b.monthly - spent : null,
      usedPct: b.monthly > 0 ? Math.round((spent / b.monthly) * 100) : null,
      expected: b.fixed ? (itemSumByKey.get(key)?.sum ?? (b.monthly > 0 ? b.monthly : 0)) : null,
    };
  });
  for (const [key, { name, sum }] of itemSumByKey) {
    if (budgetKeys.has(key)) continue;
    rows.push({
      category: name,
      monthly: null,
      fixed: true,
      spent: spentByCategory.get(key) ?? 0,
      remaining: null,
      usedPct: null,
      expected: sum,
    });
  }
  return { month: monthIso, budgets: rows, unbudgetedSpent };
}

// Everything the dashboard Home screen needs in one round-trip.
export interface FinanceOverview {
  status: FinanceStatus | null; // null = plan income not configured
  plan: PlanValues;
  budgets: BudgetBreakdownRow[];
  unbudgetedSpent: number;
  month: string;
  monthStartDay: number;
  categories: string[];
  recurring: RecurringItem[];
}

export type FinanceService = ReturnType<typeof createFinanceService>;

export function createFinanceService(
  sheets: GoogleSheets,
  opts: { monthStartDay: number; cacheTtlMs?: number },
) {
  const ttl = opts.cacheTtlMs ?? 30_000;
  const monthStartDay = opts.monthStartDay;
  // Cache stores the in-flight promise, so concurrent identical reads (e.g.
  // getOverview's status + breakdown both listing budgets) share one fetch.
  const cache = new Map<string, { at: number; promise: Promise<unknown> }>();

  function cached<T>(key: string, fetch: () => Promise<T>): Promise<T> {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit.promise as Promise<T>;
    const entry = { at: Date.now(), promise: fetch() };
    cache.set(key, entry);
    // Never cache a failure — the next call should retry.
    entry.promise.catch(() => {
      if (cache.get(key) === entry) cache.delete(key);
    });
    return entry.promise;
  }

  function invalidate(): void {
    cache.clear();
  }

  // Mutations wrap the sheet call so every write drops the read cache.
  function mutating<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
    return async (...args: A) => {
      const result = await fn(...args);
      invalidate();
      return result;
    };
  }

  const reader: FinanceReader = {
    getPlan: () => cached('plan', () => sheets.getPlan()),
    listBudgets: () => cached('budgets', () => sheets.listBudgets()),
    listRecurring: () => cached('recurring', () => sheets.listRecurring()),
    listExpenses: (o) => cached(`expenses:${JSON.stringify(o)}`, () => sheets.listExpenses(o)),
    listIncomes: (o) => cached(`incomes:${JSON.stringify(o)}`, () => sheets.listIncomes(o)),
  };

  return {
    monthStartDay,
    invalidate,
    cycleRange: (now: Date) => financeCycleRange(isoDateInJerusalem(now), monthStartDay),

    // ---- Cached reads ----
    getPlan: reader.getPlan,
    listBudgets: reader.listBudgets,
    listRecurring: reader.listRecurring,
    listCategories: () => cached('categories', () => sheets.listCategories()),
    listExpenseRows: (o: { fromIso: string; toIso: string; category: string | null }) =>
      cached(`expenseRows:${JSON.stringify(o)}`, () => sheets.listExpenseRows(o)),
    listIncomeRows: (o: { fromIso: string; toIso: string }) =>
      cached(`incomeRows:${JSON.stringify(o)}`, () => sheets.listIncomeRows(o)),

    getStatus: (now: Date) => getFinanceStatus(reader, { now, monthStartDay }),
    getBudgetBreakdown: (now: Date) => getBudgetBreakdown(reader, { now, monthStartDay }),

    async getOverview(now: Date): Promise<FinanceOverview> {
      const [status, breakdown, plan, categories, recurring] = await Promise.all([
        getFinanceStatus(reader, { now, monthStartDay }),
        getBudgetBreakdown(reader, { now, monthStartDay }),
        reader.getPlan(),
        cached('categories', () => sheets.listCategories()),
        reader.listRecurring().catch(() => [] as RecurringItem[]),
      ]);
      return {
        status,
        plan,
        budgets: breakdown.budgets,
        unbudgetedSpent: breakdown.unbudgetedSpent,
        month: breakdown.month,
        monthStartDay,
        categories,
        recurring,
      };
    },

    // ---- Mutations (each drops the read cache) ----
    addExpense: mutating((e: Expense) => sheets.addExpense(e)),
    addIncome: mutating((inc: Income) => sheets.addIncome(inc)),
    setBudget: mutating((b: Budget) => sheets.setBudget(b)),
    removeBudget: mutating((category: string) => sheets.removeBudget(category)),
    addCategory: mutating((name: string) => sheets.addCategory(name)),
    renameCategory: mutating((from: string, to: string) => sheets.renameCategory(from, to)),
    setRecurring: mutating((item: RecurringItem) => sheets.setRecurring(item)),
    removeRecurring: mutating((name: string) => sheets.removeRecurring(name)),
    setPlanValue: mutating((key: 'income' | 'savingsGoal', value: number) =>
      sheets.setPlanValue(key, value),
    ),

    // Row-addressed edits: sheet row numbers shift when a row above is
    // deleted, so the caller sends what it believes the row holds and the
    // edit is refused ('stale') on mismatch — never applied to whatever
    // happens to live there now. Guard reads go straight to the sheet
    // (never the cache) for the same reason.
    async updateExpenseGuarded(
      row: number,
      expect: { date: string; amount: number },
      e: Expense,
    ): Promise<'ok' | 'stale' | 'not_found'> {
      const rows = await sheets.listExpenseRows({ ...ALL_TIME, category: null });
      const current = rows.find((r) => r.row === row);
      if (!current) return 'not_found';
      if (current.date !== expect.date || current.amount !== expect.amount) return 'stale';
      await sheets.updateExpenseRow(row, e);
      invalidate();
      return 'ok';
    },

    async deleteExpenseGuarded(
      row: number,
      expect: { date: string; amount: number },
    ): Promise<'ok' | 'stale' | 'not_found'> {
      const rows = await sheets.listExpenseRows({ ...ALL_TIME, category: null });
      const current = rows.find((r) => r.row === row);
      if (!current) return 'not_found';
      if (current.date !== expect.date || current.amount !== expect.amount) return 'stale';
      await sheets.deleteExpenseRow(row);
      invalidate();
      return 'ok';
    },

    async updateIncomeGuarded(
      row: number,
      expect: { date: string; amount: number },
      inc: Income,
    ): Promise<'ok' | 'stale' | 'not_found'> {
      const rows = await sheets.listIncomeRows(ALL_TIME);
      const current = rows.find((r) => r.row === row);
      if (!current) return 'not_found';
      if (current.date !== expect.date || current.amount !== expect.amount) return 'stale';
      await sheets.updateIncomeRow(row, inc);
      invalidate();
      return 'ok';
    },

    async deleteIncomeGuarded(
      row: number,
      expect: { date: string; amount: number },
    ): Promise<'ok' | 'stale' | 'not_found'> {
      const rows = await sheets.listIncomeRows(ALL_TIME);
      const current = rows.find((r) => r.row === row);
      if (!current) return 'not_found';
      if (current.date !== expect.date || current.amount !== expect.amount) return 'stale';
      await sheets.deleteIncomeRow(row);
      invalidate();
      return 'ok';
    },
  };
}
