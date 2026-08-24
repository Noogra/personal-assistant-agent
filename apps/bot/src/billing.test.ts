import { describe, expect, it, vi } from 'vitest';
import { checkApiCredit, classifyApiFailure } from './billing.js';
import type { Env } from './env.js';
import type { Logger } from './log/logger.js';

// The real 400 body Anthropic returns on an exhausted balance.
const EXHAUSTED_MESSAGE =
  'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.';

function apiError(status: number, type: string, message = ''): Error {
  return Object.assign(new Error(message), { status, error: { type, message } });
}

const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), child: () => log } as unknown as Logger;
const env = { ANTHROPIC_API_KEY: 'k', ANTHROPIC_MODEL: 'claude-sonnet-5' } as Env;

describe('classifyApiFailure', () => {
  it('flags the 403 billing_error type', () => {
    expect(classifyApiFailure(apiError(403, 'billing_error'))).toBe('credit');
  });

  it('flags the 400 exhausted-balance message', () => {
    expect(classifyApiFailure(apiError(400, 'invalid_request_error', EXHAUSTED_MESSAGE))).toBe(
      'credit',
    );
  });

  it('reads the type off the top level as well as the nested body', () => {
    expect(classifyApiFailure(Object.assign(new Error(''), { status: 403, type: 'billing_error' }))).toBe(
      'credit',
    );
  });

  it('flags a rejected key as auth, not credit', () => {
    expect(classifyApiFailure(apiError(401, 'authentication_error'))).toBe('auth');
  });

  it('does not confuse a plain permission error with billing', () => {
    // Both are 403 — the type string is the only thing separating them.
    expect(classifyApiFailure(apiError(403, 'permission_error', 'no access to model'))).toBeNull();
  });

  it('ignores transient failures that must not trigger an alert', () => {
    expect(classifyApiFailure(apiError(429, 'rate_limit_error'))).toBeNull();
    expect(classifyApiFailure(apiError(500, 'api_error'))).toBeNull();
    expect(classifyApiFailure(apiError(529, 'overloaded_error'))).toBeNull();
    expect(classifyApiFailure(new Error('socket hang up'))).toBeNull();
    expect(classifyApiFailure(null)).toBeNull();
    expect(classifyApiFailure('nope')).toBeNull();
  });

  it('finds the cause through a wrapping error', () => {
    const wrapped = new Error('agent failed', { cause: apiError(403, 'billing_error') });
    expect(classifyApiFailure(wrapped)).toBe('credit');
  });

  it('stops walking rather than looping on a self-referential cause', () => {
    const cyclic: { cause?: unknown } = new Error('boom');
    cyclic.cause = cyclic;
    expect(classifyApiFailure(cyclic)).toBeNull();
  });
});

describe('checkApiCredit', () => {
  it('returns null when the key works', async () => {
    const client = { messages: { create: vi.fn().mockResolvedValue({}) } };
    expect(await checkApiCredit({ env, log, client: client as never })).toBeNull();
  });

  it('spends as little as possible on the probe', async () => {
    const create = vi.fn().mockResolvedValue({});
    await checkApiCredit({ env, log, client: { messages: { create } } as never });
    expect(create.mock.calls[0]![0]).toMatchObject({ max_tokens: 1, model: 'claude-sonnet-5' });
  });

  it('reports an exhausted balance', async () => {
    const create = vi.fn().mockRejectedValue(apiError(400, 'invalid_request_error', EXHAUSTED_MESSAGE));
    expect(await checkApiCredit({ env, log, client: { messages: { create } } as never })).toBe(
      'credit',
    );
  });

  it('stays quiet when the API is merely rate limited', async () => {
    const create = vi.fn().mockRejectedValue(apiError(429, 'rate_limit_error'));
    expect(await checkApiCredit({ env, log, client: { messages: { create } } as never })).toBeNull();
  });
});
