// Market data (US stocks + crypto) — backs the investment tools, which the
// user reaches by asking. Optional: quotes/news come from Finnhub and
// movers/indices/crypto from Financial Modeling Prep, each behind its own
// free API key; whatever key is missing just narrows what loads. USD/ILS
// comes from the keyless Frankfurter API (ECB daily reference rate).

import type { Env } from './env.js';

export interface Quote {
  symbol: string;
  price: number;
  change: number | null;
  changePercent: number | null;
  previousClose: number | null;
}

export interface CompanyProfile {
  name: string;
  industry: string | null;
  // Market cap in billions of USD, rounded.
  marketCapB: number | null;
}

export interface NewsItem {
  headline: string;
  source: string | null;
  dateIso: string;
  url: string | null;
}

export interface Mover {
  symbol: string;
  name: string | null;
  price: number;
  changePercent: number | null;
}

const FETCH_TIMEOUT_MS = 8_000;
const FINNHUB_BASE = 'https://finnhub.io/api/v1';
// FMP's current API — the legacy /api/v3 routes are unmaintained.
const FMP_BASE = 'https://financialmodelingprep.com/stable';
const FRANKFURTER_URL = 'https://api.frankfurter.dev/v1/latest?base=USD&symbols=ILS';

export const NEWS_CAP = 5;
export const MOVERS_CAP = 3;
// Movers below this price are penny-stock noise (+800% micro-caps) — not
// raw material for investment ideas.
export const MOVER_MIN_PRICE_USD = 5;
const COMPANY_NEWS_LOOKBACK_DAYS = 7;

// The symbols the morning brief and market_overview are built from.
export const INDEX_SYMBOLS = ['^GSPC', '^IXIC'] as const;
export const CRYPTO_SYMBOLS = ['BTCUSD', 'ETHUSD'] as const;

const INDEX_LABELS: Record<string, string> = { '^GSPC': 'S&P 500', '^IXIC': 'NASDAQ' };
const CRYPTO_LABELS: Record<string, string> = { BTCUSD: 'Bitcoin', ETHUSD: 'Ethereum' };

// "BTCUSD", "ETHUSD", "SOLUSD"… — a crypto pair rather than a stock ticker.
export function isCryptoSymbol(symbol: string): boolean {
  return /^[A-Z]{2,6}USDT?$/.test(symbol.toUpperCase()) && symbol.toUpperCase() !== 'USD';
}

export function labelFor(symbol: string): string {
  return INDEX_LABELS[symbol] ?? CRYPTO_LABELS[symbol] ?? symbol;
}

// ---- Wire types (the response subsets actually read) ----

export interface WireFinnhubQuote {
  c?: number; // current price
  d?: number | null; // change
  dp?: number | null; // change percent
  pc?: number; // previous close
}

export interface WireFinnhubProfile {
  name?: string;
  finnhubIndustry?: string;
  marketCapitalization?: number; // millions USD
}

export interface WireFinnhubNews {
  datetime?: number; // unix seconds
  headline?: string;
  source?: string;
  url?: string;
}

export interface WireFmpQuote {
  symbol?: string;
  name?: string;
  price?: number;
  change?: number;
  // The stable API says changePercentage; some responses still carry the
  // legacy changesPercentage spelling — accept either.
  changePercentage?: number;
  changesPercentage?: number;
  previousClose?: number;
}

export function toQuote(symbol: string, w: WireFinnhubQuote): Quote | null {
  // Finnhub returns c=0 for unknown symbols instead of an error.
  if (!w.c) return null;
  return {
    symbol,
    price: w.c,
    change: w.d ?? null,
    changePercent: w.dp ?? null,
    previousClose: w.pc ?? null,
  };
}

export function toProfile(w: WireFinnhubProfile): CompanyProfile | null {
  if (!w.name) return null;
  return {
    name: w.name,
    industry: w.finnhubIndustry ?? null,
    marketCapB:
      w.marketCapitalization != null ? Math.round(w.marketCapitalization / 100) / 10 : null,
  };
}

export function toNewsItem(w: WireFinnhubNews): NewsItem | null {
  if (!w.headline) return null;
  return {
    headline: w.headline,
    source: w.source ?? null,
    dateIso: w.datetime ? new Date(w.datetime * 1000).toISOString().slice(0, 10) : '',
    url: w.url ?? null,
  };
}

export function fmpQuoteToQuote(w: WireFmpQuote): Quote | null {
  if (w.symbol == null || w.price == null) return null;
  return {
    symbol: w.symbol,
    price: w.price,
    change: w.change ?? null,
    changePercent: w.changePercentage ?? w.changesPercentage ?? null,
    previousClose: w.previousClose ?? null,
  };
}

export function toMover(w: WireFmpQuote): Mover | null {
  if (w.symbol == null || w.price == null) return null;
  return {
    symbol: w.symbol,
    name: w.name ?? null,
    price: w.price,
    changePercent: w.changePercentage ?? w.changesPercentage ?? null,
  };
}

// ---- Formatting (shared by the brief data lines and the fallback text) ----

export function fmtPct(pct: number | null): string {
  if (pct == null) return '?';
  const rounded = Math.round(pct * 10) / 10;
  return `${rounded > 0 ? '+' : ''}${rounded}%`;
}

export function fmtPrice(price: number): string {
  return price >= 100
    ? Math.round(price).toLocaleString('en-US')
    : (Math.round(price * 100) / 100).toString();
}

export class MarketData {
  constructor(
    private readonly finnhubKey: string | null,
    private readonly fmpKey: string | null,
  ) {}

  get hasFinnhub(): boolean {
    return this.finnhubKey != null;
  }

  get hasFmp(): boolean {
    return this.fmpKey != null;
  }

  private async get<T>(url: string, api: 'Finnhub' | 'FMP' | 'Frankfurter'): Promise<T> {
    const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`${api} API responded ${res.status}: ${body.slice(0, 300)}`);
    }
    return (await res.json()) as T;
  }

  private finnhub<T>(path: string): Promise<T> {
    if (!this.finnhubKey) throw new Error('Finnhub key not configured.');
    const sep = path.includes('?') ? '&' : '?';
    return this.get<T>(`${FINNHUB_BASE}${path}${sep}token=${this.finnhubKey}`, 'Finnhub');
  }

  private fmp<T>(path: string): Promise<T> {
    if (!this.fmpKey) throw new Error('FMP key not configured.');
    const sep = path.includes('?') ? '&' : '?';
    return this.get<T>(`${FMP_BASE}${path}${sep}apikey=${this.fmpKey}`, 'FMP');
  }

  // Stock quote via Finnhub (near-real-time), falling back to FMP when only
  // that key exists. Crypto always goes to FMP.
  async quote(symbol: string): Promise<Quote | null> {
    const sym = symbol.toUpperCase();
    if (isCryptoSymbol(sym) || !this.hasFinnhub) return this.fmpQuote(sym);
    return toQuote(sym, await this.finnhub<WireFinnhubQuote>(`/quote?symbol=${encodeURIComponent(sym)}`));
  }

  async fmpQuote(symbol: string): Promise<Quote | null> {
    const rows = await this.fmp<WireFmpQuote[]>(`/quote?symbol=${encodeURIComponent(symbol)}`);
    return rows[0] ? fmpQuoteToQuote(rows[0]) : null;
  }

  async profile(symbol: string): Promise<CompanyProfile | null> {
    if (!this.hasFinnhub) return null;
    return toProfile(
      await this.finnhub<WireFinnhubProfile>(`/stock/profile2?symbol=${encodeURIComponent(symbol)}`),
    );
  }

  async companyNews(symbol: string, todayIso: string): Promise<NewsItem[]> {
    if (!this.hasFinnhub) return [];
    const from = new Date(`${todayIso}T00:00:00Z`);
    from.setUTCDate(from.getUTCDate() - COMPANY_NEWS_LOOKBACK_DAYS);
    const items = await this.finnhub<WireFinnhubNews[]>(
      `/company-news?symbol=${encodeURIComponent(symbol)}&from=${from.toISOString().slice(0, 10)}&to=${todayIso}`,
    );
    return items.map(toNewsItem).filter((n): n is NewsItem => n !== null).slice(0, NEWS_CAP);
  }

  async marketNews(): Promise<NewsItem[]> {
    if (!this.hasFinnhub) return [];
    const items = await this.finnhub<WireFinnhubNews[]>('/news?category=general');
    return items.map(toNewsItem).filter((n): n is NewsItem => n !== null).slice(0, NEWS_CAP);
  }

  async gainersLosers(): Promise<{ gainers: Mover[]; losers: Mover[] }> {
    if (!this.hasFmp) return { gainers: [], losers: [] };
    const [gainers, losers] = await Promise.all([
      this.fmp<WireFmpQuote[]>('/biggest-gainers'),
      this.fmp<WireFmpQuote[]>('/biggest-losers'),
    ]);
    const clean = (rows: WireFmpQuote[]): Mover[] =>
      rows
        .map(toMover)
        .filter((m): m is Mover => m !== null && m.price >= MOVER_MIN_PRICE_USD)
        .slice(0, MOVERS_CAP);
    return { gainers: clean(gainers), losers: clean(losers) };
  }

  // Highest-volume stocks of the day — unlike the gainers list (micro-cap
  // spikes), this is where the household large caps show up.
  async mostActives(): Promise<Mover[]> {
    if (!this.hasFmp) return [];
    const rows = await this.fmp<WireFmpQuote[]>('/most-actives');
    return rows
      .map(toMover)
      .filter((m): m is Mover => m !== null && m.price >= MOVER_MIN_PRICE_USD)
      .slice(0, MOVERS_CAP);
  }

  async usdIls(): Promise<number> {
    const data = await this.get<{ rates?: { ILS?: number } }>(FRANKFURTER_URL, 'Frankfurter');
    if (data.rates?.ILS == null) throw new Error('Frankfurter response missing ILS rate.');
    return data.rates.ILS;
  }
}

// Everything the brief / market_overview shows, fetched with per-source
// failure isolation — a dead endpoint empties its section, never the message.
export interface MarketSnapshot {
  indices: Quote[];
  crypto: Quote[];
  gainers: Mover[];
  losers: Mover[];
  active: Mover[];
  news: NewsItem[];
  usdIls: number | null;
}

export async function collectMarketSnapshot(
  market: MarketData,
  opts: { includeStocks?: boolean } = {},
): Promise<MarketSnapshot> {
  const includeStocks = opts.includeStocks ?? true;
  const quiet = async <T>(p: Promise<T>, empty: T): Promise<T> => p.catch(() => empty);
  const quotes = async (symbols: readonly string[]): Promise<Quote[]> => {
    const results = await Promise.all(
      symbols.map((s) => market.fmpQuote(s).catch(() => null)),
    );
    return results.filter((q): q is Quote => q !== null);
  };
  const [indices, crypto, movers, active, news, usdIls] = await Promise.all([
    includeStocks && market.hasFmp ? quotes(INDEX_SYMBOLS) : Promise.resolve([]),
    market.hasFmp ? quotes(CRYPTO_SYMBOLS) : Promise.resolve([]),
    includeStocks
      ? quiet(market.gainersLosers(), { gainers: [], losers: [] })
      : Promise.resolve({ gainers: [] as Mover[], losers: [] as Mover[] }),
    includeStocks ? quiet(market.mostActives(), []) : Promise.resolve([]),
    includeStocks ? quiet(market.marketNews(), []) : Promise.resolve([]),
    quiet(market.usdIls().then((r): number | null => r), null),
  ]);
  return { indices, crypto, gainers: movers.gainers, losers: movers.losers, active, news, usdIls };
}

export function createMarketData(env: Env): MarketData | null {
  if (!env.FINNHUB_API_KEY && !env.FMP_API_KEY) return null;
  return new MarketData(env.FINNHUB_API_KEY ?? null, env.FMP_API_KEY ?? null);
}
