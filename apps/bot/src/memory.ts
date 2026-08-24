// Long-term memory — durable facts about the user (people, preferences,
// recurring patterns) that the agent reads on every message and writes via
// its memory tools. Stored as JSON on the same persistent dir as the
// WhatsApp auth (Fly volume in production), so restarts don't lose them.
//
// A fact may carry validUntilIso — the last Jerusalem day it applies. Rules
// tied to a window ("every expense during the trip goes to X") would
// otherwise sit in the prompt forever, and a stale rule is worse than no
// rule: next August it would quietly recategorize real spending. Facts
// without the field never expire, which is the normal case.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isoDateInJerusalem } from '@personal-assistant/shared';

export interface MemoryFact {
  id: string;
  text: string;
  tags: string[];
  createdAtIso: string;
  // YYYY-MM-DD, inclusive: the fact still applies on this day and is dropped
  // the day after. Absent/null = permanent.
  validUntilIso?: string | null;
}

const FILE_NAME = 'memory.json';
const MAX_FACTS = 100;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export class MemoryStore {
  private readonly path: string;
  private facts: MemoryFact[];

  constructor(authDir: string) {
    mkdirSync(authDir, { recursive: true });
    this.path = join(authDir, FILE_NAME);
    this.facts = load(this.path);
  }

  // Oldest first — the order they were learned. Expired facts are dropped
  // here rather than only at startup: the bot runs for weeks between
  // restarts, and a rule that outlives its window must not reach the prompt.
  list(todayIso: string = isoDateInJerusalem()): MemoryFact[] {
    const live = this.facts.filter((f) => !isExpired(f, todayIso));
    if (live.length !== this.facts.length) {
      this.facts = live;
      this.save();
    }
    return [...this.facts];
  }

  // Dedupe on normalized text: re-saving a known fact returns the existing
  // entry instead of creating a twin. At capacity the oldest fact is dropped.
  add(text: string, tags: string[] = [], validUntilIso?: string | null): MemoryFact {
    const validUntil = ISO_DATE.test(validUntilIso ?? '') ? validUntilIso! : null;
    const normalized = normalize(text);
    const existing = this.facts.find((f) => normalize(f.text) === normalized);
    if (existing) {
      // Restating a fact with a new window moves the deadline; restating it
      // with none leaves the existing one alone.
      if (validUntil && existing.validUntilIso !== validUntil) {
        existing.validUntilIso = validUntil;
        this.save();
      }
      return existing;
    }

    const fact: MemoryFact = {
      id: randomUUID(),
      text: text.trim(),
      tags,
      createdAtIso: new Date().toISOString(),
      ...(validUntil ? { validUntilIso: validUntil } : {}),
    };
    this.facts.push(fact);
    if (this.facts.length > MAX_FACTS) this.facts = this.facts.slice(-MAX_FACTS);
    this.save();
    return fact;
  }

  remove(id: string): boolean {
    const before = this.facts.length;
    this.facts = this.facts.filter((f) => f.id !== id);
    if (this.facts.length === before) return false;
    this.save();
    return true;
  }

  private save(): void {
    writeFileSync(this.path, JSON.stringify(this.facts, null, 2));
  }
}

// Exported for tests. Inclusive: a fact valid until 31.8 survives all of
// 31.8 and is gone on 1.9. A malformed date never expires — losing a fact
// to a typo is worse than keeping one a while longer.
export function isExpired(fact: MemoryFact, todayIso: string): boolean {
  const until = fact.validUntilIso;
  if (!until || !ISO_DATE.test(until)) return false;
  return todayIso > until;
}

function normalize(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

function load(path: string): MemoryFact[] {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (f): f is MemoryFact => typeof f?.id === 'string' && typeof f?.text === 'string',
    );
  } catch {
    return [];
  }
}
