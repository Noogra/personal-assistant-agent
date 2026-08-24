// Post-event follow-ups — after a notable event ends, צ׳יקו asks how it went
// ("רופא שיניים — נו, איך היה?"). Restrained by design: only event types with
// an outcome worth asking about, at most one follow-up per day (enforced by
// the scheduler via StateStore.lastFollowupDay), and only during waking hours.

import type { GcalEvent } from './gcal.js';

// Event types worth asking about — appointments and one-offs the user comes
// back from with a story. Deliberately conservative: routine meetings,
// birthdays and errands don't qualify.
const NOTABLE_PATTERNS: RegExp[] = [
  /רופא/,
  /תור /,
  /ראיון/,
  /ראיין/,
  /מבחן/,
  /בחינה/,
  /מבדק/,
  /בדיקה/,
  /ניתוח/,
  /טיפול/,
  /שיננית/,
  /וטרינר/,
  /מיון/,
  /אודישן/,
  /שימוע/,
  /פיזיותרפ/,
];

// Ask 45m–3h after the event ends: enough time to get home, before the
// moment's gone.
const MIN_GAP_MS = 45 * 60_000;
const MAX_GAP_MS = 3 * 60 * 60_000;

// How far back the scheduler needs to look for candidate events.
export const FOLLOWUP_LOOKBACK_MS = MAX_GAP_MS + 60 * 60_000;

const HOUR_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Jerusalem',
  hour: 'numeric',
  hourCycle: 'h23',
});

// No follow-ups early morning or late at night — nothing says "cron job"
// like a caring question at 23:40.
export function isFollowupHour(now: Date): boolean {
  const hour = Number(HOUR_FORMATTER.format(now));
  return hour >= 9 && hour < 22;
}

export function isNotableTitle(title: string): boolean {
  return NOTABLE_PATTERNS.some((p) => p.test(title));
}

// Birthday-ish titles, for the gift heads-up a few days ahead.
const BIRTHDAY_PATTERNS: RegExp[] = [/יום הולדת/, /יומולדת/, /birthday/i, /\bbday\b/i];

export function isBirthdayTitle(title: string): boolean {
  return BIRTHDAY_PATTERNS.some((p) => p.test(title));
}

// Pick the event to follow up on, or null. Candidates: timed notable events
// that ended MIN_GAP–MAX_GAP ago and weren't asked about yet. Most recently
// ended wins.
export function pickFollowupEvent(
  events: GcalEvent[],
  now: Date,
  alreadyAsked: (eventId: string) => boolean,
): GcalEvent | null {
  let best: GcalEvent | null = null;
  let bestEnd = 0;
  for (const e of events) {
    if (e.allDay) continue;
    if (!isNotableTitle(e.title)) continue;
    if (alreadyAsked(e.id)) continue;
    const end = (e.end ?? new Date(e.start.getTime() + 60 * 60_000)).getTime();
    const gap = now.getTime() - end;
    if (gap < MIN_GAP_MS || gap > MAX_GAP_MS) continue;
    if (end > bestEnd) {
      best = e;
      bestEnd = end;
    }
  }
  return best;
}
