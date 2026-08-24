import { describe, expect, it } from 'vitest';
import { isBirthdayTitle, isNotableTitle, pickFollowupEvent } from './followups.js';
import type { GcalEvent } from './gcal.js';

function event(overrides: Partial<GcalEvent>): GcalEvent {
  return {
    id: 'e1',
    title: 'רופא שיניים',
    start: new Date('2026-08-02T10:00:00+03:00'),
    end: new Date('2026-08-02T11:00:00+03:00'),
    allDay: false,
    location: null,
    attendees: [],
    ...overrides,
  };
}

describe('isNotableTitle', () => {
  it('matches appointments with an outcome', () => {
    expect(isNotableTitle('רופא שיניים')).toBe(true);
    expect(isNotableTitle('תור לוטרינר')).toBe(true);
    expect(isNotableTitle('ראיון עבודה')).toBe(true);
    expect(isNotableTitle('מבחן תיאוריה')).toBe(true);
  });

  it('ignores routine events', () => {
    expect(isNotableTitle('פגישה עם דנה')).toBe(false);
    expect(isNotableTitle('יום הולדת של אמא')).toBe(false);
    expect(isNotableTitle('כדורגל')).toBe(false);
  });
});

describe('isBirthdayTitle', () => {
  it('matches Hebrew and English birthday titles', () => {
    expect(isBirthdayTitle('יום הולדת לסמי')).toBe(true);
    expect(isBirthdayTitle('יומולדת של אמא')).toBe(true);
    expect(isBirthdayTitle("Sammy's birthday")).toBe(true);
    expect(isBirthdayTitle('Dana bday')).toBe(true);
  });

  it('ignores non-birthday events', () => {
    expect(isBirthdayTitle('רופא שיניים')).toBe(false);
    expect(isBirthdayTitle('פגישה עם דנה')).toBe(false);
  });
});

describe('pickFollowupEvent', () => {
  // Event ended 11:00; "now" 12:30 is inside the 45m–3h ask window.
  const now = new Date('2026-08-02T12:30:00+03:00');
  const never = () => false;

  it('picks a notable event that ended within the window', () => {
    expect(pickFollowupEvent([event({})], now, never)?.id).toBe('e1');
  });

  it('skips events that ended too recently or too long ago', () => {
    const justEnded = event({ end: new Date('2026-08-02T12:15:00+03:00') });
    const stale = event({ end: new Date('2026-08-02T08:00:00+03:00') });
    expect(pickFollowupEvent([justEnded, stale], now, never)).toBeNull();
  });

  it('skips all-day, non-notable, and already-asked events', () => {
    expect(pickFollowupEvent([event({ allDay: true })], now, never)).toBeNull();
    expect(pickFollowupEvent([event({ title: 'כדורגל' })], now, never)).toBeNull();
    expect(pickFollowupEvent([event({})], now, () => true)).toBeNull();
  });

  it('falls back to start + 1h when end is missing', () => {
    expect(pickFollowupEvent([event({ end: null })], now, never)?.id).toBe('e1');
  });

  it('prefers the most recently ended candidate', () => {
    const earlier = event({ id: 'a', end: new Date('2026-08-02T10:30:00+03:00') });
    const later = event({ id: 'b', end: new Date('2026-08-02T11:30:00+03:00') });
    expect(pickFollowupEvent([earlier, later], now, never)?.id).toBe('b');
  });
});
