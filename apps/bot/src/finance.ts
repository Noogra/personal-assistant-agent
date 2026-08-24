// Pure plan math — how the month is going against the financial plan
// (income + savings goal in the Plan tab, expected fixed costs in Budgets).
// No I/O here; callers fetch the sheet data and pass it in.

import type { Budget, Expense, Income, RecurringItem } from './sheets.js';

export interface FinancePlan {
  income: number; // net shekels per month
  savingsGoal: number; // shekels to put aside per month
}

export interface FinanceStatus {
  monthIso: string; // cycle label — the month the cycle starts in, "YYYY-MM"
  cycleFromIso: string; // first day of the current cycle
  cycleToIso: string; // first day of the next cycle (exclusive)
  cycleDays: number;
  dayOfCycle: number; // days passed, including today
  daysLeft: number; // including today; always >= 1
  // Effective income this cycle: max(planned, logged salary) + other logged
  // incomes (Wolt shifts, bonuses).
  income: number;
  plannedIncome: number;
  salaryLogged: number; // sum of incomes whose source mentions משכורת
  extraIncome: number; // sum of all other logged incomes
  savingsGoal: number;
  // Fixed costs: budgets with fixed=true, whose `monthly` is the expected
  // charge. Per category the plan reserves max(actual, expected) — the
  // estimate holds until the real bill is logged, then the actual wins.
  expectedFixed: number;
  actualFixed: number;
  committedFixed: number;
  discretionaryBudget: number; // income − savingsGoal − committedFixed; may be ≤ 0
  discretionarySpent: number; // month-to-date spend outside fixed categories
  discretionaryRemaining: number;
  safeToSpendToday: number; // whole shekels, clamped at 0
  overBudget: boolean; // discretionaryRemaining < 0
  projectedMonthEnd: number; // committed fixed + discretionary pace extrapolated
  savingsOnTrack: boolean; // projected total leaves room for the savings goal
}

function categoryKey(category: string | null): string {
  return (category ?? '').trim().toLowerCase();
}

const DAY_MS = 24 * 60 * 60 * 1000;

function utcMs(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  return Date.UTC(y!, m! - 1, d!);
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

// The financial month runs from `startDay` to `startDay` (the credit-card
// billing cycle — e.g. the 10th), not 1st to 1st. Returns the cycle
// containing todayIso as [fromIso, toIso). startDay must be ≤ 28 so every
// month has it.
export function financeCycleRange(
  todayIso: string,
  startDay: number,
): { fromIso: string; toIso: string } {
  const [y, m, d] = todayIso.split('-').map(Number);
  const start = y! * 12 + (m! - 1) - (d! < startDay ? 1 : 0);
  const iso = (total: number) =>
    `${Math.floor(total / 12)}-${pad2((total % 12) + 1)}-${pad2(startDay)}`;
  return { fromIso: iso(start), toIso: iso(start + 1) };
}

export function computeFinanceStatus(input: {
  plan: FinancePlan;
  budgets: Budget[];
  monthExpenses: Expense[]; // expenses from the cycle start through today
  todayIso: string; // Jerusalem calendar day, "YYYY-MM-DD"
  // Day of month the financial cycle starts on (billing day). Default 1.
  cycleStartDay?: number;
  // Incomes logged this cycle. A source mentioning משכורת replaces the
  // plan's expected income (max of the two); everything else adds on top.
  incomes?: Income[];
  // Itemized recurring costs. Items whose `until` month has passed are
  // ignored (finished installments). A fixed category's expected charge is
  // its items' sum, falling back to the Budgets `monthly` for item-less
  // fixed categories (גז). A category absent from Budgets that holds items
  // (תשלומים) counts as fixed automatically; items under a discretionary
  // Budgets row are ignored — a cap stays a cap.
  recurring?: RecurringItem[];
}): FinanceStatus {
  const {
    plan,
    budgets,
    monthExpenses,
    todayIso,
    cycleStartDay = 1,
    incomes = [],
    recurring = [],
  } = input;
  const { fromIso, toIso } = financeCycleRange(todayIso, cycleStartDay);
  const cycleDays = Math.round((utcMs(toIso) - utcMs(fromIso)) / DAY_MS);
  const dayOfCycle = Math.round((utcMs(todayIso) - utcMs(fromIso)) / DAY_MS) + 1;
  const daysLeft = cycleDays - dayOfCycle + 1;
  const monthIso = fromIso.slice(0, 7);

  const itemSumByKey = new Map<string, number>();
  for (const item of recurring) {
    if (item.until && item.until < monthIso) continue; // installment finished
    const key = categoryKey(item.category);
    if (!key) continue; // uncategorized items can't join a fixed category
    itemSumByKey.set(key, (itemSumByKey.get(key) ?? 0) + item.amount);
  }
  const budgetKeys = new Set(budgets.map((b) => categoryKey(b.category)));
  const fixedBudgets = budgets.filter((b) => b.fixed);
  const budgetMonthlyByKey = new Map(fixedBudgets.map((b) => [categoryKey(b.category), b.monthly]));
  const fixedKeys = new Set([
    ...budgetMonthlyByKey.keys(),
    ...[...itemSumByKey.keys()].filter((k) => !budgetKeys.has(k)),
  ]);
  const expectedByKey = new Map(
    [...fixedKeys].map((key) => [key, itemSumByKey.get(key) ?? budgetMonthlyByKey.get(key) ?? 0]),
  );

  const actualByKey = new Map<string, number>();
  let discretionarySpent = 0;
  for (const e of monthExpenses) {
    const key = categoryKey(e.category);
    if (expectedByKey.has(key)) {
      actualByKey.set(key, (actualByKey.get(key) ?? 0) + e.amount);
    } else {
      discretionarySpent += e.amount;
    }
  }

  const expectedFixed = [...expectedByKey.values()].reduce((s, v) => s + v, 0);
  const actualFixed = [...actualByKey.values()].reduce((s, v) => s + v, 0);
  const committedFixed = [...expectedByKey.entries()].reduce(
    (s, [key, expected]) => s + Math.max(actualByKey.get(key) ?? 0, expected),
    0,
  );

  const SALARY_NEEDLE = 'משכורת';
  let salaryLogged = 0;
  let extraIncome = 0;
  for (const inc of incomes) {
    if ((inc.source ?? '').includes(SALARY_NEEDLE)) salaryLogged += inc.amount;
    else extraIncome += inc.amount;
  }
  const income = Math.max(plan.income, salaryLogged) + extraIncome;

  const discretionaryBudget = income - plan.savingsGoal - committedFixed;
  const discretionaryRemaining = discretionaryBudget - discretionarySpent;
  const safeToSpendToday = Math.max(0, Math.floor(discretionaryRemaining / daysLeft));
  const projectedMonthEnd = Math.round(
    committedFixed + (discretionarySpent * cycleDays) / dayOfCycle,
  );

  return {
    monthIso,
    cycleFromIso: fromIso,
    cycleToIso: toIso,
    cycleDays,
    dayOfCycle,
    daysLeft,
    income,
    plannedIncome: plan.income,
    salaryLogged,
    extraIncome,
    savingsGoal: plan.savingsGoal,
    expectedFixed,
    actualFixed,
    committedFixed,
    discretionaryBudget,
    discretionarySpent,
    discretionaryRemaining,
    safeToSpendToday,
    overBudget: discretionaryRemaining < 0,
    projectedMonthEnd,
    savingsOnTrack: projectedMonthEnd <= income - plan.savingsGoal,
  };
}
