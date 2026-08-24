// Model-composed proactive messages — the morning digest (and, on Sundays,
// the same message extended with the week ahead) is written by the model in
// צ׳יקו's voice instead of a fixed template, so it can carry judgment ("יום
// עמוס", "שבוע רגוע"). One small API call a day. Any failure falls back to the
// template text, so the message always goes out.

import Anthropic from '@anthropic-ai/sdk';
import { PERSONALITY } from './agent/prompt.js';
import type { Env } from './env.js';
import type { Logger } from './log/logger.js';

const MAX_TOKENS = 1024;
const COMPOSE_TIMEOUT_MS = 30_000;

const SYSTEM = `You are צ׳יקו, a Hebrew-language personal assistant messaging one person on WhatsApp. You compose a single proactive message from the structured data given to you.

PERSONALITY

${PERSONALITY}

RULES
- Output ONLY the WhatsApp message text, in Hebrew. No preamble, no quotes around it.
- Keep the data intact: every event/todo given must appear; never invent items, times or numbers.
- Times as HH:MM, amounts as ₪X, lists with • bullets, day headers when a list spans several days.
- One short line of judgment or wit at most — a busy day deserves a remark, an empty one a nudge. Never more than one.
- No emojis. Never start a line with a Latin word.`;

export interface ComposeOptions {
  env: Env;
  log: Logger;
  kind: 'morning_digest' | 'sunday_digest';
  // Pre-rendered data lines (events, todos, money, expenses).
  data: string;
  // Template text to send when composition fails.
  fallback: string;
  client?: Anthropic; // injectable for tests
}

// ---- Important-email alerts ----
// Unlike composeProactive, this is a classifier that may (and usually should)
// decide to send nothing. No template fallback: an interrupt that can't be
// composed is silently skipped, never blasted from a template.
//
// Two tiers, because "worth telling you" and "worth interrupting you" are not
// the same question. URGENT buys a WhatsApp message now (and the scheduler
// only grants a couple of those a day); LATER rides along with the next
// message the bot was going to send anyway.

const EMAIL_ALERT_SYSTEM = `You are צ׳יקו, a Hebrew-language personal assistant messaging one person on WhatsApp. You are given a list of unread emails (id, from, subject, snippet). Decide which are worth telling the user about at all, and of those, which are worth interrupting them RIGHT NOW.

Worth mentioning: bills and charges, deliveries, appointment confirmations or changes, personal mail from a human, anything with a deadline.
Not worth mentioning: newsletters, marketing, social-network notifications, automated noise, receipts for things already handled.

Of the ones worth mentioning, mark as URGENT only what genuinely loses value if it waits until this evening: something happening or arriving today, a deadline inside 24h, a failed payment or a security alert, a person waiting on an answer today. Everything else is LATER. Be strict — URGENT is expensive and rationed. When in doubt, LATER.

If NONE are worth mentioning, output exactly: SKIP
Otherwise output one line per email worth mentioning, and nothing else:
URGENT|<id>|<the bullet text>
LATER|<id>|<the bullet text>

The bullet text is one short Hebrew line: sender · what it is · the one detail that matters (sum, date). No leading bullet character — just the text.
If one of them is a bill/receipt with a visible amount, you may add one final line:
OFFER|<a short Hebrew offer, e.g. רוצה שאוסיף להוצאות? ₪X על Y>

No emojis. Never start a line's text with a Latin word.

PERSONALITY

${PERSONALITY}`;

export interface EmailAlertCandidate {
  id: string;
  from: string;
  subject: string;
  dateIso: string;
  snippet: string;
}

export interface EmailAlertItem {
  id: string;
  tier: 'urgent' | 'later';
  line: string; // the Hebrew bullet text, without the bullet character
}

export interface EmailAlert {
  items: EmailAlertItem[];
  offer: string | null;
}

// Exported for tests: parse the "TIER|id|text" lines into items. Anything
// unparseable is dropped rather than guessed at, and an unrecognized tier
// falls back to `later` — a misread must never manufacture an interrupt.
export function parseEmailAlert(
  raw: string,
  candidates: EmailAlertCandidate[],
): EmailAlert | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'SKIP') return null;
  const known = new Set(candidates.map((c) => c.id));
  const items: EmailAlertItem[] = [];
  const seen = new Set<string>();
  let offer: string | null = null;
  for (const rawLine of trimmed.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const [tag, ...rest] = line.split('|');
    const label = tag!.trim().toUpperCase();
    if (label === 'OFFER') {
      const text = rest.join('|').trim();
      if (text && !offer) offer = text;
      continue;
    }
    if (label !== 'URGENT' && label !== 'LATER') continue;
    const id = rest[0]?.trim();
    const text = rest.slice(1).join('|').trim();
    if (!id || !text || !known.has(id) || seen.has(id)) continue;
    seen.add(id);
    items.push({ id, tier: label === 'URGENT' ? 'urgent' : 'later', line: text });
  }
  if (items.length === 0) return null;
  return { items, offer };
}

export async function composeEmailAlert(opts: {
  env: Env;
  log: Logger;
  emails: EmailAlertCandidate[];
  client?: Anthropic;
}): Promise<EmailAlert | null> {
  if (opts.emails.length === 0) return null;
  const data = opts.emails
    .map((e) => `- id: ${e.id}\n  from: ${e.from}\n  subject: ${e.subject}\n  date: ${e.dateIso}\n  snippet: ${e.snippet}`)
    .join('\n');
  try {
    const client = opts.client ?? new Anthropic({ apiKey: opts.env.ANTHROPIC_API_KEY });
    const res = await client.messages.create(
      {
        model: opts.env.ANTHROPIC_MODEL,
        max_tokens: MAX_TOKENS,
        system: EMAIL_ALERT_SYSTEM,
        messages: [{ role: 'user', content: `Unread emails:\n${data}` }],
      },
      { timeout: COMPOSE_TIMEOUT_MS },
    );
    const raw = res.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    return parseEmailAlert(raw, opts.emails);
  } catch (err) {
    // Silence is the correct failure mode for an interrupt.
    opts.log.warn({ err }, 'Email-alert composition failed — skipping this batch.');
    return null;
  }
}

export async function composeProactive(opts: ComposeOptions): Promise<string> {
  const instruction =
    opts.kind === 'morning_digest'
      ? 'Compose the good-morning message: open with a greeting that names the weekday and date exactly as given in the data (e.g. "בוקר טוב, יום חמישי, 6.8."), then today\'s agenda, open todos briefly, and — when given — the money line (safe to spend today) as a short closing line.'
      : 'Compose the Sunday good-morning message — the daily digest and the weekly review folded into ONE message, not two. Open with a greeting that names the weekday and date exactly as given in the data, then today\'s agenda, then the rest of the week under a short header (group by day), then open todos briefly, then last week\'s spending if given, and — when given — the money line (safe to spend today) as a short closing line. Keep it tight: it is one message, so no repetition between the daily and weekly parts (an event already listed for today must not appear again under the week ahead).';
  try {
    const client = opts.client ?? new Anthropic({ apiKey: opts.env.ANTHROPIC_API_KEY });
    const res = await client.messages.create(
      {
        model: opts.env.ANTHROPIC_MODEL,
        max_tokens: MAX_TOKENS,
        system: SYSTEM,
        messages: [{ role: 'user', content: `${instruction}\n\n${opts.data}` }],
      },
      { timeout: COMPOSE_TIMEOUT_MS },
    );
    const text = res.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
      .trim();
    if (!text) throw new Error('Empty composition.');
    return text;
  } catch (err) {
    opts.log.warn({ err, kind: opts.kind }, 'Proactive composition failed — using the template.');
    return opts.fallback;
  }
}
