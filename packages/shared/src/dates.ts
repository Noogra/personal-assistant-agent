// Date helpers. The runtime is configured with TZ=Asia/Jerusalem so JS Date
// methods reflect Jerusalem local time. Postgres stores timestamptz in UTC and
// converts on read — we never persist a wall-clock string.

const JERUSALEM = 'Asia/Jerusalem';

const DATE_FORMATTER = new Intl.DateTimeFormat('he-IL', {
  timeZone: JERUSALEM,
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
});

const TIME_FORMATTER = new Intl.DateTimeFormat('he-IL', {
  timeZone: JERUSALEM,
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

const ISO_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: JERUSALEM,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function nowJerusalem(): Date {
  return new Date();
}

// "YYYY-MM-DD" for the Jerusalem calendar day of the given instant.
export function isoDateInJerusalem(d: Date = new Date()): string {
  return ISO_DATE_FORMATTER.format(d);
}

export function formatHebrewTime(d: Date): string {
  return TIME_FORMATTER.format(d);
}

const WEEKDAY_FORMATTER = new Intl.DateTimeFormat('he-IL', {
  timeZone: JERUSALEM,
  weekday: 'long',
});

// Hebrew weekday name ("יום שישי", "שבת") of the given instant in Jerusalem time.
export function hebrewWeekday(d: Date): string {
  return WEEKDAY_FORMATTER.format(d);
}

const DAY_DATE_FORMATTER = new Intl.DateTimeFormat('he-IL', {
  timeZone: JERUSALEM,
  weekday: 'long',
  day: 'numeric',
  month: 'numeric',
});

// Hebrew weekday plus short date ("יום חמישי, 6.8") in Jerusalem time.
export function formatHebrewDayDate(d: Date): string {
  return DAY_DATE_FORMATTER.format(d);
}

// Pretty Hebrew date, with relative shortcut for ±1 day.
export function formatHebrewDateRelative(d: Date, now: Date = new Date()): string {
  const dDay = isoDateInJerusalem(d);
  const today = isoDateInJerusalem(now);
  const tomorrow = isoDateInJerusalem(new Date(now.getTime() + 24 * 60 * 60 * 1000));
  const yesterday = isoDateInJerusalem(new Date(now.getTime() - 24 * 60 * 60 * 1000));

  if (dDay === today) return 'היום';
  if (dDay === tomorrow) return 'מחר';
  if (dDay === yesterday) return 'אתמול';
  return DATE_FORMATTER.format(d);
}

export function formatHebrewDateTimeRelative(d: Date, now: Date = new Date()): string {
  return `${formatHebrewDateRelative(d, now)} ${formatHebrewTime(d)}`;
}

// Bounds for "this month" in Jerusalem time, returned as ISO strings the DB can compare.
export function currentMonthRange(now: Date = new Date()): { fromIso: string; toIso: string } {
  const isoToday = isoDateInJerusalem(now);
  const [y, m] = isoToday.split('-');
  const fromIso = `${y}-${m}-01`;

  const yearNum = Number(y);
  const monthNum = Number(m);
  const nextMonth = monthNum === 12 ? 1 : monthNum + 1;
  const nextYear = monthNum === 12 ? yearNum + 1 : yearNum;
  const toIso = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`;
  return { fromIso, toIso };
}

// Wall-clock parts of `d` in Jerusalem time, used to build an ISO string
// with the *current* Jerusalem UTC offset (handles DST automatically).
const ISO_DATETIME_PARTS_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: JERUSALEM,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

// Format an instant as a full ISO 8601 string in Jerusalem local time
// (e.g. "2026-05-20T00:15:00+03:00"). Unlike Date.toISOString(), this
// returns the actual local wall-clock plus the correct offset for DST.
export function nowIsoInJerusalem(d: Date = new Date()): string {
  const parts = ISO_DATETIME_PARTS_FORMATTER.formatToParts(d);
  const get = (t: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === t)?.value ?? '';
  const y = get('year');
  const mo = get('month');
  const da = get('day');
  let hh = get('hour');
  if (hh === '24') hh = '00'; // some runtimes use 24:00 for midnight
  const mm = get('minute');
  const ss = get('second');

  // Offset = (wall-clock interpreted as UTC) − (actual instant).
  const asIfUtc = Date.UTC(+y, +mo - 1, +da, +hh, +mm, +ss);
  const offsetMin = Math.round((asIfUtc - d.getTime()) / 60000);
  const sign = offsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  const oh = String(Math.floor(absMin / 60)).padStart(2, '0');
  const om = String(absMin % 60).padStart(2, '0');

  return `${y}-${mo}-${da}T${hh}:${mm}:${ss}${sign}${oh}:${om}`;
}
