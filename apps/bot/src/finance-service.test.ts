import { describe, expect, it, vi } from 'vitest';
import { createFinanceService } from './finance-service.js';
import type { GoogleSheets } from './sheets.js';

const NOW = new Date('2026-08-24T10:00:00+03:00');

function makeStub() {
  const stub = {
    getPlan: vi.fn(async () => ({ income: 9000, savingsGoal: 900 })),
    listBudgets: vi.fn(async () => [{ category: 'אוכל', monthly: 2000, fixed: false }]),
    listExpenses: vi.fn(async () => [{ date: '2026-08-15', amount: 100, category: 'אוכל', description: null }]),
    listExpenseRows: vi.fn(async () => [
      { row: 2, date: '2026-08-15', amount: 100, category: 'אוכל', description: null, addedAt: null },
    ]),
    listIncomes: vi.fn(async () => []),
    listIncomeRows: vi.fn(async () => []),
    listRecurring: vi.fn(async () => []),
    listCategories: vi.fn(async () => ['אוכל']),
    addExpense: vi.fn(async () => {}),
    updateExpenseRow: vi.fn(async () => {}),
    deleteExpenseRow: vi.fn(async () => {}),
  };
  return { stub, sheets: stub as unknown as GoogleSheets };
}

describe('createFinanceService', () => {
  it('serves repeated reads within the TTL from cache', async () => {
    const { stub, sheets } = makeStub();
    const svc = createFinanceService(sheets, { monthStartDay: 10 });
    await svc.listBudgets();
    await svc.listBudgets();
    await svc.getPlan();
    await svc.getPlan();
    expect(stub.listBudgets).toHaveBeenCalledTimes(1);
    expect(stub.getPlan).toHaveBeenCalledTimes(1);
  });

  it('expires cache entries after the TTL', async () => {
    vi.useFakeTimers();
    try {
      const { stub, sheets } = makeStub();
      const svc = createFinanceService(sheets, { monthStartDay: 10, cacheTtlMs: 30_000 });
      await svc.listBudgets();
      vi.advanceTimersByTime(31_000);
      await svc.listBudgets();
      expect(stub.listBudgets).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('invalidates the cache on mutation', async () => {
    const { stub, sheets } = makeStub();
    const svc = createFinanceService(sheets, { monthStartDay: 10 });
    await svc.listBudgets();
    await svc.addExpense({ date: '2026-08-24', amount: 50, category: null, description: null });
    await svc.listBudgets();
    expect(stub.listBudgets).toHaveBeenCalledTimes(2);
  });

  it('does not cache failed reads', async () => {
    const { stub, sheets } = makeStub();
    stub.listBudgets.mockRejectedValueOnce(new Error('quota'));
    const svc = createFinanceService(sheets, { monthStartDay: 10 });
    await expect(svc.listBudgets()).rejects.toThrow('quota');
    await expect(svc.listBudgets()).resolves.toEqual([
      { category: 'אוכל', monthly: 2000, fixed: false },
    ]);
    expect(stub.listBudgets).toHaveBeenCalledTimes(2);
  });

  it('getOverview shares cached reads and composes status + breakdown', async () => {
    const { stub, sheets } = makeStub();
    const svc = createFinanceService(sheets, { monthStartDay: 10 });
    const overview = await svc.getOverview(NOW);
    expect(overview.status?.safeToSpendToday).toBeGreaterThan(0);
    expect(overview.budgets[0]).toMatchObject({ category: 'אוכל', spent: 100, remaining: 1900 });
    expect(overview.month).toBe('2026-08');
    // status + breakdown both list budgets — the cache collapses them.
    expect(stub.listBudgets).toHaveBeenCalledTimes(1);
  });

  it('guarded edits refuse a row whose content moved', async () => {
    const { stub, sheets } = makeStub();
    const svc = createFinanceService(sheets, { monthStartDay: 10 });
    const stale = await svc.deleteExpenseGuarded(2, { date: '2026-08-15', amount: 999 });
    expect(stale).toBe('stale');
    expect(stub.deleteExpenseRow).not.toHaveBeenCalled();
    const missing = await svc.deleteExpenseGuarded(99, { date: '2026-08-15', amount: 100 });
    expect(missing).toBe('not_found');
    const ok = await svc.deleteExpenseGuarded(2, { date: '2026-08-15', amount: 100 });
    expect(ok).toBe('ok');
    expect(stub.deleteExpenseRow).toHaveBeenCalledWith(2);
  });
});
