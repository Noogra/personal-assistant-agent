import { describe, expect, it } from 'vitest';
import { isEmailAlertHour, jerusalemWeekday, minutesSinceWallClock, shiftMonthStart } from './scheduler.js';
import { parseEmailAlert } from './proactive.js';

// August 2026, Israel daylight time (+03:00).
const at = (iso: string) => new Date(iso);

describe('minutesSinceWallClock', () => {
  it('is 0 exactly at the wall-clock time', () => {
    expect(minutesSinceWallClock(at('2026-08-03T21:00:00+03:00'), '21:00', 120)).toBe(0);
  });

  it('counts minutes inside the grace window', () => {
    expect(minutesSinceWallClock(at('2026-08-03T21:45:00+03:00'), '21:00', 120)).toBe(45);
  });

  it('is null before the time and after the grace window', () => {
    expect(minutesSinceWallClock(at('2026-08-03T20:59:00+03:00'), '21:00', 120)).toBeNull();
    expect(minutesSinceWallClock(at('2026-08-03T23:01:00+03:00'), '21:00', 120)).toBeNull();
  });
});

describe('jerusalemWeekday', () => {
  it('maps Jerusalem calendar days to 0=Sunday…6=Saturday', () => {
    expect(jerusalemWeekday(at('2026-08-02T12:00:00+03:00'))).toBe(0); // Sunday
    expect(jerusalemWeekday(at('2026-08-07T12:00:00+03:00'))).toBe(5); // Friday
    expect(jerusalemWeekday(at('2026-08-08T12:00:00+03:00'))).toBe(6); // Saturday
  });

  it('uses the Jerusalem day even when UTC has already rolled over', () => {
    // 23:30 Saturday in Jerusalem is 20:30 UTC — still Saturday locally.
    expect(jerusalemWeekday(at('2026-08-08T23:30:00+03:00'))).toBe(6);
  });
});

describe('shiftMonthStart', () => {
  it('moves whole months, crossing year boundaries', () => {
    expect(shiftMonthStart('2026-08-01', -1)).toBe('2026-07-01');
    expect(shiftMonthStart('2026-01-01', -1)).toBe('2025-12-01');
    expect(shiftMonthStart('2026-01-01', -2)).toBe('2025-11-01');
    expect(shiftMonthStart('2025-12-01', 1)).toBe('2026-01-01');
  });

  it('keeps a mid-month cycle start day', () => {
    expect(shiftMonthStart('2026-08-10', -1)).toBe('2026-07-10');
    expect(shiftMonthStart('2026-01-10', -1)).toBe('2025-12-10');
  });
});

describe('isEmailAlertHour', () => {
  it('is true during the day and false at night (Jerusalem wall clock)', () => {
    expect(isEmailAlertHour(at('2026-08-03T08:00:00+03:00'))).toBe(true);
    expect(isEmailAlertHour(at('2026-08-03T21:59:00+03:00'))).toBe(true);
    expect(isEmailAlertHour(at('2026-08-03T22:00:00+03:00'))).toBe(false);
    expect(isEmailAlertHour(at('2026-08-03T03:00:00+03:00'))).toBe(false);
  });
});

describe('parseEmailAlert', () => {
  const candidates = [
    { id: 'a', from: 'x', subject: 's', dateIso: '', snippet: '' },
    { id: 'b', from: 'y', subject: 't', dateIso: '', snippet: '' },
  ];

  it('returns null on SKIP or empty output', () => {
    expect(parseEmailAlert('SKIP', candidates)).toBeNull();
    expect(parseEmailAlert('  ', candidates)).toBeNull();
  });

  it('splits the lines into tiers and picks up the offer', () => {
    const parsed = parseEmailAlert(
      'URGENT|a|בנק · חיוב ₪120 יורד היום\nLATER|b|חברת חשמל · חשבונית לחודש\nOFFER|רוצה שאוסיף להוצאות? ₪120 על בנק',
      candidates,
    );
    expect(parsed).toEqual({
      items: [
        { id: 'a', tier: 'urgent', line: 'בנק · חיוב ₪120 יורד היום' },
        { id: 'b', tier: 'later', line: 'חברת חשמל · חשבונית לחודש' },
      ],
      offer: 'רוצה שאוסיף להוצאות? ₪120 על בנק',
    });
  });

  it('drops unknown ids, duplicates and unparseable lines', () => {
    const parsed = parseEmailAlert(
      'URGENT|zzz|לא מוכר\nLATER|a|ראשון\nURGENT|a|כפול\nגיבריש בלי צינורות\nLATER|b|',
      candidates,
    );
    expect(parsed).toEqual({
      items: [{ id: 'a', tier: 'later', line: 'ראשון' }],
      offer: null,
    });
  });

  it('never manufactures an interrupt from an unrecognized tier', () => {
    const parsed = parseEmailAlert('MAYBE|a|מי יודע', candidates);
    expect(parsed).toBeNull();
  });

  it('returns null when no line names a known email', () => {
    expect(parseEmailAlert('OFFER|רוצה שאוסיף?', candidates)).toBeNull();
  });
});
