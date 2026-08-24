import { describe, expect, it } from 'vitest';
import { GoogleCalendar } from './gcal.js';

// Stub the JWT client's request method — searchEvents is pure orchestration
// around it (q attempt, then paginated scan + local substring fallback).
function calendarWithResponses(
  handler: (params: Record<string, string>) => { items?: unknown[]; nextPageToken?: string },
) {
  const gcal = new GoogleCalendar({
    clientEmail: 'x@example.com',
    privateKey: 'k',
    calendarId: 'cal',
  });
  const calls: Record<string, string>[] = [];
  (gcal as unknown as { client: unknown }).client = {
    request: async ({ params }: { params: Record<string, string> }) => {
      calls.push(params);
      return { data: handler(params) };
    },
  };
  return { gcal, calls };
}

const RANGE = { fromIso: '2026-08-03T10:00:00+03:00', toIso: '2027-08-04T10:00:00+03:00' };

function apiEvent(summary: string) {
  return { id: 'e1', summary, start: { date: '2026-11-20' }, end: { date: '2026-11-21' } };
}

describe('GoogleCalendar.searchEvents', () => {
  it('returns q-search hits without falling back', async () => {
    const { gcal, calls } = calendarWithResponses((params) =>
      params.q ? { items: [apiEvent("Sammy's birthday")] } : { items: [] },
    );
    const events = await gcal.searchEvents({ query: 'Sammy', ...RANGE });
    expect(events.map((e) => e.title)).toEqual(["Sammy's birthday"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.q).toBe('Sammy');
  });

  it('falls back to a local substring scan when q matches nothing (Hebrew prefix)', async () => {
    const { gcal, calls } = calendarWithResponses((params) =>
      params.q
        ? { items: [] } // Google's word matching: "סמי" does not match "לסמי"
        : { items: [apiEvent('יום הולדת לסמי'), apiEvent('פגישה בעבודה')] },
    );
    const events = await gcal.searchEvents({ query: 'סמי', ...RANGE });
    expect(events.map((e) => e.title)).toEqual(['יום הולדת לסמי']);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.q).toBeUndefined();
  });

  it('follows pagination during the fallback scan', async () => {
    const { gcal, calls } = calendarWithResponses((params) => {
      if (params.q) return { items: [] };
      if (!params.pageToken) return { items: [apiEvent('פגישה')], nextPageToken: 'p2' };
      return { items: [apiEvent('יום הולדת לסמי')] };
    });
    const events = await gcal.searchEvents({ query: 'סמי', ...RANGE });
    expect(events.map((e) => e.title)).toEqual(['יום הולדת לסמי']);
    expect(calls).toHaveLength(3);
  });
});

describe('GoogleCalendar.listEvents', () => {
  // singleEvents expands recurrences, so a 60-day window (what resolveEventRef
  // scans when given only a title) is easily hundreds of instances. Truncating
  // at one page made events past the cut invisible to delete/update.
  it('follows pagination instead of truncating at one page', async () => {
    const { gcal, calls } = calendarWithResponses((params) =>
      params.pageToken
        ? { items: [apiEvent('רופא שיניים')] }
        : { items: [apiEvent('פגישה')], nextPageToken: 'p2' },
    );
    const events = await gcal.listEvents(RANGE);
    expect(events.map((e) => e.title)).toEqual(['פגישה', 'רופא שיניים']);
    expect(calls).toHaveLength(2);
  });

  it('asks for a full page and never sends q', async () => {
    const { gcal, calls } = calendarWithResponses(() => ({ items: [apiEvent('פגישה')] }));
    await gcal.listEvents(RANGE);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.maxResults).toBe('250');
    expect(calls[0]!.q).toBeUndefined();
    expect(calls[0]!.singleEvents).toBe('true');
    expect(calls[0]!.timeMin).toBe(RANGE.fromIso);
    expect(calls[0]!.timeMax).toBe(RANGE.toIso);
  });

  it('stops at the scan cap rather than paginating forever', async () => {
    // Every page is full and offers another — without a cap this never ends.
    const page = Array.from({ length: 250 }, () => apiEvent('חוזר'));
    const { gcal, calls } = calendarWithResponses(() => ({
      items: page,
      nextPageToken: 'more',
    }));
    const events = await gcal.listEvents(RANGE);
    expect(events).toHaveLength(500);
    expect(calls).toHaveLength(2);
  });
});
