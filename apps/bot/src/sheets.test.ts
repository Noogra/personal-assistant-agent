import { describe, expect, it } from 'vitest';
import { mergeCategoryNames, parseUntilMonth } from './sheets.js';

describe('mergeCategoryNames', () => {
  it('keeps registry order, then expense-only names by usage', () => {
    expect(
      mergeCategoryNames(
        ['סופר', 'בילויים'],
        ['חופשה לרודוס', 'קנאביס', 'קנאביס', 'קנאביס', 'חופשה לרודוס', 'סופר'],
      ),
    ).toEqual(['סופר', 'בילויים', 'קנאביס', 'חופשה לרודוס']);
  });

  it('lists a registered category that has no expenses yet', () => {
    expect(mergeCategoryNames(['קנאביס'], [])).toEqual(['קנאביס']);
  });

  it('lists a category that only ever appeared on an expense', () => {
    expect(mergeCategoryNames([], ['חופשה לרודוס'])).toEqual(['חופשה לרודוס']);
  });

  it('deduplicates case- and whitespace-insensitively, first spelling wins', () => {
    expect(mergeCategoryNames(['Uber', ' uber '], ['UBER'])).toEqual(['Uber']);
  });

  it('drops blank cells from either tab', () => {
    expect(mergeCategoryNames(['', '  '], ['', 'סופר'])).toEqual(['סופר']);
  });
});

describe('parseUntilMonth', () => {
  it('accepts ISO months and full ISO dates', () => {
    expect(parseUntilMonth('2027-03')).toBe('2027-03');
    expect(parseUntilMonth('2027-03-15')).toBe('2027-03');
  });

  it('accepts Israeli-style day-first dates, as Sheets formats them', () => {
    expect(parseUntilMonth('1/12/26')).toBe('2026-12');
    expect(parseUntilMonth('11/11/27')).toBe('2027-11');
    expect(parseUntilMonth('15.11.2027')).toBe('2027-11');
  });

  it('accepts month/year', () => {
    expect(parseUntilMonth('03/2027')).toBe('2027-03');
    expect(parseUntilMonth('3/2027')).toBe('2027-03');
  });

  it('treats blanks and garbage as open-ended, never as expired', () => {
    expect(parseUntilMonth('')).toBeNull();
    expect(parseUntilMonth('   ')).toBeNull();
    expect(parseUntilMonth('בקרוב')).toBeNull();
    expect(parseUntilMonth('13/13/27')).toBeNull();
  });
});
