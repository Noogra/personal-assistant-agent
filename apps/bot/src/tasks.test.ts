import { describe, expect, it } from 'vitest';
import { dueSuffixHe } from './tasks.js';

describe('dueSuffixHe', () => {
  const today = '2026-08-20';

  it('says nothing at all for a task with no deadline', () => {
    expect(dueSuffixHe(null, today)).toBe('');
  });

  it('separates late, today, and still-to-come', () => {
    expect(dueSuffixHe('2026-08-18', today)).toBe(' · באיחור, היה עד 18/08');
    expect(dueSuffixHe(today, today)).toBe(' · להיום');
    expect(dueSuffixHe('2026-09-02', today)).toBe(' · עד 02/09');
  });
});
