import { useEffect, useState } from 'react';
import { adoptTokenFromUrl, api, getToken, setToken } from './api';
import { ErrorNote, Spinner, useLoad } from './components/ui';
import { ChartIcon, BanknoteIcon, HomeIcon, ReceiptIcon, SlidersIcon } from './components/icons';
import { Home } from './screens/Home';
import { Expenses } from './screens/Expenses';
import { Incomes } from './screens/Incomes';
import { Budgets } from './screens/Budgets';
import { Settings } from './screens/Settings';

adoptTokenFromUrl();

type Tab = 'home' | 'expenses' | 'incomes' | 'budgets' | 'settings';

const TABS: { id: Tab; label: string; icon: () => JSX.Element }[] = [
  { id: 'home', label: 'בית', icon: HomeIcon },
  { id: 'expenses', label: 'הוצאות', icon: ReceiptIcon },
  { id: 'incomes', label: 'הכנסות', icon: BanknoteIcon },
  { id: 'budgets', label: 'תקציבים', icon: ChartIcon },
  { id: 'settings', label: 'הגדרות', icon: SlidersIcon },
];

function TokenGate({ onDone }: { onDone: () => void }) {
  const [value, setValue] = useState('');
  return (
    <div className="gate">
      <h1>כספים</h1>
      <p>כדי להתחבר, הדבק כאן את הטוקן הסודי של הדשבורד (נשמר במכשיר הזה בלבד).</p>
      <input
        type="password"
        placeholder="טוקן"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        autoFocus
        dir="ltr"
      />
      <button
        className="btn primary"
        disabled={value.trim().length < 24}
        onClick={() => {
          setToken(value);
          onDone();
        }}
      >
        התחברות
      </button>
    </div>
  );
}

export function App() {
  const [authed, setAuthed] = useState(() => !!getToken());
  const [tab, setTab] = useState<Tab>('home');

  useEffect(() => {
    const onAuthError = () => setAuthed(false);
    window.addEventListener('dashboard-auth-error', onAuthError);
    return () => window.removeEventListener('dashboard-auth-error', onAuthError);
  }, []);

  // One shared overview fetch for cross-screen facts (categories, cycle day).
  // Home makes its own call; the server's short cache collapses the reads.
  const shared = useLoad(() => api.overview(), [authed]);

  if (!authed) return <TokenGate onDone={() => setAuthed(true)} />;

  const monthStartDay = shared.data?.monthStartDay ?? 1;
  const categories = shared.data?.categories ?? [];

  return (
    <>
      {tab === 'home' && <Home onGoToSettings={() => setTab('settings')} onGoToExpenses={() => setTab('expenses')} />}
      {tab === 'expenses' &&
        (shared.data ? <Expenses monthStartDay={monthStartDay} categories={categories} recurring={shared.data.recurring} /> : shared.error ? <ErrorNote error={shared.error} /> : <Spinner />)}
      {tab === 'incomes' && (shared.data ? <Incomes monthStartDay={monthStartDay} /> : shared.error ? <ErrorNote error={shared.error} /> : <Spinner />)}
      {tab === 'budgets' && <Budgets recurring={shared.data?.recurring ?? []} />}
      {tab === 'settings' && <Settings monthStartDay={monthStartDay} onLogout={() => setAuthed(false)} />}

      <nav className="tabbar">
        {TABS.map((t) => (
          <button key={t.id} className={tab === t.id ? 'on' : ''} onClick={() => setTab(t.id)} aria-label={t.label}>
            <t.icon />
            {t.label}
          </button>
        ))}
      </nav>
    </>
  );
}
