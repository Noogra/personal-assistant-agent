import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StateStore } from './state.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'state-test-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('held email alerts', () => {
  it('holds lines and hands them over exactly once', () => {
    const state = new StateStore(dir);
    state.holdEmailAlerts([{ id: 'a', line: 'בנק · חיוב' }]);
    state.holdEmailAlerts([{ id: 'b', line: 'שליח · חבילה מחר' }]);
    expect(state.takeHeldEmailAlerts().map((e) => e.id)).toEqual(['a', 'b']);
    expect(state.takeHeldEmailAlerts()).toEqual([]);
  });

  it('replaces a held line rather than listing the same email twice', () => {
    const state = new StateStore(dir);
    state.holdEmailAlerts([{ id: 'a', line: 'ישן' }]);
    state.holdEmailAlerts([{ id: 'a', line: 'מעודכן' }]);
    expect(state.takeHeldEmailAlerts()).toEqual([{ id: 'a', line: 'מעודכן' }]);
  });

  it('caps the queue so an outage cannot dump the whole inbox', () => {
    const state = new StateStore(dir);
    state.holdEmailAlerts(
      Array.from({ length: 40 }, (_, i) => ({ id: `e${i}`, line: `מייל ${i}` })),
    );
    const held = state.takeHeldEmailAlerts();
    expect(held).toHaveLength(15);
    expect(held.at(-1)!.id).toBe('e39'); // the newest survive
  });

  it('survives a restart', () => {
    new StateStore(dir).holdEmailAlerts([{ id: 'a', line: 'בנק · חיוב' }]);
    expect(new StateStore(dir).takeHeldEmailAlerts()).toEqual([{ id: 'a', line: 'בנק · חיוב' }]);
  });
});

describe('email interrupt budget', () => {
  it('counts per day and resets when the day turns', () => {
    const state = new StateStore(dir);
    expect(state.emailInterruptsOn('2026-08-16')).toBe(0);
    state.markEmailInterrupt('2026-08-16');
    state.markEmailInterrupt('2026-08-16');
    expect(state.emailInterruptsOn('2026-08-16')).toBe(2);
    expect(state.emailInterruptsOn('2026-08-17')).toBe(0);
    state.markEmailInterrupt('2026-08-17');
    expect(state.emailInterruptsOn('2026-08-17')).toBe(1);
    expect(state.emailInterruptsOn('2026-08-16')).toBe(0);
  });

  it('survives a restart, so a redeploy does not refill the budget', () => {
    new StateStore(dir).markEmailInterrupt('2026-08-16');
    expect(new StateStore(dir).emailInterruptsOn('2026-08-16')).toBe(1);
  });
});

describe('conversation memory', () => {
  it('keeps bot-initiated turns, which have no user half', () => {
    const dir = mkdtempSync(join(tmpdir(), 'state-conv-'));
    try {
      const store = new StateStore(dir);
      store.rememberTurn('chat@x', null, 'תשתה מים.', 10);
      store.rememberTurn('chat@x', 'כבר שתיתי', 'יפה.', 10);
      expect(store.recentTurns('chat@x', { nowMs: Date.now(), windowMs: 60_000, max: 10 })).toEqual([
        { user: null, bot: 'תשתה מים.' },
        { user: 'כבר שתיתי', bot: 'יפה.' },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('survives a restart — the whole point of moving it out of a Map', () => {
    const dir = mkdtempSync(join(tmpdir(), 'state-conv-'));
    try {
      new StateStore(dir).rememberTurn('chat@x', null, 'תשתה מים.', 10);
      const reloaded = new StateStore(dir);
      expect(
        reloaded.recentTurns('chat@x', { nowMs: Date.now(), windowMs: 60_000, max: 10 }),
      ).toEqual([{ user: null, bot: 'תשתה מים.' }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drops turns past the window and caps how many it keeps', () => {
    const dir = mkdtempSync(join(tmpdir(), 'state-conv-'));
    try {
      const store = new StateStore(dir);
      for (let i = 0; i < 5; i++) store.rememberTurn('chat@x', `u${i}`, `b${i}`, 3);
      const turns = store.recentTurns('chat@x', { nowMs: Date.now(), windowMs: 60_000, max: 10 });
      expect(turns.map((t) => t.user)).toEqual(['u2', 'u3', 'u4']);
      // A window that has already closed on everything just written.
      expect(
        store.recentTurns('chat@x', { nowMs: Date.now() + 10_000, windowMs: 1_000, max: 10 }),
      ).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('remembers a fired reminder with how long ago it went off', () => {
    const dir = mkdtempSync(join(tmpdir(), 'state-conv-'));
    try {
      const store = new StateStore(dir);
      store.rememberReminderFire({ text: 'לשתות מים', recurrence: 'none' }, 10);
      const fires = store.recentReminderFires({ nowMs: Date.now(), windowMs: 60_000 });
      expect(fires).toEqual([{ text: 'לשתות מים', recurrence: 'none', minutesAgo: 0 }]);
      expect(
        store.recentReminderFires({ nowMs: Date.now() + 10_000, windowMs: 1_000 }),
      ).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('event reminder dedup', () => {
  it('remembers a reminded event across a restart, so a deploy cannot re-ping it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'state-remind-'));
    try {
      const store = new StateStore(dir);
      expect(store.wasEventReminded('ev1')).toBe(false);
      store.markEventReminded('ev1');
      expect(store.wasEventReminded('ev1')).toBe(true);
      // The bug this replaced: a fresh process had an empty in-memory Set.
      expect(new StateStore(dir).wasEventReminded('ev1')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps ids distinct and does not confuse one event for another', () => {
    const dir = mkdtempSync(join(tmpdir(), 'state-remind-'));
    try {
      const store = new StateStore(dir);
      store.markEventReminded('ev1');
      expect(store.wasEventReminded('ev2')).toBe(false);
      // Marking twice is harmless — no duplicate entry, still remembered.
      store.markEventReminded('ev1');
      expect(store.wasEventReminded('ev1')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
