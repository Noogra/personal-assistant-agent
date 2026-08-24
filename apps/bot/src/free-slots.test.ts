import { describe, expect, it } from 'vitest';
import { findFreeSlots } from './free-slots.js';
import type { GcalEvent } from './gcal.js';

// August 2026 → Israel daylight time, +03:00.
function event(startIso: string, endIso: string | null, allDay = false): GcalEvent {
  return {
    id: `ev-${startIso}`,
    title: 'אירוע',
    start: new Date(startIso),
    end: endIso ? new Date(endIso) : null,
    allDay,
    location: null,
    attendees: [],
  };
}

const DAY_FROM = '2026-08-03T00:00:00+03:00';
const DAY_TO = '2026-08-04T00:00:00+03:00';

describe('findFreeSlots', () => {
  it('returns the whole waking window on an empty day', () => {
    const slots = findFreeSlots({
      events: [],
      fromIso: DAY_FROM,
      toIso: DAY_TO,
      durationMinutes: 60,
    });
    expect(slots).toHaveLength(1);
    expect(slots[0]?.startIso).toBe('2026-08-03T08:00:00+03:00');
    expect(slots[0]?.endIso).toBe('2026-08-03T22:00:00+03:00');
    expect(slots[0]?.minutes).toBe(14 * 60);
  });

  it('finds gaps around events and merges back-to-back busy blocks', () => {
    const slots = findFreeSlots({
      events: [
        event('2026-08-03T10:00:00+03:00', '2026-08-03T11:00:00+03:00'),
        event('2026-08-03T11:00:00+03:00', '2026-08-03T12:30:00+03:00'), // back-to-back
        event('2026-08-03T16:00:00+03:00', '2026-08-03T17:00:00+03:00'),
      ],
      fromIso: DAY_FROM,
      toIso: DAY_TO,
      durationMinutes: 60,
    });
    expect(slots.map((s) => [s.startIso, s.endIso])).toEqual([
      ['2026-08-03T08:00:00+03:00', '2026-08-03T10:00:00+03:00'],
      ['2026-08-03T12:30:00+03:00', '2026-08-03T16:00:00+03:00'],
      ['2026-08-03T17:00:00+03:00', '2026-08-03T22:00:00+03:00'],
    ]);
  });

  it('drops gaps shorter than the requested duration', () => {
    const slots = findFreeSlots({
      events: [event('2026-08-03T08:30:00+03:00', '2026-08-03T21:00:00+03:00')],
      fromIso: DAY_FROM,
      toIso: DAY_TO,
      durationMinutes: 60,
    });
    // 08:00–08:30 and 21:00–22:00 exist, but only the latter fits 60m.
    expect(slots).toHaveLength(1);
    expect(slots[0]?.startIso).toBe('2026-08-03T21:00:00+03:00');
  });

  it('ignores all-day events', () => {
    const slots = findFreeSlots({
      events: [event('2026-08-03T00:00:00+03:00', '2026-08-04T00:00:00+03:00', true)],
      fromIso: DAY_FROM,
      toIso: DAY_TO,
      durationMinutes: 60,
    });
    expect(slots).toHaveLength(1);
  });

  it('clamps to the requested range when it starts mid-day', () => {
    const slots = findFreeSlots({
      events: [],
      fromIso: '2026-08-03T19:00:00+03:00',
      toIso: DAY_TO,
      durationMinutes: 30,
    });
    expect(slots).toHaveLength(1);
    expect(slots[0]?.startIso).toBe('2026-08-03T19:00:00+03:00');
    expect(slots[0]?.endIso).toBe('2026-08-03T22:00:00+03:00');
  });

  it('handles overlapping events as one busy block', () => {
    const slots = findFreeSlots({
      events: [
        event('2026-08-03T09:00:00+03:00', '2026-08-03T12:00:00+03:00'),
        event('2026-08-03T10:00:00+03:00', '2026-08-03T13:00:00+03:00'),
      ],
      fromIso: DAY_FROM,
      toIso: DAY_TO,
      durationMinutes: 120,
    });
    expect(slots.map((s) => [s.startIso, s.endIso])).toEqual([
      ['2026-08-03T13:00:00+03:00', '2026-08-03T22:00:00+03:00'],
    ]);
  });

  it('defaults a missing event end to one hour', () => {
    const slots = findFreeSlots({
      events: [event('2026-08-03T08:00:00+03:00', null)],
      fromIso: DAY_FROM,
      toIso: DAY_TO,
      durationMinutes: 60,
    });
    expect(slots[0]?.startIso).toBe('2026-08-03T09:00:00+03:00');
  });

  it('spans multiple days with a per-day waking window', () => {
    const slots = findFreeSlots({
      events: [event('2026-08-03T08:00:00+03:00', '2026-08-03T22:00:00+03:00')],
      fromIso: DAY_FROM,
      toIso: '2026-08-05T00:00:00+03:00',
      durationMinutes: 60,
    });
    // Day 1 fully busy; day 2 fully free.
    expect(slots).toHaveLength(1);
    expect(slots[0]?.startIso).toBe('2026-08-04T08:00:00+03:00');
    expect(slots[0]?.endIso).toBe('2026-08-04T22:00:00+03:00');
  });

  it('returns [] for an inverted range or non-positive duration', () => {
    expect(
      findFreeSlots({ events: [], fromIso: DAY_TO, toIso: DAY_FROM, durationMinutes: 60 }),
    ).toEqual([]);
    expect(
      findFreeSlots({ events: [], fromIso: DAY_FROM, toIso: DAY_TO, durationMinutes: 0 }),
    ).toEqual([]);
  });
});
