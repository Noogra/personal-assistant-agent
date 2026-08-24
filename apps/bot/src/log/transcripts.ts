// Turn transcripts — one JSONL line per agent turn (message, tool calls with
// arguments, reply, usage), written to the persistent volume. This is the
// debugging record: when the bot mishandles something, the transcript shows
// exactly which tool was called with which arguments. Logging must never
// break the bot, so every write is best-effort.

import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';

const FILE_NAME = 'transcripts.jsonl';
// One rotation generation (.1) is kept; at ~5MB each that's months of turns.
const MAX_BYTES = 5 * 1024 * 1024;
const RESULT_PREVIEW_CHARS = 1500;

export interface TranscriptToolCall {
  name: string;
  input: unknown;
  result: string;
}

export interface TranscriptEntry {
  at: string; // ISO
  chatJid: string;
  message: string;
  toolCalls: TranscriptToolCall[];
  reply: string | null;
  error?: string | undefined;
  usage?:
    | { inputTokens: number; cachedInputTokens: number; outputTokens: number; iterations: number }
    | undefined;
}

export function previewResult(result: unknown): string {
  const s = typeof result === 'string' ? result : JSON.stringify(result);
  return s.length > RESULT_PREVIEW_CHARS ? `${s.slice(0, RESULT_PREVIEW_CHARS)}…` : s;
}

export class TranscriptLog {
  private readonly path: string;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true });
    this.path = join(dir, FILE_NAME);
  }

  append(entry: TranscriptEntry): void {
    try {
      this.rotateIfNeeded();
      appendFileSync(this.path, `${JSON.stringify(entry)}\n`);
    } catch {
      // best-effort
    }
  }

  private rotateIfNeeded(): void {
    try {
      if (statSync(this.path).size > MAX_BYTES) renameSync(this.path, `${this.path}.1`);
    } catch {
      // file may not exist yet
    }
  }

  // What went wrong since `sinceIso`, for the weekly self-audit. Reads only
  // the current generation: a rotation means months of history, and the audit
  // only ever looks back a week. Never throws — a missing or half-written
  // file just means "nothing to report".
  auditSince(sinceIso: string): HealthReport {
    try {
      return summarizeHealth(readFileSync(this.path, 'utf8'), sinceIso);
    } catch {
      return EMPTY_HEALTH;
    }
  }
}

export interface HealthReport {
  turns: number;
  toolCalls: number;
  // Tool calls that came back as a failure, counted per tool, worst first.
  failuresByTool: { tool: string; count: number; sample: string }[];
  // Turns where the user got no reply at all.
  deadTurns: number;
}

const EMPTY_HEALTH: HealthReport = {
  turns: 0,
  toolCalls: 0,
  failuresByTool: [],
  deadTurns: 0,
};

// A tool result that means "the call did not do what was asked". Deliberately
// excludes not_found / ambiguous / nothing_to_do: those are the tool working
// correctly and reporting an honest negative, and counting them would bury
// the real breakage in noise.
function isFailureResult(result: string): boolean {
  return (
    result.startsWith('<error:') ||
    result.includes('"status":"tool_failed"') ||
    result.includes('"status":"invalid_message_id"') ||
    result.includes('"error":"not_configured"')
  );
}

// Exported for tests: the whole summary is a pure function of the file text.
export function summarizeHealth(jsonl: string, sinceIso: string): HealthReport {
  const byTool = new Map<string, { count: number; sample: string }>();
  let turns = 0;
  let toolCalls = 0;
  let deadTurns = 0;

  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue;
    let entry: TranscriptEntry;
    try {
      entry = JSON.parse(line) as TranscriptEntry;
    } catch {
      continue; // a torn last line during a write
    }
    if (typeof entry.at !== 'string' || entry.at < sinceIso) continue;
    turns += 1;
    if (!entry.reply) deadTurns += 1;
    for (const call of entry.toolCalls ?? []) {
      toolCalls += 1;
      const result = String(call.result ?? '');
      if (!isFailureResult(result)) continue;
      const existing = byTool.get(call.name);
      if (existing) existing.count += 1;
      else byTool.set(call.name, { count: 1, sample: firstLine(result) });
    }
  }

  return {
    turns,
    toolCalls,
    deadTurns,
    failuresByTool: [...byTool.entries()]
      .map(([tool, v]) => ({ tool, count: v.count, sample: v.sample }))
      .sort((a, b) => b.count - a.count),
  };
}

function firstLine(result: string): string {
  const line = result.replace(/^<error:\s*/, '').split('\n')[0]!.trim();
  return line.length > 120 ? `${line.slice(0, 120)}…` : line;
}
