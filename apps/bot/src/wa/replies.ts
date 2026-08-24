// Centralized Hebrew reply templates — written in צ׳יקו's voice.
// צ׳יקו's personality is defined in /personality.md at the repo root; keep these
// templates consistent with it: calm, concise, quietly witty, no emojis.
//
// Since the agent migration, conversational replies are composed by the model.
// What remains here: admin/bind, voice-note plumbing, error fallbacks, and the
// proactive scheduler messages (digest, previews, reminders, follow-ups).

import {
  formatHebrewDayDate,
  formatHebrewTime,
  isoDateInJerusalem,
} from '@personal-assistant/shared';
import type { GcalEvent } from '../gcal.js';
import type { Budget, Expense } from '../sheets.js';
import type { FinanceStatus } from '../finance.js';
import type { HealthReport } from '../log/transcripts.js';
import type { Reminder } from '../reminders.js';

function ils(amount: number): string {
  return `₪${Number.isInteger(amount) ? amount : amount.toFixed(2)}`;
}

// Pick a random variant, avoiding the one used last time for the same key —
// receiving the identical sentence twice in a row is what makes a bot feel
// like a bot.
const lastVariant = new Map<string, number>();
function vary(key: string, options: string[]): string {
  let i = Math.floor(Math.random() * options.length);
  if (options.length > 1 && i === lastVariant.get(key)) i = (i + 1) % options.length;
  lastVariant.set(key, i);
  return options[i]!;
}

const MONTH_NAME_FORMATTER = new Intl.DateTimeFormat('he-IL', {
  timeZone: 'Asia/Jerusalem',
  month: 'long',
});

function sumAmounts(expenses: Expense[]): number {
  return expenses.reduce((s, e) => s + e.amount, 0);
}

function totalsByCategory(expenses: Expense[]): [string, number][] {
  const byCategory = new Map<string, number>();
  for (const e of expenses) {
    const key = e.category ?? 'אחר';
    byCategory.set(key, (byCategory.get(key) ?? 0) + e.amount);
  }
  return [...byCategory.entries()].sort((a, b) => b[1] - a[1]);
}

// "מזה קבועות X · משתנות Y" — only when the split actually splits something.
function fixedSplitLine(expenses: Expense[], fixedCategories: string[]): string | null {
  if (fixedCategories.length === 0) return null;
  const fixedSet = new Set(fixedCategories.map((c) => c.trim().toLowerCase()));
  const total = sumAmounts(expenses);
  const fixed = sumAmounts(
    expenses.filter((e) => fixedSet.has((e.category ?? '').trim().toLowerCase())),
  );
  if (fixed <= 0 || fixed >= total) return null;
  return `מזה קבועות ${ils(fixed)} · משתנות ${ils(total - fixed)}.`;
}

// "עלייה של 12% לעומת..." — null when there is nothing to compare to.
function comparisonLine(total: number, prevTotal: number, prevLabel: string): string | null {
  if (prevTotal <= 0) return null;
  const pct = Math.round(((total - prevTotal) / prevTotal) * 100);
  if (Math.abs(pct) <= 2) return `כמעט אותו דבר כמו ${prevLabel} (${ils(prevTotal)}).`;
  if (pct > 0) return `עלייה של ${pct}% לעומת ${prevLabel} (${ils(prevTotal)}).`;
  return `ירידה של ${-pct}% לעומת ${prevLabel} (${ils(prevTotal)}).`;
}

// The Saturday pace section — where the financial month (billing cycle)
// stands against the plan. Projection is noise in the first couple of days,
// so it starts on day 3.
function paceLines(pace: FinanceStatus): string[] {
  const lines = [
    `קצב חודשי: יצאו ${ils(pace.discretionarySpent)} מתוך ${ils(pace.discretionaryBudget)} פנויים · נשארו ${ils(pace.discretionaryRemaining)} ל-${pace.daysLeft} ימים.`,
  ];
  if (pace.dayOfCycle >= 3) {
    const verdict = pace.savingsOnTrack ? 'החיסכון במסלול.' : 'בקצב הזה החיסכון בסכנה.';
    lines.push(`צפי לסוף החודש: ${ils(pace.projectedMonthEnd)}. ${verdict}`);
  }
  return lines;
}

// "בעוד 25 דקות" / "בעוד שעה" / "בעוד שעה וחצי" — a reminder an hour out
// shouldn't say "בעוד 60 דקות" like a microwave.
export function relativeMinutes(minutes: number): string {
  if (minutes < 50) return `בעוד ${minutes} דקות`;
  if (minutes < 75) return 'בעוד שעה';
  if (minutes < 105) return 'בעוד שעה וחצי';
  return `בעוד ${Math.round(minutes / 60)} שעות`;
}

function eventLine(e: GcalEvent): string {
  const when = e.allDay ? 'כל היום' : formatHebrewTime(e.start);
  const loc = e.location ? ` · ${e.location}` : '';
  return `• ${when} · ${e.title}${loc}`;
}

// Events as bullet lines, with a weekday header per day when the list spans
// more than one Jerusalem calendar day.
function eventLinesGrouped(events: GcalEvent[]): string[] {
  const days = new Set(events.map((e) => isoDateInJerusalem(e.start)));
  const lines: string[] = [];
  let currentDay = '';
  for (const e of events) {
    if (days.size > 1) {
      const day = isoDateInJerusalem(e.start);
      if (day !== currentDay) {
        currentDay = day;
        if (lines.length > 0) lines.push('');
        lines.push(`${formatHebrewDayDate(e.start)}:`);
      }
    }
    lines.push(eventLine(e));
  }
  return lines;
}

export const replies = {
  // ---- Admin / bind ----

  notInOwnerScope: () => 'הפקודה הזו שמורה לבעלים בלבד.',

  groupNotBound: () => 'הקבוצה הזו לא מקושרת. שלח /bind כדי לחבר אותה.',

  groupBound: () => 'מחובר. אני מאזין לקבוצה הזו מעכשיו. אפשר להתחיל.',

  alreadyBound: () => 'כבר מקושר. אין צורך לחזור על זה.',

  // ---- Voice notes ----

  heard: (transcript: string) => `שמעתי: "${transcript}"`,

  voiceNotConfigured: () =>
    'עוד לא חיברו לי אוזניים — תמלול הודעות קוליות לא מוגדר. תבקש מקלוד להשלים את ההגדרה.',

  voiceTooLong: () => 'ההודעה ארוכה מדי בשבילי (מעל 3 דקות). תמצת?',

  voiceTranscriptionError: () => 'לא הצלחתי לתמלל את ההודעה. נסה שוב, או כתוב לי.',

  imageDownloadError: () => 'לא הצלחתי להוריד את התמונה. נסה לשלוח שוב.',

  // ---- Errors ----

  agentError: () =>
    vary('agentError', [
      'משהו השתבש מהצד שלי. נסה שוב בעוד רגע.',
      'תקלה זמנית בעיבוד. עוד ניסיון בעוד רגע?',
    ]),

  // Billing alerts are deliberately not run through vary(): this is the one
  // message that has to be unmistakable, and it must never read like the
  // generic "try again in a moment" the owner has learned to ignore. No model
  // call is involved — by definition there is no credit left to make one.
  apiCreditExhausted: () =>
    'נגמר לי הקרדיט ב-Anthropic, אז אני לא יכול לחשוב עד שתטען. ' +
    'תיכנס ל-console.anthropic.com ותוסיף קרדיט. ההודעות שלך ימשיכו להגיע אליי בינתיים.',

  apiKeyInvalid: () =>
    'מפתח ה-API שלי נדחה. כנראה נמחק או הוחלף. ' +
    'תבדוק ב-console.anthropic.com ותעדכן לי אותו ב-Fly.',

  apiCreditRestored: () => 'הקרדיט חזר. אני שוב זמין.',

  // ---- Proactive messages (scheduler) ----

  // The one morning message. On WEEKLY_REVIEW_DAY it also carries the week
  // ahead and last week's spending — the weekly review has no message of its
  // own. `weekAhead` must exclude today's events; they are already listed.
  morningDigest: (opts: {
    events: GcalEvent[];
    todos: string[];
    now: Date;
    weekAhead?: GcalEvent[] | null;
    lastWeekExpenses?: Expense[] | null;
  }) => {
    const lines: string[] = [];
    const greeting = `בוקר טוב, ${formatHebrewDayDate(opts.now)}.`;
    if (opts.events.length === 0) {
      lines.push(
        `${greeting} ${vary('digestEmpty', [
          'היומן פנוי היום. תנצל את זה.',
          'שום דבר ביומן היום. יום שכולו שלך.',
          'היומן ריק היום. נדיר ונעים.',
        ])}`,
      );
    } else {
      lines.push(
        `${greeting} ${vary('digestHeader', [
          'היום ביומן:',
          'מה שמחכה לך היום:',
          'התוכנית להיום:',
        ])}`,
      );
      for (const e of opts.events) lines.push(eventLine(e));
    }

    if (opts.weekAhead) {
      lines.push('');
      if (opts.weekAhead.length === 0) {
        lines.push('שאר השבוע פנוי ביומן. שיא אישי.');
      } else {
        lines.push(
          vary('weeklyHeader', ['שאר השבוע:', 'וההמשך השבוע:', 'מה שמחכה בהמשך השבוע:']),
        );
        lines.push(...eventLinesGrouped(opts.weekAhead));
      }
    }

    if (opts.todos.length > 0) {
      lines.push('');
      lines.push(`משימות פתוחות (${opts.todos.length}):`);
      for (const t of opts.todos.slice(0, 5)) lines.push(`• ${t}`);
      if (opts.todos.length > 5) lines.push(`…ועוד ${opts.todos.length - 5}.`);
    }

    if (opts.lastWeekExpenses && opts.lastWeekExpenses.length > 0) {
      const top = totalsByCategory(opts.lastWeekExpenses).slice(0, 3);
      lines.push('');
      lines.push(`הוצאות בשבוע שעבר: ${ils(sumAmounts(opts.lastWeekExpenses))}.`);
      lines.push(top.map(([cat, sum]) => `${cat} · ${ils(sum)}`).join(' | '));
    }

    return lines.join('\n');
  },

  // A short look at tomorrow. Sent on its own around 21:00, except on
  // EXPENSE_SUMMARY_DAY — there it is appended to the 20:00 expense summary.
  eveningPreview: (opts: { events: GcalEvent[]; reminders: Reminder[]; now: Date }) => {
    const lines: string[] = [];
    if (opts.events.length === 0) {
      lines.push(
        vary('previewEmpty', [
          'לפני שנסגר היום — מחר היומן פנוי. תישן טוב.',
          'הצצה למחר: כלום ביומן. חלום.',
          'מחר פנוי לגמרי. לילה טוב.',
        ]),
      );
    } else {
      lines.push(
        vary('previewHeader', [
          'לפני שנסגר היום — מחר:',
          'הצצה למחר:',
          'מחר בקצרה:',
        ]),
      );
      for (const e of opts.events) lines.push(eventLine(e));
    }
    if (opts.reminders.length > 0) {
      lines.push('');
      lines.push('תזכורות מחר:');
      for (const r of opts.reminders) {
        lines.push(`• ${formatHebrewTime(new Date(r.fireAtIso))} · ${r.text}`);
      }
    }
    return lines.join('\n');
  },

  // Saturday evening — the week's spending (Sunday to now), with last week
  // as a reference point. The evening preview is appended to it by the
  // scheduler, so Saturday gets one evening message instead of two.
  expenseSummary: (opts: {
    expenses: Expense[];
    prevWeekTotal: number;
    fixedCategories: string[];
    pace: FinanceStatus | null; // null = no financial plan configured
  }) => {
    if (opts.expenses.length === 0) {
      return vary('expenseSummaryEmpty', [
        'סיכום הוצאות שבועי: לא נרשם כלום השבוע. או שחסכת, או ששכחת לרשום.',
        'שבוע בלי הוצאות רשומות. הגיליון ריק. מרשים, או חשוד.',
      ]);
    }

    const total = sumAmounts(opts.expenses);
    const sorted = totalsByCategory(opts.expenses);

    const header = vary('expenseSummaryHeader', [
      'סיכום הוצאות שבועי',
      'החשבון השבועי',
      'שבוע טוב. ההוצאות של השבוע שהיה',
    ]);
    const lines = [`${header} — ${ils(total)} ב-${opts.expenses.length} הוצאות.`];
    for (const [cat, sum] of sorted.slice(0, 6)) lines.push(`• ${cat} · ${ils(sum)}`);
    if (sorted.length > 6) {
      const rest = sorted.slice(6).reduce((s, [, sum]) => s + sum, 0);
      lines.push(`…ועוד ${sorted.length - 6} קטגוריות · ${ils(rest)}.`);
    }

    const split = fixedSplitLine(opts.expenses, opts.fixedCategories);
    if (split) lines.push(split);

    const comparison = comparisonLine(total, opts.prevWeekTotal, 'שבוע שעבר');
    if (comparison) {
      lines.push('');
      lines.push(comparison);
    }

    if (opts.pace) {
      lines.push('');
      lines.push(...paceLines(opts.pace));
    }

    return lines.join('\n');
  },

  // The "safe to spend today" line inside the morning digest (fallback path;
  // normally the model composes it from the same numbers).
  allowanceDigestLine: (s: FinanceStatus) => {
    if (s.discretionaryBudget <= 0) {
      return 'ההוצאות הקבועות לבדן עוברות את מה שנשאר אחרי החיסכון. שווה לעדכן את התוכנית.';
    }
    if (s.overBudget) {
      return `התקציב החודשי נגמר — חריגה של ${ils(-s.discretionaryRemaining)}. יום רזה היום.`;
    }
    const horizon = s.daysLeft === 1 ? 'היום האחרון של החודש' : `עוד ${s.daysLeft} ימים`;
    return `מסגרת להיום: ${ils(s.safeToSpendToday)} · נשאר החודש ${ils(s.discretionaryRemaining)} · ${horizon}.`;
  },

  // The 1st of the month — last month in full: total, budgets, biggest hit.
  monthlySummary: (opts: {
    expenses: Expense[];
    prevMonthTotal: number;
    budgets: Budget[];
    monthStartIso: string; // first day of the summarized month
    incomeTotal: number; // logged incomes that month; 0 = no line
  }) => {
    const monthName = MONTH_NAME_FORMATTER.format(new Date(`${opts.monthStartIso}T12:00:00`));
    if (opts.expenses.length === 0) {
      return `סיכום ${monthName}: אין הוצאות רשומות. חודש נקי, לפחות על הנייר.`;
    }

    const total = sumAmounts(opts.expenses);
    const budgetByKey = new Map(opts.budgets.map((b) => [b.category.trim().toLowerCase(), b]));

    const lines = [`סיכום ${monthName} — ${ils(total)} ב-${opts.expenses.length} הוצאות.`];
    for (const [cat, sum] of totalsByCategory(opts.expenses).slice(0, 8)) {
      const budget = budgetByKey.get(cat.trim().toLowerCase());
      if (budget && budget.monthly > 0) {
        const over = sum > budget.monthly ? ' · חריגה' : '';
        lines.push(`• ${cat} · ${ils(sum)} מתוך ${ils(budget.monthly)}${over}`);
      } else {
        lines.push(`• ${cat} · ${ils(sum)}`);
      }
    }

    const split = fixedSplitLine(
      opts.expenses,
      opts.budgets.filter((b) => b.fixed).map((b) => b.category),
    );
    if (split) lines.push(split);

    const biggest = opts.expenses.reduce((a, b) => (b.amount > a.amount ? b : a));
    const what = biggest.description ?? biggest.category;
    if (what) lines.push(`ההוצאה הגדולה של החודש: ${what} · ${ils(biggest.amount)}.`);

    if (opts.incomeTotal > 0) {
      const net = opts.incomeTotal - total;
      const verdict = net >= 0 ? `נשארו ${ils(net)} ביד.` : `יצא יותר ממה שנכנס (${ils(-net)}).`;
      lines.push(`נכנסו החודש ${ils(opts.incomeTotal)}. ${verdict}`);
    }

    const comparison = comparisonLine(total, opts.prevMonthTotal, 'החודש הקודם');
    if (comparison) {
      lines.push('');
      lines.push(comparison);
    }

    return lines.join('\n');
  },

  // ---- Email ----

  // The interrupt: something in the inbox that genuinely can't wait for the
  // evening. Rationed by the scheduler, so it should feel like it earned it.
  emailAlert: (opts: { lines: string[]; offer: string | null }) => {
    const out = [
      vary('emailAlertHeader', [
        'הגיע משהו שלא כדאי לחכות איתו:',
        'מייל שדורש התייחסות עכשיו:',
        'משהו בתיבה שלא שווה לפספס:',
      ]),
      ...opts.lines.map((l) => `• ${l}`),
    ];
    if (opts.offer) {
      out.push('');
      out.push(opts.offer);
    }
    return out.join('\n');
  },

  // The rest of the inbox, folded into a message that was going out anyway.
  heldEmailRoundup: (lines: string[]) =>
    [
      vary('heldEmailHeader', [
        'ומהתיבה, בלי למהר:',
        'מה שהצטבר במייל:',
        'מיילים שחיכו לרגע נוח:',
      ]),
      ...lines.map((l) => `• ${l}`),
    ].join('\n'),

  // ---- Weekly self-audit ----

  // Appended to the Saturday message only when something actually broke —
  // a clean week says nothing at all. The point is that the user stops
  // discovering bugs by noticing them.
  healthReport: (report: HealthReport) => {
    const lines = [
      vary('healthHeader', [
        'ומצד שלי — לא הכל עבד השבוע:',
        'דוח תקלות קטן מהשבוע שלי:',
        'שווה שתדע, נתקעתי כמה פעמים השבוע:',
      ]),
    ];
    for (const f of report.failuresByTool.slice(0, 4)) {
      lines.push(`• ${f.tool} · ${f.count === 1 ? 'כשל אחד' : `${f.count} כשלים`} · ${f.sample}`);
    }
    if (report.deadTurns > 0) {
      lines.push(
        report.deadTurns === 1
          ? '• הודעה אחת שלך נשארה בלי תשובה.'
          : `• ${report.deadTurns} הודעות שלך נשארו בלי תשובה.`,
      );
    }
    lines.push('שווה להעביר את זה לקלוד שיתקן.');
    return lines.join('\n');
  },

  // The actual ping when a user reminder fires.
  reminderFire: (text: string) => `תזכורת: ${text}.`,

  eventReminder: (opts: { event: GcalEvent; now: Date }) => {
    const loc = opts.event.location ? ` · ${opts.event.location}` : '';
    const when = relativeMinutes(
      Math.round((opts.event.start.getTime() - opts.now.getTime()) / 60_000),
    );
    return `תזכורת: ${opts.event.title} ${when} · ${formatHebrewTime(opts.event.start)}${loc}.`;
  },

  // A gift nudge a few days before a birthday on the calendar.
  birthdayHeadsUp: (opts: { title: string; daysUntil: number }) => {
    const when = opts.daysUntil === 1 ? 'מחר' : `בעוד ${opts.daysUntil} ימים`;
    return vary('birthdayHeadsUp', [
      `שים לב — ${opts.title} ${when}. יש כבר מתנה, או שנוסיף משימה?`,
      `תזכורת קטנה: ${opts.title} ${when}. מתנה מסודרת?`,
      `${opts.title} ${when}. אם צריך מתנה, עכשיו הזמן.`,
    ]);
  },

  // Sent a while after a notable event (doctor, interview…) has ended.
  // Templates keep the title as a standalone fragment so any noun phrase works.
  eventFollowup: (title: string) =>
    vary('eventFollowup', [
      `${title} — נו, איך היה?`,
      `${title} מאחוריך. איך היה?`,
      `רק מתעניין — איך היה ${title}?`,
    ]),
};
