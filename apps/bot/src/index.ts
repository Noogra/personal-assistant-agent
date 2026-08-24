// Entrypoint: load env, build deps, start WhatsApp connection.
//
// Process model: a single long-running Node process that holds the Baileys
// WebSocket. On Fly.io the platform restarts the machine if this exits.

import { loadEnv } from './env.js';
import { createLogger } from './log/logger.js';
import { createGoogleCalendar } from './gcal.js';
import { createGoogleSheets } from './sheets.js';
import { createGoogleTasks } from './tasks.js';
import { createGoogleGmail } from './gmail.js';
import { createGoogleContacts } from './contacts.js';
import { createMarketData } from './market.js';
import { createNotion } from './notion.js';
import { RemindersStore } from './reminders.js';
import { MemoryStore } from './memory.js';
import { createTranscriber } from './stt.js';
import { TranscriptLog } from './log/transcripts.js';
import { StateStore } from './state.js';
import { startWhatsApp } from './wa/connection.js';
import { makeMessageHandler } from './wa/router.js';
import { startScheduler } from './scheduler.js';
import { createFinanceService } from './finance-service.js';
import { startHttpServer } from './http/server.js';

async function main(): Promise<void> {
  const env = loadEnv();
  const log = createLogger({ level: env.LOG_LEVEL });
  log.info({ tz: env.TZ, model: env.ANTHROPIC_MODEL, calendar: env.GOOGLE_CALENDAR_ID }, 'Starting calendar bot.');

  const gcal = createGoogleCalendar(env);
  const sheets = createGoogleSheets(env);
  if (!sheets) log.warn('GOOGLE_SHEET_ID not set — expenses disabled.');
  const tasks = createGoogleTasks(env);
  if (!tasks) log.warn('Google Tasks OAuth not configured — todos disabled.');
  const gmail = createGoogleGmail(env);
  if (!gmail) log.warn('Gmail OAuth not configured — email features disabled.');
  const contacts = createGoogleContacts(env);
  if (!contacts) log.warn('GOOGLE_CONTACTS_REFRESH_TOKEN not set — contacts lookup disabled.');
  const notion = createNotion(env, log);
  if (!notion) log.warn('NOTION_API_KEY/NOTION_PARENT_PAGE_ID not set — Notion notes and pages disabled.');
  const market = createMarketData(env);
  if (!market) log.warn('FINNHUB_API_KEY/FMP_API_KEY not set — market tools disabled.');
  const state = new StateStore(env.WA_AUTH_DIR);
  const reminders = new RemindersStore(env.WA_AUTH_DIR);
  const memory = new MemoryStore(env.WA_AUTH_DIR);
  const stt = createTranscriber(env);
  if (!stt) log.warn('GEMINI_API_KEY not set — voice notes disabled.');
  const transcripts = new TranscriptLog(env.WA_AUTH_DIR);

  // Dashboard PWA + API. Started before WhatsApp so Fly's health check goes
  // green even while the Baileys socket is still reconnecting.
  const finance = sheets ? createFinanceService(sheets, { monthStartDay: env.MONTH_START_DAY }) : null;
  if (!env.DASHBOARD_TOKEN) log.warn('DASHBOARD_TOKEN not set — dashboard API disabled (503).');
  startHttpServer({ env, log, finance });

  const onMessage = makeMessageHandler({ env, log, gcal, sheets, tasks, gmail, contacts, market, notion, reminders, memory, stt, state, transcripts });
  await startWhatsApp({ authDir: env.WA_AUTH_DIR, log }, onMessage);
  startScheduler({ env, log, gcal, sheets, tasks, gmail, reminders, state, transcripts });
}

main().catch((err) => {
  // Use console here because logger may not exist yet.
  console.error('Fatal startup error:', err);
  process.exit(1);
});
