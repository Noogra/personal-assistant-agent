// Measures the serialized tool surface exactly as the API sees it, so prompt
// trimming targets the real cost rather than a guess. Prints per-tool token
// counts (via the token-counting endpoint, not an estimate) and the split
// between descriptions and schema structure.
//
// Run: pnpm --filter @personal-assistant/bot exec tsx scripts/measure-tools.ts

import { config as loadDotenv } from 'dotenv';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { buildTools } from '../src/agent/tools.js';
import { SYSTEM_PROMPT } from '../src/agent/prompt.js';
import type { AgentDeps, TurnState } from '../src/agent/types.js';
import type { Env } from '../src/env.js';

loadDotenv({ path: resolve(dirname(fileURLToPath(import.meta.url)), '../../../.env') });

const noop = () => {};
const log = { info: noop, warn: noop, error: noop, debug: noop, child: () => log } as never;

const deps = {
  env: { MONTH_START_DAY: 10 } as Env,
  log,
  gcal: {} as never,
  sheets: {} as never,
  tasks: {} as never,
  gmail: {} as never,
  places: {} as never,
  market: {} as never,
  notion: {} as never,
  reminders: {} as never,
  memory: {} as never,
  state: {} as never,
} as unknown as AgentDeps;

const turn = {
  chatJid: 'x',
  now: new Date(),
  touchedEvents: [],
  todosMutated: false,
  budgetsMutated: false,
  financesMutated: false,
} as TurnState;

const tools = buildTools(deps, turn);
const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MODEL = 'claude-sonnet-5';

// Count tokens for an arbitrary string by measuring a request with and without
// it — the delta is the string's contribution.
async function tokensOf(text: string): Promise<number> {
  const base = await client.messages.countTokens({
    model: MODEL,
    messages: [{ role: 'user', content: 'x' }],
  });
  const withText = await client.messages.countTokens({
    model: MODEL,
    messages: [{ role: 'user', content: `x${text}` }],
  });
  return withText.input_tokens - base.input_tokens;
}

// Every `description` anywhere in the schema tree, blanked — what's left is
// pure structure, which is the floor no amount of prose-trimming can go below.
function stripDescriptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripDescriptions);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === 'description') continue;
      out[k] = stripDescriptions(v);
    }
    return out;
  }
  return value;
}

interface Row {
  name: string;
  total: number;
  desc: number;
  descChars: number;
}

const rows: Row[] = [];
for (const t of tools) {
  const serialized = JSON.stringify({
    name: t.name,
    description: (t as { description?: string }).description ?? '',
    input_schema: (t as { input_schema?: unknown }).input_schema ?? {},
  });
  const description = (t as { description?: string }).description ?? '';
  const [total, desc] = await Promise.all([tokensOf(serialized), tokensOf(description)]);
  rows.push({ name: t.name, total, desc, descChars: description.length });
}

rows.sort((a, b) => b.total - a.total);

const sum = (f: (r: Row) => number) => rows.reduce((s, r) => s + f(r), 0);
const systemTokens = await tokensOf(SYSTEM_PROMPT);

console.log('\n  tokens   desc   schema  tool');
console.log('  ------  -----  -------  ----------------------------');
for (const r of rows) {
  console.log(
    `  ${String(r.total).padStart(6)}  ${String(r.desc).padStart(5)}  ${String(r.total - r.desc).padStart(7)}  ${r.name}`,
  );
}
console.log('  ------  -----  -------');
console.log(
  `  ${String(sum((r) => r.total)).padStart(6)}  ${String(sum((r) => r.desc)).padStart(5)}  ${String(sum((r) => r.total - r.desc)).padStart(7)}  ${rows.length} tools`,
);
// Floor: all prose removed from every tool, structure only.
const structureOnly = await tokensOf(
  JSON.stringify(
    tools.map((t) => ({
      name: t.name,
      input_schema: stripDescriptions((t as { input_schema?: unknown }).input_schema ?? {}),
    })),
  ),
);
const allSerialized = await tokensOf(
  JSON.stringify(
    tools.map((t) => ({
      name: t.name,
      description: (t as { description?: string }).description ?? '',
      input_schema: (t as { input_schema?: unknown }).input_schema ?? {},
    })),
  ),
);

console.log(`\n  system prompt (incl. personality): ${systemTokens} tokens`);
console.log(`  all tools serialized together:     ${allSerialized} tokens`);
console.log(`    ...of which pure structure:      ${structureOnly} tokens  (the floor)`);
console.log(`    ...of which prose (all descs):   ${allSerialized - structureOnly} tokens  (the ceiling on trimming)`);
console.log(`  tools + system:                    ${allSerialized + systemTokens} tokens`);
console.log('  (measured prefix from live usage:  ~26,700 tokens)');
