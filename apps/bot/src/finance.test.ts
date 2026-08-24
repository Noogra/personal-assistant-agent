import { describe, expect, it } from 'vitest';
import { computeFinanceStatus, financeCycleRange } from './finance.js';
import type { Budget, Expense } from './sheets.js';

const PLAN = { income: 9000, savingsGoal: 900 };

const budget = (category: string, monthly: number, fixed = true): Budget => ({
  category,
  monthly,
  fixed,
});

const expense = (amount: number, category: string | null, date = '2026-08-10'): Expense => ({
  date,
  amount,
  category,
  description: null,
});

const item = (name: string, amount: number, category: string, until: string | null = null) => ({
  name,
  amount,
  category,
  note: null,
  until,
});

describe('financeCycleRange', () => {
  it('runs from the start day to the next one, exclusive', () => {
    expect(financeCycleRange('2026-08-10', 10)).toEqual({
      fromIso: '2026-08-10',
      toIso: '2026-09-10',
    });
    expect(financeCycleRange('2026-08-09', 10)).toEqual({
      fromIso: '2026-07-10',
      toIso: '2026-08-10',
    });
    expect(financeCycleRange('2026-01-05', 10)).toEqual({
      fromIso: '2025-12-10',
      toIso: '2026-01-10',
    });
  });

  it('degenerates to the calendar month with start day 1', () => {
    expect(financeCycleRange('2026-08-15', 1)).toEqual({
      fromIso: '2026-08-01',
      toIso: '2026-09-01',
    });
  });
});

describe('computeFinanceStatus', () => {
  it('on the 1st reserves all expected fixed costs and spreads over the whole month', () => {
    const s = computeFinanceStatus({
      plan: PLAN,
      budgets: [budget('שכירות', 3000), budget('רכב', 870)],
      monthExpenses: [],
      todayIso: '2026-08-01',
    });
    expect(s.cycleDays).toBe(31);
    expect(s.dayOfCycle).toBe(1);
    expect(s.daysLeft).toBe(31);
    expect(s.committedFixed).toBe(3870);
    // 9000 − 900 − 3870 = 4230 over 31 days
    expect(s.discretionaryBudget).toBe(4230);
    expect(s.safeToSpendToday).toBe(Math.floor(4230 / 31));
  });

  it('on the last day the whole remainder is available', () => {
    const s = computeFinanceStatus({
      plan: PLAN,
      budgets: [],
      monthExpenses: [expense(7000, 'אוכל')],
      todayIso: '2026-08-31',
    });
    expect(s.daysLeft).toBe(1);
    // 9000 − 900 − 0 − 7000 = 1100
    expect(s.safeToSpendToday).toBe(1100);
  });

  it('never double-counts a fixed cost: committed is max(actual, expected) per category', () => {
    const budgets = [budget('שכירות', 4000)];
    const notPaidYet = computeFinanceStatus({
      plan: PLAN,
      budgets,
      monthExpenses: [],
      todayIso: '2026-08-05',
    });
    expect(notPaidYet.committedFixed).toBe(4000); // estimate reserved

    const paidMore = computeFinanceStatus({
      plan: PLAN,
      budgets,
      monthExpenses: [expense(4200, 'שכירות')],
      todayIso: '2026-08-05',
    });
    expect(paidMore.committedFixed).toBe(4200); // actual wins, not 8200
    expect(paidMore.discretionarySpent).toBe(0); // and it never leaks into discretionary
  });

  it('keeps the full expectation when a fixed category is only partially spent', () => {
    const s = computeFinanceStatus({
      plan: PLAN,
      budgets: [budget('רכב', 300)],
      monthExpenses: [expense(150, 'רכב')],
      todayIso: '2026-08-15',
    });
    expect(s.committedFixed).toBe(300);
    expect(s.actualFixed).toBe(150);
  });

  it('counts null and unknown categories as discretionary', () => {
    const s = computeFinanceStatus({
      plan: PLAN,
      budgets: [budget('שכירות', 3000)],
      monthExpenses: [expense(100, null), expense(50, 'משהו אחר')],
      todayIso: '2026-08-10',
    });
    expect(s.discretionarySpent).toBe(150);
  });

  it('clamps safe-to-spend at 0 and flags overBudget when the pool is gone', () => {
    const s = computeFinanceStatus({
      plan: PLAN,
      budgets: [budget('שכירות', 4000)],
      monthExpenses: [expense(4500, 'אוכל')],
      todayIso: '2026-08-20',
    });
    // 9000 − 900 − 4000 = 4100 pool, 4500 spent → −400
    expect(s.discretionaryRemaining).toBe(-400);
    expect(s.safeToSpendToday).toBe(0);
    expect(s.overBudget).toBe(true);
  });

  it('reports a non-positive discretionary budget when fixed costs alone exceed the plan', () => {
    const s = computeFinanceStatus({
      plan: { income: 9000, savingsGoal: 900 },
      budgets: [budget('שכירות', 6000), budget('רכב', 2500)],
      monthExpenses: [],
      todayIso: '2026-08-01',
    });
    expect(s.discretionaryBudget).toBeLessThanOrEqual(0);
    expect(s.safeToSpendToday).toBe(0);
  });

  it('derives a fixed category\'s expected charge from its recurring items when they exist', () => {
    const s = computeFinanceStatus({
      plan: PLAN,
      budgets: [budget('מנויים', 380), budget('שכירות', 0)],
      monthExpenses: [],
      todayIso: '2026-08-01',
      recurring: [
        item('Prime Video', 15, 'מנויים'),
        item('YouTube Premium', 15, 'מנויים'),
        item('Claude Code', 350, 'מנויים'),
        item('שכירות', 2200, 'שכירות'),
      ],
    });
    // מנויים: items sum to 380 (matches the budget); שכירות: budget says 0
    // but the item estimate wins → 2200 reserved.
    expect(s.expectedFixed).toBe(380 + 2200);
  });

  it('ignores recurring items sitting under a discretionary budget — a cap stays a cap', () => {
    const s = computeFinanceStatus({
      plan: PLAN,
      budgets: [budget('סופר', 1500, false)],
      monthExpenses: [],
      todayIso: '2026-08-01',
      recurring: [item('משהו', 100, 'סופר')],
    });
    expect(s.expectedFixed).toBe(0);
  });

  it('treats a category absent from Budgets as fixed when it holds items (installments)', () => {
    const s = computeFinanceStatus({
      plan: PLAN,
      budgets: [],
      monthExpenses: [],
      todayIso: '2026-08-01',
      recurring: [item('מחשב KSP', 601, 'תשלומים', '2027-03')],
    });
    expect(s.expectedFixed).toBe(601);
  });

  it('drops an installment after its last month, keeps it through that month', () => {
    const recurring = [item('מחשב KSP', 601, 'תשלומים', '2026-08')];
    const lastMonth = computeFinanceStatus({
      plan: PLAN,
      budgets: [],
      monthExpenses: [],
      todayIso: '2026-08-15',
      recurring,
    });
    expect(lastMonth.expectedFixed).toBe(601);
    const after = computeFinanceStatus({
      plan: PLAN,
      budgets: [],
      monthExpenses: [],
      todayIso: '2026-09-01',
      recurring,
    });
    expect(after.expectedFixed).toBe(0);
  });

  it('adds extra income to the pool, and logged salary replaces the plan, never both', () => {
    const income = (amount: number, source: string | null) => ({
      date: '2026-08-02',
      amount,
      source,
      note: null,
    });
    // Only a Wolt shift logged → 9000 baseline + 350.
    const woltOnly = computeFinanceStatus({
      plan: PLAN,
      budgets: [],
      monthExpenses: [],
      todayIso: '2026-08-05',
      incomes: [income(350, 'וולט')],
    });
    expect(woltOnly.income).toBe(9350);
    expect(woltOnly.extraIncome).toBe(350);

    // Salary logged higher than planned → actual wins, Wolt still on top.
    const both = computeFinanceStatus({
      plan: PLAN,
      budgets: [],
      monthExpenses: [],
      todayIso: '2026-08-05',
      incomes: [income(9200, 'משכורת'), income(350, 'וולט')],
    });
    expect(both.income).toBe(9550);
    expect(both.salaryLogged).toBe(9200);

    // Salary logged lower → the plan's 9000 holds (no double count either way).
    const lowSalary = computeFinanceStatus({
      plan: PLAN,
      budgets: [],
      monthExpenses: [],
      todayIso: '2026-08-05',
      incomes: [income(8800, 'משכורת')],
    });
    expect(lowSalary.income).toBe(9000);
  });

  it('tracks a 10th-to-10th billing cycle', () => {
    // Aug 9 with a cycle starting on the 10th → last day of the July cycle.
    const lastDay = computeFinanceStatus({
      plan: PLAN,
      budgets: [],
      monthExpenses: [],
      todayIso: '2026-08-09',
      cycleStartDay: 10,
    });
    expect(lastDay.monthIso).toBe('2026-07');
    expect(lastDay.cycleFromIso).toBe('2026-07-10');
    expect(lastDay.daysLeft).toBe(1);

    // Aug 10 → day 1 of the August cycle (31 days: Aug 10 – Sep 9).
    const firstDay = computeFinanceStatus({
      plan: PLAN,
      budgets: [],
      monthExpenses: [],
      todayIso: '2026-08-10',
      cycleStartDay: 10,
    });
    expect(firstDay.monthIso).toBe('2026-08');
    expect(firstDay.dayOfCycle).toBe(1);
    expect(firstDay.cycleDays).toBe(31);
  });

  it('expires installments by cycle label, not calendar month', () => {
    // Last payment lands on 2026-08-10, i.e. the cycle labeled 2026-08.
    const recurring = [item('מחשב KSP', 601, 'תשלומים', '2026-08')];
    const inCycle = computeFinanceStatus({
      plan: PLAN,
      budgets: [],
      monthExpenses: [],
      todayIso: '2026-09-05', // still inside the 2026-08 cycle
      cycleStartDay: 10,
      recurring,
    });
    expect(inCycle.expectedFixed).toBe(601);
    const nextCycle = computeFinanceStatus({
      plan: PLAN,
      budgets: [],
      monthExpenses: [],
      todayIso: '2026-09-10',
      cycleStartDay: 10,
      recurring,
    });
    expect(nextCycle.expectedFixed).toBe(0);
  });

  it('projects month-end spend and judges the savings goal both ways', () => {
    // Day 10 of 31, ₪1000 discretionary so far → projection 3100 + fixed 4000.
    const onTrack = computeFinanceStatus({
      plan: PLAN,
      budgets: [budget('שכירות', 4000)],
      monthExpenses: [expense(1000, 'אוכל')],
      todayIso: '2026-08-10',
    });
    expect(onTrack.projectedMonthEnd).toBe(4000 + 3100);
    expect(onTrack.savingsOnTrack).toBe(true); // 7100 ≤ 8100

    const offTrack = computeFinanceStatus({
      plan: PLAN,
      budgets: [budget('שכירות', 4000)],
      monthExpenses: [expense(2000, 'אוכל')],
      todayIso: '2026-08-10',
    });
    expect(offTrack.projectedMonthEnd).toBe(4000 + 6200);
    expect(offTrack.savingsOnTrack).toBe(false); // 10200 > 8100
  });
});
