import { describe, expect, it } from 'vitest';
import { nowIsoInJerusalem } from './dates.js';

describe('nowIsoInJerusalem', () => {
  it('formats a UTC instant as Jerusalem wall-clock + offset (summer DST)', () => {
    // 2026-05-19T21:15:00Z = 2026-05-20T00:15:00+03:00 (Israel DST)
    const d = new Date('2026-05-19T21:15:00Z');
    expect(nowIsoInJerusalem(d)).toBe('2026-05-20T00:15:00+03:00');
  });

  it('uses +02:00 in Israel winter (standard time)', () => {
    // 2026-01-15T10:00:00Z = 2026-01-15T12:00:00+02:00
    const d = new Date('2026-01-15T10:00:00Z');
    expect(nowIsoInJerusalem(d)).toBe('2026-01-15T12:00:00+02:00');
  });

  it('round-trips: parsing the output equals the original instant', () => {
    const d = new Date('2026-05-19T21:15:00.000Z');
    const iso = nowIsoInJerusalem(d);
    expect(new Date(iso).getTime()).toBe(d.getTime());
  });
});
