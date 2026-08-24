import { useState } from 'react';
import { api } from '../api';
import { hebrewDate, shekel } from '../format';
import type { BudgetBreakdownRow, RecurringItem } from '../types';
import { PlusIcon } from '../components/icons';
import { ErrorNote, Field, Meter, Sheet, Spinner, useLoad } from '../components/ui';

interface Draft {
  original?: string; // set = editing an existing budget
  category: string;
  monthly: string;
  fixed: boolean;
}

// What a category is made of: its recurring charges (for fixed categories)
// and whatever was logged this cycle — fetched on open.
function CategoryDetail({
  row,
  recurring,
  onEdit,
  onClose,
}: {
  row: BudgetBreakdownRow;
  recurring: RecurringItem[];
  onEdit: () => void;
  onClose: () => void;
}) {
  const items = recurring.filter(
    (r) => (r.category ?? '').trim().toLowerCase() === row.category.trim().toLowerCase(),
  );
  const itemsSum = items.reduce((s, r) => s + r.amount, 0);
  const expenses = useLoad(() => api.listExpenses({ category: row.category }), [row.category]);
  const logged = [...(expenses.data ?? [])].sort((a, b) => b.date.localeCompare(a.date) || b.row - a.row);

  return (
    <Sheet title={row.category} onClose={onClose}>
      {row.fixed ? (
        <p style={{ color: 'var(--muted)', fontSize: 12.5, margin: '0 0 10px' }}>
          קטגוריה קבועה — {shekel(Math.max(row.spent, row.expected ?? 0))} יורדים מהתקציב אוטומטית החודש
        </p>
      ) : (
        <p style={{ color: 'var(--muted)', fontSize: 12.5, margin: '0 0 10px' }}>
          {row.monthly != null ? (
            <>
              נוצלו {shekel(row.spent)} מתוך תקרה של {shekel(row.monthly)}
            </>
          ) : (
            <>נרשמו {shekel(row.spent)} החודש (ללא תקרה)</>
          )}
        </p>
      )}

      {items.length > 0 && (
        <>
          <h2 style={{ marginBottom: 4 }}>חיובים קבועים · {shekel(itemsSum)}</h2>
          <div className="rows" style={{ marginBottom: 12 }}>
            {items.map((r) => (
              <div key={r.name} className="row-item">
                <div className="main">
                  <div className="title">{r.name}</div>
                  {(r.until || r.note) && (
                    <div className="sub">
                      {r.until ? `עד ${r.until}` : ''}
                      {r.until && r.note ? ' · ' : ''}
                      {r.note ?? ''}
                    </div>
                  )}
                </div>
                <div className="amount">{shekel(r.amount)}</div>
              </div>
            ))}
          </div>
        </>
      )}

      <h2 style={{ marginBottom: 4 }}>נרשמו במחזור הנוכחי</h2>
      <ErrorNote error={expenses.error} />
      {expenses.loading && !expenses.data ? (
        <Spinner />
      ) : logged.length === 0 ? (
        <p style={{ color: 'var(--muted)', fontSize: 13, margin: '6px 0 0' }}>
          {row.fixed && items.length > 0
            ? 'לא נרשם כלום — וזה בסדר, החיובים הקבועים נספרים גם ככה'
            : 'לא נרשמו הוצאות במחזור הזה'}
        </p>
      ) : (
        <div className="rows">
          {logged.map((e) => (
            <div key={`${e.row}-${e.addedAt ?? ''}`} className="row-item">
              <div className="main">
                <div className="title">{e.description ?? row.category}</div>
                <div className="sub">{hebrewDate(e.date)}</div>
              </div>
              <div className="amount">{shekel(e.amount)}</div>
            </div>
          ))}
        </div>
      )}

      <div className="actions">
        <button className="btn" onClick={onEdit}>
          עריכת הקטגוריה
        </button>
        <button className="btn primary" onClick={onClose}>
          סגירה
        </button>
      </div>
    </Sheet>
  );
}

export function Budgets({ recurring }: { recurring: RecurringItem[] }) {
  const { data, error, loading, reload } = useLoad(() => api.budgets(), []);
  const [detail, setDetail] = useState<BudgetBreakdownRow | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const discretionary = (data?.budgets ?? []).filter((b) => !b.fixed);
  const fixed = (data?.budgets ?? []).filter((b) => b.fixed);

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setSaveError(null);
    try {
      await action();
      setDraft(null);
      reload();
    } catch (e) {
      setSaveError(e);
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (!draft) return;
    await run(async () => {
      const name = draft.category.trim();
      if (draft.original && draft.original !== name) {
        await api.renameCategory(draft.original, name);
      }
      await api.putBudget(name, { monthly: Number(draft.monthly) || 0, fixed: draft.fixed });
    });
  }

  const budgetRow = (b: BudgetBreakdownRow) => {
    // Discretionary rows measure spend against the cap. Fixed rows are
    // treated as already paid: the committed amount (the larger of expected
    // and actually-logged charges) is what the plan deducts up front, so
    // that is the number shown — never "paid 0 of X".
    const cap = b.monthly;
    const pct = !b.fixed && cap != null && cap > 0 ? Math.round((b.spent / cap) * 100) : null;
    const committed = b.fixed ? Math.max(b.spent, b.expected ?? 0) : 0;
    const overrun = b.fixed && b.expected != null && b.expected > 0 && b.spent > b.expected;
    return (
      <button key={b.category} className="row-item" style={{ display: 'block' }} onClick={() => setDetail(b)}>
        <div className="top" style={{ display: 'flex', justifyContent: 'space-between', marginBottom: b.fixed ? 0 : 6, gap: 8 }}>
          <span className="name" style={{ fontSize: 14.5 }}>
            {b.category}
          </span>
          <span className="nums" style={{ color: 'var(--ink-2)', fontSize: 13, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
            {b.fixed ? (
              overrun ? (
                <>
                  {shekel(committed)} <span style={{ color: 'var(--warning)' }}>· מעל הצפי ({shekel(b.expected!)})</span>
                </>
              ) : (
                shekel(committed)
              )
            ) : cap != null ? (
              <>
                {shekel(b.spent)} / {shekel(cap)}
                {pct != null && ` · ${pct}%`}
              </>
            ) : (
              shekel(b.spent)
            )}
          </span>
        </div>
        {!b.fixed && <Meter pct={pct} />}
      </button>
    );
  };

  return (
    <>
      <ErrorNote error={error ?? saveError} />
      {loading && !data ? (
        <Spinner />
      ) : (
        <>
          <div className="card">
            <h2 style={{ marginBottom: 4 }}>תקציבים חודשיים</h2>
            {discretionary.length === 0 && <div className="empty">אין תקציבים עדיין</div>}
            <div className="rows">{discretionary.map(budgetRow)}</div>
            {data && data.unbudgetedSpent > 0 && (
              <div className="sub" style={{ color: 'var(--muted)', fontSize: 12.5, marginTop: 10 }}>
                הוצאות ללא תקציב: {shekel(data.unbudgetedSpent)}
              </div>
            )}
          </div>

          {fixed.length > 0 && (
            <div className="card">
              <h2 style={{ marginBottom: 2 }}>קבועות</h2>
              <p style={{ color: 'var(--muted)', fontSize: 12, margin: '0 0 4px' }}>
                מחושבות כמשולמות מראש — יורדות מהתקציב אוטומטית, בלי לרשום
              </p>
              <div className="rows">{fixed.map(budgetRow)}</div>
            </div>
          )}
        </>
      )}

      <button className="fab" aria-label="הוספת תקציב" onClick={() => setDraft({ category: '', monthly: '', fixed: false })}>
        <PlusIcon />
      </button>

      {detail && !draft && (
        <CategoryDetail
          row={detail}
          recurring={recurring}
          onClose={() => setDetail(null)}
          onEdit={() => {
            setDetail(null);
            setDraft({
              original: detail.category,
              category: detail.category,
              monthly: detail.monthly ? String(detail.monthly) : '',
              fixed: detail.fixed,
            });
          }}
        />
      )}

      {draft && (
        <Sheet title={draft.original ? 'עריכת קטגוריה' : 'קטגוריה חדשה'} onClose={() => setDraft(null)}>
          <Field label="שם הקטגוריה">
            <input autoFocus={!draft.original} value={draft.category} onChange={(e) => setDraft({ ...draft, category: e.target.value })} />
          </Field>
          <Field label="תקציב חודשי (₪, 0 = בלי תקרה)">
            <input type="number" inputMode="numeric" min="0" value={draft.monthly} onChange={(e) => setDraft({ ...draft, monthly: e.target.value })} />
          </Field>
          <Field label="סוג">
            <select value={draft.fixed ? 'fixed' : 'free'} onChange={(e) => setDraft({ ...draft, fixed: e.target.value === 'fixed' })}>
              <option value="free">הוצאה חופשית (תקרה)</option>
              <option value="fixed">הוצאה קבועה (צפי חיוב)</option>
            </select>
          </Field>
          <ErrorNote error={saveError} />
          <div className="actions">
            {draft.original && (
              <button className="btn danger" disabled={busy} onClick={() => run(() => api.deleteBudget(draft.original!))}>
                הסרה
              </button>
            )}
            <button className="btn primary" disabled={busy || !draft.category.trim()} onClick={save}>
              {busy ? 'שומר…' : 'שמירה'}
            </button>
          </div>
        </Sheet>
      )}
    </>
  );
}
