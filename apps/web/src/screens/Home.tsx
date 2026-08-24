import { api } from '../api';
import { shekel } from '../format';
import { ErrorNote, Meter, Spinner, useLoad } from '../components/ui';

export function Home({ onGoToSettings }: { onGoToSettings: () => void }) {
  const { data, error, loading } = useLoad(() => api.overview(), []);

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
  const planned = s.income - s.savingsGoal;

  return (
    <>
      <div className="card hero">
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
      </div>

      <div className="tiles">
        <div className="tile">
          <div className="label">נותר להוצאה חופשית</div>
          <div className="value" style={s.discretionaryRemaining < 0 ? { color: 'var(--critical)' } : undefined}>
            {shekel(s.discretionaryRemaining)}
          </div>
          <div className="sub">מתוך {shekel(s.discretionaryBudget)}</div>
        </div>
        <div className="tile">
          <div className="label">הוצאה חופשית עד כה</div>
          <div className="value">{shekel(s.discretionarySpent)}</div>
        </div>
        <div className="tile">
          <div className="label">צפי סוף חודש</div>
          <div className="value">{shekel(s.projectedMonthEnd)}</div>
          <div className="sub">היעד: עד {shekel(planned)}</div>
        </div>
        <div className="tile">
          <div className="label">הכנסה החודש</div>
          <div className="value">{shekel(s.income)}</div>
          {s.extraIncome > 0 && <div className="sub">כולל {shekel(s.extraIncome)} נוספים</div>}
        </div>
      </div>

      <div className="card">
        <h2>הוצאות קבועות</h2>
        <div className="meter-row">
          <div className="top">
            <span className="name">שולם בפועל</span>
            <span className="nums">
              {shekel(s.actualFixed)} מתוך {shekel(s.committedFixed)} צפוי
            </span>
          </div>
          <Meter pct={s.committedFixed > 0 ? Math.round((s.actualFixed / s.committedFixed) * 100) : null} />
        </div>
        <div className="sub" style={{ color: 'var(--muted)', fontSize: 12.5 }}>
          יעד חיסכון: {shekel(s.savingsGoal)} בחודש
        </div>
      </div>
    </>
  );
}
