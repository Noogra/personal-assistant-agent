import { useState } from 'react';
import { api } from '../api';
import { shekel } from '../format';
import type { BudgetBreakdownRow } from '../types';
import { PlusIcon } from '../components/icons';
import { ErrorNote, Field, Meter, Sheet, Spinner, useLoad } from '../components/ui';

interface Draft {
  original?: string; // set = editing an existing budget
  category: string;
  monthly: string;
  fixed: boolean;
}

export function Budgets() {
  const { data, error, loading, reload } = useLoad(() => api.budgets(), []);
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
    // Discretionary rows measure spend against the cap; fixed rows measure
    // the actual charges against the amount the plan reserves up front.
    const cap = b.fixed ? b.expected : b.monthly;
    const pct = cap != null && cap > 0 ? Math.round((b.spent / cap) * 100) : null;
    return (
      <button
        key={b.category}
        className="row-item"
        style={{ display: 'block' }}
        onClick={() =>
          setDraft({ original: b.category, category: b.category, monthly: b.monthly ? String(b.monthly) : '', fixed: b.fixed })
        }
      >
        <div className="top" style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6, gap: 8 }}>
          <span className="name" style={{ fontSize: 14.5 }}>
            {b.category}
          </span>
          <span className="nums" style={{ color: 'var(--ink-2)', fontSize: 13, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
            {b.fixed ? (
              cap != null && cap > 0 ? (
                <>
                  שולם {shekel(b.spent)} / {shekel(cap)}
                </>
              ) : (
                <>{shekel(b.spent)} · ללא צפי</>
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
        <Meter pct={pct} />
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
                הסכום הצפוי שמור מהתקציב מראש — רישום ההוצאה הוא מעקב בלבד
              </p>
              <div className="rows">{fixed.map(budgetRow)}</div>
            </div>
          )}
        </>
      )}

      <button className="fab" aria-label="הוספת תקציב" onClick={() => setDraft({ category: '', monthly: '', fixed: false })}>
        <PlusIcon />
      </button>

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
