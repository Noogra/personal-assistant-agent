// Formatting helpers — Hebrew locale, shekels, cycle math mirrored from the
// server's financeCycleRange (finance.ts) for client-side cycle paging.

const ils = new Intl.NumberFormat('he-IL', {
  style: 'currency',
  currency: 'ILS',
  maximumFractionDigits: 0,
});
const ilsExact = new Intl.NumberFormat('he-IL', {
  style: 'currency',
  currency: 'ILS',
  maximumFractionDigits: 2,
  minimumFractionDigits: 0,
});

export function shekel(n: number): string {
  return Number.isInteger(n) ? ils.format(n) : ilsExact.format(n);
}

export function todayIso(): string {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jerusalem',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return fmt.format(new Date());
}

const pad2 = (n: number) => String(n).padStart(2, '0');

// Same cycle math as the server: startDay-to-startDay, offset in cycles
// (0 = current, -1 = previous).
export function cycleRange(startDay: number, offset: number): { fromIso: string; toIso: string } {
  const [y, m, d] = todayIso().split('-').map(Number);
  const start = y! * 12 + (m! - 1) - (d! < startDay ? 1 : 0) + offset;
  const iso = (total: number) => `${Math.floor(total / 12)}-${pad2((total % 12) + 1)}-${pad2(startDay)}`;
  return { fromIso: iso(start), toIso: iso(start + 1) };
}

export function cycleLabel(fromIso: string): string {
  const [y, m] = fromIso.split('-').map(Number);
  const name = new Intl.DateTimeFormat('he-IL', { month: 'long' }).format(new Date(y!, m! - 1, 1));
  return `${name} ${y}`;
}

export function hebrewDate(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  const date = new Date(y!, m! - 1, d!);
  const weekday = new Intl.DateTimeFormat('he-IL', { weekday: 'long' }).format(date);
  return `${weekday}, ${d}.${m}`;
}
