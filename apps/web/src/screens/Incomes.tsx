import { useMemo, useState } from 'react';
import { api, StaleRowError, type Expect } from '../api';
import { cycleLabel, cycleRange, hebrewDate, shekel, todayIso } from '../format';
import { PlusIcon } from '../components/icons';
import { ErrorNote, Field, Sheet, Spinner, useLoad } from '../components/ui';

interface Draft {
  row?: number;
  expect?: Expect;
  date: string;
  amount: string;
  source: string;
  note: string;
}

export function Incomes({ monthStartDay }: { monthStartDay: number }) {
  const [offset, setOffset] = useState(0);
  const range = useMemo(() => cycleRange(monthStartDay, offset), [monthStartDay, offset]);
  const { data, error, loading, reload } = useLoad(
    () => api.listIncomes({ from: range.fromIso, to: range.toIso }),
    [range.fromIso],
  );
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const items = useMemo(
    () => [...(data ?? [])].sort((a, b) => b.date.localeCompare(a.date) || b.row - a.row),
    [data],
  );
  const total = items.reduce((s, inc) => s + inc.amount, 0);

  async function save(remove = false) {
    if (!draft) return;
    setBusy(true);
    setSaveError(null);
    try {
      const amount = Number(draft.amount);
      if (remove) {
        await api.deleteIncome(draft.row!, draft.expect!);
      } else if (draft.row != null) {
        await api.updateIncome(draft.row, {
          date: draft.date,
          amount,
          source: draft.source || null,
          note: draft.note || null,
          expect: draft.expect!,
        });
      } else {
        await api.addIncome({ date: draft.date, amount, source: draft.source || null, note: draft.note || null });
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

      <div className="card" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
        <h2>סה״כ הכנסות</h2>
        <span style={{ fontWeight: 600, fontSize: 19 }}>{shekel(total)}</span>
      </div>

      <ErrorNote error={error ?? saveError} />
      {loading && !data ? (
        <Spinner />
      ) : items.length === 0 ? (
        <div className="empty">אין הכנסות בתקופה הזאת · טיפ: מקור עם ״משכורת״ מחליף את ההכנסה המתוכננת</div>
      ) : (
        <div className="card" style={{ padding: '2px 14px' }}>
          <div className="rows">
            {items.map((inc) => (
              <button
                key={`${inc.row}-${inc.addedAt ?? ''}`}
                className="row-item"
                onClick={() =>
                  setDraft({
                    row: inc.row,
                    expect: { date: inc.date, amount: inc.amount },
                    date: inc.date,
                    amount: String(inc.amount),
                    source: inc.source ?? '',
                    note: inc.note ?? '',
                  })
                }
              >
                <div className="main">
                  <div className="title">{inc.source ?? 'הכנסה'}</div>
                  <div className="sub">
                    {hebrewDate(inc.date)}
                    {inc.note ? ` · ${inc.note}` : ''}
                  </div>
                </div>
                <div className="amount" style={{ color: 'var(--good)' }}>
                  {shekel(inc.amount)}
                </div>
              </button>
            ))}
          </div>
        </div>
      )}

      <button className="fab" aria-label="הוספת הכנסה" onClick={() => setDraft({ date: todayIso(), amount: '', source: '', note: '' })}>
        <PlusIcon />
      </button>

      {draft && (
        <Sheet title={draft.row != null ? 'עריכת הכנסה' : 'הכנסה חדשה'} onClose={() => setDraft(null)}>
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
          <Field label="מקור (״משכורת״ מחליף את המתוכנן)">
            <input value={draft.source} onChange={(e) => setDraft({ ...draft, source: e.target.value })} />
          </Field>
          <Field label="הערה">
            <input value={draft.note} onChange={(e) => setDraft({ ...draft, note: e.target.value })} />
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
