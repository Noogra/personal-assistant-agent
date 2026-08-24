// Tiny persistent bot state — replaces the old Supabase household/group
// binding. Stored as JSON inside WA_AUTH_DIR, which already persists (Fly.io
// volume in production, gitignored folder locally).

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PendingEmailDraft, UndoableAction } from './agent/types.js';

// A calendar event recently created/listed in a chat, kept so follow-ups
// ("delete the event you made") resolve to a concrete event id.
interface KnownEventEntry {
  id: string;
  title: string;
  whenIso: string;
  at: number; // epoch ms when last touched
}

const KNOWN_EVENTS_MAX = 10;
const KNOWN_EVENTS_WINDOW_MS = 6 * 60 * 60 * 1000;
const UNDO_WINDOW_MS = 6 * 60 * 60 * 1000;
const FOLLOWED_UP_IDS_MAX = 100;
// Timed events already reminded about. Recurring events give each occurrence
// its own id, so this is one entry per ping, not per series.
const REMINDED_EVENT_IDS_MAX = 200;
const BUDGET_ALERTS_MAX = 60;
const EMAIL_ALERTED_IDS_MAX = 300;
const RECENT_EMAIL_ALERTS_MAX = 10;
const RECENT_EMAIL_ALERTS_WINDOW_MS = 6 * 60 * 60 * 1000;
// Non-urgent email lines waiting for the next digest/preview. Capped so a
// long outage can't turn one morning message into an inbox dump.
const HELD_EMAIL_ALERTS_MAX = 15;
// A drafted email the user never confirmed quietly expires.
const PENDING_EMAIL_WINDOW_MS = 30 * 60 * 1000;

interface StoredUndoable {
  action: UndoableAction;
  at: number;
}

// An email the scheduler recently alerted about — kept so "כן, תוסיף את
// החשבון להוצאות" can resolve back to a concrete Gmail message id.
interface RecentEmailAlertEntry {
  id: string;
  from: string;
  subject: string;
  at: number;
}

// An email worth mentioning but not worth interrupting for — held until the
// next message the bot was going to send anyway.
interface HeldEmailAlert {
  id: string;
  line: string;
}

interface StoredPendingEmail {
  draft: PendingEmailDraft;
  at: number;
}

// One exchange in a chat. `user` is null for a message the bot sent on its
// own initiative — a reminder firing, the morning digest — which has no user
// half. Recording those is the whole point: without them the bot has no idea
// what "כבר שתיתי" is answering.
interface StoredTurn {
  user: string | null;
  bot: string;
  at: number;
}

// A reminder that just went off. One-off reminders are deleted the moment
// they fire, so without this the bot cannot look up what it just pinged
// about — and cannot re-arm it when the user says "תזכיר לי עוד שעה".
interface StoredReminderFire {
  text: string;
  recurrence: string;
  at: number;
}

export interface BotState {
  boundGroupJid: string | null;
  // Jerusalem calendar day ("YYYY-MM-DD") of the last morning digest sent.
  // Persisted so a restart/deploy right after 07:30 doesn't re-send it.
  lastDigestDay: string | null;
  // Same idea for the evening preview, the weekly review (which rides along
  // with the Sunday digest) and the Saturday-evening expense summary.
  lastEveningPreviewDay: string | null;
  lastWeeklyReviewDay: string | null;
  lastExpenseSummaryDay: string | null;
  lastMonthlySummaryDay: string | null;
  lastDailyAllowanceDay: string | null;
  // Budget alerts already delivered, as "YYYY-MM|category|threshold" keys —
  // so crossing 80% of a budget nags once, not on every expense after it.
  budgetAlertsSent: string[];
  // The chat jid of the owner's direct chat with the bot, captured from their
  // inbound messages. Proactive messages go here — reusing the existing chat's
  // encryption session avoids "Waiting for this message" on the phone.
  ownerDmJid: string | null;
  // Action memory per chat — persisted so a restart doesn't forget "the event
  // you just created".
  knownEventsByChat: Record<string, KnownEventEntry[]>;
  // The last reversible calendar action per chat, for "בטל את זה".
  undoableByChat: Record<string, StoredUndoable>;
  // Jerusalem calendar day of the last post-event follow-up ("נו, איך היה?"),
  // capping them at one per day, plus the event ids already asked about.
  lastFollowupDay: string | null;
  followedUpEventIds: string[];
  // Events the scheduler already sent a "starts soon" ping for. Persisted
  // rather than kept in memory: this lived in a per-process Set, and every
  // restart re-reminded about anything still inside the lookahead window —
  // five deploys in one morning meant four pings for one meeting.
  remindedEventIds: string[];
  // Birthday heads-up: day of the last daily scan, plus instance ids already
  // nudged about — so each birthday gets exactly one gift nudge.
  lastBirthdayScanDay: string | null;
  birthdayAlertedIds: string[];
  // Gmail message ids the scheduler already evaluated (important or not) —
  // each email is classified exactly once.
  emailAlertedIds: string[];
  // Emails recently alerted about, surfaced in the agent context.
  recentEmailAlerts: RecentEmailAlertEntry[];
  // Non-urgent email lines riding along with the next digest/evening preview.
  heldEmailAlerts: HeldEmailAlert[];
  // The daily interrupt budget for urgent email alerts: which Jerusalem day
  // the count belongs to, and how many have gone out on it.
  emailInterruptDay: string | null;
  emailInterruptCount: number;
  // Outgoing email draft per chat, awaiting the user's confirmation.
  pendingEmailByChat: Record<string, StoredPendingEmail>;
  // Notion database ids (created once under the parent page). Only "notes"
  // is used now; stale "expenses"/"incomes" entries left by the retired
  // finance mirror are dropped on load.
  notionDbIds: Record<string, string>;
  // Short-term conversation memory per chat. Lived in a module-level Map
  // until it became clear that every deploy silently wiped the bot's memory
  // of the last few minutes — reminders fire at all hours.
  conversationByChat: Record<string, StoredTurn[]>;
  // Reminders fired in the last little while, across all chats.
  recentReminderFires: StoredReminderFire[];
  // Anthropic API billing health. Persisted so a restart doesn't re-alert an
  // owner who already knows, and so "the credit is back" can be recognised as
  // a transition rather than guessed at.
  apiCreditDown: boolean;
  apiCreditAlertAt: number | null;
}

const FILE_NAME = 'bot-state.json';

// The finance mirror is gone, so its two cached database ids are dead weight
// in every state file written before it was removed. Keep only "notes".
function pickNotesDbId(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object') return {};
  const notes = (raw as Record<string, unknown>).notes;
  return typeof notes === 'string' ? { notes } : {};
}

export class StateStore {
  private readonly path: string;
  private state: BotState;

  constructor(authDir: string) {
    mkdirSync(authDir, { recursive: true });
    this.path = join(authDir, FILE_NAME);
    this.state = load(this.path);
  }

  get boundGroupJid(): string | null {
    return this.state.boundGroupJid;
  }

  bindGroup(groupJid: string): void {
    this.state.boundGroupJid = groupJid;
    this.save();
  }

  get lastDigestDay(): string | null {
    return this.state.lastDigestDay;
  }

  markDigestSent(dayIso: string): void {
    this.state.lastDigestDay = dayIso;
    this.save();
  }

  get lastEveningPreviewDay(): string | null {
    return this.state.lastEveningPreviewDay;
  }

  markEveningPreviewSent(dayIso: string): void {
    this.state.lastEveningPreviewDay = dayIso;
    this.save();
  }

  get lastWeeklyReviewDay(): string | null {
    return this.state.lastWeeklyReviewDay;
  }

  markWeeklyReviewSent(dayIso: string): void {
    this.state.lastWeeklyReviewDay = dayIso;
    this.save();
  }

  get lastExpenseSummaryDay(): string | null {
    return this.state.lastExpenseSummaryDay;
  }

  markExpenseSummarySent(dayIso: string): void {
    this.state.lastExpenseSummaryDay = dayIso;
    this.save();
  }

  get lastMonthlySummaryDay(): string | null {
    return this.state.lastMonthlySummaryDay;
  }

  markMonthlySummarySent(dayIso: string): void {
    this.state.lastMonthlySummaryDay = dayIso;
    this.save();
  }

  get lastDailyAllowanceDay(): string | null {
    return this.state.lastDailyAllowanceDay;
  }

  markDailyAllowanceSent(dayIso: string): void {
    this.state.lastDailyAllowanceDay = dayIso;
    this.save();
  }

  wasBudgetAlerted(key: string): boolean {
    return this.state.budgetAlertsSent.includes(key);
  }

  markBudgetAlerted(key: string): void {
    this.state.budgetAlertsSent = [
      ...this.state.budgetAlertsSent.filter((k) => k !== key),
      key,
    ].slice(-BUDGET_ALERTS_MAX);
    this.save();
  }

  get ownerDmJid(): string | null {
    return this.state.ownerDmJid;
  }

  rememberOwnerDmJid(jid: string): void {
    if (this.state.ownerDmJid === jid) return;
    this.state.ownerDmJid = jid;
    this.save();
  }

  // ---- Post-event follow-ups ----

  get lastFollowupDay(): string | null {
    return this.state.lastFollowupDay;
  }

  wasEventReminded(eventId: string): boolean {
    return this.state.remindedEventIds.includes(eventId);
  }

  markEventReminded(eventId: string): void {
    this.state.remindedEventIds = [
      ...this.state.remindedEventIds.filter((id) => id !== eventId),
      eventId,
    ].slice(-REMINDED_EVENT_IDS_MAX);
    this.save();
  }

  wasFollowedUp(eventId: string): boolean {
    return this.state.followedUpEventIds.includes(eventId);
  }

  markFollowupSent(dayIso: string, eventId: string): void {
    this.state.lastFollowupDay = dayIso;
    this.state.followedUpEventIds = [
      ...this.state.followedUpEventIds.filter((id) => id !== eventId),
      eventId,
    ].slice(-FOLLOWED_UP_IDS_MAX);
    this.save();
  }

  // ---- Birthday heads-up ----

  get lastBirthdayScanDay(): string | null {
    return this.state.lastBirthdayScanDay;
  }

  markBirthdayScanDone(dayIso: string): void {
    this.state.lastBirthdayScanDay = dayIso;
    this.save();
  }

  wasBirthdayAlerted(eventId: string): boolean {
    return this.state.birthdayAlertedIds.includes(eventId);
  }

  markBirthdayAlerted(eventId: string): void {
    this.state.birthdayAlertedIds = [
      ...this.state.birthdayAlertedIds.filter((id) => id !== eventId),
      eventId,
    ].slice(-FOLLOWED_UP_IDS_MAX);
    this.save();
  }

  // ---- Email alerts ----

  wasEmailAlerted(id: string): boolean {
    return this.state.emailAlertedIds.includes(id);
  }

  markEmailsAlerted(ids: string[]): void {
    if (ids.length === 0) return;
    const incoming = new Set(ids);
    this.state.emailAlertedIds = [
      ...this.state.emailAlertedIds.filter((id) => !incoming.has(id)),
      ...ids,
    ].slice(-EMAIL_ALERTED_IDS_MAX);
    this.save();
  }

  recentEmails(): { id: string; from: string; subject: string }[] {
    const cutoff = Date.now() - RECENT_EMAIL_ALERTS_WINDOW_MS;
    return this.state.recentEmailAlerts
      .filter((e) => e.at >= cutoff)
      .map(({ id, from, subject }) => ({ id, from, subject }));
  }

  rememberEmailAlerts(items: { id: string; from: string; subject: string }[]): void {
    if (items.length === 0) return;
    const now = Date.now();
    const cutoff = now - RECENT_EMAIL_ALERTS_WINDOW_MS;
    const incoming = new Set(items.map((e) => e.id));
    const kept = this.state.recentEmailAlerts.filter(
      (e) => !incoming.has(e.id) && e.at >= cutoff,
    );
    this.state.recentEmailAlerts = [...kept, ...items.map((e) => ({ ...e, at: now }))].slice(
      -RECENT_EMAIL_ALERTS_MAX,
    );
    this.save();
  }

  // ---- Held (non-urgent) email alerts ----

  holdEmailAlerts(items: HeldEmailAlert[]): void {
    if (items.length === 0) return;
    const incoming = new Set(items.map((e) => e.id));
    this.state.heldEmailAlerts = [
      ...this.state.heldEmailAlerts.filter((e) => !incoming.has(e.id)),
      ...items,
    ].slice(-HELD_EMAIL_ALERTS_MAX);
    this.save();
  }

  // Returns the queue and empties it — call only when the message carrying
  // them is about to go out.
  takeHeldEmailAlerts(): HeldEmailAlert[] {
    const held = this.state.heldEmailAlerts;
    if (held.length === 0) return [];
    this.state.heldEmailAlerts = [];
    this.save();
    return held;
  }

  // ---- Daily interrupt budget ----

  emailInterruptsOn(dayIso: string): number {
    return this.state.emailInterruptDay === dayIso ? this.state.emailInterruptCount : 0;
  }

  markEmailInterrupt(dayIso: string): void {
    this.state.emailInterruptCount = this.emailInterruptsOn(dayIso) + 1;
    this.state.emailInterruptDay = dayIso;
    this.save();
  }

  // ---- Pending outgoing email (drafted, awaiting confirmation, per chat) ----

  pendingEmail(chatJid: string): PendingEmailDraft | null {
    const stored = this.state.pendingEmailByChat[chatJid];
    if (!stored || Date.now() - stored.at > PENDING_EMAIL_WINDOW_MS) return null;
    return stored.draft;
  }

  setPendingEmail(chatJid: string, draft: PendingEmailDraft | null): void {
    if (draft) {
      this.state.pendingEmailByChat[chatJid] = { draft, at: Date.now() };
    } else if (this.state.pendingEmailByChat[chatJid]) {
      delete this.state.pendingEmailByChat[chatJid];
    } else {
      return; // nothing changed — skip the write
    }
    this.save();
  }

  // ---- Last shared location ----

  // ---- Conversation memory ----

  // Chronological, oldest first, within the window. A turn with no user half
  // is one the bot started.
  recentTurns(
    chatJid: string,
    opts: { nowMs: number; windowMs: number; max: number },
  ): { user: string | null; bot: string }[] {
    const cutoff = opts.nowMs - opts.windowMs;
    return (this.state.conversationByChat[chatJid] ?? [])
      .filter((t) => t.at >= cutoff)
      .slice(-opts.max)
      .map((t) => ({ user: t.user, bot: t.bot }));
  }

  // `user` null = the bot spoke first (a reminder, a digest).
  rememberTurn(chatJid: string, user: string | null, bot: string, max: number): void {
    const list = this.state.conversationByChat[chatJid] ?? [];
    list.push({ user, bot, at: Date.now() });
    this.state.conversationByChat[chatJid] = list.slice(-max);
    this.save();
  }

  // ---- Fired reminders ----

  rememberReminderFire(fire: { text: string; recurrence: string }, cap: number): void {
    this.state.recentReminderFires = [
      ...this.state.recentReminderFires,
      { ...fire, at: Date.now() },
    ].slice(-cap);
    this.save();
  }

  recentReminderFires(opts: {
    nowMs: number;
    windowMs: number;
  }): { text: string; recurrence: string; minutesAgo: number }[] {
    const cutoff = opts.nowMs - opts.windowMs;
    return this.state.recentReminderFires
      .filter((f) => f.at >= cutoff)
      .map((f) => ({
        text: f.text,
        recurrence: f.recurrence,
        minutesAgo: Math.max(0, Math.round((opts.nowMs - f.at) / 60_000)),
      }));
  }

  // ---- Notion ----

  notionDbId(kind: string): string | null {
    return this.state.notionDbIds[kind] ?? null;
  }

  setNotionDbId(kind: string, id: string): void {
    this.state.notionDbIds[kind] = id;
    this.save();
  }

  // Forget a cached id Notion no longer recognizes, so the next call
  // re-resolves it instead of 404-ing forever.
  clearNotionDbId(kind: string): void {
    if (!(kind in this.state.notionDbIds)) return;
    delete this.state.notionDbIds[kind];
    this.save();
  }

  // ---- Action memory (events recently created/listed, per chat) ----

  knownEvents(chatJid: string): { id: string; title: string; whenIso: string }[] {
    const cutoff = Date.now() - KNOWN_EVENTS_WINDOW_MS;
    return (this.state.knownEventsByChat[chatJid] ?? [])
      .filter((e) => e.at >= cutoff)
      .map(({ id, title, whenIso }) => ({ id, title, whenIso }));
  }

  rememberEvents(
    chatJid: string,
    events: { id: string; title: string; whenIso: string }[],
  ): void {
    if (events.length === 0) return;
    const now = Date.now();
    const cutoff = now - KNOWN_EVENTS_WINDOW_MS;
    const incoming = new Set(events.map((e) => e.id));
    const kept = (this.state.knownEventsByChat[chatJid] ?? []).filter(
      (e) => !incoming.has(e.id) && e.at >= cutoff,
    );
    const merged = [...kept, ...events.map((e) => ({ ...e, at: now }))];
    this.state.knownEventsByChat[chatJid] = merged.slice(-KNOWN_EVENTS_MAX);
    this.save();
  }

  // ---- Undo (last reversible calendar action, per chat) ----

  lastUndoable(chatJid: string): UndoableAction | null {
    const stored = this.state.undoableByChat[chatJid];
    if (!stored || Date.now() - stored.at > UNDO_WINDOW_MS) return null;
    return stored.action;
  }

  setUndoable(chatJid: string, action: UndoableAction | null): void {
    if (action) {
      this.state.undoableByChat[chatJid] = { action, at: Date.now() };
    } else if (this.state.undoableByChat[chatJid]) {
      delete this.state.undoableByChat[chatJid];
    } else {
      return; // nothing changed — skip the write
    }
    this.save();
  }

  get apiCreditDown(): boolean {
    return this.state.apiCreditDown;
  }

  get apiCreditAlertAt(): number | null {
    return this.state.apiCreditAlertAt;
  }

  // `alertAt` is the time the owner was last told, not the time we noticed —
  // it drives the re-alert interval, so a silent re-check must not move it.
  markApiCreditDown(alertAt: number | null): void {
    this.state.apiCreditDown = true;
    this.state.apiCreditAlertAt = alertAt;
    this.save();
  }

  markApiCreditOk(): void {
    this.state.apiCreditDown = false;
    this.state.apiCreditAlertAt = null;
    this.save();
  }

  private save(): void {
    writeFileSync(this.path, JSON.stringify(this.state, null, 2));
  }
}

function load(path: string): BotState {
  const empty: BotState = {
    boundGroupJid: null,
    lastDigestDay: null,
    lastEveningPreviewDay: null,
    lastWeeklyReviewDay: null,
    lastExpenseSummaryDay: null,
    lastMonthlySummaryDay: null,
    lastDailyAllowanceDay: null,
    budgetAlertsSent: [],
    ownerDmJid: null,
    knownEventsByChat: {},
    undoableByChat: {},
    lastFollowupDay: null,
    followedUpEventIds: [],
    remindedEventIds: [],
    lastBirthdayScanDay: null,
    birthdayAlertedIds: [],
    emailAlertedIds: [],
    recentEmailAlerts: [],
    heldEmailAlerts: [],
    emailInterruptDay: null,
    emailInterruptCount: 0,
    pendingEmailByChat: {},
    notionDbIds: {},
    conversationByChat: {},
    recentReminderFires: [],
    apiCreditDown: false,
    apiCreditAlertAt: null,
  };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<BotState>;
    return {
      boundGroupJid: typeof parsed.boundGroupJid === 'string' ? parsed.boundGroupJid : null,
      lastDigestDay: typeof parsed.lastDigestDay === 'string' ? parsed.lastDigestDay : null,
      lastEveningPreviewDay:
        typeof parsed.lastEveningPreviewDay === 'string' ? parsed.lastEveningPreviewDay : null,
      lastWeeklyReviewDay:
        typeof parsed.lastWeeklyReviewDay === 'string' ? parsed.lastWeeklyReviewDay : null,
      lastExpenseSummaryDay:
        typeof parsed.lastExpenseSummaryDay === 'string' ? parsed.lastExpenseSummaryDay : null,
      lastMonthlySummaryDay:
        typeof parsed.lastMonthlySummaryDay === 'string' ? parsed.lastMonthlySummaryDay : null,
      lastDailyAllowanceDay:
        typeof parsed.lastDailyAllowanceDay === 'string' ? parsed.lastDailyAllowanceDay : null,
      budgetAlertsSent: Array.isArray(parsed.budgetAlertsSent)
        ? parsed.budgetAlertsSent.filter((k): k is string => typeof k === 'string')
        : [],
      ownerDmJid: typeof parsed.ownerDmJid === 'string' ? parsed.ownerDmJid : null,
      knownEventsByChat:
        parsed.knownEventsByChat && typeof parsed.knownEventsByChat === 'object'
          ? parsed.knownEventsByChat
          : {},
      undoableByChat:
        parsed.undoableByChat && typeof parsed.undoableByChat === 'object'
          ? parsed.undoableByChat
          : {},
      lastFollowupDay: typeof parsed.lastFollowupDay === 'string' ? parsed.lastFollowupDay : null,
      followedUpEventIds: Array.isArray(parsed.followedUpEventIds)
        ? parsed.followedUpEventIds.filter((id): id is string => typeof id === 'string')
        : [],
      remindedEventIds: Array.isArray(parsed.remindedEventIds)
        ? parsed.remindedEventIds.filter((id): id is string => typeof id === 'string')
        : [],
      lastBirthdayScanDay:
        typeof parsed.lastBirthdayScanDay === 'string' ? parsed.lastBirthdayScanDay : null,
      birthdayAlertedIds: Array.isArray(parsed.birthdayAlertedIds)
        ? parsed.birthdayAlertedIds.filter((id): id is string => typeof id === 'string')
        : [],
      emailAlertedIds: Array.isArray(parsed.emailAlertedIds)
        ? parsed.emailAlertedIds.filter((id): id is string => typeof id === 'string')
        : [],
      recentEmailAlerts: Array.isArray(parsed.recentEmailAlerts) ? parsed.recentEmailAlerts : [],
      heldEmailAlerts: Array.isArray(parsed.heldEmailAlerts)
        ? parsed.heldEmailAlerts.filter(
            (e): e is HeldEmailAlert =>
              !!e && typeof e.id === 'string' && typeof e.line === 'string',
          )
        : [],
      emailInterruptDay:
        typeof parsed.emailInterruptDay === 'string' ? parsed.emailInterruptDay : null,
      emailInterruptCount:
        typeof parsed.emailInterruptCount === 'number' ? parsed.emailInterruptCount : 0,
      pendingEmailByChat:
        parsed.pendingEmailByChat && typeof parsed.pendingEmailByChat === 'object'
          ? parsed.pendingEmailByChat
          : {},
      notionDbIds: pickNotesDbId(parsed.notionDbIds),
      conversationByChat:
        parsed.conversationByChat && typeof parsed.conversationByChat === 'object'
          ? (parsed.conversationByChat as Record<string, StoredTurn[]>)
          : {},
      recentReminderFires: Array.isArray(parsed.recentReminderFires)
        ? (parsed.recentReminderFires as StoredReminderFire[])
        : [],
      apiCreditDown: parsed.apiCreditDown === true,
      apiCreditAlertAt: typeof parsed.apiCreditAlertAt === 'number' ? parsed.apiCreditAlertAt : null,
    };
  } catch {
    return empty;
  }
}
