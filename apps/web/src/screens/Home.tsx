import { useState } from 'react';
import { api } from '../api';
import { hebrewDate, shekel } from '../format';
import type { FinanceStatus } from '../types';
import { ErrorNote, Meter, Sheet, Spinner, useLoad } from '../components/ui';

type InfoKey = 'safe' | 'remaining' | 'spent' | 'projected' | 'income' | 'fixed';

function Line({ label, value }: { label: string; value: string }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, padding: '7px 0', borderBottom: '1px solid var(--hairline)' }}>
      <span style={{ color: 'var(--ink-2)', fontSize: 13.5 }}>{label}</span>
      <span style={{ fontSize: 13.5, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>{value}</span>
    </div>
  );
}

function Explain({ children }: { children: string }) {
  return <p style={{ color: 'var(--muted)', fontSize: 13, lineHeight: 1.55, margin: '12px 0 0' }}>{children}</p>;
}

// The discretionary expenses behind the "spent so far" figure — everything
// logged this cycle outside the fixed categories, newest first.
function SpentDetail({ s, fixedCategories }: { s: FinanceStatus; fixedCategories: string[] }) {
  const fixedSet = new Set(fixedCategories.map((c) => c.trim().toLowerCase()));
  const { data, error, loading } = useLoad(() => api.listExpenses({}), []);
  if (loading && !data) return <Spinner />;
  if (error) return <ErrorNote error={error} />;
  const items = (data ?? [])
    .filter((e) => !fixedSet.has((e.category ?? '').trim().toLowerCase()))
    .sort((a, b) => b.date.localeCompare(a.date) || b.row - a.row);
  return (
    <>
      <Line label="הוצאה חופשית עד כה" value={shekel(s.discretionarySpent)} />
      <Line label={`יום ${s.dayOfCycle} מתוך ${s.cycleDays}`} value={`${Math.round((s.dayOfCycle / s.cycleDays) * 100)}% מהמחזור`} />
      {items.length === 0 ? (
        <p style={{ color: 'var(--muted)', fontSize: 13, margin: '8px 0 0' }}>לא נרשמו הוצאות חופשיות במחזור הזה</p>
      ) : (
        <div className="rows" style={{ marginTop: 4 }}>
          {items.map((e) => (
            <div key={`${e.row}-${e.addedAt ?? ''}`} className="row-item">
              <div className="main">
                <div className="title">{e.description ?? e.category ?? 'הוצאה'}</div>
                <div className="sub">
                  {hebrewDate(e.date)}
                  {e.category ? ` · ${e.category}` : ''}
                </div>
              </div>
              <div className="amount">{shekel(e.amount)}</div>
            </div>
          ))}
        </div>
      )}
      <Explain>
        הוצאות בקטגוריות קבועות (כמו דלק תחת קטנוע) לא נספרות כאן — הן חלק מהקבועות.
      </Explain>
    </>
  );
}

// What each home box means, with the numbers behind it. The user taps a box
// to understand where the figure comes from.
function InfoSheet({
  k,
  s,
  fixedCategories,
  onGoToExpenses,
  onClose,
}: {
  k: InfoKey;
  s: FinanceStatus;
  fixedCategories: string[];
  onGoToExpenses: () => void;
  onClose: () => void;
}) {
  const actualIncome = s.salaryLogged + s.extraIncome;
  const body = {
    safe: (
      <>
        <Line label="נותר להוצאה חופשית" value={shekel(s.discretionaryRemaining)} />
        <Line label="ימים שנשארו במחזור (כולל היום)" value={String(s.daysLeft)} />
        <Line label={`${shekel(s.discretionaryRemaining)} ÷ ${s.daysLeft} ימים`} value={shekel(s.safeToSpendToday)} />
        <Explain>
          מה שנשאר לך להוצאות משתנות, מחולק שווה בשווה על הימים שנותרו עד סוף המחזור. אם תוציא היום יותר — הסכום היומי של מחר יקטן, ולהפך. הקבועות כבר לא כאן — הן ירדו מראש.
        </Explain>
      </>
    ),
    remaining: (
      <>
        <Line label="הכנסה לתקציב" value={shekel(s.income)} />
        <Line label="− יעד חיסכון" value={shekel(s.savingsGoal)} />
        <Line label="− הוצאות קבועות (משולמות מראש)" value={shekel(s.committedFixed)} />
        <Line label="= תקציב חופשי לחודש" value={shekel(s.discretionaryBudget)} />
        <Line label="− הוצאה חופשית עד כה" value={shekel(s.discretionarySpent)} />
        <Line label="= נותר" value={shekel(s.discretionaryRemaining)} />
        <Explain>
          זה הכסף הפנוי באמת: אחרי שהחיסכון והקבועות שמורים בצד, זה מה שנשאר לסופר, בילויים, דלק וכל השאר עד סוף המחזור.
        </Explain>
      </>
    ),
    spent: <SpentDetail s={s} fixedCategories={fixedCategories} />,
    projected: (
      <>
        <Line label="קבועות (משולמות מראש)" value={shekel(s.committedFixed)} />
        <Line label="הוצאה חופשית עד כה" value={shekel(s.discretionarySpent)} />
        <Line label={`בקצב הזה עד סוף המחזור (יום ${s.dayOfCycle}/${s.cycleDays})`} value={shekel(s.projectedMonthEnd - s.committedFixed)} />
        <Line label="= צפי הוצאה כוללת לסוף החודש" value={shekel(s.projectedMonthEnd)} />
        <Line label="היעד (הכנסה − חיסכון)" value={shekel(s.income - s.savingsGoal)} />
        <Explain>
          תחזית: אם תמשיך להוציא באותו קצב יומי, זו סך ההוצאה שתגיע אליה בסוף המחזור — קבועות ועוד ההוצאה החופשית בקצב הנוכחי. כשהצפי מעל היעד, החיסכון החודשי בסכנה; כל יום חסכוני מוריד את הצפי.
        </Explain>
      </>
    ),
    income: (
      <>
        <Line label="משכורת שנכנסה" value={shekel(s.salaryLogged)} />
        <Line label="הכנסות נוספות שנכנסו" value={shekel(s.extraIncome)} />
        <Line label="= נכנס בפועל" value={shekel(actualIncome)} />
        <Line label="משכורת מתוכננת" value={shekel(s.plannedIncome)} />
        <Line label="הכנסה לחישוב התקציב" value={shekel(s.income)} />
        <Explain>
          הקוביה מציגה מה שנכנס בפועל. התקציב עצמו מחושב אופטימית: כל עוד המשכורת לא נכנסה, הוא סומך על המתוכננת (9,000) — וכשהיא נכנסת, הגבוהה מביניהן קובעת. הכנסות נוספות (וולט, בונוסים) תמיד מתווספות מעל.
        </Explain>
      </>
    ),
    fixed: (
      <>
        <Line label="צפי הקבועות" value={shekel(s.expectedFixed)} />
        <Line label="מזה בפועל מעל הצפי" value={shekel(s.committedFixed - s.expectedFixed)} />
        <Line label="= ירד מהתקציב" value={shekel(s.committedFixed)} />
        <Explain>
          כל המנויים, החיובים האוטומטיים וההערכות (כמו בית) — נחשבים כמשולמים מראש ויורדים מהתקציב מהיום הראשון של המחזור. אם חיוב אמיתי יוצא גבוה מהצפי, ההפרש מתווסף אוטומטית.
        </Explain>
      </>
    ),
  }[k];
  const title = {
    safe: 'בטוח להוציא היום',
    remaining: 'נותר להוצאה חופשית',
    spent: 'הוצאה חופשית עד כה',
    projected: 'צפי סוף חודש',
    income: 'הכנסות החודש',
    fixed: 'הוצאות קבועות',
  }[k];
  return (
    <Sheet title={title} onClose={onClose}>
      {body}
      <div className="actions">
        {k === 'spent' && (
          <button
            className="btn"
            onClick={() => {
              onClose();
              onGoToExpenses();
            }}
          >
            לכל ההוצאות
          </button>
        )}
        <button className="btn primary" onClick={onClose}>
          סגירה
        </button>
      </div>
    </Sheet>
  );
}

export function Home({ onGoToSettings, onGoToExpenses }: { onGoToSettings: () => void; onGoToExpenses: () => void }) {
  const { data, error, loading } = useLoad(() => api.overview(), []);
  const [info, setInfo] = useState<InfoKey | null>(null);

  if (loading && !data) return <Spinner />;
  if (error) return <ErrorNote error={error} />;
  if (!data) return null;

  const s = data.status;
  if (!s) {
    return (
      <div className="card" style={{ textAlign: 'center' }}>
        <p style={{ color: 'var(--ink-2)' }}>אין עדיין תוכנית פיננסית — צריך להגדיר הכנסה חודשית.</p>
        <button className="btn primary" style={{ marginTop: 8 }} onClick={onGoToSettings}>
          להגדרות
        </button>
      </div>
    );
  }

  const cyclePct = Math.round((s.dayOfCycle / s.cycleDays) * 100);
  const actualIncome = s.salaryLogged + s.extraIncome;

  return (
    <>
      <button className="card hero" style={{ width: '100%' }} onClick={() => setInfo('safe')}>
        <div className="label">בטוח להוציא היום</div>
        <div className="value">{shekel(s.safeToSpendToday)}</div>
        <div className="sub">
          יום {s.dayOfCycle} מתוך {s.cycleDays} במחזור · נשארו {s.daysLeft} ימים
        </div>
        <div style={{ marginTop: 14 }}>
          <Meter pct={cyclePct} />
        </div>
        <div style={{ marginTop: 14 }}>
          {s.overBudget ? (
            <span className="badge bad">⚠︎ חריגה מהתקציב החופשי</span>
          ) : s.savingsOnTrack ? (
            <span className="badge good">✓ החיסכון בכיוון</span>
          ) : (
            <span className="badge bad">✗ החיסכון לא בכיוון</span>
          )}
        </div>
      </button>

      <div className="tiles">
        <button className="tile" style={{ textAlign: 'start' }} onClick={() => setInfo('remaining')}>
          <div className="label">נותר להוצאה חופשית</div>
          <div className="value" style={s.discretionaryRemaining < 0 ? { color: 'var(--critical)' } : undefined}>
            {shekel(s.discretionaryRemaining)}
          </div>
          <div className="sub">מתוך {shekel(s.discretionaryBudget)}</div>
        </button>
        <button className="tile" style={{ textAlign: 'start' }} onClick={() => setInfo('spent')}>
          <div className="label">הוצאה חופשית עד כה</div>
          <div className="value">{shekel(s.discretionarySpent)}</div>
        </button>
        <button className="tile" style={{ textAlign: 'start' }} onClick={() => setInfo('projected')}>
          <div className="label">צפי סוף חודש</div>
          <div className="value">{shekel(s.projectedMonthEnd)}</div>
          <div className="sub">היעד: עד {shekel(s.income - s.savingsGoal)}</div>
        </button>
        <button className="tile" style={{ textAlign: 'start' }} onClick={() => setInfo('income')}>
          <div className="label">נכנס החודש</div>
          <div className="value">{shekel(actualIncome)}</div>
          <div className="sub">
            {s.salaryLogged > 0 ? `כולל משכורת ${shekel(s.salaryLogged)}` : `משכורת מתוכננת: ${shekel(s.plannedIncome)}`}
          </div>
        </button>
      </div>

      <button className="card" style={{ width: '100%', textAlign: 'start' }} onClick={() => setInfo('fixed')}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
          <h2>הוצאות קבועות החודש</h2>
          <span style={{ fontWeight: 600, fontSize: 17, fontVariantNumeric: 'tabular-nums' }}>
            {shekel(s.committedFixed)}
          </span>
        </div>
        <div className="sub" style={{ color: 'var(--muted)', fontSize: 12.5, marginTop: 4 }}>
          מחושבות כמשולמות מראש
          {s.committedFixed > s.expectedFixed && (
            <> · כולל {shekel(s.committedFixed - s.expectedFixed)} מעל הצפי</>
          )}
        </div>
        <div className="sub" style={{ color: 'var(--muted)', fontSize: 12.5, marginTop: 2 }}>
          יעד חיסכון: {shekel(s.savingsGoal)} בחודש
        </div>
      </button>

      {info && (
        <InfoSheet
          k={info}
          s={s}
          fixedCategories={data.budgets.filter((b) => b.fixed).map((b) => b.category)}
          onGoToExpenses={onGoToExpenses}
          onClose={() => setInfo(null)}
        />
      )}
    </>
  );
}
