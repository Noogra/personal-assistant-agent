import { describe, expect, it } from 'vitest';
import { relativeMinutes, replies } from './replies.js';
import type { Expense } from '../sheets.js';
import type { GcalEvent } from '../gcal.js';

const expense = (amount: number, category: string | null = null): Expense => ({
  date: '2026-08-05',
  amount,
  category,
  description: null,
});

const event = (id: string, startIso: string, title: string): GcalEvent => ({
  id,
  title,
  start: new Date(startIso),
  end: new Date(new Date(startIso).getTime() + 60 * 60_000),
  allDay: false,
  location: null,
  attendees: [],
});

describe('relativeMinutes', () => {
  it('speaks in hours once the gap is an hour or more', () => {
    expect(relativeMinutes(25)).toBe('בעוד 25 דקות');
    expect(relativeMinutes(60)).toBe('בעוד שעה');
    expect(relativeMinutes(90)).toBe('בעוד שעה וחצי');
    expect(relativeMinutes(180)).toBe('בעוד 3 שעות');
  });
});

describe('morningDigest', () => {
  const now = new Date('2026-08-16T04:30:00Z'); // Sunday 07:30 Jerusalem
  const todayEvents = [event('a', '2026-08-16T07:00:00Z', 'רופא שיניים')];

  it('lists today and the todos, with no weekly sections on a plain day', () => {
    const text = replies.morningDigest({ events: todayEvents, todos: ['לשלם ארנונה'], now });
    expect(text).toContain('רופא שיניים');
    expect(text).toContain('לשלם ארנונה');
    expect(text).not.toContain('שאר השבוע');
    expect(text).not.toContain('הוצאות בשבוע שעבר');
  });

  it('folds the week ahead and last week\'s spending into the same message', () => {
    const text = replies.morningDigest({
      events: todayEvents,
      todos: [],
      now,
      weekAhead: [event('b', '2026-08-18T09:00:00Z', 'ישיבת צוות')],
      lastWeekExpenses: [expense(100, 'אוכל'), expense(50, 'תחבורה')],
    });
    expect(text).toContain('רופא שיניים');
    expect(text).toContain('ישיבת צוות');
    expect(text).toContain('הוצאות בשבוע שעבר: ₪150');
    expect(text).toContain('אוכל · ₪100');
  });

  it('says so when the rest of the week is empty', () => {
    const text = replies.morningDigest({ events: todayEvents, todos: [], now, weekAhead: [] });
    expect(text).toContain('שאר השבוע פנוי');
  });
});

describe('expenseSummary', () => {
  it('sums the total and breaks it down by category, largest first', () => {
    const text = replies.expenseSummary({
      expenses: [expense(100, 'אוכל'), expense(50, 'תחבורה'), expense(200, 'אוכל'), expense(30)],
      prevWeekTotal: 0,
      fixedCategories: [],
      pace: null,
    });
    expect(text).toContain('₪380');
    expect(text).toContain('4 הוצאות');
    const food = text.indexOf('• אוכל · ₪300');
    const transport = text.indexOf('• תחבורה · ₪50');
    const other = text.indexOf('• אחר · ₪30');
    expect(food).toBeGreaterThan(-1);
    expect(transport).toBeGreaterThan(food);
    expect(other).toBeGreaterThan(transport);
  });

  it('compares against last week when there is something to compare to', () => {
    const up = replies.expenseSummary({ expenses: [expense(150)], prevWeekTotal: 100, fixedCategories: [], pace: null });
    expect(up).toContain('עלייה של 50%');
    const down = replies.expenseSummary({ expenses: [expense(50)], prevWeekTotal: 100, fixedCategories: [], pace: null });
    expect(down).toContain('ירידה של 50%');
    const flat = replies.expenseSummary({ expenses: [expense(101)], prevWeekTotal: 100, fixedCategories: [], pace: null });
    expect(flat).toContain('כמעט אותו דבר');
  });

  it('skips the comparison when last week has no data', () => {
    const text = replies.expenseSummary({ expenses: [expense(50)], prevWeekTotal: 0, fixedCategories: [], pace: null });
    expect(text).not.toContain('שבוע שעבר');
  });

  it('has a message for an empty week too', () => {
    const text = replies.expenseSummary({ expenses: [], prevWeekTotal: 0, fixedCategories: [], pace: null });
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toContain('₪');
  });

  it('splits fixed from discretionary when fixed categories are marked', () => {
    const text = replies.expenseSummary({
      expenses: [expense(3000, 'שכירות'), expense(500, 'אוכל')],
      prevWeekTotal: 0,
      fixedCategories: ['שכירות'],
      pace: null,
    });
    expect(text).toContain('מזה קבועות ₪3000 · משתנות ₪500.');
  });

  it('appends the monthly pace section when a plan status is given', () => {
    const text = replies.expenseSummary({
      expenses: [expense(200, 'אוכל')],
      prevWeekTotal: 0,
      fixedCategories: [],
      pace: paceStatus({ dayOfCycle: 10 }),
    });
    expect(text).toContain('קצב חודשי: יצאו ₪1000 מתוך ₪4230 פנויים · נשארו ₪3230 ל-22 ימים.');
    expect(text).toContain('צפי לסוף החודש: ₪6970. החיסכון במסלול.');
  });

  it('suppresses the projection in the first days of the month', () => {
    const text = replies.expenseSummary({
      expenses: [expense(200, 'אוכל')],
      prevWeekTotal: 0,
      fixedCategories: [],
      pace: paceStatus({ dayOfCycle: 2, daysLeft: 30 }),
    });
    expect(text).toContain('קצב חודשי:');
    expect(text).not.toContain('צפי לסוף החודש');
  });
});

// A plausible FinanceStatus for template tests: ₪9000 income, ₪900 goal,
// ₪3870 fixed, ₪1000 spent so far in August.
function paceStatus(overrides: Partial<import('../finance.js').FinanceStatus> = {}) {
  return {
    monthIso: '2026-08',
    cycleFromIso: '2026-08-10',
    cycleToIso: '2026-09-10',
    cycleDays: 31,
    dayOfCycle: 10,
    daysLeft: 22,
    income: 9000,
    plannedIncome: 9000,
    salaryLogged: 0,
    extraIncome: 0,
    savingsGoal: 900,
    expectedFixed: 3870,
    actualFixed: 0,
    committedFixed: 3870,
    discretionaryBudget: 4230,
    discretionarySpent: 1000,
    discretionaryRemaining: 3230,
    safeToSpendToday: 146,
    overBudget: false,
    projectedMonthEnd: 6970,
    savingsOnTrack: true,
    ...overrides,
  };
}

describe('allowanceDigestLine', () => {
  it('gives the daily number and the month remainder in one line', () => {
    const text = replies.allowanceDigestLine(paceStatus());
    expect(text).toContain('מסגרת להיום: ₪146');
    expect(text).toContain('נשאר החודש ₪3230');
    expect(text).toContain('עוד 22 ימים');
  });

  it('goes lean when the month is over budget', () => {
    const text = replies.allowanceDigestLine(
      paceStatus({ overBudget: true, discretionaryRemaining: -140, safeToSpendToday: 0 }),
    );
    expect(text).toContain('חריגה של ₪140');
    expect(text).not.toContain('מסגרת להיום');
  });

  it('calls out a plan whose fixed costs leave nothing to spend', () => {
    const text = replies.allowanceDigestLine(
      paceStatus({ discretionaryBudget: -500, safeToSpendToday: 0 }),
    );
    expect(text).toContain('שווה לעדכן את התוכנית');
  });
});

describe('monthlySummary', () => {
  const budget = (category: string, monthly: number, fixed = false) => ({ category, monthly, fixed });

  it('names the month and shows spending against budgets, flagging overruns', () => {
    const text = replies.monthlySummary({
      expenses: [expense(2600, 'אוכל'), expense(200, 'דלק')],
      prevMonthTotal: 0,
      budgets: [budget('אוכל', 2500), budget('דלק', 400)],
      monthStartIso: '2026-07-01',
      incomeTotal: 0,
    });
    expect(text).toContain('סיכום יולי');
    expect(text).toContain('• אוכל · ₪2600 מתוך ₪2500 · חריגה');
    expect(text).toContain('• דלק · ₪200 מתוך ₪400');
  });

  it('calls out the biggest expense and compares to the previous month', () => {
    const withDescription: Expense = { ...expense(900, 'חופשה'), description: 'מלון בצפון' };
    const text = replies.monthlySummary({
      expenses: [withDescription, expense(100, 'אוכל')],
      prevMonthTotal: 2000,
      budgets: [],
      monthStartIso: '2026-07-01',
      incomeTotal: 0,
    });
    expect(text).toContain('ההוצאה הגדולה של החודש: מלון בצפון · ₪900.');
    expect(text).toContain('ירידה של 50% לעומת החודש הקודם (₪2000).');
  });

  it('shows incomes against spending when incomes were logged', () => {
    const text = replies.monthlySummary({
      expenses: [expense(2000, 'אוכל')],
      prevMonthTotal: 0,
      budgets: [],
      monthStartIso: '2026-07-01',
      incomeTotal: 10350,
    });
    expect(text).toContain('נכנסו החודש ₪10350. נשארו ₪8350 ביד.');
  });

  it('handles an empty month', () => {
    const text = replies.monthlySummary({
      expenses: [],
      prevMonthTotal: 0,
      budgets: [],
      monthStartIso: '2026-07-01',
      incomeTotal: 0,
    });
    expect(text).toContain('יולי');
    expect(text).not.toContain('₪');
  });
});
