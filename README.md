# Calendar Bot (צ׳יקו)

A personal WhatsApp assistant in Hebrew, for a single user (just you).
Send free-form Hebrew messages — in a bound group chat or a direct chat with
the bot — and it reads and writes your **Google Calendar**:

- "פגישה עם רופא שיניים מחר ב-10" → creates the event.
- "מה יש לי היום?" / "מה מחכה לי השבוע?" → answers from your real calendar.
- "תזיז את התספורת לחמש" / "תמחק את האירוע שיצרת" → edits or deletes events,
  including references to events the bot just created or listed (a short
  "action memory" per chat — last ~10 events, 6-hour window — persisted in
  the state file, so it survives restarts).
- **Conflict warning:** creating a timed event that overlaps an existing one
  still creates it, but the confirmation notes the clash.
- **Undo:** "בטל את מה שעשית" / "תחזיר את האירוע שמחקת" reverses the last
  calendar action (create → delete, delete → recreate, move/rename → revert).
  One level deep, 6-hour window; recreating a deleted event loses its
  recurrence/description.
- **Proactive:** a morning digest of today's agenda at `DIGEST_TIME` (default
  07:30), and a reminder `REMIND_MINUTES_BEFORE` (default 60) minutes before
  every timed event. Sent to the bound group, or the owner's DM if no group.

**Tech:** TypeScript • pnpm monorepo • Baileys (WhatsApp) • Anthropic Claude Sonnet 5 (tool-using agent) • Google Calendar API (service account) • Fly.io (hosting)

No database — the only persistent state is the Baileys auth folder plus a tiny
JSON file remembering which group is bound.

## Repository layout

```
apps/
  bot/          long-running Node service (Baileys + Claude agent loop + Google Calendar)
                src/agent/ — the tool-using agent: prompt, context, 16 tools, loop
packages/
  shared/       date helpers / shared types
```

## One-time Google Calendar setup

The bot authenticates as a **service account** and works on your calendar
after you share it:

1. Go to https://console.cloud.google.com → create a project (any name).
2. **APIs & Services → Library** → enable **Google Calendar API**.
3. **APIs & Services → Credentials → Create credentials → Service account.**
   Any name; no roles needed. Then open it → **Keys → Add key → JSON** and
   download the file to the repo root as `google-service-account.json`
   (gitignored).
4. In https://calendar.google.com → Settings → *your* calendar →
   **Share with specific people** → add the service account's email
   (`...@...iam.gserviceaccount.com`) with **"Make changes to events"**.
5. In `.env` set `GOOGLE_CALENDAR_ID` to your Gmail address and
   `GOOGLE_SERVICE_ACCOUNT_KEY_FILE=./google-service-account.json`.

## Gmail setup (email features)

Gmail has no service-account sharing on personal accounts, so the bot acts
as you via OAuth (same mechanism as Google Tasks):

1. In the same Google Cloud project: **APIs & Services → Library** → enable
   **Gmail API**.
2. If you don't have one yet: **Credentials → Create credentials →
   OAuth client ID** (type **Desktop app**) → put the id/secret in `.env` as
   `GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET`.
3. **Important:** on the OAuth consent screen, publish the app
   ("In production") — in "Testing" mode refresh tokens expire after 7 days.
   The "unverified app" warning is bypassable via Advanced → continue.
4. Mint a refresh token (scopes: `gmail.modify` + `gmail.settings.basic` —
   read, organize, send; permanent delete is impossible):

   ```sh
   npx tsx apps/bot/scripts/get-google-refresh-token.ts gmail
   ```

5. Put the printed token in `.env` as `GOOGLE_GMAIL_REFRESH_TOKEN`
   (in prod: `fly secrets set GOOGLE_GMAIL_REFRESH_TOKEN=...`).

The existing Tasks token is unaffected — Google keeps both tokens live.
Leave `GOOGLE_GMAIL_REFRESH_TOKEN` empty to disable email features;
`EMAIL_POLL_MINUTES=0` disables only the proactive inbox alerts.

Polling every 15 minutes does not mean 56 messages: the classifier sorts each
email into urgent or not, urgent mail interrupts at most twice a day
(`MAX_EMAIL_INTERRUPTS_PER_DAY` in `scheduler.ts`), and everything else is
held and appended to the next morning digest or evening preview.

## Contacts and calendar invitations (optional)

Two extras that ride on the same OAuth client as Gmail and Tasks:

- **Contacts** — so "תשלח מייל לאמא" resolves to a real address instead of
  asking you for it. Read-only (`contacts.readonly`).
- **Calendar invitations** — adding guests to an event. This needs OAuth
  because a service account cannot invite attendees without domain-wide
  delegation, which a personal Google account cannot grant. Everything else
  about the calendar keeps using the service account; without this token the
  calendar works exactly as before, minus invitations.

1. Enable **People API** and **Google Calendar API** in the same Cloud project.
2. Mint one token covering everything, and paste the same value into all four
   vars (Google keeps one refresh token per client+scope-set, so re-minting
   with more scopes is the normal move):

   ```sh
   npx tsx apps/bot/scripts/get-google-refresh-token.ts tasks gmail contacts calendar
   ```

3. Set `GOOGLE_CONTACTS_REFRESH_TOKEN` and `GOOGLE_CALENDAR_REFRESH_TOKEN`
   (plus the tasks/gmail ones if you re-minted). Leave either empty to
   disable just that feature.

## Notion setup (notes and pages)

Lets the bot save ideas/notes there ("יש לי רעיון, תרשום") and read, create
and append to pages you share with it. Money is deliberately not part of
this — expenses and incomes live in the Google Sheet and only there:

1. Create an internal connection (Notion calls these **Connections** now;
   older docs say "integrations"): Settings → **Connections** → *Develop or
   manage integrations* → new, any name. Make sure the content capabilities
   **Read / Insert / Update** are enabled, and copy the access token (starts
   with `ntn_`) into `.env` as `NOTION_API_KEY`.
2. In Notion, create one page for the bot (e.g. "צ'יקו"). On that page:
   **••• → Connections →** add the connection you just created — without
   this the token can't see the page at all.
3. Copy the page id from its URL — the 32-character hex string at the end —
   into `.env` as `NOTION_PARENT_PAGE_ID`
   (in prod: `fly secrets set NOTION_API_KEY=... NOTION_PARENT_PAGE_ID=...`).

On first use the bot creates one database under that page: פתקים ורעיונות.
Leave both vars empty to disable.

Earlier versions also mirrored expenses and incomes into two Notion
databases. That mirror was removed: a second copy of the ledger only ever
disagreed with the first, and it made a duplicated row look like a bug in
two places at once. If those databases still exist in your workspace,
archive them — nothing writes to them any more.

## Market data setup (investment adviser)

Lets the bot answer stock/crypto questions and suggest tickers to research,
on demand — there is no scheduled market brief. Two free keys (email signup,
no card):

1. **Finnhub** (quotes, company + market news): register at
   [finnhub.io/register](https://finnhub.io/register), copy the API key to
   `FINNHUB_API_KEY`.
2. **Financial Modeling Prep** (movers, indexes, crypto): register at
   [site.financialmodelingprep.com/register](https://site.financialmodelingprep.com/register),
   copy the key to `FMP_API_KEY` (free tier: 250 requests/day — plenty).
3. In prod: `fly secrets set FINNHUB_API_KEY=... FMP_API_KEY=...`.

Leave both keys empty to disable the investment features. USD/ILS comes from
the keyless Frankfurter API. Everything the bot says about markets is research
ideas, not financial advice.

## Evals — checking his judgment

Unit tests prove a tool works; the evals prove he *picks* it. `apps/bot/evals/cases.ts`
holds Hebrew messages paired with the tools the reply should use, several of them
taken from real transcript failures.

```sh
ANTHROPIC_MODEL=claude-sonnet-5 pnpm --filter @personal-assistant/bot eval
ANTHROPIC_MODEL=claude-sonnet-5 pnpm --filter @personal-assistant/bot eval email   # subset
```

Every service is stubbed, so a run cannot touch the real calendar, sheet, inbox or
Notion workspace — the only real call is to the Anthropic API (a few cents per full
run). It is deliberately not part of `pnpm test`.

**Run it after touching** the system prompt, a tool description, the context block,
or the model/effort settings — those are the changes unit tests cannot see.
Pass `ANTHROPIC_MODEL` explicitly: the runner warns when it differs from what
production runs, because results against another model say nothing about the
deployed bot.

## Local development

```sh
corepack enable
corepack prepare pnpm@9.12.0 --activate
pnpm install

cp .env.example .env   # fill in ANTHROPIC_API_KEY, OWNER_*, GOOGLE_*

pnpm dev:bot
```

On first run a QR code prints to the terminal. On the bot's phone:
**WhatsApp → Settings → Linked Devices → Link a Device** → scan the QR.
The auth state is persisted under `apps/bot/.wa-auth/` (gitignored).

## First-time bootstrap

Either chat mode works:

- **Direct chat:** just message the bot's number from your phone
  (`OWNER_PHONE_E164`). No setup needed.
- **Group:** create a WhatsApp group with you + the bot and send `/bind`
  from your phone. The bot listens to that group from then on.
  If the bot replies that you're not the owner, check its logs for the
  `senderJid` warning and copy the digits into `OWNER_LID` in `.env`.

The bot ignores DMs from other numbers and messages in unbound groups.

## Useful commands

```sh
pnpm typecheck       # tsc --noEmit across all packages
pnpm test            # vitest in all packages
pnpm dev:bot         # run the bot in watch mode
```

## Deploying the bot to Fly.io

```sh
# Once, from the repo root:
fly launch --name calendar-bot --no-deploy --copy-config
# Add a 1GB volume for Baileys auth state:
fly volumes create wa_auth --size 1 --region <closest-region>
# Set secrets (note the key JSON is passed inline, single line):
fly secrets set ANTHROPIC_API_KEY=... \
  OWNER_PHONE_E164=+972... OWNER_DISPLAY_NAME=... \
  GOOGLE_CALENDAR_ID=you@gmail.com \
  GOOGLE_SERVICE_ACCOUNT_KEY_JSON="$(cat google-service-account.json)" \
  WA_AUTH_DIR=/data/wa-auth
# Deploy:
fly deploy
# First-time: SSH in to scan the QR via terminal:
fly ssh console
node /app/apps/bot/dist/index.js   # see QR, scan, then Ctrl+C and let the machine restart
```

## Privacy & safety

- WhatsApp message content is sent to Anthropic for NLU classification. Anthropic's API does not train on customer data by default (https://www.anthropic.com/legal/privacy).
- The bot's WhatsApp account runs through an unofficial library (Baileys) and is technically against WhatsApp's Terms of Service. WhatsApp may ban the bot's number if it detects automation. The ban affects only the bot's number — your personal WhatsApp account is unaffected.
- The Google service-account key can modify your calendar. It lives only on the bot machine (Fly.io secret / local key file); never commit it.

## Ideas for later

- Voice messages (speech-to-text) and photo→event (Claude vision).
- Expense tracking backed by Google Sheets; todos via Google Tasks.
- Nearby-places search and travel time (dropped 2026-08-20 — Google Maps
  Platform bills per call and needs a card on file, which this project
  deliberately does not have; everything else the bot uses is free).
- Agent mode for multi-step requests.
