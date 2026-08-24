import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MemoryStore } from './memory.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'memory-test-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('MemoryStore', () => {
  it('adds and lists facts, persisted to disk', () => {
    const store = new MemoryStore(dir);
    const fact = store.add('אמא חוגגת יום הולדת ב-15 במרץ', ['משפחה']);
    expect(fact.id).toBeTruthy();
    expect(store.list()).toHaveLength(1);

    const reloaded = new MemoryStore(dir);
    expect(reloaded.list()[0]?.text).toBe('אמא חוגגת יום הולדת ב-15 במרץ');
    expect(reloaded.list()[0]?.tags).toEqual(['משפחה']);
  });

  it('dedupes on normalized text and returns the existing fact', () => {
    const store = new MemoryStore(dir);
    const first = store.add('מעדיף להתאמן בבוקר');
    const second = store.add('  מעדיף  להתאמן בבוקר ');
    expect(second.id).toBe(first.id);
    expect(store.list()).toHaveLength(1);
  });

  it('drops the oldest fact past the 100-fact cap', () => {
    const store = new MemoryStore(dir);
    for (let i = 0; i < 101; i++) store.add(`עובדה מספר ${i}`);
    const facts = store.list();
    expect(facts).toHaveLength(100);
    expect(facts[0]?.text).toBe('עובדה מספר 1');
    expect(facts[99]?.text).toBe('עובדה מספר 100');
  });

  it('removes by id and reports whether anything was removed', () => {
    const store = new MemoryStore(dir);
    const fact = store.add('עובדה זמנית');
    expect(store.remove(fact.id)).toBe(true);
    expect(store.remove(fact.id)).toBe(false);
    expect(store.list()).toHaveLength(0);
  });

  it('survives a corrupt state file', () => {
    writeFileSync(join(dir, 'memory.json'), '{not json');
    const store = new MemoryStore(dir);
    expect(store.list()).toEqual([]);
    store.add('עובדה חדשה');
    expect(JSON.parse(readFileSync(join(dir, 'memory.json'), 'utf8'))).toHaveLength(1);
  });
});

describe('time-boxed facts', () => {
  const TRIP = 'כל הוצאה בחופשה נכנסת לחופשה לרודוס';

  it('applies through the last day and is gone the day after', () => {
    const store = new MemoryStore(dir);
    store.add(TRIP, ['חופשה'], '2026-08-31');
    expect(store.list('2026-08-27')).toHaveLength(1);
    expect(store.list('2026-08-31')).toHaveLength(1); // inclusive
    expect(store.list('2026-09-01')).toHaveLength(0);
  });

  it('drops the expired fact from disk, not just from the reply', () => {
    const store = new MemoryStore(dir);
    store.add(TRIP, [], '2026-08-31');
    store.add('עובדה קבועה');
    store.list('2026-09-01');
    const onDisk = JSON.parse(readFileSync(join(dir, 'memory.json'), 'utf8'));
    expect(onDisk).toHaveLength(1);
    expect(onDisk[0].text).toBe('עובדה קבועה');
  });

  it('leaves facts without a deadline alone forever', () => {
    const store = new MemoryStore(dir);
    store.add('ההורים גרים בחיפה');
    expect(store.list('2099-01-01')).toHaveLength(1);
  });

  it('never expires on a malformed date — a typo must not eat a fact', () => {
    const store = new MemoryStore(dir);
    const saved = store.add('עובדה', [], '31/08/2026');
    expect(saved.validUntilIso).toBeUndefined();
    expect(store.list('2099-01-01')).toHaveLength(1);
  });

  it('restating a fact with a new deadline moves it', () => {
    const store = new MemoryStore(dir);
    const first = store.add(TRIP, [], '2026-08-31');
    const again = store.add(TRIP, [], '2026-09-04');
    expect(again.id).toBe(first.id);
    expect(store.list('2026-09-01')).toHaveLength(1);
    expect(store.list('2026-09-05')).toHaveLength(0);
  });

  it('restating without a deadline keeps the existing one', () => {
    const store = new MemoryStore(dir);
    store.add(TRIP, [], '2026-08-31');
    store.add(TRIP);
    expect(store.list('2026-09-01')).toHaveLength(0);
  });

  it('survives a restart with the deadline intact', () => {
    new MemoryStore(dir).add(TRIP, [], '2026-08-31');
    expect(new MemoryStore(dir).list('2026-08-30')).toHaveLength(1);
    expect(new MemoryStore(dir).list('2026-09-01')).toHaveLength(0);
  });
});
