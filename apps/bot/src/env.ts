import { config as loadDotenv } from 'dotenv';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';

// Load .env from the workspace root so `pnpm --filter @personal-assistant/bot dev`
// (which runs from apps/bot/) still picks up the shared root .env.
const here = dirname(fileURLToPath(import.meta.url));
loadDotenv({ path: resolve(here, '../../../.env') });

const PhoneE164 = z.string().regex(/^\+\d{8,15}$/, 'expected E.164 like +972501234567');
// LID = WhatsApp's opaque per-user identifier (e.g. "178013526327326" or "178013526327326@lid").
// Used because new WhatsApp groups expose senders only by LID, not phone.
const Lid = z.string().regex(/^\d+(@lid)?$/, 'expected digits, optionally with @lid suffix');

const EnvSchema = z
  .object({
    ANTHROPIC_API_KEY: z.string().min(20),
    ANTHROPIC_MODEL: z.string().default('claude-sonnet-5'),
    WA_AUTH_DIR: z.string().default('./.wa-auth'),
    OWNER_PHONE_E164: PhoneE164,
    OWNER_DISPLAY_NAME: z.string().min(1),
    OWNER_LID: Lid.optional(),
    // Google Calendar: the calendar to read/write (usually your Gmail address),
    // plus a service-account key — either inline JSON (Fly.io secret) or a
    // path to the downloaded key file (local dev). Exactly one is required.
    GOOGLE_CALENDAR_ID: z.string().min(3),
    // Spreadsheet backing expenses (id from the sheet URL). Optional —
    // without it expense intents reply with a setup hint.
    GOOGLE_SHEET_ID: z.string().min(10).optional(),
    // OAuth credentials for Google Tasks (todos) — the bot acts as the user,
    // since Tasks has no service-account sharing. All three required for
    // todos; obtain the refresh token with scripts/get-google-refresh-token.ts.
    GOOGLE_OAUTH_CLIENT_ID: z.string().min(10).optional(),
    GOOGLE_OAUTH_CLIENT_SECRET: z.string().min(10).optional(),
    GOOGLE_TASKS_REFRESH_TOKEN: z.string().min(10).optional(),
    // Gmail (email features) — same OAuth client, separate refresh token
    // minted with `scripts/get-google-refresh-token.ts gmail`.
    GOOGLE_GMAIL_REFRESH_TOKEN: z.string().min(10).optional(),
    // Contacts lookup ("תשלח מייל לאמא") — People API is read-only here.
    // `scripts/get-google-refresh-token.ts contacts`.
    GOOGLE_CONTACTS_REFRESH_TOKEN: z.string().min(10).optional(),
    // Calendar-over-OAuth, used for one thing only: creating events with
    // guests. A service account cannot invite attendees without domain-wide
    // delegation, which a personal Google account cannot grant — so without
    // this the calendar still works, minus invitations.
    // `scripts/get-google-refresh-token.ts calendar`.
    GOOGLE_CALENDAR_REFRESH_TOKEN: z.string().min(10).optional(),
    // How often the scheduler polls the inbox for important-email alerts.
    // 0 disables polling (on-demand email tools still work).
    EMAIL_POLL_MINUTES: z.coerce.number().int().min(0).max(120).default(15),
    GOOGLE_SERVICE_ACCOUNT_KEY_JSON: z.string().min(2).optional(),
    GOOGLE_SERVICE_ACCOUNT_KEY_FILE: z.string().min(1).optional(),
    // Notion — the notes/ideas database the agent writes on demand, plus
    // free-form page access. Money is not stored here; see sheets.ts. Create
    // an internal integration at notion.so/profile/integrations, share one
    // parent page with it, and put that page's id here — exactly 32 hex
    // characters, nothing else. Optional — without both, Notion is off.
    NOTION_API_KEY: z.string().min(10).optional(),
    NOTION_PARENT_PAGE_ID: z.string().min(30).optional(),
    // Market data for the investment adviser — free keys from finnhub.io
    // (quotes + market news) and financialmodelingprep.com (movers, indices,
    // crypto). On demand only: ask about the market and the tools answer.
    // Optional — without both, the market tools reply with a setup hint.
    FINNHUB_API_KEY: z.string().min(10).optional(),
    FMP_API_KEY: z.string().min(10).optional(),
    // Speech-to-text for voice notes (free key from aistudio.google.com/apikey).
    // Optional — without it voice notes get a setup-hint reply.
    GEMINI_API_KEY: z.string().min(10).optional(),
    GEMINI_MODEL: z.string().default('gemini-3.5-flash'),
    // Agent loop: reasoning effort and the tool-call iteration cap per message.
    // medium, not low: 46 tools is a lot of surface to choose from, and cost
    // here is dominated by cached input, so the extra reasoning is cheap.
    AGENT_EFFORT: z.enum(['low', 'medium', 'high']).default('medium'),
    AGENT_MAX_ITERATIONS: z.coerce.number().int().min(2).max(20).default(8),
    // Proactive messages: daily agenda time (Jerusalem wall clock) and how
    // many minutes before a timed event to send a reminder.
    DIGEST_TIME: z.string().regex(/^\d{2}:\d{2}$/, 'expected HH:MM').default('07:30'),
    REMIND_MINUTES_BEFORE: z.coerce.number().int().min(5).max(240).default(60),
    // Evening preview of tomorrow. On EXPENSE_SUMMARY_DAY it isn't sent on its
    // own — it rides along with the expense summary at EXPENSE_SUMMARY_TIME.
    EVENING_PREVIEW_TIME: z.string().regex(/^\d{2}:\d{2}$/, 'expected HH:MM').default('21:00'),
    // Day the morning digest also carries the weekly review (0 = Sunday).
    // There is no separate weekly-review message — it goes out at DIGEST_TIME.
    WEEKLY_REVIEW_DAY: z.coerce.number().int().min(0).max(6).default(0),
    // Weekly expense summary (6 = Saturday), covering the week since Sunday.
    EXPENSE_SUMMARY_DAY: z.coerce.number().int().min(0).max(6).default(6),
    EXPENSE_SUMMARY_TIME: z.string().regex(/^\d{2}:\d{2}$/, 'expected HH:MM').default('20:00'),
    // Monthly expense summary, sent on the 1st.
    MONTHLY_SUMMARY_TIME: z.string().regex(/^\d{2}:\d{2}$/, 'expected HH:MM').default('09:00'),
    // Day of month the financial cycle starts on — the credit-card billing
    // day. 10 means budgets run from the 10th to the 10th; the monthly
    // summary goes out on this day. Max 28 so every month has the day.
    MONTH_START_DAY: z.coerce.number().int().min(1).max(28).default(1),
    // Dashboard PWA (served over HTTP from this process). The token is the
    // whole auth story — a long random secret (openssl rand -hex 32) the
    // phone stores after first login. Optional — without it the HTTP server
    // still runs (health check) but /api/* answers 503.
    DASHBOARD_TOKEN: z.string().min(24).optional(),
    PORT: z.coerce.number().int().min(1).max(65535).default(8080),
    // Where the built dashboard bundle lives; the default resolves to
    // apps/web/dist. Override for unusual layouts only.
    DASHBOARD_DIST_DIR: z.string().min(1).optional(),
    LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error']).default('info'),
    TZ: z.string().default('Asia/Jerusalem'),
  })
  .refine((e) => e.GOOGLE_SERVICE_ACCOUNT_KEY_JSON || e.GOOGLE_SERVICE_ACCOUNT_KEY_FILE, {
    message: 'Set GOOGLE_SERVICE_ACCOUNT_KEY_JSON or GOOGLE_SERVICE_ACCOUNT_KEY_FILE',
    path: ['GOOGLE_SERVICE_ACCOUNT_KEY_FILE'],
  });

export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(): Env {
  const result = EnvSchema.safeParse(process.env);
  if (!result.success) {
    const message = result.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment:\n${message}\n\nSee .env.example.`);
  }
  return result.data;
}
