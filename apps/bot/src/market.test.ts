import { describe, expect, it } from 'vitest';
import {
  fmtPct,
  fmtPrice,
  fmpQuoteToQuote,
  isCryptoSymbol,
  labelFor,
  toMover,
  toNewsItem,
  toProfile,
  toQuote,
} from './market.js';

describe('isCryptoSymbol', () => {
  it('recognizes crypto pairs', () => {
    expect(isCryptoSymbol('BTCUSD')).toBe(true);
    expect(isCryptoSymbol('ETHUSD')).toBe(true);
    expect(isCryptoSymbol('solusd')).toBe(true);
  });

  it('rejects stock tickers', () => {
    expect(isCryptoSymbol('AAPL')).toBe(false);
    expect(isCryptoSymbol('TSLA')).toBe(false);
    expect(isCryptoSymbol('USD')).toBe(false);
  });
});

describe('toQuote', () => {
  it('maps a Finnhub quote', () => {
    expect(toQuote('AAPL', { c: 230.5, d: 2.3, dp: 1.01, pc: 228.2 })).toEqual({
      symbol: 'AAPL',
      price: 230.5,
      change: 2.3,
      changePercent: 1.01,
      previousClose: 228.2,
    });
  });

  it('returns null for the c=0 unknown-symbol response', () => {
    expect(toQuote('NOPE', { c: 0, d: null, dp: null, pc: 0 })).toBeNull();
  });
});

describe('toProfile', () => {
  it('converts market cap from millions to billions', () => {
    expect(toProfile({ name: 'Apple Inc', finnhubIndustry: 'Technology', marketCapitalization: 3_456_789 }))
      .toEqual({ name: 'Apple Inc', industry: 'Technology', marketCapB: 3456.8 });
  });

  it('returns null without a name', () => {
    expect(toProfile({})).toBeNull();
  });
});

describe('toNewsItem', () => {
  it('maps unix seconds to an ISO date', () => {
    expect(toNewsItem({ datetime: 1754352000, headline: 'Markets rally', source: 'CNBC', url: 'https://x' }))
      .toEqual({ headline: 'Markets rally', source: 'CNBC', dateIso: '2025-08-05', url: 'https://x' });
  });

  it('drops items without a headline', () => {
    expect(toNewsItem({ datetime: 1754352000 })).toBeNull();
  });
});

describe('fmpQuoteToQuote / toMover', () => {
  it('accepts the stable changePercentage spelling', () => {
    expect(fmpQuoteToQuote({ symbol: 'BTCUSD', price: 118000, change: 2500, changePercentage: 2.16 }))
      .toMatchObject({ symbol: 'BTCUSD', price: 118000, changePercent: 2.16 });
  });

  it('accepts the legacy changesPercentage spelling', () => {
    expect(toMover({ symbol: 'PLTR', name: 'Palantir', price: 45.2, changesPercentage: 8.4 }))
      .toEqual({ symbol: 'PLTR', name: 'Palantir', price: 45.2, changePercent: 8.4 });
  });

  it('rejects rows without symbol or price', () => {
    expect(fmpQuoteToQuote({ symbol: 'X' })).toBeNull();
    expect(toMover({ price: 10 })).toBeNull();
  });
});

describe('formatting', () => {
  it('fmtPct signs and rounds', () => {
    expect(fmtPct(1.26)).toBe('+1.3%');
    expect(fmtPct(-0.84)).toBe('-0.8%');
    expect(fmtPct(0)).toBe('0%');
    expect(fmtPct(null)).toBe('?');
  });

  it('fmtPrice keeps cents on small prices, groups big ones', () => {
    expect(fmtPrice(45.238)).toBe('45.24');
    expect(fmtPrice(118234.7)).toBe('118,235');
  });

  it('labelFor names indexes and crypto, passes tickers through', () => {
    expect(labelFor('^GSPC')).toBe('S&P 500');
    expect(labelFor('BTCUSD')).toBe('Bitcoin');
    expect(labelFor('AAPL')).toBe('AAPL');
  });
});

