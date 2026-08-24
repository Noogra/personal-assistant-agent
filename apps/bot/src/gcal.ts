// Google Calendar client, authenticated as a service account.
//
// Setup (one-time, Google Cloud Console):
//   1. Create a project, enable the "Google Calendar API".
//   2. Create a service account and download its JSON key.
//   3. In Google Calendar (calendar.google.com) → Settings → your calendar →
//      "Share with specific people" → add the service account's email with
//      "Make changes to events" permission.
// The calendar id is your Gmail address (or the id shown in calendar settings).

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, isAbsolute, resolve } from 'node:path';
import { JWT, UserRefreshClient } from 'google-auth-library';
import { isoDateInJerusalem } from '@personal-assistant/shared';
import type { Env } from './env.js';

const SCOPES = ['https://www.googleapis.com/auth/calendar'];
const API_BASE = 'https://www.googleapis.com/calendar/v3';
// How many events the search fallback is willing to scan over its range.
const SEARCH_SCAN_CAP = 600;
// How many events a plain range listing will fetch. Ranges are paginated, so
// this is a real cap rather than a silent truncation at one page: singleEvents
// expands recurrences, so a 60-day window (what resolveEventRef searches when
// given only a title) is hundreds of instances on a calendar with any daily
// event. At 250 per page this is two requests in the worst case, one normally.
const LIST_SCAN_CAP = 500;

export interface GcalEvent {
  id: string;
  title: string;
  start: Date; // for all-day events: midnight (local) of the first day
  end: Date | null;
  allDay: boolean;
  location: string | null;
  // Invited guests, each with their RSVP ("accepted" / "declined" /
  // "needsAction"). Empty for the overwhelming majority of events.
  attendees: { email: string; response: string }[];
}

export type EventRepeat = 'daily' | 'weekly' | 'monthly' | 'yearly';

export interface CreateEventInput {
  title: string;
  startsAtIso: string;
  endsAtIso: string | null; // null → default one hour after start
  allDay: boolean;
  location: string | null;
  repeat?: EventRepeat | null; // null/undefined → one-off event
  // Email addresses to invite. See the note on inviting, below.
  attendees?: string[] | null;
}

export interface UpdateEventPatch {
  title?: string;
  startsAtIso?: string;
  endsAtIso?: string;
  location?: string | null; // null clears the location
  allDay?: boolean; // with startsAtIso: restore the all-day form (undo)
  attendees?: string[]; // replaces the guest list wholesale
}

// Inviting people is the one thing the service account cannot do. Google
// rejects attendees on a service-account write unless the workspace has
// granted it domain-wide delegation, which a personal Gmail account cannot
// do at all. So events with guests are written as the user over OAuth
// instead, and everything else keeps using the service account exactly as
// before — one less moving part on the path that matters most.
export class AttendeesNotConfiguredError extends Error {
  constructor() {
    super('Inviting guests needs GOOGLE_CALENDAR_REFRESH_TOKEN (OAuth), not the service account.');
    this.name = 'AttendeesNotConfiguredError';
  }
}

interface ApiEvent {
  id?: string;
  summary?: string;
  location?: string;
  start?: { date?: string; dateTime?: string };
  end?: { date?: string; dateTime?: string };
  attendees?: { email?: string; responseStatus?: string }[];
}

export class GoogleCalendar {
  private readonly client: JWT;
  private readonly userClient: UserRefreshClient | null;
  private readonly calendarId: string;

  constructor(opts: {
    clientEmail: string;
    privateKey: string;
    calendarId: string;
    // Optional OAuth credentials, used only for writes that carry guests.
    user?: { clientId: string; clientSecret: string; refreshToken: string } | null;
  }) {
    this.client = new JWT({ email: opts.clientEmail, key: opts.privateKey, scopes: SCOPES });
    this.userClient = opts.user
      ? new UserRefreshClient(opts.user.clientId, opts.user.clientSecret, opts.user.refreshToken)
      : null;
    this.calendarId = opts.calendarId;
  }

  get canInvite(): boolean {
    return this.userClient !== null;
  }

  // The client to write with: the user's own credentials when the write
  // carries guests, the service account otherwise.
  private writeClient(hasAttendees: boolean): JWT | UserRefreshClient {
    if (!hasAttendees) return this.client;
    if (!this.userClient) throw new AttendeesNotConfiguredError();
    return this.userClient;
  }

  private eventsUrl(suffix = ''): string {
    return `${API_BASE}/calendars/${encodeURIComponent(this.calendarId)}/events${suffix}`;
  }

  async listEvents(opts: { fromIso: string; toIso: string }): Promise<GcalEvent[]> {
    return this.fetchEvents({ fromIso: opts.fromIso, toIso: opts.toIso, cap: LIST_SCAN_CAP });
  }

  // Free-text search across event title/description/location (Calendar API `q`).
  // Google matches whole words only, so Hebrew's attached prefixes hide names
  // ("סמי" never matches "לסמי") — when q finds nothing, fall back to fetching
  // the range and substring-matching titles locally.
  async searchEvents(opts: { query: string; fromIso: string; toIso: string }): Promise<GcalEvent[]> {
    const byApi = await this.fetchEvents({ ...opts, cap: 50 });
    if (byApi.length > 0) return byApi;
    const all = await this.fetchEvents({ fromIso: opts.fromIso, toIso: opts.toIso, cap: SEARCH_SCAN_CAP });
    const needle = opts.query.trim().toLowerCase();
    if (!needle) return [];
    return all.filter(
      (e) =>
        e.title.toLowerCase().includes(needle) ||
        (e.location ?? '').toLowerCase().includes(needle),
    );
  }

  private async fetchEvents(opts: {
    fromIso: string;
    toIso: string;
    query?: string;
    cap: number;
  }): Promise<GcalEvent[]> {
    const events: GcalEvent[] = [];
    let pageToken: string | undefined;
    do {
      const res = await this.client.request<{ items?: ApiEvent[]; nextPageToken?: string }>({
        url: this.eventsUrl(),
        params: {
          ...(opts.query ? { q: opts.query } : {}),
          ...(pageToken ? { pageToken } : {}),
          timeMin: opts.fromIso,
          timeMax: opts.toIso,
          singleEvents: 'true',
          orderBy: 'startTime',
          maxResults: '250',
        },
      });
      events.push(...(res.data.items ?? []).map(parseApiEvent));
      pageToken = res.data.nextPageToken;
    } while (pageToken && events.length < opts.cap);
    return events.slice(0, opts.cap);
  }

  async createEvent(input: CreateEventInput): Promise<GcalEvent> {
    const start = new Date(input.startsAtIso);
    let body: Record<string, unknown>;
    if (input.allDay) {
      const startDay = isoDateInJerusalem(start);
      const nextDay = isoDateInJerusalem(new Date(start.getTime() + 24 * 60 * 60 * 1000));
      body = {
        summary: input.title,
        location: input.location ?? undefined,
        start: { date: startDay },
        end: { date: nextDay }, // exclusive per the Calendar API
      };
    } else {
      const end = input.endsAtIso
        ? new Date(input.endsAtIso)
        : new Date(start.getTime() + 60 * 60 * 1000);
      body = {
        summary: input.title,
        location: input.location ?? undefined,
        start: { dateTime: start.toISOString(), timeZone: 'Asia/Jerusalem' },
        end: { dateTime: end.toISOString(), timeZone: 'Asia/Jerusalem' },
      };
    }
    if (input.repeat) body.recurrence = [`RRULE:FREQ=${input.repeat.toUpperCase()}`];
    const guests = input.attendees ?? [];
    if (guests.length > 0) body.attendees = guests.map((email) => ({ email }));
    const res = await this.writeClient(guests.length > 0).request<ApiEvent>({
      // sendUpdates=all is what actually puts the invitation in their inbox;
      // without it the event is created with guests who never hear about it.
      url: this.eventsUrl(guests.length > 0 ? '?sendUpdates=all' : ''),
      method: 'POST',
      data: body,
    });
    return parseApiEvent(res.data);
  }

  // Returns null when the event no longer exists (deleted / cancelled).
  async getEvent(id: string): Promise<GcalEvent | null> {
    try {
      const res = await this.client.request<ApiEvent & { status?: string }>({
        url: this.eventsUrl(`/${encodeURIComponent(id)}`),
      });
      if (res.data.status === 'cancelled') return null;
      return parseApiEvent(res.data);
    } catch (err) {
      if (isGoneError(err)) return null;
      throw err;
    }
  }

  // Idempotent: deleting an already-deleted event is not an error.
  async deleteEvent(id: string): Promise<void> {
    try {
      await this.client.request({
        url: this.eventsUrl(`/${encodeURIComponent(id)}`),
        method: 'DELETE',
      });
    } catch (err) {
      if (isGoneError(err)) return;
      throw err;
    }
  }

  async updateEvent(id: string, patch: UpdateEventPatch): Promise<GcalEvent> {
    const body: Record<string, unknown> = {};
    if (patch.title !== undefined) body.summary = patch.title;
    if (patch.location !== undefined) body.location = patch.location;
    if (patch.allDay && patch.startsAtIso) {
      const start = new Date(patch.startsAtIso);
      const startDay = isoDateInJerusalem(start);
      const endDay = patch.endsAtIso
        ? isoDateInJerusalem(new Date(patch.endsAtIso))
        : isoDateInJerusalem(new Date(start.getTime() + 24 * 60 * 60 * 1000));
      // dateTime:null clears the timed form in case the event was timed before.
      body.start = { date: startDay, dateTime: null };
      body.end = { date: endDay, dateTime: null };
    } else if (patch.startsAtIso) {
      const start = new Date(patch.startsAtIso);
      let end: Date;
      if (patch.endsAtIso) {
        end = new Date(patch.endsAtIso);
      } else {
        // Preserve the event's current duration (1h fallback for all-day or open-ended).
        const current = await this.getEvent(id);
        const durationMs =
          current && current.end && !current.allDay
            ? current.end.getTime() - current.start.getTime()
            : 60 * 60 * 1000;
        end = new Date(start.getTime() + durationMs);
      }
      // date:null clears the all-day form in case the event was all-day before.
      body.start = { date: null, dateTime: start.toISOString(), timeZone: 'Asia/Jerusalem' };
      body.end = { date: null, dateTime: end.toISOString(), timeZone: 'Asia/Jerusalem' };
    } else if (patch.endsAtIso) {
      body.end = { date: null, dateTime: new Date(patch.endsAtIso).toISOString(), timeZone: 'Asia/Jerusalem' };
    }
    const guests = patch.attendees;
    if (guests !== undefined) body.attendees = guests.map((email) => ({ email }));
    const res = await this.writeClient(guests !== undefined).request<ApiEvent>({
      url: this.eventsUrl(
        `/${encodeURIComponent(id)}${guests !== undefined ? '?sendUpdates=all' : ''}`,
      ),
      method: 'PATCH',
      data: body,
    });
    return parseApiEvent(res.data);
  }
}

export function isGoneError(err: unknown): boolean {
  const status =
    (err as { response?: { status?: number } })?.response?.status ??
    (err as { status?: number })?.status;
  return status === 404 || status === 410;
}

function parseApiEvent(e: ApiEvent): GcalEvent {
  const allDay = !!e.start?.date;
  // All-day events carry a bare "YYYY-MM-DD"; anchor it to local midnight
  // (TZ=Asia/Jerusalem) rather than letting Date parse it as UTC midnight.
  const start = allDay ? new Date(`${e.start!.date}T00:00:00`) : new Date(e.start?.dateTime ?? 0);
  const end = e.end?.dateTime
    ? new Date(e.end.dateTime)
    : e.end?.date
      ? new Date(`${e.end.date}T00:00:00`)
      : null;
  return {
    id: e.id ?? '',
    title: e.summary ?? '(ללא כותרת)',
    start,
    end,
    allDay,
    location: e.location ?? null,
    attendees: (e.attendees ?? [])
      .filter((a) => a.email)
      .map((a) => ({ email: a.email!, response: a.responseStatus ?? 'needsAction' })),
  };
}

// Load the service-account key from env: either inline JSON (Fly.io secret)
// or a path to the downloaded key file (local dev). A relative path is
// resolved against the repo root, matching how .env itself is loaded.
export function loadServiceAccountKey(env: Env): { clientEmail: string; privateKey: string } {
  let raw: string;
  if (env.GOOGLE_SERVICE_ACCOUNT_KEY_JSON) {
    raw = env.GOOGLE_SERVICE_ACCOUNT_KEY_JSON;
  } else {
    const here = dirname(fileURLToPath(import.meta.url));
    const file = env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE!;
    const path = isAbsolute(file) ? file : resolve(here, '../../..', file);
    raw = readFileSync(path, 'utf8');
  }
  let parsed: { client_email?: string; private_key?: string };
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error('Could not parse the Google service account key as JSON.', { cause: err });
  }
  if (!parsed.client_email || !parsed.private_key) {
    throw new Error('Service account key JSON is missing client_email/private_key.');
  }
  return { clientEmail: parsed.client_email, privateKey: parsed.private_key };
}

export function createGoogleCalendar(env: Env): GoogleCalendar {
  const key = loadServiceAccountKey(env);
  const canInvite =
    !!env.GOOGLE_OAUTH_CLIENT_ID &&
    !!env.GOOGLE_OAUTH_CLIENT_SECRET &&
    !!env.GOOGLE_CALENDAR_REFRESH_TOKEN;
  return new GoogleCalendar({
    clientEmail: key.clientEmail,
    privateKey: key.privateKey,
    calendarId: env.GOOGLE_CALENDAR_ID,
    user: canInvite
      ? {
          clientId: env.GOOGLE_OAUTH_CLIENT_ID!,
          clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET!,
          refreshToken: env.GOOGLE_CALENDAR_REFRESH_TOKEN!,
        }
      : null,
  });
}
