// Inbound message router. One function per concern, composed at the bottom.
//
// No database: dedup and short-term conversational memory are in-memory (fine
// for a single-user bot — worst case after a restart is answering a duplicate
// or forgetting the last few turns), and the group binding lives in a small
// JSON state file.

import { downloadMediaMessage, type WASocket, type proto } from '@whiskeysockets/baileys';
import { bindGroup, isAdminBindCommand } from '../handlers/admin.js';
import { runAgent, AgentError } from '../agent/agent.js';
import { classifyApiFailure } from '../billing.js';
import type { Env } from '../env.js';
import type { Logger } from '../log/logger.js';
import type { GoogleCalendar } from '../gcal.js';
import type { GoogleSheets } from '../sheets.js';
import type { GoogleTasks } from '../tasks.js';
import type { GoogleGmail } from '../gmail.js';
import type { GoogleContacts } from '../contacts.js';
import type { MarketData } from '../market.js';
import type { NotionClient } from '../notion.js';
import type { RemindersStore } from '../reminders.js';
import type { MemoryStore } from '../memory.js';
import type { GeminiTranscriber } from '../stt.js';
import type { StateStore } from '../state.js';
import type { TranscriptLog } from '../log/transcripts.js';
import { replies } from './replies.js';
import { extractLocationText, extractText } from './connection.js';
import { isoDateInJerusalem } from '@personal-assistant/shared';
import { isDirectChatJid, isGroupJid, jidToE164 } from './jid.js';

export interface RouterDeps {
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
  stt: GeminiTranscriber | null;
  state: StateStore;
  transcripts: TranscriptLog;
}

// ---- Per-chat serialization ----
// Two messages sent seconds apart would otherwise run two agent loops against
// the same StateStore concurrently: both read the known-events/undo state at
// the start and both write it at the end, so the slower turn silently clobbers
// the faster one's, and rememberTurn can record the pair out of order. A turn
// is also the unit the user thinks in — they expect the second message to see
// the effect of the first. So a chat processes one message at a time.
const chainByChat = new Map<string, Promise<void>>();
function serializeByChat(chatJid: string, run: () => Promise<void>): Promise<void> {
  const prev = chainByChat.get(chatJid) ?? Promise.resolve();
  // Run regardless of whether the previous turn resolved or rejected.
  const next = prev.then(run, run);
  const guarded = next.catch(() => {});
  chainByChat.set(chatJid, guarded);
  // Drop the entry once the queue drains, so idle chats don't accumulate.
  void guarded.then(() => {
    if (chainByChat.get(chatJid) === guarded) chainByChat.delete(chatJid);
  });
  return next;
}

// ---- In-memory dedup of processed message ids ----
const MAX_SEEN_IDS = 500;
const seenIds = new Set<string>();
function alreadyProcessed(id: string): boolean {
  if (seenIds.has(id)) return true;
  seenIds.add(id);
  if (seenIds.size > MAX_SEEN_IDS) {
    const oldest = seenIds.values().next().value;
    if (oldest) seenIds.delete(oldest);
  }
  return false;
}

// ---- Short-term conversation memory, per chat ----
// Persisted in the StateStore rather than a module-level Map: it used to be
// in-memory, which meant every deploy wiped the bot's memory of the last few
// minutes. Proactive messages land here too — see rememberProactive.
export const MEMORY_TURNS = 10;
export const MEMORY_WINDOW_MS = 2 * 60 * 60 * 1000;
// A reminder the user is plausibly still replying to.
export const REMINDER_FIRE_WINDOW_MS = 90 * 60 * 1000;

// Action memory (events recently created/listed, per chat) and the last
// undoable action live in the persistent StateStore — see state.ts — so a
// restart doesn't forget "the event you just created".

// ---- Cached open-todo titles, injected into the classifier context so
// complete_todo can match the user's phrasing to the exact stored title.
const TODOS_CACHE_TTL_MS = 5 * 60 * 1000;
const TODOS_CONTEXT_MAX = 20;
let todosCache: { titles: string[]; at: number } | null = null;
async function openTodoTitles(deps: RouterDeps): Promise<string[]> {
  if (!deps.tasks) return [];
  if (todosCache && Date.now() - todosCache.at < TODOS_CACHE_TTL_MS) return todosCache.titles;
  try {
    // ISO dates, not Hebrew — this line is read by the model, not the user.
    // Sorted soonest-first upstream, so the cap keeps the urgent end.
    const today = isoDateInJerusalem(new Date());
    const titles = (await deps.tasks.listOpen())
      .slice(0, TODOS_CONTEXT_MAX)
      .map((t) =>
        t.due == null
          ? t.title
          : `${t.title} · due ${t.due}${t.due < today ? ' (overdue)' : ''}`,
      );
    todosCache = { titles, at: Date.now() };
    return titles;
  } catch (err) {
    deps.log.warn({ err }, 'Failed to load open todos for classifier context.');
    return todosCache?.titles ?? [];
  }
}
function invalidateTodosCache(): void {
  todosCache = null;
}

// ---- Cached finance context (category names + recurring costs), injected
// into the agent context: the canonical expense-category list keeps
// expenses_add from inventing near-duplicate spellings, and the recurring
// list lets the agent see what's inside the fixed categories.
//
// Categories come from sheets.listCategories(), not from listBudgets() —
// a category the user created without a budget, or one that only ever
// appeared on an expense, is still a category they expect him to know.
const FINANCE_CACHE_TTL_MS = 5 * 60 * 1000;
interface FinanceContext {
  categories: string[];
  recurring: import('../sheets.js').RecurringItem[];
}
let financeCache: { ctx: FinanceContext; at: number } | null = null;
async function financeContext(deps: RouterDeps): Promise<FinanceContext> {
  if (!deps.sheets) return { categories: [], recurring: [] };
  if (financeCache && Date.now() - financeCache.at < FINANCE_CACHE_TTL_MS) {
    return financeCache.ctx;
  }
  try {
    const [categories, recurring] = await Promise.all([
      deps.sheets.listCategories(),
      deps.sheets.listRecurring(),
    ]);
    const ctx = { categories, recurring };
    financeCache = { ctx, at: Date.now() };
    return ctx;
  } catch (err) {
    deps.log.warn({ err }, 'Failed to load finance context for the agent.');
    return financeCache?.ctx ?? { categories: [], recurring: [] };
  }
}
function invalidateFinanceCache(): void {
  financeCache = null;
}

// WhatsApp groups now expose senders only via opaque @lid JIDs. We resolve the
// owner's via the env-configured OWNER_LID. Read it once from the bot logs (the
// warning includes senderJid), then put it in .env.
function normalizeLid(lid: string): string {
  return lid.endsWith('@lid') ? lid : `${lid}@lid`;
}

export function makeMessageHandler(deps: RouterDeps) {
  async function handleOne(sock: WASocket, m: proto.IWebMessageInfo): Promise<void> {
    const log = deps.log.child({ msgId: m.key.id });
    let text = extractText(m);
    const isVoiceNote = !text?.trim() && !!m.message?.audioMessage;
    const imageMsg = m.message?.imageMessage ?? null;
    const locationText = extractLocationText(m);
    if ((!text || !text.trim()) && !isVoiceNote && !imageMsg && !locationText) return;

    const chatJid = m.key.remoteJid ?? '';
    const isGroup = isGroupJid(chatJid);
    const isDirect = !isGroup && isDirectChatJid(chatJid);
    if (!isGroup && !isDirect) {
      log.debug({ chatJid }, 'Ignoring message — not a group or direct chat.');
      return;
    }

    // ---- Sender identity (needed only to gate DMs and /bind) ----
    const keyAny = m.key as { participant?: string | null; participantPn?: string | null; remoteJid?: string | null };
    const senderJid = keyAny.participantPn ?? keyAny.participant ?? keyAny.remoteJid ?? '';
    const senderPhone = jidToE164(senderJid);
    const senderIsOwner =
      senderPhone === deps.env.OWNER_PHONE_E164 ||
      (!!deps.env.OWNER_LID &&
        senderJid.endsWith('@lid') &&
        normalizeLid(deps.env.OWNER_LID) === senderJid);

    if (m.key.id && alreadyProcessed(m.key.id)) {
      log.debug('Duplicate message — already processed.');
      return;
    }

    // ---- Admin: bind this group (group chats only) ----
    if (isGroup && text && isAdminBindCommand(text)) {
      if (!senderIsOwner) {
        log.warn({ senderJid }, 'Bind rejected — sender not recognized as owner. If this was you, set OWNER_LID in .env (digits before @lid).');
      }
      const result = bindGroup({ state: deps.state, log, groupJid: chatJid, senderIsOwner });
      await sock.sendMessage(chatJid, { text: result.replyHe });
      return;
    }

    // ---- Scope: only the bound group, or the owner's DM ----
    if (isGroup && chatJid !== deps.state.boundGroupJid) {
      log.debug({ chatJid }, 'Ignoring message from an unbound group.');
      return;
    }
    // Even inside the bound group, only the owner commands the agent — other
    // members would otherwise inherit full access to calendar/email/money.
    // If this ever drops YOUR group messages, set OWNER_LID (the warning
    // below logs the senderJid to copy it from).
    if (isGroup && !senderIsOwner) {
      log.warn(
        { senderJid },
        'Ignoring bound-group message from a non-owner sender. If this was the owner, set OWNER_LID in .env (digits before @lid).',
      );
      return;
    }
    if (isDirect && !senderIsOwner) {
      log.debug({ chatJid }, 'Ignoring direct message from a non-owner number.');
      return;
    }
    // Remember the owner's DM chat so proactive messages (digest, reminders)
    // reuse this exact chat and its encryption session.
    if (isDirect) deps.state.rememberOwnerDmJid(chatJid);

    // ---- Location pins: hand the agent the coordinates as text ----
    // Runs after the scope checks — pins from strangers are dropped above.
    if (!text?.trim() && locationText) text = locationText;

    // ---- Voice notes: download + transcribe, then proceed as text ----
    // Runs only after the scope checks above — we never transcribe strangers.
    if (isVoiceNote) {
      const audio = m.message!.audioMessage!;
      if (!deps.stt) {
        await sock.sendMessage(chatJid, { text: replies.voiceNotConfigured() });
        return;
      }
      if ((audio.seconds ?? 0) > 180) {
        await sock.sendMessage(chatJid, { text: replies.voiceTooLong() });
        return;
      }
      try {
        const buffer = (await downloadMediaMessage(
          m,
          'buffer',
          {},
          { logger: log as never, reuploadRequest: sock.updateMediaMessage },
        )) as Buffer;
        text = await deps.stt.transcribe(buffer, audio.mimetype ?? 'audio/ogg');
        log.info({ seconds: audio.seconds, chars: text.length }, 'Voice note transcribed.');
      } catch (err) {
        log.error({ err }, 'Voice transcription failed.');
        await sock.sendMessage(chatJid, { text: replies.voiceTranscriptionError() });
        return;
      }
    }
    // ---- Photos: download and hand to the agent as an image (receipts
    // mostly). Scope-checked above — strangers' media is never downloaded.
    let image: import('../agent/agent.js').AgentImage | undefined;
    if (imageMsg) {
      const mime = imageMsg.mimetype ?? 'image/jpeg';
      const mediaType = (
        ['image/jpeg', 'image/png', 'image/webp'].includes(mime) ? mime : 'image/jpeg'
      ) as NonNullable<typeof image>['mediaType'];
      try {
        const buffer = (await downloadMediaMessage(
          m,
          'buffer',
          {},
          { logger: log as never, reuploadRequest: sock.updateMediaMessage },
        )) as Buffer;
        image = { base64: buffer.toString('base64'), mediaType };
        log.info({ bytes: buffer.length }, 'Photo downloaded for the agent.');
      } catch (err) {
        log.error({ err }, 'Photo download failed.');
        await sock.sendMessage(chatJid, { text: replies.imageDownloadError() });
        return;
      }
      if (!text?.trim()) text = '(צירפתי תמונה)';
    }
    if (!text || !text.trim()) return;

    // For voice notes, echo what was heard right away — mishearings are
    // visible immediately, and the user knows the bot is on it while the
    // agent loop runs.
    if (isVoiceNote) {
      await sock.sendMessage(chatJid, { text: replies.heard(text) });
    }

    // ---- Agent ----
    // "typing…" while the tool loop runs; multi-step requests take a few
    // seconds and silence reads as a dead bot. Best-effort.
    void sock.sendPresenceUpdate('composing', chatJid).catch(() => {});

    let result: Awaited<ReturnType<typeof runAgent>>;
    try {
      result = await runAgent({
        deps: {
          env: deps.env,
          log,
          gcal: deps.gcal,
          sheets: deps.sheets,
          tasks: deps.tasks,
          gmail: deps.gmail,
          contacts: deps.contacts,
          market: deps.market,
          notion: deps.notion,
          reminders: deps.reminders,
          memory: deps.memory,
          state: deps.state,
        },
        chatJid,
        text,
        image,
        senderName: deps.env.OWNER_DISPLAY_NAME,
        recentTurns: deps.state.recentTurns(chatJid, {
          nowMs: Date.now(),
          windowMs: MEMORY_WINDOW_MS,
          max: MEMORY_TURNS,
        }),
        recentReminderFires: deps.state.recentReminderFires({
          nowMs: Date.now(),
          windowMs: REMINDER_FIRE_WINDOW_MS,
        }),
        openTodos: await openTodoTitles(deps),
        ...(await financeContext(deps).then((f) => ({
          expenseCategories: f.categories,
          recurringCosts: f.recurring,
        }))),
      });
    } catch (err) {
      const isAgentErr = err instanceof AgentError;
      // An unusable key is not a "try again in a moment" failure — retrying
      // costs the owner another silent dead end. Name the real problem.
      const apiFailure = classifyApiFailure(err);
      log.error({ err, isAgentErr, apiFailure }, 'Agent failed.');
      deps.transcripts.append({
        at: new Date().toISOString(),
        chatJid,
        message: text,
        toolCalls: isAgentErr ? err.toolCalls : [],
        reply: null,
        error: String(err),
      });
      if (apiFailure === 'credit') {
        // Record it here too, not just in the scheduler's hourly check: the
        // owner messaging him is usually how this gets discovered first, and
        // the flag is what stops the hourly check re-alerting straight after.
        deps.state.markApiCreditDown(Date.now());
        await sock.sendMessage(chatJid, { text: replies.apiCreditExhausted() });
      } else if (apiFailure === 'auth') {
        await sock.sendMessage(chatJid, { text: replies.apiKeyInvalid() });
      } else {
        await sock.sendMessage(chatJid, { text: replies.agentError() });
      }
      return;
    } finally {
      void sock.sendPresenceUpdate('paused', chatJid).catch(() => {});
    }

    log.info(
      {
        iterations: result.usage.iterations,
        inputTokens: result.usage.inputTokens,
        cachedTokens: result.usage.cachedInputTokens,
        outputTokens: result.usage.outputTokens,
        webSearches: result.usage.webSearches,
      },
      'Agent replied.',
    );

    deps.transcripts.append({
      at: new Date().toISOString(),
      chatJid,
      message: text,
      toolCalls: result.toolCalls,
      reply: result.replyHe,
      usage: result.usage,
    });

    deps.state.rememberEvents(chatJid, result.touchedEvents);
    if (result.undoable !== undefined) deps.state.setUndoable(chatJid, result.undoable);
    // Persisted only here, after the loop — email_send_confirmed reads the
    // persisted draft, so a draft can never be sent in the turn that wrote it.
    if (result.pendingEmail !== undefined) deps.state.setPendingEmail(chatJid, result.pendingEmail);
    if (result.todosMutated) invalidateTodosCache();
    // A new budget/category, and also a plain expense: the cached category
    // list is built partly from the names expenses were filed under, so an
    // expense under a brand-new name has to show up in the next turn's
    // context rather than five minutes later.
    if (result.budgetsMutated || result.financesMutated) invalidateFinanceCache();

    await sock.sendMessage(chatJid, { text: result.replyHe });
    deps.state.rememberTurn(chatJid, text, result.replyHe, MEMORY_TURNS);
  }

  return async function handle(sock: WASocket, m: proto.IWebMessageInfo): Promise<void> {
    return serializeByChat(m.key.remoteJid ?? '', () => handleOne(sock, m));
  };
}
