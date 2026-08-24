// Free-slot search — pure gap-finding over a list of calendar events, so the
// agent can answer "מתי אני פנוי?" and chain into creating an event. No I/O:
// the caller fetches events via GoogleCalendar.listEvents and passes them in.

import { isoDateInJerusalem, nowIsoInJerusalem } from '@personal-assistant/shared';
import type { GcalEvent } from './gcal.js';

export interface FreeSlot {
  startIso: string;
  endIso: string;
  minutes: number;
}

export interface FindFreeSlotsOptions {
  events: GcalEvent[];
  fromIso: string;
  toIso: string;
  durationMinutes: number;
  // Waking-hours clamp, Jerusalem wall clock. Slots never start before
  // dayStartHour or end after dayEndHour.
  dayStartHour?: number;
  dayEndHour?: number;
}

const DEFAULT_DAY_START = 8;
const DEFAULT_DAY_END = 22;
const HOUR_MS = 60 * 60 * 1000;

const HOUR_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Jerusalem',
  hour: 'numeric',
  hourCycle: 'h23',
});

function jerusalemHourOf(d: Date): number {
  return Number(HOUR_FORMATTER.format(d));
}

// The instant at `hour`:00 Jerusalem wall clock on the given calendar day.
// Israel is +02:00 or +03:00 depending on DST — try both and keep the one
// that round-trips.
function jerusalemInstant(dayIso: string, hour: number): Date {
  const hh = String(hour).padStart(2, '0');
  for (const offset of ['+03:00', '+02:00']) {
    const d = new Date(`${dayIso}T${hh}:00:00${offset}`);
    if (isoDateInJerusalem(d) === dayIso && jerusalemHourOf(d) === hour) return d;
  }
  return new Date(`${dayIso}T${hh}:00:00+02:00`);
}

export function findFreeSlots(opts: FindFreeSlotsOptions): FreeSlot[] {
  const fromMs = new Date(opts.fromIso).getTime();
  const toMs = new Date(opts.toIso).getTime();
  const durationMs = opts.durationMinutes * 60 * 1000;
  const dayStart = opts.dayStartHour ?? DEFAULT_DAY_START;
  const dayEnd = opts.dayEndHour ?? DEFAULT_DAY_END;
  if (!(fromMs < toMs) || durationMs <= 0) return [];

  // Busy intervals: timed events only (all-day events don't block hours),
  // sorted and merged so overlapping events count once.
  const busy = opts.events
    .filter((e) => !e.allDay)
    .map((e) => ({
      start: e.start.getTime(),
      end: (e.end ?? new Date(e.start.getTime() + HOUR_MS)).getTime(),
    }))
    .sort((a, b) => a.start - b.start);
  const merged: { start: number; end: number }[] = [];
  for (const b of busy) {
    const last = merged[merged.length - 1];
    if (last && b.start <= last.end) last.end = Math.max(last.end, b.end);
    else merged.push({ ...b });
  }

  const slots: FreeSlot[] = [];
  const lastDay = isoDateInJerusalem(new Date(toMs));
  let cursor = new Date(fromMs);

  for (;;) {
    const dayIso = isoDateInJerusalem(cursor);
    const windowStart = Math.max(fromMs, jerusalemInstant(dayIso, dayStart).getTime());
    const windowEnd = Math.min(toMs, jerusalemInstant(dayIso, dayEnd).getTime());

    if (windowStart < windowEnd) {
      let free = windowStart;
      for (const b of merged) {
        if (b.end <= free) continue;
        if (b.start >= windowEnd) break;
        if (b.start - free >= durationMs) pushSlot(slots, free, b.start);
        free = Math.max(free, b.end);
      }
      if (windowEnd - free >= durationMs) pushSlot(slots, free, windowEnd);
    }

    if (dayIso === lastDay) break;
    // Noon + 24h always lands in the next calendar day, DST included.
    cursor = new Date(jerusalemInstant(dayIso, 12).getTime() + 24 * HOUR_MS);
  }

  return slots;
}

function pushSlot(slots: FreeSlot[], startMs: number, endMs: number): void {
  slots.push({
    startIso: nowIsoInJerusalem(new Date(startMs)),
    endIso: nowIsoInJerusalem(new Date(endMs)),
    minutes: Math.round((endMs - startMs) / 60_000),
  });
}
