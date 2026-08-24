// Dashboard-only dev entry: the HTTP server against the real Sheet, with no
// WhatsApp connection and no scheduler. `pnpm dev:api`, then run the web
// app's Vite dev server (which proxies /api here) or open localhost:8080
// for the last-built bundle.

import { loadEnv } from '../env.js';
import { createLogger } from '../log/logger.js';
import { createGoogleSheets } from '../sheets.js';
import { createFinanceService } from '../finance-service.js';
import { startHttpServer } from './server.js';

const env = loadEnv();
const log = createLogger({ level: env.LOG_LEVEL });
const sheets = createGoogleSheets(env);
if (!sheets) log.warn('GOOGLE_SHEET_ID not set — the API will answer 503.');
if (!env.DASHBOARD_TOKEN) log.warn('DASHBOARD_TOKEN not set — the API will answer 503.');
const finance = sheets ? createFinanceService(sheets, { monthStartDay: env.MONTH_START_DAY }) : null;
startHttpServer({ env, log, finance });
