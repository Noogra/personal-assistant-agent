// API client. The token lives in localStorage (the installed PWA has its own
// storage, separate from Safari); a ?token= query on first load stores it and
// is stripped from the URL. Any 401 clears the token and re-opens the gate.

import type { ExpenseRow, IncomeRow, Overview, BudgetBreakdownRow, PlanValues, RecurringItem } from './types';

const TOKEN_KEY = 'dashboard_token';

export function adoptTokenFromUrl(): void {
  const url = new URL(window.location.href);
  const token = url.searchParams.get('token');
  if (token) {
    localStorage.setItem(TOKEN_KEY, token);
    url.searchParams.delete('token');
    history.replaceState(null, '', url.pathname + url.search + url.hash);
  }
}

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string): void {
  localStorage.setItem(TOKEN_KEY, token.trim());
}

export function clearToken(): void {
  localStorage.removeItem(TOKEN_KEY);
}

export class AuthError extends Error {}
export class StaleRowError extends Error {}

type Query = Record<string, string | number | null | undefined>;

async function call<T>(method: string, path: string, opts: { body?: unknown; query?: Query } = {}): Promise<T> {
  const url = new URL(path, window.location.origin);
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v != null && v !== '') url.searchParams.set(k, String(v));
  }
  const res = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${getToken() ?? ''}`,
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  if (res.status === 401) {
    window.dispatchEvent(new Event('dashboard-auth-error'));
    throw new AuthError('unauthorized');
  }
  if (res.status === 409) throw new StaleRowError('stale');
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: string; hint?: string } | null;
    throw new Error(data?.hint ?? data?.error ?? `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

export interface Expect {
  date: string;
  amount: number;
}

export const api = {
  overview: () => call<Overview>('GET', '/api/overview'),

  listExpenses: (q: { from?: string; to?: string; category?: string | null }) =>
    call<ExpenseRow[]>('GET', '/api/expenses', { query: { from: q.from, to: q.to, category: q.category } }),
  addExpense: (b: { date: string; amount: number; category?: string | null; description?: string | null }) =>
    call('POST', '/api/expenses', { body: b }),
  updateExpense: (
    row: number,
    b: { date: string; amount: number; category?: string | null; description?: string | null; expect: Expect },
  ) => call('PUT', `/api/expenses/${row}`, { body: b }),
  deleteExpense: (row: number, expect: Expect) =>
    call('DELETE', `/api/expenses/${row}`, { query: { expectDate: expect.date, expectAmount: expect.amount } }),

  listIncomes: (q: { from?: string; to?: string }) =>
    call<IncomeRow[]>('GET', '/api/incomes', { query: { from: q.from, to: q.to } }),
  addIncome: (b: { date: string; amount: number; source?: string | null; note?: string | null }) =>
    call('POST', '/api/incomes', { body: b }),
  updateIncome: (
    row: number,
    b: { date: string; amount: number; source?: string | null; note?: string | null; expect: Expect },
  ) => call('PUT', `/api/incomes/${row}`, { body: b }),
  deleteIncome: (row: number, expect: Expect) =>
    call('DELETE', `/api/incomes/${row}`, { query: { expectDate: expect.date, expectAmount: expect.amount } }),

  budgets: () => call<{ month: string; budgets: BudgetBreakdownRow[]; unbudgetedSpent: number }>('GET', '/api/budgets'),
  putBudget: (category: string, b: { monthly: number; fixed?: boolean }) =>
    call('PUT', `/api/budgets/${encodeURIComponent(category)}`, { body: b }),
  deleteBudget: (category: string) => call('DELETE', `/api/budgets/${encodeURIComponent(category)}`),

  categories: () => call<string[]>('GET', '/api/categories'),
  addCategory: (name: string) => call('POST', '/api/categories', { body: { name } }),
  renameCategory: (from: string, to: string) => call('POST', '/api/categories/rename', { body: { from, to } }),

  recurring: () => call<RecurringItem[]>('GET', '/api/recurring'),
  putRecurring: (b: { name: string; amount: number; category?: string | null; note?: string | null; until?: string | null }) =>
    call('PUT', '/api/recurring', { body: b }),
  deleteRecurring: (name: string) => call('DELETE', `/api/recurring/${encodeURIComponent(name)}`),

  plan: () => call<PlanValues>('GET', '/api/plan'),
  putPlan: (b: { income?: number; savingsGoal?: number }) => call('PUT', '/api/plan', { body: b }),
};
