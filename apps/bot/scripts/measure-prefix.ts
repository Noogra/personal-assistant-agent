// Measures the real cached prefix the way the API assembles it — tools +
// system together, via count_tokens — instead of summing hand-serialized
// pieces. Isolates what the server-side web_search tool actually costs.
import { config as loadDotenv } from 'dotenv';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { buildTools } from '../src/agent/tools.js';
import { SYSTEM_PROMPT } from '../src/agent/prompt.js';
import type { AgentDeps, TurnState } from '../src/agent/types.js';

loadDotenv({ path: resolve(dirname(fileURLToPath(import.meta.url)), '../../../.env') });

const noop = () => {};
const log = { info: noop, warn: noop, error: noop, debug: noop, child: () => log } as never;
const deps = {
  env: { MONTH_START_DAY: 10 },
  log,
  gcal: {},
  sheets: {},
  tasks: {},
  gmail: {},
  places: {},
  market: {},
  notion: {},
  reminders: {},
  memory: {},
  state: {},
} as unknown as AgentDeps;
const turn = {
  chatJid: 'x',
  now: new Date(),
  touchedEvents: [],
  todosMutated: false,
  budgetsMutated: false,
  financesMutated: false,
} as TurnState;

const built = buildTools(deps, turn) as unknown as {
  name: string;
  description: string;
  input_schema: unknown;
}[];
const customTools = built.map((t) => ({
  name: t.name,
  description: t.description,
  input_schema: t.input_schema,
}));
const WEB_SEARCH = { type: 'web_search_20260209' as const, name: 'web_search' as const, max_uses: 5 };

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MODEL = 'claude-sonnet-5';
const messages = [{ role: 'user' as const, content: 'x' }];

async function count(label: string, body: Record<string, unknown>): Promise<number> {
  const res = await client.beta.messages.countTokens({ model: MODEL, messages, ...body } as never);
  console.log(`  ${String(res.input_tokens).padStart(6)}  ${label}`);
  return res.input_tokens;
}

// count_tokens rejects server tools ("Use the /v1/messages endpoint instead"),
// so anything involving web_search is measured with a real prefill-only call:
// max_tokens 0 returns immediately with usage populated and no output billed.
async function countViaMessages(label: string, body: Record<string, unknown>): Promise<number> {
  const res = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 0,
    messages,
    ...body,
  } as never);
  const n = res.usage.input_tokens + (res.usage.cache_read_input_tokens ?? 0);
  console.log(`  ${String(n).padStart(6)}  ${label}`);
  return n;
}

console.log('\n  tokens  configuration');
console.log('  ------  ---------------------------------------------');
const bare = await count('bare message only', {});
const sysOnly = await count('+ system prompt', { system: SYSTEM_PROMPT });
const sysTools = await count('+ system + 46 custom tools', {
  system: SYSTEM_PROMPT,
  tools: customTools,
});
const full = await countViaMessages('+ system + 46 tools + web_search (production)', {
  system: SYSTEM_PROMPT,
  tools: [...customTools, WEB_SEARCH],
});
const webOnly = await countViaMessages('+ web_search alone (no custom tools)', {
  system: SYSTEM_PROMPT,
  tools: [WEB_SEARCH],
});

console.log('\n  --- deltas ---');
console.log(`  system prompt:        ${sysOnly - bare}`);
console.log(`  46 custom tools:      ${sysTools - sysOnly}`);
console.log(`  web_search tool:      ${full - sysTools}   <-- rides on every request`);
console.log(`  web_search in isolation: ${webOnly - sysOnly}`);
console.log(`\n  PRODUCTION PREFIX:    ${full} tokens`);
console.log('  (measured from live usage: ~26,700)');
