// Detecting an unusable Anthropic API key — out of credit, or revoked.
//
// The whole point of this module is that WhatsApp and the Claude API fail
// independently. With a $0 balance the bot can still *send* (Baileys holds its
// own socket); it just can't *think*. So a plain hardcoded Hebrew message still
// reaches the owner, and that's the only warning they'll get — an exhausted
// balance otherwise looks exactly like a bot that stopped caring.

import Anthropic from '@anthropic-ai/sdk';
import type { Env } from './env.js';
import type { Logger } from './log/logger.js';

// 'credit' — the balance ran out. 'auth' — the key itself is rejected (deleted
// or rotated). Both leave the agent dead in the water, but the fix differs, so
// the owner is told which one it is.
export type ApiFailure = 'credit' | 'auth' | null;

// Anthropic phrases the exhausted-balance 400 as "Your credit balance is too
// low to access the Anthropic API. Please go to Plans & Billing…".
const CREDIT_MESSAGE_RE = /credit balance|purchase credits|insufficient (?:credit|funds)|plans & billing/i;

// Errors reach us wrapped as often as not (a tool runner rejection, an
// AggregateError), so walk the cause chain instead of trusting the top frame.
function* chain(err: unknown): Generator<unknown> {
  let current = err;
  for (let depth = 0; depth < 5 && current; depth++) {
    yield current;
    current = (current as { cause?: unknown }).cause;
  }
}

function errorType(e: Record<string, unknown>): string | null {
  if (typeof e.type === 'string') return e.type;
  const nested = e.error as Record<string, unknown> | undefined;
  if (nested && typeof nested === 'object' && typeof nested.type === 'string') return nested.type;
  return null;
}

function classifyOne(e: unknown): ApiFailure {
  if (!e || typeof e !== 'object') return null;
  const rec = e as Record<string, unknown>;
  const status = typeof rec.status === 'number' ? rec.status : null;
  const type = errorType(rec);
  const message = typeof rec.message === 'string' ? rec.message : '';

  // `billing_error` shares HTTP 403 with `permission_error`, so the type
  // string is the only thing that separates "no money" from "no access".
  if (type === 'billing_error') return 'credit';
  // Match the message too: exhaustion has also surfaced as a plain 400
  // `invalid_request_error`, which is indistinguishable by status alone.
  if ((status === 400 || status === 403) && CREDIT_MESSAGE_RE.test(message)) return 'credit';
  if (status === 401 || type === 'authentication_error') return 'auth';
  return null;
}

export function classifyApiFailure(err: unknown): ApiFailure {
  for (const link of chain(err)) {
    const kind = classifyOne(link);
    if (kind) return kind;
  }
  return null;
}

export interface CreditCheckDeps {
  env: Env;
  log: Logger;
  client?: Anthropic; // injectable for tests
}

// The cheapest request that still exercises billing: a couple of tokens in,
// one out. Roughly $0.0001 a call, so an hourly check costs a few cents a
// month — the alternative is finding out only when you happen to message him.
//
// Listing models would be free, but it doesn't touch the balance and so can't
// detect exhaustion; only a real completion can.
export async function checkApiCredit(deps: CreditCheckDeps): Promise<ApiFailure> {
  const client = deps.client ?? new Anthropic({ apiKey: deps.env.ANTHROPIC_API_KEY });
  try {
    await client.messages.create({
      model: deps.env.ANTHROPIC_MODEL,
      max_tokens: 1,
      messages: [{ role: 'user', content: 'hi' }],
    });
    return null;
  } catch (err) {
    const kind = classifyApiFailure(err);
    // A rate limit or a 500 means the key is fine and the network hiccuped —
    // staying quiet here is what keeps the alert meaningful when it does fire.
    if (!kind) deps.log.warn({ err }, 'API health check failed, but not on billing or auth.');
    return kind;
  }
}
