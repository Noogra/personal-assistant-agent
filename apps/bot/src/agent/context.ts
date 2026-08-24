// The per-message dynamic context, rendered as the single user turn. Keep
// this small: the static rules live in the cached system prompt; this block
// carries only what changes between messages.

import type { MemoryFact } from '../memory.js';
import type { RecurringItem } from '../sheets.js';
import type { PendingEmailDraft, TouchedEvent } from './types.js';

export interface ConversationTurn {
  // null when the bot opened — a reminder firing, a digest. The user's next
  // message is very often a reply to one of these.
  user: string | null;
  bot: string;
}

export interface RecentReminderFire {
  text: string;
  recurrence: string;
  minutesAgo: number;
}

export interface AgentContext {
  // ISO datetime in Asia/Jerusalem with offset, e.g. "2026-08-03T14:30:00+03:00"
  currentIsoJerusalem: string;
  senderName?: string | undefined;
  // The raw user message text (Hebrew).
  message: string;
  memoryFacts: MemoryFact[];
  // Events recently created/listed in this chat, oldest first.
  knownEvents: TouchedEvent[];
  // The user's currently-open todo titles.
  openTodos: string[];
  // Canonical expense category names (from the Budgets tab).
  expenseCategories: string[];
  // Itemized recurring costs (from the Recurring tab).
  recurringCosts: RecurringItem[];
  // An outgoing email drafted last turn, awaiting the user's confirmation.
  pendingEmail?: PendingEmailDraft | null;
  // Emails the scheduler recently alerted the user about.
  recentEmailAlerts?: { id: string; from: string; subject: string }[];
  // Last few (user, bot) pairs, oldest first.
  recentTurns: ConversationTurn[];
  // Reminders that went off in the last hour and a half.
  recentReminderFires?: RecentReminderFire[] | undefined;
}

export function renderAgentContext(ctx: AgentContext): string {
  const lines: string[] = [
    `Current datetime (Asia/Jerusalem): ${ctx.currentIsoJerusalem}`,
  ];
  if (ctx.senderName) lines.push(`User: ${ctx.senderName}`);

  if (ctx.memoryFacts.length > 0) {
    lines.push('');
    lines.push('Saved long-term facts (id · fact). Some are time-boxed and drop themselves:');
    for (const f of ctx.memoryFacts) {
      const until = f.validUntilIso ? ` (applies through ${f.validUntilIso})` : '';
      lines.push(`- [${f.id}] ${f.text}${until}`);
    }
  }

  if (ctx.knownEvents.length > 0) {
    lines.push('');
    lines.push(
      'Calendar events recently created/listed in this chat (when the user refers to one, pass its id):',
    );
    for (const e of ctx.knownEvents) lines.push(`- [${e.id}] ${e.title} · ${e.whenIso}`);
  }

  if (ctx.openTodos.length > 0) {
    lines.push('');
    lines.push("The user's open todos:");
    for (const t of ctx.openTodos) lines.push(`- ${t}`);
  }

  if (ctx.expenseCategories.length > 0) {
    lines.push('');
    lines.push(
      'The user\'s expense categories — this is the complete list, including ones with no budget attached. Record every expense under one of these exact names (the closest match wins), and answer "which categories do I have" from exactly this list:',
    );
    for (const c of ctx.expenseCategories.slice(0, 30)) lines.push(`- ${c}`);
  }

  if (ctx.recurringCosts.length > 0) {
    lines.push('');
    lines.push(
      'Recurring monthly costs (name · ₪/month · category). Reserved automatically by the plan — never re-record them as expenses unless an actual bill is paid:',
    );
    for (const r of ctx.recurringCosts.slice(0, 30)) {
      const note = r.note ? ` (${r.note})` : '';
      // Israeli month format, so replies never inherit ISO dates.
      const until = r.until ? ` · עד ${r.until.slice(5)}/${r.until.slice(0, 4)}` : '';
      lines.push(`- ${r.name} · ₪${r.amount} · ${r.category ?? 'ללא קטגוריה'}${until}${note}`);
    }
  }

  if (ctx.pendingEmail) {
    lines.push('');
    lines.push(
      'Pending outgoing email draft awaiting user confirmation. If this message confirms sending, call email_send_confirmed; if it asks for changes, call email_draft again with the edits; if it declines, acknowledge — the draft expires on its own:',
    );
    const firstLine = ctx.pendingEmail.bodyText.split('\n')[0] ?? '';
    lines.push(`- To: ${ctx.pendingEmail.to} · Subject: ${ctx.pendingEmail.subject} · ${firstLine}`);
  }

  if (ctx.recentEmailAlerts && ctx.recentEmailAlerts.length > 0) {
    lines.push('');
    lines.push(
      'Emails recently alerted about (id · from · subject) — when the user refers to "the email about…", pass its id to email_read:',
    );
    for (const e of ctx.recentEmailAlerts) lines.push(`- [${e.id}] ${e.from} · ${e.subject}`);
  }

  if (ctx.recentReminderFires && ctx.recentReminderFires.length > 0) {
    lines.push('');
    lines.push(
      'Reminders that just went off (the user may well be answering one of these — "כבר עשיתי", "בסדר", "עוד שעה"):',
    );
    for (const r of ctx.recentReminderFires) {
      const repeat = r.recurrence === 'none' ? 'one-off, already removed' : `repeats ${r.recurrence}`;
      lines.push(`- ${r.minutesAgo} minutes ago: ${r.text} (${repeat})`);
    }
  }

  if (ctx.recentTurns.length > 0) {
    lines.push('');
    lines.push('Recent conversation (chronological, oldest first):');
    for (const t of ctx.recentTurns) {
      // No "User:" line for a message the bot sent unprompted.
      if (t.user !== null) lines.push(`User: ${t.user}`);
      lines.push(`Bot:  ${t.bot}`);
    }
  }

  lines.push('');
  lines.push('User message (Hebrew):');
  lines.push(ctx.message);
  return lines.join('\n');
}
