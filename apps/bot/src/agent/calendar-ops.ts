// Calendar helpers shared by the agent tools — moved from the old intent
// handlers (handlers/calendar.ts) and decoupled from the classifier's
// HandlerCtx: everything takes explicit { gcal, now, log } arguments.

import { isoDateInJerusalem, nowIsoInJerusalem } from '@personal-assistant/shared';
import type { GcalEvent, GoogleCalendar, CreateEventInput, UpdateEventPatch } from '../gcal.js';
import type { Logger } from '../log/logger.js';
import type { TouchedEvent } from './types.js';

export type ResolvedRef =
  | { kind: 'found'; event: GcalEvent }
  | { kind: 'ambiguous'; events: GcalEvent[] }
  | { kind: 'none' }
  | { kind: 'gone' };

export interface EventRef {
  eventId?: string | null | undefined;
  titleMatch?: string | null | undefined;
  dayIso?: string | null | undefined;
}

// Turn (eventId | titleMatch | dayIso) into a concrete event. An id wins.
// Otherwise search: a given day narrows the window to that day; a given title
// filters by case-insensitive substring. Default window: 6h ago to +60 days.
export async function resolveEventRef(
  gcal: GoogleCalendar,
  now: Date,
  ref: EventRef,
): Promise<ResolvedRef> {
  if (ref.eventId) {
    const event = await gcal.getEvent(ref.eventId);
    return event ? { kind: 'found', event } : { kind: 'gone' };
  }
  const dayIso = ref.dayIso ?? null;
  if (!ref.titleMatch && !dayIso) return { kind: 'none' };

  let fromIso: string;
  let toIso: string;
  if (dayIso) {
    fromIso = nowIsoInJerusalem(new Date(`${dayIso}T00:00:00`));
    toIso = endOfDayIso(new Date(`${dayIso}T12:00:00`));
  } else {
    fromIso = nowIsoInJerusalem(new Date(now.getTime() - 6 * 60 * 60 * 1000));
    toIso = nowIsoInJerusalem(new Date(now.getTime() + 60 * 24 * 60 * 60 * 1000));
  }
  const events = await gcal.listEvents({ fromIso, toIso });
  const needle = ref.titleMatch?.toLowerCase();
  const matches = needle ? events.filter((e) => e.title.toLowerCase().includes(needle)) : events;

  if (matches.length === 0) return { kind: 'none' };
  if (matches.length === 1) return { kind: 'found', event: matches[0]! };
  return { kind: 'ambiguous', events: matches.slice(0, 5) };
}

// Timed events already on the calendar that overlap [start, end). All-day
// events (birthdays, holidays) don't count as conflicts, and a failed check
// never blocks creating the event.
export async function findConflicts(
  gcal: GoogleCalendar,
  log: Logger,
  startsAtIso: string,
  endsAtIso: string | null,
  allDay: boolean,
): Promise<GcalEvent[]> {
  if (allDay) return [];
  try {
    const start = new Date(startsAtIso);
    const end = endsAtIso ? new Date(endsAtIso) : new Date(start.getTime() + 60 * 60 * 1000);
    const events = await gcal.listEvents({
      fromIso: nowIsoInJerusalem(start),
      toIso: nowIsoInJerusalem(end),
    });
    return events.filter((e) => !e.allDay).slice(0, 3);
  } catch (err) {
    log.warn({ err }, 'Conflict check failed — creating the event anyway.');
    return [];
  }
}

// The previous values of exactly the fields `patch` is about to change —
// re-applying this patch reverts the update.
export function revertPatchFor(prev: GcalEvent, patch: UpdateEventPatch): UpdateEventPatch {
  const revert: UpdateEventPatch = {};
  if (patch.title !== undefined) revert.title = prev.title;
  if (patch.location !== undefined) revert.location = prev.location;
  if (patch.startsAtIso || patch.endsAtIso) {
    revert.startsAtIso = nowIsoInJerusalem(prev.start);
    if (prev.end) revert.endsAtIso = nowIsoInJerusalem(prev.end);
    if (prev.allDay) revert.allDay = true;
  }
  return revert;
}

export function toSnapshot(e: GcalEvent): CreateEventInput {
  return {
    title: e.title,
    startsAtIso: nowIsoInJerusalem(e.start),
    endsAtIso: e.end && !e.allDay ? nowIsoInJerusalem(e.end) : null,
    allDay: e.allDay,
    location: e.location,
  };
}

export function toTouched(e: GcalEvent): TouchedEvent {
  return { id: e.id, title: e.title, whenIso: nowIsoInJerusalem(e.start) };
}

// End of the Jerusalem calendar day that `d` falls on, as ISO.
export function endOfDayIso(d: Date): string {
  const day = isoDateInJerusalem(d);
  const nextMidnight = new Date(`${day}T00:00:00`);
  nextMidnight.setDate(nextMidnight.getDate() + 1);
  return nowIsoInJerusalem(nextMidnight);
}
