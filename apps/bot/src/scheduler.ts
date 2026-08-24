// Proactive messages — the bot speaks first. Kept deliberately few: every one
// of these is an interruption, so days that would produce two messages fold
// them into one.
//   1. Morning digest: today's agenda, open todos and the "safe to spend
//      today" line, in one message at DIGEST_TIME (Jerusalem wall clock). On
//      WEEKLY_REVIEW_DAY the same message also carries the week ahead and
//      last week's spending — the weekly review has no message of its own.
//   2. Event reminders: a ping REMIND_MINUTES_BEFORE a timed event starts.
//   3. Post-event follow-ups: "נו, איך היה?" a while after a notable event
//      (doctor, interview…) ends — at most one per day.
//   4. Expense summary: the week's spending vs the week before, on
//      EXPENSE_SUMMARY_DAY at EXPENSE_SUMMARY_TIME (default Saturday 20:00),
//      with the evening preview appended — that day's only evening message.
//      A week with tool failures also gets a short self-audit here; a clean
//      week adds nothing, so the section is a signal, not a fixture.
//   5. Evening preview: a short look at tomorrow around EVENING_PREVIEW_TIME,
//      on every day the expense summary didn't already carry it.
//   6. Monthly expense summary: the financial month (billing cycle) that just
//      closed vs the one before, with budget performance, on MONTH_START_DAY
//      at MONTHLY_SUMMARY_TIME.
//   7. Email alerts: every EMAIL_POLL_MINUTES the unread inbox is scanned and
//      a small model call sorts what matters (bills, deliveries, appointments)
//      into urgent and not. Daytime only; each email evaluated once. Urgent
//      mail interrupts, at most MAX_EMAIL_INTERRUPTS_PER_DAY times a day;
//      the rest is held and appended to the next digest or evening preview.
//
// Market data is on-demand only (ask and the stock tools answer) — there is no
// scheduled market brief.
//
// Runs on a simple interval tick. Messages go to the bound group if one
// exists, otherwise to the owner's DM. If WhatsApp is mid-reconnect the tick
// is skipped and retried — the digest has a 2h grace window, so a restart at
// 07:31 still delivers it (once; the sent-day is persisted in the state file).

import {
  formatHebrewDayDate,
  formatHebrewTime,
  hebrewWeekday,
  isoDateInJerusalem,
  nowIsoInJerusalem,
} from '@personal-assistant/shared';
import { computeFinanceStatus, financeCycleRange, type FinanceStatus } from './finance.js';
import {
  FOLLOWUP_LOOKBACK_MS,
  isBirthdayTitle,
  isFollowupHour,
  pickFollowupEvent,
} from './followups.js';
import { composeEmailAlert, composeProactive } from './proactive.js';
import { checkApiCredit } from './billing.js';
import { getCurrentSocket } from './wa/connection.js';
import { e164ToIndividualJid } from './wa/jid.js';
import type { WASocket } from '@whiskeysockets/baileys';
import { MEMORY_TURNS } from './wa/router.js';
import { replies } from './wa/replies.js';
import type { Env } from './env.js';
import type { Logger } from './log/logger.js';
import type { GoogleCalendar } from './gcal.js';
import type { Budget, Expense, GoogleSheets } from './sheets.js';
import { dueSuffixHe, type GoogleTasks } from './tasks.js';
import type { GoogleGmail } from './gmail.js';
import type { RemindersStore } from './reminders.js';
import type { StateStore } from './state.js';
import type { TranscriptLog } from './log/transcripts.js';

const TICK_MS = 30_000;
const DIGEST_GRACE_MINUTES = 120;
// Follow-ups aren't time-critical — scan every 10 minutes to keep the extra
// calendar reads cheap.
const FOLLOWUP_SCAN_MS = 10 * 60_000;
// Email alerts: daytime window (emails aren't worth a 3am buzz) and a cap on
// how many new emails one poll evaluates (snippets only — no body fetches).
const EMAIL_ALERT_START_HOUR = 8;
const EMAIL_ALERT_END_HOUR = 22;
// Billing health: checked hourly during waking hours only, and re-alerted
// once a day while still down — enough to be noticed, not enough to nag.
const CREDIT_CHECK_INTERVAL_MS = 60 * 60_000;
const CREDIT_REALERT_MS = 24 * 60 * 60_000;
const EMAIL_ALERT_BATCH_CAP = 8;
// How many fired reminders to keep around for context. Small: this answers
// "what did you just ping me about", not "what have I ever been reminded of".
const REMINDER_FIRES_CAP = 10;
// How many times a day email may interrupt on its own. Everything beyond this
// waits for the next digest or evening preview.
const MAX_EMAIL_INTERRUPTS_PER_DAY = 2;
const HHMM_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Jerusalem',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

// Every message the bot sends on its own initiative goes through here, and
// nowhere else. Sending and remembering must not be separable: the bug this
// fixes was a reminder going out with no record of it, so a reply of "כבר
// שתיתי" a minute later reached an agent that had never heard of water.
async function sendProactive(
  sock: WASocket,
  deps: SchedulerDeps,
  jid: string,
  text: string,
): Promise<void> {
  await sock.sendMessage(jid, { text });
  deps.state.rememberTurn(jid, null, text, MEMORY_TURNS);
}

export interface SchedulerDeps {
  env: Env;
  log: Logger;
  gcal: GoogleCalendar;
  sheets: GoogleSheets | null;
  tasks: GoogleTasks | null;
  gmail: GoogleGmail | null;
  reminders: RemindersStore;
  state: StateStore;
  // Read-only here: the weekly self-audit summarizes what broke.
  transcripts: TranscriptLog;
}

export function startScheduler(deps: SchedulerDeps): void {
  const log = deps.log.child({ module: 'scheduler' });
  const followupScan = { lastAt: 0 };
  const emailScan = { lastAt: 0 };
  const creditScan = { lastAt: 0 };
  let ticking = false;

  setInterval(() => {
    if (ticking) return; // don't overlap slow ticks
    ticking = true;
    void tick(deps, log, followupScan, emailScan, creditScan)
      .catch((err) => log.error({ err }, 'Scheduler tick failed.'))
      .finally(() => {
        ticking = false;
      });
  }, TICK_MS);
  log.info(
    { digestTime: deps.env.DIGEST_TIME, remindMinutesBefore: deps.env.REMIND_MINUTES_BEFORE },
    'Scheduler started.',
  );
}

async function tick(
  deps: SchedulerDeps,
  log: Logger,
  followupScan: { lastAt: number },
  emailScan: { lastAt: number },
  creditScan: { lastAt: number },
): Promise<void> {
  const sock = getCurrentSocket();
  if (!sock) return; // reconnecting — try again next tick

  const now = new Date();
  const recipient =
    deps.state.boundGroupJid ??
    deps.state.ownerDmJid ??
    e164ToIndividualJid(deps.env.OWNER_PHONE_E164);

  // Runs before everything else: if the key is dead, every model-composed
  // message below silently falls back to a template, and the owner would
  // never learn why. This is the only path that tells them.
  await creditHealthCheck(deps, log, sock, recipient, creditScan, now);

  // ---- Morning digest (agenda + todos + safe-to-spend, one message; on
  // WEEKLY_REVIEW_DAY the week ahead and last week's spending ride along) ----
  const today = isoDateInJerusalem(now);
  if (
    deps.state.lastDigestDay !== today &&
    minutesSinceWallClock(now, deps.env.DIGEST_TIME, DIGEST_GRACE_MINUTES) !== null
  ) {
    const isWeeklyDay = jerusalemWeekday(now) === deps.env.WEEKLY_REVIEW_DAY;
    const toIso = endOfTodayIso(now);
    const events = await deps.gcal.listEvents({ fromIso: nowIsoInJerusalem(now), toIso });
    // The week ahead starts tomorrow — today's events are listed above it.
    const weekAhead = isWeeklyDay
      ? await deps.gcal.listEvents({
          fromIso: toIso,
          toIso: nowIsoInJerusalem(new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000)),
        })
      : null;
    let lastWeekExpenses: Expense[] | null = null;
    if (isWeeklyDay && deps.sheets) {
      try {
        lastWeekExpenses = await deps.sheets.listExpenses({
          fromIso: isoDateInJerusalem(new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000)),
          toIso: today,
          category: null,
        });
      } catch (err) {
        log.warn({ err }, 'Failed to load last week\'s expenses — sending the digest without them.');
      }
    }
    let todos: string[] = [];
    if (deps.tasks) {
      try {
        // Sorted soonest-first by listOpen, so the digest's top-5 slice shows
        // the urgent end of the list rather than an arbitrary five.
        todos = (await deps.tasks.listOpen()).map(
          (t) => `${t.title}${dueSuffixHe(t.due, today)}`,
        );
      } catch (err) {
        log.warn({ err }, 'Failed to load todos for digest — sending without them.');
      }
    }
    // Money: the former 08:30 daily-allowance message, folded in here.
    let status: FinanceStatus | null = null;
    if (deps.sheets) {
      try {
        const plan = await deps.sheets.getPlan();
        if (plan.income != null) {
          const cycle = financeCycleRange(today, deps.env.MONTH_START_DAY);
          const [monthExpenses, budgets, recurring, incomes] = await Promise.all([
            deps.sheets.listExpenses({
              fromIso: cycle.fromIso,
              toIso: isoDateInJerusalem(new Date(now.getTime() + 24 * 60 * 60 * 1000)),
              category: null,
            }),
            deps.sheets.listBudgets().catch(() => [] as Budget[]),
            deps.sheets.listRecurring().catch(() => []),
            deps.sheets.listIncomes({ fromIso: cycle.fromIso, toIso: cycle.toIso }).catch(() => []),
          ]);
          status = computeFinanceStatus({
            plan: { income: plan.income, savingsGoal: plan.savingsGoal ?? 0 },
            budgets,
            monthExpenses,
            todayIso: today,
            cycleStartDay: deps.env.MONTH_START_DAY,
            incomes,
            recurring,
          });
        }
      } catch (err) {
        log.warn({ err }, 'Failed to load finance status for digest — sending without it.');
      }
    }
    const text = await composeProactive({
      env: deps.env,
      log,
      kind: isWeeklyDay ? 'sunday_digest' : 'morning_digest',
      data: composeData([
        ['Today (weekday and date, for the greeting)', [formatHebrewDayDate(now)]],
        ['Today\'s events (all already known to the user; empty = free day)', eventDataLines(events)],
        ...(isWeeklyDay
          ? ([
              ['The rest of the week, from tomorrow on', eventDataLines(weekAhead ?? [])],
            ] as [string, string[]][])
          : []),
        ['Open todos', todos.map((t) => `- ${t}`)],
        ...(isWeeklyDay
          ? ([["Last week's spending", expenseTotalLines(lastWeekExpenses)]] as [string, string[]][])
          : []),
        ['Money today (from the financial plan)', status ? allowanceDataLines(status) : []],
      ]),
      fallback:
        replies.morningDigest({ events, todos, now, weekAhead, lastWeekExpenses }) +
        (status ? `\n\n${replies.allowanceDigestLine(status)}` : ''),
    });
    // Anything the inbox held overnight rides along here rather than as its
    // own message. Appended verbatim — the classifier already wrote it.
    const heldEmails = deps.state.takeHeldEmailAlerts();
    await sendProactive(
      sock,
      deps,
      recipient,
      heldEmails.length > 0
        ? `${text}\n\n${replies.heldEmailRoundup(heldEmails.map((e) => e.line))}`
        : text,
    );
    deps.state.markDigestSent(today);
    // The weekly review has no message of its own — it just went out above.
    if (isWeeklyDay) deps.state.markWeeklyReviewSent(today);
    log.info(
      {
        events: events.length,
        todos: todos.length,
        allowance: status !== null,
        weekly: isWeeklyDay,
        weekAhead: weekAhead?.length ?? 0,
      },
      'Morning digest sent.',
    );
  }

  // ---- Birthday heads-up: a gift nudge 1–3 days ahead, once per birthday ----
  if (
    deps.state.lastBirthdayScanDay !== today &&
    minutesSinceWallClock(now, deps.env.DIGEST_TIME, DIGEST_GRACE_MINUTES) !== null
  ) {
    const dayMs = 24 * 60 * 60 * 1000;
    const ahead = await deps.gcal.listEvents({
      fromIso: endOfTodayIso(now), // from tomorrow — today's birthday is in the digest
      toIso: nowIsoInJerusalem(new Date(now.getTime() + 4 * dayMs)),
    });
    for (const event of ahead) {
      if (!isBirthdayTitle(event.title)) continue;
      if (deps.state.wasBirthdayAlerted(event.id)) continue;
      const daysUntil = Math.max(
        1,
        Math.round(
          (new Date(`${isoDateInJerusalem(event.start)}T12:00:00`).getTime() -
            new Date(`${today}T12:00:00`).getTime()) /
            dayMs,
        ),
      );
      await sendProactive(
        sock,
        deps,
        recipient,
        replies.birthdayHeadsUp({ title: event.title, daysUntil }),
      );
      deps.state.markBirthdayAlerted(event.id);
      log.info({ title: event.title, daysUntil }, 'Birthday heads-up sent.');
    }
    deps.state.markBirthdayScanDone(today);
  }

  // ---- User reminders ("תזכיר לי ב-16 לאכול תפוח") ----
  for (const r of deps.reminders.due(now)) {
    await sendProactive(sock, deps, recipient, replies.reminderFire(r.text));
    // A one-off reminder is deleted immediately below, so this is the only
    // record that it ever went off — and the only way the bot can answer
    // "כבר עשיתי" or re-arm it a minute later.
    deps.state.rememberReminderFire({ text: r.text, recurrence: r.recurrence }, REMINDER_FIRES_CAP);
    if (r.recurrence === 'none') deps.reminders.remove([r.id]);
    else deps.reminders.reschedule(r.id, now);
    log.info({ text: r.text, recurrence: r.recurrence }, 'Reminder fired.');
  }

  // ---- Event reminders ----
  const lookaheadMs = (deps.env.REMIND_MINUTES_BEFORE + 1) * 60_000;
  const upcoming = await deps.gcal.listEvents({
    fromIso: nowIsoInJerusalem(now),
    toIso: nowIsoInJerusalem(new Date(now.getTime() + lookaheadMs)),
  });
  for (const event of upcoming) {
    if (event.allDay) continue;
    if (event.start.getTime() <= now.getTime()) continue; // already started
    // Persisted, not in-memory: a restart must not re-ping an event that is
    // still inside the lookahead window.
    if (deps.state.wasEventReminded(event.id)) continue;
    deps.state.markEventReminded(event.id);
    await sendProactive(sock, deps, recipient, replies.eventReminder({ event, now }));
    log.info({ title: event.title }, 'Event reminder sent.');
  }

  // ---- Evening preview: a short look at tomorrow. On expense-summary day
  // the 20:00 summary already carried it (and marked it sent), so this only
  // fires on the other days — or if that message never went out. ----
  if (
    deps.state.lastEveningPreviewDay !== today &&
    minutesSinceWallClock(now, deps.env.EVENING_PREVIEW_TIME, DIGEST_GRACE_MINUTES) !== null
  ) {
    const preview = await buildEveningPreview(deps, now);
    await sendProactive(sock, deps, recipient, preview.text);
    deps.state.markEveningPreviewSent(today);
    log.info(
      { events: preview.events, reminders: preview.reminders, heldEmails: preview.heldEmails },
      'Evening preview sent.',
    );
  }

  // ---- Weekly expense summary: this week's spending, Saturday evening,
  // with tomorrow's preview appended — one evening message, not two ----
  if (
    deps.sheets &&
    jerusalemWeekday(now) === deps.env.EXPENSE_SUMMARY_DAY &&
    deps.state.lastExpenseSummaryDay !== today &&
    minutesSinceWallClock(now, deps.env.EXPENSE_SUMMARY_TIME, DIGEST_GRACE_MINUTES) !== null
  ) {
    const dayMs = 24 * 60 * 60 * 1000;
    // The week starts on Sunday; include today by ending the range tomorrow.
    const weekStartIso = isoDateInJerusalem(new Date(now.getTime() - jerusalemWeekday(now) * dayMs));
    const prevWeekStartIso = isoDateInJerusalem(
      new Date(now.getTime() - (jerusalemWeekday(now) + 7) * dayMs),
    );
    const [expenses, prevWeek, budgets, plan, monthExpenses, recurring, incomes] = await Promise.all([
      deps.sheets.listExpenses({
        fromIso: weekStartIso,
        toIso: isoDateInJerusalem(new Date(now.getTime() + dayMs)),
        category: null,
      }),
      deps.sheets.listExpenses({ fromIso: prevWeekStartIso, toIso: weekStartIso, category: null }),
      deps.sheets.listBudgets().catch(() => [] as Budget[]),
      deps.sheets.getPlan().catch(() => null),
      deps.sheets.listExpenses({
        fromIso: financeCycleRange(today, deps.env.MONTH_START_DAY).fromIso,
        toIso: isoDateInJerusalem(new Date(now.getTime() + dayMs)),
        category: null,
      }),
      deps.sheets.listRecurring().catch(() => []),
      deps.sheets
        .listIncomes(financeCycleRange(today, deps.env.MONTH_START_DAY))
        .catch(() => []),
    ]);
    let pace: FinanceStatus | null = null;
    if (plan?.income != null) {
      pace = computeFinanceStatus({
        plan: { income: plan.income, savingsGoal: plan.savingsGoal ?? 0 },
        budgets,
        monthExpenses,
        todayIso: today,
        cycleStartDay: deps.env.MONTH_START_DAY,
        incomes,
        recurring,
      });
    }
    // Same rule as the plan math: item categories count as fixed only when
    // Budgets doesn't already claim them.
    const budgetKeys = new Set(budgets.map((b) => b.category.trim().toLowerCase()));
    const fixedCategories = [
      ...budgets.filter((b) => b.fixed).map((b) => b.category),
      ...recurring
        .map((r) => r.category)
        .filter((c): c is string => c != null && !budgetKeys.has(c.trim().toLowerCase())),
    ];
    const summary = replies.expenseSummary({
      expenses,
      prevWeekTotal: prevWeek.reduce((s, e) => s + e.amount, 0),
      fixedCategories,
      pace,
    });
    // Fold the evening preview in rather than sending it again an hour later.
    const preview =
      deps.state.lastEveningPreviewDay === today ? null : await buildEveningPreview(deps, now);
    // ...and the week's own failures, when there were any.
    const health = deps.transcripts.auditSince(
      new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString(),
    );
    const audit =
      health.failuresByTool.length > 0 || health.deadTurns > 0
        ? replies.healthReport(health)
        : null;
    await sendProactive(
      sock,
      deps,
      recipient,
      [summary, preview?.text, audit].filter(Boolean).join('\n\n'),
    );
    deps.state.markExpenseSummarySent(today);
    if (preview) deps.state.markEveningPreviewSent(today);
    log.info(
      {
        expenses: expenses.length,
        withPreview: preview !== null,
        turns: health.turns,
        toolFailures: health.failuresByTool.reduce((a, f) => a + f.count, 0),
        deadTurns: health.deadTurns,
      },
      'Weekly expense summary sent.',
    );
  }

  // ---- Monthly expense summary: the cycle that just closed, on the
  // billing day (MONTH_START_DAY) ----
  if (
    deps.sheets &&
    Number(today.slice(8)) === deps.env.MONTH_START_DAY &&
    deps.state.lastMonthlySummaryDay !== today &&
    minutesSinceWallClock(now, deps.env.MONTHLY_SUMMARY_TIME, DIGEST_GRACE_MINUTES) !== null
  ) {
    const thisMonthStart = today;
    const lastMonthStart = shiftMonthStart(thisMonthStart, -1);
    const [expenses, prevMonth, budgets, incomes] = await Promise.all([
      deps.sheets.listExpenses({ fromIso: lastMonthStart, toIso: thisMonthStart, category: null }),
      deps.sheets.listExpenses({
        fromIso: shiftMonthStart(thisMonthStart, -2),
        toIso: lastMonthStart,
        category: null,
      }),
      deps.sheets.listBudgets().catch(() => [] as Budget[]),
      deps.sheets
        .listIncomes({ fromIso: lastMonthStart, toIso: thisMonthStart })
        .catch(() => []),
    ]);
    await sendProactive(
      sock,
      deps,
      recipient,
      replies.monthlySummary({
        expenses,
        prevMonthTotal: prevMonth.reduce((s, e) => s + e.amount, 0),
        budgets,
        monthStartIso: lastMonthStart,
        incomeTotal: incomes.reduce((s, i) => s + i.amount, 0),
      }),
    );
    deps.state.markMonthlySummarySent(today);
    log.info({ expenses: expenses.length }, 'Monthly expense summary sent.');
  }

  // ---- Important-email alerts ----
  // The inbox is still polled every EMAIL_POLL_MINUTES so nothing is missed,
  // but only genuinely time-critical mail buys a message of its own, and only
  // MAX_EMAIL_INTERRUPTS_PER_DAY of those. Everything else — including urgent
  // mail past the cap — is held and folded into the next digest or evening
  // preview, which were going out anyway.
  if (
    deps.gmail &&
    deps.env.EMAIL_POLL_MINUTES > 0 &&
    isEmailAlertHour(now) &&
    now.getTime() - emailScan.lastAt >= deps.env.EMAIL_POLL_MINUTES * 60_000
  ) {
    emailScan.lastAt = now.getTime();
    try {
      // Ids first, then drop everything already classified, and only fetch
      // metadata for the handful that remain — the poll runs every few minutes
      // all day, and hydrating 25 messages to use at most 8 is most of its cost.
      const unreadIds = await deps.gmail.searchIds(
        'in:inbox is:unread newer_than:1d category:primary',
        25,
      );
      const candidateIds = unreadIds
        .filter((id) => !deps.state.wasEmailAlerted(id))
        .slice(0, EMAIL_ALERT_BATCH_CAP);
      const candidates =
        candidateIds.length > 0 ? await deps.gmail.getMetadata(candidateIds) : [];
      if (candidates.length > 0) {
        // Mark every evaluated email up front — important or not, each is
        // classified exactly once (a failed classification skips, not repeats).
        deps.state.markEmailsAlerted(candidates.map((m) => m.id));
        const alert = await composeEmailAlert({ env: deps.env, log, emails: candidates });
        if (alert) {
          // Everything worth mentioning is worth resolving later ("תוסיף את
          // החיוב מהבנק להוצאות"), whether or not it interrupted.
          const mentioned = new Set(alert.items.map((i) => i.id));
          deps.state.rememberEmailAlerts(
            candidates
              .filter((m) => mentioned.has(m.id))
              .map((m) => ({ id: m.id, from: m.from, subject: m.subject })),
          );
          const urgent = alert.items.filter((i) => i.tier === 'urgent');
          const canInterrupt =
            deps.state.emailInterruptsOn(today) < MAX_EMAIL_INTERRUPTS_PER_DAY;
          if (urgent.length > 0 && canInterrupt) {
            await sendProactive(
              sock,
              deps,
              recipient,
              replies.emailAlert({ lines: urgent.map((i) => i.line), offer: alert.offer }),
            );
            deps.state.markEmailInterrupt(today);
            deps.state.holdEmailAlerts(
              alert.items.filter((i) => i.tier === 'later').map(({ id, line }) => ({ id, line })),
            );
          } else {
            // Nothing urgent, or the day's interrupt budget is spent.
            deps.state.holdEmailAlerts(alert.items.map(({ id, line }) => ({ id, line })));
          }
          log.info(
            {
              evaluated: candidates.length,
              urgent: urgent.length,
              held: alert.items.length - (urgent.length > 0 && canInterrupt ? urgent.length : 0),
              interrupted: urgent.length > 0 && canInterrupt,
              capReached: urgent.length > 0 && !canInterrupt,
            },
            'Email alerts triaged.',
          );
        }
      }
    } catch (err) {
      log.warn({ err }, 'Email alert scan failed — will retry next interval.');
    }
  }

  // ---- Post-event follow-ups ("נו, איך היה?") ----
  if (
    deps.state.lastFollowupDay !== today &&
    isFollowupHour(now) &&
    now.getTime() - followupScan.lastAt >= FOLLOWUP_SCAN_MS
  ) {
    followupScan.lastAt = now.getTime();
    const recent = await deps.gcal.listEvents({
      fromIso: nowIsoInJerusalem(new Date(now.getTime() - FOLLOWUP_LOOKBACK_MS)),
      toIso: nowIsoInJerusalem(now),
    });
    const target = pickFollowupEvent(recent, now, (id) => deps.state.wasFollowedUp(id));
    if (target) {
      await sendProactive(sock, deps, recipient, replies.eventFollowup(target.title));
      deps.state.markFollowupSent(today, target.id);
      log.info({ title: target.title }, 'Post-event follow-up sent.');
    }
  }
}

// Tomorrow's events and reminders as the evening-preview text, plus whatever
// email the day held back. Shared by the standalone 21:00 preview and the
// expense summary that folds it in — both send immediately, which is what
// lets this drain the held queue.
async function buildEveningPreview(
  deps: SchedulerDeps,
  now: Date,
): Promise<{ text: string; events: number; reminders: number; heldEmails: number }> {
  const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const tomorrowDayIso = isoDateInJerusalem(tomorrow);
  const events = await deps.gcal.listEvents({
    fromIso: endOfTodayIso(now),
    toIso: endOfTodayIso(tomorrow),
  });
  const reminders = deps.reminders
    .list()
    .filter((r) => isoDateInJerusalem(new Date(r.fireAtIso)) === tomorrowDayIso);
  const preview = replies.eveningPreview({ events, reminders, now });
  const heldEmails = deps.state.takeHeldEmailAlerts();
  return {
    text:
      heldEmails.length > 0
        ? `${preview}\n\n${replies.heldEmailRoundup(heldEmails.map((e) => e.line))}`
        : preview,
    events: events.length,
    reminders: reminders.length,
    heldEmails: heldEmails.length,
  };
}

// Minutes elapsed since the given Jerusalem wall-clock time today, or null
// when outside [time, time + grace] — the send window.
export function minutesSinceWallClock(now: Date, hhmm: string, graceMinutes: number): number | null {
  const [h, m] = HHMM_FORMATTER.format(now).split(':').map(Number);
  const [dh, dm] = hhmm.split(':').map(Number);
  const elapsed = h! * 60 + m! - (dh! * 60 + dm!);
  return elapsed >= 0 && elapsed <= graceMinutes ? elapsed : null;
}

// Poll the API's billing health and tell the owner when it changes.
// Deliberately outside the try/catch-free happy path of the rest of tick():
// a thrown check must never take the scheduler down with it.
async function creditHealthCheck(
  deps: SchedulerDeps,
  log: Logger,
  sock: WASocket,
  recipient: string,
  scan: { lastAt: number },
  now: Date,
): Promise<void> {
  if (!isEmailAlertHour(now)) return; // don't wake anyone at 03:00 over money
  if (now.getTime() - scan.lastAt < CREDIT_CHECK_INTERVAL_MS) return;
  scan.lastAt = now.getTime();

  let failure: Awaited<ReturnType<typeof checkApiCredit>>;
  try {
    failure = await checkApiCredit({ env: deps.env, log });
  } catch (err) {
    log.error({ err }, 'Credit health check threw.');
    return;
  }

  if (failure === null) {
    if (deps.state.apiCreditDown) {
      deps.state.markApiCreditOk();
      await sendProactive(sock, deps, recipient, replies.apiCreditRestored());
    }
    return;
  }

  const alertAt = deps.state.apiCreditAlertAt;
  const due =
    !deps.state.apiCreditDown || alertAt === null || now.getTime() - alertAt >= CREDIT_REALERT_MS;
  // Keep the old alert time when nothing is sent, or the re-alert clock
  // would reset on every hourly check and the reminder would never arrive.
  deps.state.markApiCreditDown(due ? now.getTime() : alertAt);
  if (!due) return;

  log.warn({ failure }, 'Anthropic API unusable — alerting the owner.');
  await sendProactive(
    sock,
    deps,
    recipient,
    failure === 'auth' ? replies.apiKeyInvalid() : replies.apiCreditExhausted(),
  );
}

// Email alerts go out only during waking hours (Jerusalem wall clock).
export function isEmailAlertHour(now: Date): boolean {
  const hour = Number(HHMM_FORMATTER.format(now).split(':')[0]);
  return hour >= EMAIL_ALERT_START_HOUR && hour < EMAIL_ALERT_END_HOUR;
}

// 0 = Sunday … 6 = Saturday, for the Jerusalem calendar day of `now`.
export function jerusalemWeekday(now: Date): number {
  return new Date(`${isoDateInJerusalem(now)}T12:00:00Z`).getUTCDay();
}

// "2026-08-10" + (-1) → "2026-07-10". Keeps the day of month (the cycle
// start day, ≤ 28, so every month has it).
export function shiftMonthStart(monthStartIso: string, deltaMonths: number): string {
  const [y, m] = monthStartIso.split('-').map(Number);
  const day = monthStartIso.slice(8);
  const total = y! * 12 + (m! - 1) + deltaMonths;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}-${day}`;
}

// Structured data block for composeProactive: titled sections, empty ones
// marked "(none)" so the model never invents content for them.
function composeData(sections: [string, string[]][]): string {
  return sections
    .map(([title, lines]) => `${title}:\n${lines.length > 0 ? lines.join('\n') : '(none)'}`)
    .join('\n\n');
}

// The safe-to-spend picture as data lines for the composed digest.
function allowanceDataLines(s: FinanceStatus): string[] {
  if (s.discretionaryBudget <= 0) {
    return ['- fixed costs alone exceed the plan — gently suggest updating it'];
  }
  if (s.overBudget) {
    return [`- monthly budget already exceeded by ₪${Math.round(-s.discretionaryRemaining)}`];
  }
  return [
    `- safe to spend today: ₪${Math.round(s.safeToSpendToday)}`,
    `- remaining this month: ₪${Math.round(s.discretionaryRemaining)} for ${s.daysLeft} more days`,
  ];
}

// Last week's spending as data lines for the Sunday digest: total first,
// then the four categories that took the most.
function expenseTotalLines(expenses: Expense[] | null): string[] {
  if (!expenses || expenses.length === 0) return [];
  const byCategory = new Map<string, number>();
  for (const e of expenses) {
    const key = e.category ?? 'אחר';
    byCategory.set(key, (byCategory.get(key) ?? 0) + e.amount);
  }
  return [
    `- total: ₪${expenses.reduce((s, e) => s + e.amount, 0)}`,
    ...[...byCategory.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([cat, sum]) => `- ${cat}: ₪${sum}`),
  ];
}

function eventDataLines(events: import('./gcal.js').GcalEvent[]): string[] {
  return events.map((e) => {
    const when = e.allDay ? 'all day' : formatHebrewTime(e.start);
    const loc = e.location ? ` · ${e.location}` : '';
    return `- ${hebrewWeekday(e.start)} ${isoDateInJerusalem(e.start)} · ${when} · ${e.title}${loc}`;
  });
}

function endOfTodayIso(now: Date): string {
  const nextMidnight = new Date(`${isoDateInJerusalem(now)}T00:00:00`);
  nextMidnight.setDate(nextMidnight.getDate() + 1);
  return nowIsoInJerusalem(nextMidnight);
}
