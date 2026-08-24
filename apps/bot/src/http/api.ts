// Dashboard REST API — a thin JSON layer over FinanceService. The dashboard
// is the only client; responses are camelCase and match the service types.
//
// Row-addressed edits (PUT/DELETE on :row) carry what the client believes
// the row holds; the service refuses ('stale' → 409) when the sheet moved
// under it. The client's job on 409 is to refetch, not retry.

import { Hono, type Context } from 'hono';
import { z } from 'zod/v4';
import type { Logger } from '../log/logger.js';
import type { FinanceService } from '../finance-service.js';

const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD');
const UntilMonth = z.string().regex(/^\d{4}-\d{2}$/, 'expected YYYY-MM');

const ExpenseBody = z.object({
  date: IsoDate,
  amount: z.number().positive(),
  category: z.string().trim().min(1).nullish(),
  description: z.string().trim().min(1).nullish(),
});
const IncomeBody = z.object({
  date: IsoDate,
  amount: z.number().positive(),
  source: z.string().trim().min(1).nullish(),
  note: z.string().trim().min(1).nullish(),
});
const Expect = z.object({ date: IsoDate, amount: z.number() });
const BudgetBody = z.object({
  monthly: z.number().min(0),
  fixed: z.boolean().optional(),
});
const RecurringBody = z.object({
  name: z.string().trim().min(1),
  amount: z.number().positive(),
  category: z.string().trim().min(1).nullish(),
  note: z.string().trim().min(1).nullish(),
  until: UntilMonth.nullish(),
});
const PlanBody = z
  .object({
    income: z.number().positive().optional(),
    savingsGoal: z.number().positive().optional(),
  })
  .refine((b) => b.income != null || b.savingsGoal != null, { message: 'nothing to change' });

const NOT_CONFIGURED = {
  error: 'not_configured',
  hint: 'Expense tracking (GOOGLE_SHEET_ID) is not configured on the server.',
} as const;

type GuardOutcome = 'ok' | 'stale' | 'not_found';

export function makeApi(opts: { finance: FinanceService | null; log: Logger }): Hono {
  const { finance, log } = opts;
  const app = new Hono();

  app.onError((err, c) => {
    log.error({ err, path: c.req.path }, 'Dashboard API error.');
    return c.json({ error: 'internal', hint: err instanceof Error ? err.message : String(err) }, 500);
  });

  // Every route needs the sheet; answer 503 once here instead of per-route.
  app.use('*', async (c, next) => {
    if (!finance) return c.json(NOT_CONFIGURED, 503);
    await next();
  });
  // Non-null for the handlers below (the middleware above guarantees it).
  const svc = (): FinanceService => finance!;

  const parseRow = (raw: string): number | null => {
    const row = Number(raw);
    return Number.isInteger(row) && row >= 2 ? row : null;
  };

  const guardResponse = (c: Context, outcome: GuardOutcome) => {
    if (outcome === 'not_found') return c.json({ error: 'not_found' }, 404);
    if (outcome === 'stale') {
      return c.json({ error: 'stale_row', hint: 'The list changed since it was fetched — refetch and retry.' }, 409);
    }
    return c.json({ status: 'ok' });
  };

  // ---- Overview ----
  app.get('/overview', async (c) => c.json(await svc().getOverview(new Date())));

  // ---- Expenses ----
  app.get('/expenses', async (c) => {
    const cycle = svc().cycleRange(new Date());
    const fromIso = c.req.query('from') ?? cycle.fromIso;
    const toIso = c.req.query('to') ?? cycle.toIso;
    const category = c.req.query('category') ?? null;
    return c.json(await svc().listExpenseRows({ fromIso, toIso, category }));
  });

  app.post('/expenses', async (c) => {
    const body = ExpenseBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', hint: z.prettifyError(body.error) }, 400);
    const { date, amount, category, description } = body.data;
    await svc().addExpense({ date, amount, category: category ?? null, description: description ?? null });
    return c.json({ status: 'ok' });
  });

  app.put('/expenses/:row', async (c) => {
    const row = parseRow(c.req.param('row'));
    if (row == null) return c.json({ error: 'bad_request', hint: 'row must be an integer ≥ 2' }, 400);
    const body = ExpenseBody.extend({ expect: Expect }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', hint: z.prettifyError(body.error) }, 400);
    const { date, amount, category, description, expect } = body.data;
    const outcome = await svc().updateExpenseGuarded(row, expect, {
      date,
      amount,
      category: category ?? null,
      description: description ?? null,
    });
    return guardResponse(c, outcome);
  });

  app.delete('/expenses/:row', async (c) => {
    const row = parseRow(c.req.param('row'));
    const expect = Expect.safeParse({
      date: c.req.query('expectDate'),
      amount: Number(c.req.query('expectAmount')),
    });
    if (row == null || !expect.success) {
      return c.json({ error: 'bad_request', hint: 'need row ≥ 2, expectDate, expectAmount' }, 400);
    }
    return guardResponse(c, await svc().deleteExpenseGuarded(row, expect.data));
  });

  // ---- Incomes ----
  app.get('/incomes', async (c) => {
    const cycle = svc().cycleRange(new Date());
    const fromIso = c.req.query('from') ?? cycle.fromIso;
    const toIso = c.req.query('to') ?? cycle.toIso;
    return c.json(await svc().listIncomeRows({ fromIso, toIso }));
  });

  app.post('/incomes', async (c) => {
    const body = IncomeBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', hint: z.prettifyError(body.error) }, 400);
    const { date, amount, source, note } = body.data;
    await svc().addIncome({ date, amount, source: source ?? null, note: note ?? null });
    return c.json({ status: 'ok' });
  });

  app.put('/incomes/:row', async (c) => {
    const row = parseRow(c.req.param('row'));
    if (row == null) return c.json({ error: 'bad_request', hint: 'row must be an integer ≥ 2' }, 400);
    const body = IncomeBody.extend({ expect: Expect }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', hint: z.prettifyError(body.error) }, 400);
    const { date, amount, source, note, expect } = body.data;
    const outcome = await svc().updateIncomeGuarded(row, expect, {
      date,
      amount,
      source: source ?? null,
      note: note ?? null,
    });
    return guardResponse(c, outcome);
  });

  app.delete('/incomes/:row', async (c) => {
    const row = parseRow(c.req.param('row'));
    const expect = Expect.safeParse({
      date: c.req.query('expectDate'),
      amount: Number(c.req.query('expectAmount')),
    });
    if (row == null || !expect.success) {
      return c.json({ error: 'bad_request', hint: 'need row ≥ 2, expectDate, expectAmount' }, 400);
    }
    return guardResponse(c, await svc().deleteIncomeGuarded(row, expect.data));
  });

  // ---- Budgets & categories ----
  app.get('/budgets', async (c) => c.json(await svc().getBudgetBreakdown(new Date())));

  app.put('/budgets/:category', async (c) => {
    const category = c.req.param('category').trim();
    const body = BudgetBody.safeParse(await c.req.json().catch(() => null));
    if (!category || !body.success) {
      return c.json({ error: 'bad_request', hint: body.success ? 'empty category' : z.prettifyError(body.error) }, 400);
    }
    // Like the agent's budgets_set: an omitted `fixed` keeps the current flag.
    const existing = (await svc().listBudgets()).find(
      (b) => b.category.trim().toLowerCase() === category.toLowerCase(),
    );
    const budget = { category, monthly: body.data.monthly, fixed: body.data.fixed ?? existing?.fixed ?? false };
    await svc().setBudget(budget);
    return c.json({ status: 'ok', ...budget });
  });

  app.delete('/budgets/:category', async (c) => {
    const removed = await svc().removeBudget(c.req.param('category'));
    return removed ? c.json({ status: 'ok' }) : c.json({ error: 'not_found' }, 404);
  });

  app.get('/categories', async (c) => c.json(await svc().listCategories()));

  app.post('/categories', async (c) => {
    const body = z.object({ name: z.string().trim().min(1) }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', hint: z.prettifyError(body.error) }, 400);
    const added = await svc().addCategory(body.data.name);
    return added ? c.json({ status: 'ok' }) : c.json({ error: 'exists' }, 409);
  });

  app.post('/categories/rename', async (c) => {
    const body = z
      .object({ from: z.string().trim().min(1), to: z.string().trim().min(1) })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', hint: z.prettifyError(body.error) }, 400);
    const result = await svc().renameCategory(body.data.from, body.data.to);
    if (!result.found) return c.json({ error: 'not_found' }, 404);
    return c.json({ status: 'ok', expensesMoved: result.expensesMoved });
  });

  // ---- Recurring ----
  app.get('/recurring', async (c) => c.json(await svc().listRecurring()));

  app.put('/recurring', async (c) => {
    const body = RecurringBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', hint: z.prettifyError(body.error) }, 400);
    // Like the agent's recurring_set: omitted fields keep their current value.
    const existing = (await svc().listRecurring()).find(
      (r) => r.name.trim().toLowerCase() === body.data.name.trim().toLowerCase(),
    );
    const item = {
      name: body.data.name,
      amount: body.data.amount,
      category: body.data.category !== undefined ? body.data.category : (existing?.category ?? null),
      note: body.data.note !== undefined ? body.data.note : (existing?.note ?? null),
      until: body.data.until !== undefined ? body.data.until : (existing?.until ?? null),
    };
    await svc().setRecurring(item);
    return c.json({ status: 'ok', ...item });
  });

  app.delete('/recurring/:name', async (c) => {
    const removed = await svc().removeRecurring(c.req.param('name'));
    return removed ? c.json({ status: 'ok' }) : c.json({ error: 'not_found' }, 404);
  });

  // ---- Plan ----
  app.get('/plan', async (c) => c.json(await svc().getPlan()));

  app.put('/plan', async (c) => {
    const body = PlanBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', hint: z.prettifyError(body.error) }, 400);
    if (body.data.income != null) await svc().setPlanValue('income', body.data.income);
    if (body.data.savingsGoal != null) await svc().setPlanValue('savingsGoal', body.data.savingsGoal);
    return c.json({ status: 'ok', ...(await svc().getPlan()) });
  });

  return app;
}
