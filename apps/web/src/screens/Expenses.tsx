import { useMemo, useState } from 'react';
import { api, StaleRowError, type Expect } from '../api';
import { cycleLabel, cycleRange, hebrewDate, shekel, todayIso } from '../format';
import type { ExpenseRow, RecurringItem } from '../types';
import { PlusIcon } from '../components/icons';
import { ErrorNote, Field, Sheet, Spinner, useLoad } from '../components/ui';

interface Draft {
  row?: number;
  expect?: Expect;
  date: string;
  amount: string;
  category: string;
  description: string;
}

export function Expenses({ monthStartDay, categories, recurring }: { monthStartDay: number; categories: string[]; recurring: RecurringItem[] }) {
  const [offset, setOffset] = useState(0);
  const [category, setCategory] = useState<string | null>(null);
  const range = useMemo(() => cycleRange(monthStartDay, offset), [monthStartDay, offset]);
  const { data, error, loading, reload } = useLoad(
    () => api.listExpenses({ from: range.fromIso, to: range.toIso, category }),
    [range.fromIso, category],
  );
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const byDate = useMemo(() => {
    const groups = new Map<string, ExpenseRow[]>();
    for (const e of [...(data ?? [])].sort((a, b) => b.date.localeCompare(a.date) || b.row - a.row)) {
      const list = groups.get(e.date) ?? [];
      list.push(e);
      groups.set(e.date, list);
    }
    return [...groups.entries()];
  }, [data]);

  const total = (data ?? []).reduce((s, e) => s + e.amount, 0);

  // The selected category's recurring charges, active in the shown cycle —
  // auto-paid, never logged, so the list would otherwise look empty.
  const monthIso = range.fromIso.slice(0, 7);
  const fixedItems = category
    ? recurring.filter(
        (r) =>
          (r.category ?? '').trim().toLowerCase() === category.trim().toLowerCase() &&
          (!r.until || r.until >= monthIso),
      )
    : [];
  const fixedSum = fixedItems.reduce((s, r) => s + r.amount, 0);

  async function save(remove = false) {
    if (!draft) return;
    setBusy(true);
    setSaveError(null);
    try {
      const amount = Number(draft.amount);
      if (remove) {
        await api.deleteExpense(draft.row!, draft.expect!);
      } else if (draft.row != null) {
        await api.updateExpense(draft.row, {
          date: draft.date,
          amount,
          category: draft.category || null,
          description: draft.description || null,
          expect: draft.expect!,
        });
      } else {
        await api.addExpense({
          date: draft.date,
          amount,
          category: draft.category || null,
          description: draft.description || null,
        });
      }
      setDraft(null);
      reload();
    } catch (e) {
      if (e instanceof StaleRowError) {
        setDraft(null);
        setSaveError(new Error('הרשימה השתנתה — רועננה, נסה שוב'));
        reload();
      } else {
        setSaveError(e);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="pager">
        <button onClick={() => setOffset((o) => o - 1)}>‹ הקודם</button>
        <span className="label">{cycleLabel(range.fromIso)}</span>
        <button onClick={() => setOffset((o) => o + 1)} disabled={offset >= 0}>
          הבא ›
        </button>
      </div>

      <div className="chips">
        <button className={category == null ? 'chip on' : 'chip'} onClick={() => setCategory(null)}>
          הכל · {shekel(total)}
        </button>
        {categories.map((c) => (
          <button key={c} className={category === c ? 'chip on' : 'chip'} onClick={() => setCategory(category === c ? null : c)}>
            {c}
          </button>
        ))}
      </div>

      <ErrorNote error={error ?? saveError} />
      {fixedItems.length > 0 && (
        <div className="card" style={{ padding: '10px 14px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
            <h2>חיובים קבועים</h2>
            <span style={{ fontWeight: 600, fontSize: 14.5, fontVariantNumeric: 'tabular-nums' }}>{shekel(fixedSum)}</span>
          </div>
          <p style={{ color: 'var(--muted)', fontSize: 11.5, margin: '2px 0 0' }}>יורדים מהתקציב אוטומטית — לא נרשמים כהוצאה</p>
          <div className="rows">
            {fixedItems.map((r) => (
              <div key={r.name} className="row-item">
                <div className="main">
                  <div className="title">{r.name}</div>
                  {r.until && <div className="sub">עד {r.until}</div>}
                </div>
                <div className="amount">{shekel(r.amount)}</div>
              </div>
            ))}
          </div>
        </div>
      )}
      {loading && !data ? (
        <Spinner />
      ) : byDate.length === 0 ? (
        <div className="empty">{fixedItems.length > 0 ? 'לא נרשמו הוצאות נוספות בתקופה הזאת' : 'אין הוצאות בתקופה הזאת'}</div>
      ) : (
        byDate.map(([date, items]) => (
          <div key={date}>
            <div className="date-head">{hebrewDate(date)}</div>
            <div className="card" style={{ padding: '2px 14px' }}>
              <div className="rows">
                {items.map((e) => (
                  <button
                    key={`${e.row}-${e.addedAt ?? ''}`}
                    className="row-item"
                    onClick={() =>
                      setDraft({
                        row: e.row,
                        expect: { date: e.date, amount: e.amount },
                        date: e.date,
                        amount: String(e.amount),
                        category: e.category ?? '',
                        description: e.description ?? '',
                      })
                    }
                  >
                    <div className="main">
                      <div className="title">{e.description ?? e.category ?? 'הוצאה'}</div>
                      {e.category && <div className="sub">{e.category}</div>}
                    </div>
                    <div className="amount">{shekel(e.amount)}</div>
                  </button>
                ))}
              </div>
            </div>
          </div>
        ))
      )}

      <button className="fab" aria-label="הוספת הוצאה" onClick={() => setDraft({ date: todayIso(), amount: '', category: '', description: '' })}>
        <PlusIcon />
      </button>

      {draft && (
        <Sheet title={draft.row != null ? 'עריכת הוצאה' : 'הוצאה חדשה'} onClose={() => setDraft(null)}>
          <Field label="סכום (₪)">
            <input
              type="number"
              inputMode="decimal"
              min="0"
              autoFocus={draft.row == null}
              value={draft.amount}
              onChange={(e) => setDraft({ ...draft, amount: e.target.value })}
            />
          </Field>
          <Field label="תאריך">
            <input type="date" value={draft.date} onChange={(e) => setDraft({ ...draft, date: e.target.value })} />
          </Field>
          <Field label="קטגוריה">
            <select value={draft.category} onChange={(e) => setDraft({ ...draft, category: e.target.value })}>
              <option value="">ללא</option>
              {categories.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </Field>
          <Field label="תיאור">
            <input value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
          </Field>
          <ErrorNote error={saveError} />
          <div className="actions">
            {draft.row != null && (
              <button className="btn danger" disabled={busy} onClick={() => save(true)}>
                מחיקה
              </button>
            )}
            <button className="btn primary" disabled={busy || !(Number(draft.amount) > 0) || !draft.date} onClick={() => save()}>
              {busy ? 'שומר…' : 'שמירה'}
            </button>
          </div>
        </Sheet>
      )}
    </>
  );
}
