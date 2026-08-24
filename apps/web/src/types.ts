// Mirrors of the server's JSON shapes (apps/bot/src/finance-service.ts and
// sheets.ts). Kept by hand — the surface is small and changes rarely.

export interface FinanceStatus {
  monthIso: string;
  cycleFromIso: string;
  cycleToIso: string;
  cycleDays: number;
  dayOfCycle: number;
  daysLeft: number;
  income: number;
  plannedIncome: number;
  salaryLogged: number;
  extraIncome: number;
  savingsGoal: number;
  expectedFixed: number;
  actualFixed: number;
  committedFixed: number;
  discretionaryBudget: number;
  discretionarySpent: number;
  discretionaryRemaining: number;
  safeToSpendToday: number;
  overBudget: boolean;
  projectedMonthEnd: number;
  savingsOnTrack: boolean;
}

export interface BudgetBreakdownRow {
  category: string;
  monthly: number | null;
  fixed: boolean;
  spent: number;
  remaining: number | null;
  usedPct: number | null;
  // Fixed categories: the charge reserved up front (recurring items sum,
  // else the Budgets expected amount). null for discretionary categories.
  expected: number | null;
}

export interface PlanValues {
  income: number | null;
  savingsGoal: number | null;
}

export interface RecurringItem {
  name: string;
  amount: number;
  category: string | null;
  note: string | null;
  until: string | null; // "YYYY-MM"
}

export interface Overview {
  status: FinanceStatus | null;
  plan: PlanValues;
  budgets: BudgetBreakdownRow[];
  unbudgetedSpent: number;
  month: string;
  monthStartDay: number;
  categories: string[];
  recurring: RecurringItem[];
}

export interface ExpenseRow {
  row: number;
  date: string;
  amount: number;
  category: string | null;
  description: string | null;
  addedAt: string | null;
}

export interface IncomeRow {
  row: number;
  date: string;
  amount: number;
  source: string | null;
  note: string | null;
  addedAt: string | null;
}
