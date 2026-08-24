// Shared agent types: what a turn touches, what can be undone, and the
// dependency bundle the tools close over.

import type { Env } from '../env.js';
import type { Logger } from '../log/logger.js';
import type { CreateEventInput, GoogleCalendar, UpdateEventPatch } from '../gcal.js';
import type { GoogleSheets } from '../sheets.js';
import type { GoogleTasks } from '../tasks.js';
import type { GoogleGmail } from '../gmail.js';
import type { GoogleContacts } from '../contacts.js';
import type { MarketData } from '../market.js';
import type { NotionClient } from '../notion.js';
import type { RemindersStore } from '../reminders.js';
import type { MemoryStore } from '../memory.js';
import type { StateStore } from '../state.js';

// A calendar event the bot just created/listed — remembered per chat so the
// next message can reference "the event you made" / "the second one".
export interface TouchedEvent {
  id: string;
  title: string;
  whenIso: string;
}

// The bot's last reversible calendar action, for "בטל את זה".
export type UndoableAction =
  | { kind: 'create'; eventId: string; title: string }
  | { kind: 'delete'; snapshot: CreateEventInput }
  | { kind: 'update'; eventId: string; title: string; revert: UpdateEventPatch };

// An outgoing email drafted by the agent, awaiting the user's explicit "send"
// in a later message. Persisted per chat (StateStore) with a short TTL.
export interface PendingEmailDraft {
  to: string;
  subject: string;
  bodyText: string;
  threadId?: string | null;
  inReplyTo?: string | null;
  references?: string | null;
}

export interface AgentDeps {
  env: Env;
  log: Logger;
  gcal: GoogleCalendar;
  sheets: GoogleSheets | null;
  tasks: GoogleTasks | null;
  gmail: GoogleGmail | null;
  contacts: GoogleContacts | null;
  market: MarketData | null;
  notion: NotionClient | null;
  reminders: RemindersStore;
  memory: MemoryStore;
  state: StateStore;
}

// Mutable per-message bookkeeping the tools write into as they run; the
// router persists it after the loop finishes (same contract the old
// handlers had via HandlerResult).
export interface TurnState {
  chatJid: string;
  now: Date;
  touchedEvents: TouchedEvent[];
  // undefined = untouched this turn, null = cleared (undo), value = replace.
  undoable?: UndoableAction | null;
  // Same tri-state for the outgoing email draft. Drafting writes here; the
  // router persists it post-loop, so email_send_confirmed (which reads only
  // the persisted state) can never fire in the same turn as the draft.
  pendingEmail?: PendingEmailDraft | null;
  todosMutated: boolean;
  budgetsMutated: boolean;
  // Expenses/incomes changed this turn — the router drops the cached finance
  // context so a newly used category is in the next turn's prompt.
  financesMutated: boolean;
}
