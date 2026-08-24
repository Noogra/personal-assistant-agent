import { useState } from 'react';
import { api, clearToken } from '../api';
import { shekel } from '../format';
import type { RecurringItem } from '../types';
import { PlusIcon } from '../components/icons';
import { ErrorNote, Field, Sheet, Spinner, useLoad } from '../components/ui';

interface RecurringDraft {
  original?: string;
  name: string;
  amount: string;
  category: string;
  note: string;
  until: string;
}

export function Settings({ monthStartDay, onLogout }: { monthStartDay: number; onLogout: () => void }) {
  const plan = useLoad(() => api.plan(), []);
  const recurring = useLoad(() => api.recurring(), []);

  const [income, setIncome] = useState<string | null>(null);
  const [savingsGoal, setSavingsGoal] = useState<string | null>(null);
  const [planBusy, setPlanBusy] = useState(false);
  const [planError, setPlanError] = useState<unknown>(null);

  const [draft, setDraft] = useState<RecurringDraft | null>(null);
  const [recError, setRecError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const incomeValue = income ?? (plan.data?.income != null ? String(plan.data.income) : '');
  const goalValue = savingsGoal ?? (plan.data?.savingsGoal != null ? String(plan.data.savingsGoal) : '');
  const planDirty = income != null || savingsGoal != null;

  async function savePlan() {
    setPlanBusy(true);
    setPlanError(null);
    try {
      const body: { income?: number; savingsGoal?: number } = {};
      if (income != null && Number(income) > 0) body.income = Number(income);
      if (savingsGoal != null && Number(savingsGoal) > 0) body.savingsGoal = Number(savingsGoal);
      await api.putPlan(body);
      setIncome(null);
      setSavingsGoal(null);
      plan.reload();
    } catch (e) {
      setPlanError(e);
    } finally {
      setPlanBusy(false);
    }
  }

  async function saveRecurring(remove = false) {
    if (!draft) return;
    setBusy(true);
    setRecError(null);
    try {
      if (remove) {
        await api.deleteRecurring(draft.original ?? draft.name);
      } else {
        if (draft.original && draft.original.trim().toLowerCase() !== draft.name.trim().toLowerCase()) {
          await api.deleteRecurring(draft.original);
        }
        await api.putRecurring({
          name: draft.name.trim(),
          amount: Number(draft.amount),
          category: draft.category.trim() || null,
          note: draft.note.trim() || null,
          until: draft.until || null,
        });
      }
      setDraft(null);
      recurring.reload();
    } catch (e) {
      setRecError(e);
    } finally {
      setBusy(false);
    }
  }

  const recurringRow = (r: RecurringItem) => (
    <button
      key={r.name}
      className="row-item"
      onClick={() =>
        setDraft({
          original: r.name,
          name: r.name,
          amount: String(r.amount),
          category: r.category ?? '',
          note: r.note ?? '',
          until: r.until ?? '',
        })
      }
    >
      <div className="main">
        <div className="title">{r.name}</div>
        <div className="sub">
          {r.category ?? 'ללא קטגוריה'}
          {r.until ? ` · עד ${r.until}` : ''}
        </div>
      </div>
      <div className="amount">{shekel(r.amount)}</div>
    </button>
  );

  return (
    <>
      <div className="card">
        <h2>התוכנית החודשית</h2>
        {plan.loading && !plan.data ? (
          <Spinner />
        ) : (
          <>
            <div style={{ marginTop: 10 }}>
              <Field label="הכנסה חודשית נטו (₪)">
                <input type="number" inputMode="numeric" min="0" value={incomeValue} onChange={(e) => setIncome(e.target.value)} />
              </Field>
              <Field label="יעד חיסכון חודשי (₪)">
                <input type="number" inputMode="numeric" min="0" value={goalValue} onChange={(e) => setSavingsGoal(e.target.value)} />
              </Field>
            </div>
            <ErrorNote error={plan.error ?? planError} />
            {planDirty && (
              <button className="btn primary" style={{ width: '100%' }} disabled={planBusy} onClick={savePlan}>
                {planBusy ? 'שומר…' : 'שמירת התוכנית'}
              </button>
            )}
            <p style={{ color: 'var(--muted)', fontSize: 12.5, marginBottom: 0 }}>
              המחזור מתחיל בכל {monthStartDay} בחודש (מוגדר בשרת).
            </p>
          </>
        )}
      </div>

      <div className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h2>הוצאות קבועות ומנויים</h2>
          <button
            style={{ color: 'var(--accent)', padding: '0 4px', display: 'flex' }}
            aria-label="הוספת מנוי"
            onClick={() => setDraft({ name: '', amount: '', category: 'מנויים', note: '', until: '' })}
          >
            <PlusIcon />
          </button>
        </div>
        <ErrorNote error={recurring.error ?? recError} />
        {recurring.loading && !recurring.data ? (
          <Spinner />
        ) : (recurring.data ?? []).length === 0 ? (
          <div className="empty">אין מנויים או תשלומים קבועים</div>
        ) : (
          <div className="rows">{(recurring.data ?? []).map(recurringRow)}</div>
        )}
      </div>

      <div className="card">
        <h2>חיבור</h2>
        <button
          className="btn"
          style={{ width: '100%', marginTop: 10 }}
          onClick={() => {
            clearToken();
            onLogout();
          }}
        >
          התנתקות (מחיקת הטוקן מהמכשיר)
        </button>
      </div>

      {draft && (
        <Sheet title={draft.original ? 'עריכת מנוי' : 'מנוי / תשלום חדש'} onClose={() => setDraft(null)}>
          <Field label="שם">
            <input autoFocus={!draft.original} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          </Field>
          <Field label="סכום חודשי (₪)">
            <input type="number" inputMode="decimal" min="0" value={draft.amount} onChange={(e) => setDraft({ ...draft, amount: e.target.value })} />
          </Field>
          <Field label="קטגוריה קבועה (למשל מנויים / תשלומים)">
            <input value={draft.category} onChange={(e) => setDraft({ ...draft, category: e.target.value })} />
          </Field>
          <Field label="עד חודש (לתשלומים; ריק = ללא סוף)">
            <input type="month" value={draft.until} onChange={(e) => setDraft({ ...draft, until: e.target.value })} />
          </Field>
          <Field label="הערה">
            <input value={draft.note} onChange={(e) => setDraft({ ...draft, note: e.target.value })} />
          </Field>
          <ErrorNote error={recError} />
          <div className="actions">
            {draft.original && (
              <button className="btn danger" disabled={busy} onClick={() => saveRecurring(true)}>
                מחיקה
              </button>
            )}
            <button className="btn primary" disabled={busy || !draft.name.trim() || !(Number(draft.amount) > 0)} onClick={() => saveRecurring()}>
              {busy ? 'שומר…' : 'שמירה'}
            </button>
          </div>
        </Sheet>
      )}
    </>
  );
}
