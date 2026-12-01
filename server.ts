import express from 'express';
import path from 'path';
import fs from 'fs';
import dotenv from 'dotenv';

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT) || 3000;

interface FeedMapping {
  swissquote?: [string, string];
  yahoo: string;
  binance?: string;
  pipSize: number;
  decimals: number;
}

const FEED_MAP: Record<string, FeedMapping> = {
  XAUUSD: { swissquote: ['XAU', 'USD'], yahoo: 'GC=F', pipSize: 0.1, decimals: 2 },
  XAGUSD: { swissquote: ['XAG', 'USD'], yahoo: 'SI=F', pipSize: 0.01, decimals: 3 },
  US100: { yahoo: 'NQ=F', pipSize: 1, decimals: 1 },
  US30: { yahoo: 'YM=F', pipSize: 1, decimals: 1 },
  US500: { yahoo: 'ES=F', pipSize: 1, decimals: 1 },
  GER40: { yahoo: '^GDAXI', pipSize: 1, decimals: 1 },
  UK100: { yahoo: '^FTSE', pipSize: 1, decimals: 1 },
  USOIL: { yahoo: 'CL=F', pipSize: 0.01, decimals: 2 },
  UKOIL: { yahoo: 'BZ=F', pipSize: 0.01, decimals: 2 },
  NATGAS: { yahoo: 'NG=F', pipSize: 0.001, decimals: 3 },
  BTCUSD: { binance: 'BTCUSDT', yahoo: 'BTC-USD', pipSize: 1, decimals: 2 },
  ETHUSD: { binance: 'ETHUSDT', yahoo: 'ETH-USD', pipSize: 1, decimals: 2 },
};

const FX_PAIRS = (
  'EURUSD GBPUSD USDJPY AUDUSD NZDUSD USDCAD USDCHF ' +
  'EURGBP EURJPY GBPJPY EURAUD EURCAD EURCHF EURNZD ' +
  'GBPAUD GBPCAD GBPCHF GBPNZD AUDJPY AUDCAD AUDCHF ' +
  'AUDNZD CADJPY CADCHF CHFJPY NZDJPY NZDCAD NZDCHF'
).split(' ');

for (const pair of FX_PAIRS) {
  const base = pair.slice(0, 3);
  const quote = pair.slice(3);
  FEED_MAP[pair] = {
    swissquote: [base, quote],
    yahoo: `${pair}=X`,
    pipSize: quote === 'JPY' ? 0.01 : 0.0001,
    decimals: quote === 'JPY' ? 3 : 5,
  };
}

const ALIASES: Record<string, string> = {
  NAS100: 'US100',
  NAS: 'US100',
  NDX: 'US100',
  NDX100: 'US100',
  NQ100: 'US100',
  NQ: 'US100',
  USTEC: 'US100',
  US100CASH: 'US100',
  WTI: 'USOIL',
  XTIUSD: 'USOIL',
  CRUDEOIL: 'USOIL',
  OIL: 'USOIL',
  CL: 'USOIL',
  BRENT: 'UKOIL',
  XBRUSD: 'UKOIL',
  NG: 'NATGAS',
  GOLD: 'XAUUSD',
  XAU: 'XAUUSD',
  SILVER: 'XAGUSD',
  XAG: 'XAGUSD',
  SPX500: 'US500',
  SP500: 'US500',
  SPX: 'US500',
  ES: 'US500',
  US500CASH: 'US500',
  DJ30: 'US30',
  DJI: 'US30',
  DOW: 'US30',
  WS30: 'US30',
  US30CASH: 'US30',
  DE40: 'GER40',
  DE30: 'GER40',
  GER30: 'GER40',
  DAX: 'GER40',
  DAX40: 'GER40',
  FTSE100: 'UK100',
  FTSE: 'UK100',
  UK100CASH: 'UK100',
  BITCOIN: 'BTCUSD',
  BTC: 'BTCUSD',
  BTCUSDT: 'BTCUSD',
  ETHEREUM: 'ETHUSD',
  ETH: 'ETHUSD',
  ETHUSDT: 'ETHUSD',
};

function resolveSymbol(raw: string): string | null {
  const clean = (raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!clean) return null;
  const direct = ALIASES[clean] || clean;
  if (FEED_MAP[direct]) return direct;

  // Strip common broker suffixes (.m, .r, .pro, .raw, .ecn, .std, .cash, trailing single char like XAUUSDm)
  const stripped = clean.replace(/(CASH|MICRO|MINI|STD|PRO|RAW|ECN|ZERO|CENT|CFD|VIP)$/, '');
  if (stripped !== clean) {
    const mapped = ALIASES[stripped] || stripped;
    if (FEED_MAP[mapped]) return mapped;
  }
  if (clean.length >= 6) {
    const base1 = clean.slice(0, -1);
    const mapped1 = ALIASES[base1] || base1;
    if (FEED_MAP[mapped1]) return mapped1;
  }
  return null;
}

interface QuoteResult {
  symbol: string;
  bid: number;
  ask: number;
  mid: number;
  spreadPips: number;
  change: number;
  changePct: number;
  high: number | null;
  low: number | null;
  source: 'Swissquote' | 'Binance' | 'Yahoo Finance';
  timestamp: number;
}

interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

const quoteCache = new Map<string, CacheEntry<QuoteResult>>();
const chartCache = new Map<string, CacheEntry<unknown>>();
let newsCache: CacheEntry<unknown> | null = null;

async function fetchWithTimeout(
  url: string,
  timeoutMs = 4500,
  extraHeaders: Record<string, string> = {}
): Promise<Response> {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; FXJournal/1.0)',
        Accept: 'application/json',
        ...extraHeaders,
      },
    });
  } finally {
    clearTimeout(id);
  }
}

async function fetchSwissquote(base: string, quote: string): Promise<{ bid: number; ask: number; ts: number } | null> {
  try {
    const res = await fetchWithTimeout(
      `https://forex-data-feed.swissquote.com/public-quotes/bboquotes/instrument/${encodeURIComponent(base)}/${encodeURIComponent(quote)}`
    );
    if (!res.ok) return null;
    const json = (await res.json()) as Array<{
      spreadProfilePrices?: Array<{ spreadProfile?: string; bid?: number; ask?: number }>;
      ts?: number;
    }>;
    if (!Array.isArray(json) || !json.length) return null;
    for (const item of json) {
      const profiles = item.spreadProfilePrices || [];
      const chosen =
        profiles.find((p) => p.spreadProfile === 'prime') ||
        profiles.find((p) => p.spreadProfile === 'elite') ||
        profiles[0];
      if (chosen && typeof chosen.bid === 'number' && typeof chosen.ask === 'number') {
        return { bid: chosen.bid, ask: chosen.ask, ts: item.ts || Date.now() };
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function fetchYahooMeta(yahooSymbol: string): Promise<{
  price: number;
  prevClose: number;
  change: number;
  changePct: number;
  high: number | null;
  low: number | null;
  ts: number;
} | null> {
  try {
    const res = await fetchWithTimeout(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol)}?interval=1d&range=2d`
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      chart?: {
        result?: Array<{
          meta?: {
            regularMarketPrice?: number;
            chartPreviousClose?: number;
            previousClose?: number;
            regularMarketDayHigh?: number;
            regularMarketDayLow?: number;
            regularMarketChange?: number;
            regularMarketChangePercent?: number;
            regularMarketTime?: number;
          };
        }>;
      };
    };
    const meta = data.chart?.result?.[0]?.meta;
    if (!meta || typeof meta.regularMarketPrice !== 'number') return null;
    const price = meta.regularMarketPrice;
    const prevClose = meta.chartPreviousClose ?? meta.previousClose ?? price;
    const change = meta.regularMarketChange ?? price - prevClose;
    const changePct =
      meta.regularMarketChangePercent ?? (prevClose > 0 ? ((price - prevClose) / prevClose) * 100 : 0);
    return {
      price,
      prevClose,
      change,
      changePct,
      high: typeof meta.regularMarketDayHigh === 'number' ? meta.regularMarketDayHigh : null,
      low: typeof meta.regularMarketDayLow === 'number' ? meta.regularMarketDayLow : null,
      ts: meta.regularMarketTime ? meta.regularMarketTime * 1000 : Date.now(),
    };
  } catch {
    return null;
  }
}

async function fetchBinanceTicker(binanceSymbol: string): Promise<{
  bid: number;
  ask: number;
  last: number;
  change: number;
  changePct: number;
  high: number;
  low: number;
} | null> {
  try {
    const res = await fetchWithTimeout(
      `https://api.binance.com/api/v3/ticker/24hr?symbol=${encodeURIComponent(binanceSymbol)}`
    );
    if (!res.ok) return null;
    const d = (await res.json()) as {
      bidPrice?: string;
      askPrice?: string;
      lastPrice?: string;
      priceChange?: string;
      priceChangePercent?: string;
      highPrice?: string;
      lowPrice?: string;
    };
    const last = parseFloat(d.lastPrice || '');
    if (!Number.isFinite(last)) return null;
    const bid = parseFloat(d.bidPrice || '') || last;
    const ask = parseFloat(d.askPrice || '') || last;
    return {
      bid,
      ask,
      last,
      change: parseFloat(d.priceChange || '0') || 0,
      changePct: parseFloat(d.priceChangePercent || '0') || 0,
      high: parseFloat(d.highPrice || '0') || last,
      low: parseFloat(d.lowPrice || '0') || last,
    };
  } catch {
    return null;
  }
}

async function getQuote(symbol: string): Promise<QuoteResult | null> {
  const now = Date.now();
  const cached = quoteCache.get(symbol);
  if (cached && cached.expiresAt > now) {
    return cached.data;
  }

  const mapping = FEED_MAP[symbol];
  if (!mapping) return null;

  let result: QuoteResult | null = null;

  if (mapping.binance) {
    const b = await fetchBinanceTicker(mapping.binance);
    if (b) {
      const mid = (b.bid + b.ask) / 2;
      result = {
        symbol,
        bid: b.bid,
        ask: b.ask,
        mid,
        spreadPips: Number(((b.ask - b.bid) / mapping.pipSize).toFixed(2)),
        change: Number(b.change.toFixed(mapping.decimals)),
        changePct: Number(b.changePct.toFixed(2)),
        high: b.high,
        low: b.low,
        source: 'Binance',
        timestamp: now,
      };
    }
  }

  if (!result && mapping.swissquote) {
    const [sq, yh] = await Promise.all([
      fetchSwissquote(mapping.swissquote[0], mapping.swissquote[1]),
      fetchYahooMeta(mapping.yahoo),
    ]);
    if (sq) {
      const mid = (sq.bid + sq.ask) / 2;
      const changePct = yh ? yh.changePct : 0;
      const change = yh ? (mid * changePct) / 100 : 0;
      result = {
        symbol,
        bid: sq.bid,
        ask: sq.ask,
        mid,
        spreadPips: Number(((sq.ask - sq.bid) / mapping.pipSize).toFixed(1)),
        change: Number(change.toFixed(mapping.decimals)),
        changePct: Number(changePct.toFixed(2)),
        high: yh?.high ?? null,
        low: yh?.low ?? null,
        source: 'Swissquote',
        timestamp: now,
      };
    } else if (yh) {
      result = {
        symbol,
        bid: yh.price,
        ask: yh.price,
        mid: yh.price,
        spreadPips: 0,
        change: Number(yh.change.toFixed(mapping.decimals)),
        changePct: Number(yh.changePct.toFixed(2)),
        high: yh.high,
        low: yh.low,
        source: 'Yahoo Finance',
        timestamp: now,
      };
    }
  }

  if (!result) {
    const yh = await fetchYahooMeta(mapping.yahoo);
    if (yh) {
      result = {
        symbol,
        bid: yh.price,
        ask: yh.price,
        mid: yh.price,
        spreadPips: 0,
        change: Number(yh.change.toFixed(mapping.decimals)),
        changePct: Number(yh.changePct.toFixed(2)),
        high: yh.high,
        low: yh.low,
        source: 'Yahoo Finance',
        timestamp: now,
      };
    }
  }

  if (result) {
    quoteCache.set(symbol, { data: result, expiresAt: now + 2500 });
  }
  return result;
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, time: Date.now() });
});

app.get('/api/market/quotes', async (req, res) => {
  const rawSymbols = typeof req.query.symbols === 'string' ? req.query.symbols : 'XAUUSD,EURUSD,GBPUSD,USDJPY,US100,BTCUSD';
  const requested = rawSymbols
    .split(',')
    .map((s) => resolveSymbol(s.trim()))
    .filter((s): s is string => s !== null);

  const unique = Array.from(new Set(requested)).slice(0, 45);
  if (!unique.length) {
    res.status(400).json({ error: 'No valid market symbols requested.' });
    return;
  }

  const settled = await Promise.all(unique.map((sym) => getQuote(sym)));
  const quotes: Record<string, QuoteResult> = {};
  for (const q of settled) {
    if (q) quotes[q.symbol] = q;
  }
  res.json({ quotes, timestamp: Date.now() });
});

const VALID_INTERVALS = new Set(['1m', '5m', '15m', '1h', '4h', '1d']);
const INTERVAL_RANGE_MAP: Record<string, { yahooInterval: string; yahooRange: string; binanceInterval: string }> = {
  '1m': { yahooInterval: '1m', yahooRange: '1d', binanceInterval: '1m' },
  '5m': { yahooInterval: '5m', yahooRange: '1d', binanceInterval: '5m' },
  '15m': { yahooInterval: '15m', yahooRange: '5d', binanceInterval: '15m' },
  '1h': { yahooInterval: '60m', yahooRange: '1mo', binanceInterval: '1h' },
  '4h': { yahooInterval: '60m', yahooRange: '1mo', binanceInterval: '4h' },
  '1d': { yahooInterval: '1d', yahooRange: '6mo', binanceInterval: '1d' },
};

app.get('/api/market/chart', async (req, res) => {
  const rawSym = typeof req.query.symbol === 'string' ? req.query.symbol : 'XAUUSD';
  const symbol = resolveSymbol(rawSym);
  if (!symbol) {
    res.status(400).json({ error: 'Unsupported symbol.' });
    return;
  }

  const rawInterval = typeof req.query.interval === 'string' ? req.query.interval : '15m';
  const interval = VALID_INTERVALS.has(rawInterval) ? rawInterval : '15m';
  const cacheKey = `${symbol}:${interval}`;
  const now = Date.now();
  const cached = chartCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    res.json(cached.data);
    return;
  }

  const mapping = FEED_MAP[symbol];
  const cfg = INTERVAL_RANGE_MAP[interval];
  let bars: Array<{ time: number; open: number; high: number; low: number; close: number; volume?: number }> = [];

  try {
    if (mapping.binance) {
      const bRes = await fetchWithTimeout(
        `https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(mapping.binance)}&interval=${cfg.binanceInterval}&limit=90`
      );
      if (bRes.ok) {
        const klines = (await bRes.json()) as Array<Array<string | number>>;
        bars = klines.map((k) => ({
          time: Number(k[0]),
          open: parseFloat(String(k[1])),
          high: parseFloat(String(k[2])),
          low: parseFloat(String(k[3])),
          close: parseFloat(String(k[4])),
          volume: parseFloat(String(k[5])),
        }));
      }
    } else {
      const yRes = await fetchWithTimeout(
        `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(mapping.yahoo)}?interval=${cfg.yahooInterval}&range=${cfg.yahooRange}`
      );
      if (yRes.ok) {
        const yData = (await yRes.json()) as {
          chart?: {
            result?: Array<{
              timestamp?: number[];
              indicators?: {
                quote?: Array<{
                  open?: Array<number | null>;
                  high?: Array<number | null>;
                  low?: Array<number | null>;
                  close?: Array<number | null>;
                  volume?: Array<number | null>;
                }>;
              };
            }>;
          };
        };
        const r = yData.chart?.result?.[0];
        const tsList = r?.timestamp || [];
        const q = r?.indicators?.quote?.[0];
        if (q) {
          for (let i = 0; i < tsList.length; i++) {
            const o = q.open?.[i];
            const h = q.high?.[i];
            const l = q.low?.[i];
            const c = q.close?.[i];
            if (o != null && h != null && l != null && c != null) {
              bars.push({
                time: tsList[i] * 1000,
                open: o,
                high: h,
                low: l,
                close: c,
                volume: q.volume?.[i] ?? undefined,
              });
            }
          }
          // Aggregate 1h bars into 4h bars if requested
          if (interval === '4h' && bars.length > 0) {
            const grouped: typeof bars = [];
            for (let i = 0; i < bars.length; i += 4) {
              const slice = bars.slice(i, i + 4);
              if (slice.length) {
                grouped.push({
                  time: slice[0].time,
                  open: slice[0].open,
                  high: Math.max(...slice.map((b) => b.high)),
                  low: Math.min(...slice.map((b) => b.low)),
                  close: slice[slice.length - 1].close,
                });
              }
            }
            bars = grouped;
          }
        }
      }
    }

    // Align spot Metals (XAUUSD / XAGUSD) futures offset if Swissquote live spot differs slightly from COMEX futures
    const liveQ = await getQuote(symbol);
    if (bars.length > 0 && liveQ && (symbol === 'XAUUSD' || symbol === 'XAGUSD')) {
      const lastClose = bars[bars.length - 1].close;
      const offset = liveQ.mid - lastClose;
      if (Math.abs(offset) > 0 && Math.abs(offset) / liveQ.mid < 0.05) {
        bars = bars.map((b) => ({
          ...b,
          open: Number((b.open + offset).toFixed(mapping.decimals)),
          high: Number((b.high + offset).toFixed(mapping.decimals)),
          low: Number((b.low + offset).toFixed(mapping.decimals)),
          close: Number((b.close + offset).toFixed(mapping.decimals)),
        }));
      }
    } else if (bars.length > 0 && liveQ) {
      const last = bars[bars.length - 1];
      last.close = liveQ.mid;
      last.high = Math.max(last.high, liveQ.mid);
      last.low = Math.min(last.low, liveQ.mid);
    }

    const recentBars = bars.slice(-80);
    const payload = { symbol, interval, bars: recentBars, quote: liveQ };
    chartCache.set(cacheKey, { data: payload, expiresAt: now + 15000 });
    res.json(payload);
  } catch {
    res.status(502).json({ error: 'Unable to fetch market chart data.' });
  }
});

interface CalendarEventOut {
  id: string;
  title: string;
  country: string;
  date: string;
  timestamp: number;
  impact: 'High' | 'Medium' | 'Low' | 'Holiday';
  forecast: string;
  previous: string;
  actual: string;
}

function fmtCalVal(val: unknown, unit?: string): string {
  if (val === null || val === undefined || val === '') return '';
  const s = String(val).trim();
  if (!s) return '';
  return unit && !s.endsWith(unit) ? `${s}${unit}` : s;
}

async function fetchFairEconomyJson(): Promise<CalendarEventOut[] | null> {
  try {
    const r = await fetchWithTimeout('https://nfs.faireconomy.media/ff_calendar_thisweek.json', 4000);
    if (!r.ok) return null;
    const raw = (await r.json()) as Array<{
      title?: string;
      country?: string;
      date?: string;
      impact?: string;
      forecast?: string;
      previous?: string;
      actual?: string;
    }>;
    if (!Array.isArray(raw) || !raw.length) return null;
    return raw.map((ev, idx) => {
      const ts = ev.date ? Date.parse(ev.date) : NaN;
      const impRaw = (ev.impact || 'Low').toLowerCase();
      const impact: CalendarEventOut['impact'] = impRaw.includes('high')
        ? 'High'
        : impRaw.includes('med')
          ? 'Medium'
          : impRaw.includes('hol')
            ? 'Holiday'
            : 'Low';
      return {
        id: `ff_${idx}_${ts || idx}`,
        title: ev.title || 'Economic Event',
        country: ev.country || 'USD',
        date: ev.date || '',
        timestamp: Number.isFinite(ts) ? ts : 0,
        impact,
        forecast: ev.forecast || '',
        previous: ev.previous || '',
        actual: ev.actual || '',
      };
    });
  } catch {
    return null;
  }
}

async function fetchTradingViewCalendar(): Promise<CalendarEventOut[] | null> {
  try {
    const now = new Date();
    const day = now.getUTCDay();
    const mondayOffset = day === 0 ? -6 : 1 - day;
    const fromDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + mondayOffset - 1, 0, 0, 0));
    const toDate = new Date(fromDate.getTime() + 8 * 86400000);
    const url =
      `https://economic-calendar.tradingview.com/events?from=${encodeURIComponent(fromDate.toISOString())}` +
      `&to=${encodeURIComponent(toDate.toISOString())}&countries=US,EU,GB,JP,AU,CA,CH,NZ`;
    const r = await fetchWithTimeout(url, 5000, {
      Origin: 'https://www.tradingview.com',
      Referer: 'https://www.tradingview.com/',
    });
    if (!r.ok) return null;
    const json = (await r.json()) as {
      result?: Array<{
        id?: string;
        title?: string;
        country?: string;
        currency?: string;
        date?: string;
        importance?: number;
        forecast?: number | string | null;
        previous?: number | string | null;
        actual?: number | string | null;
        unit?: string;
      }>;
    };
    const list = json.result || [];
    if (!Array.isArray(list) || !list.length) return null;
    return list.map((ev, idx) => {
      const ts = ev.date ? Date.parse(ev.date) : NaN;
      const impact: CalendarEventOut['impact'] =
        ev.importance === 1 ? 'High' : ev.importance === 0 ? 'Medium' : 'Low';
      const unit = ev.unit || '';
      return {
        id: `tv_${ev.id || idx}`,
        title: ev.title || 'Economic Event',
        country: (ev.currency || ev.country || 'USD').toUpperCase(),
        date: ev.date || '',
        timestamp: Number.isFinite(ts) ? ts : 0,
        impact,
        forecast: fmtCalVal(ev.forecast, unit),
        previous: fmtCalVal(ev.previous, unit),
        actual: fmtCalVal(ev.actual, unit),
      };
    });
  } catch {
    return null;
  }
}

async function fetchFairEconomyXml(): Promise<CalendarEventOut[] | null> {
  try {
    const r = await fetchWithTimeout('https://nfs.faireconomy.media/ff_calendar_thisweek.xml', 4500, {
      Accept: 'application/xml,text/xml',
    });
    if (!r.ok) return null;
    const xml = await r.text();
    const blocks = xml.match(/<event>[\s\S]*?<\/event>/g) || [];
    if (!blocks.length) return null;
    const tag = (blk: string, name: string): string => {
      const m = blk.match(new RegExp(`<${name}>([\\s\\S]*?)<\\/${name}>`));
      if (!m) return '';
      return m[1].replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim();
    };
    return blocks
      .map((blk, idx) => {
        const title = tag(blk, 'title') || 'Economic Event';
        const country = (tag(blk, 'country') || 'USD').toUpperCase();
        const d = tag(blk, 'date'); // MM-DD-YYYY
        const t = tag(blk, 'time'); // e.g. 8:30am
        const impRaw = tag(blk, 'impact').toLowerCase();
        const impact: CalendarEventOut['impact'] = impRaw.includes('high')
          ? 'High'
          : impRaw.includes('med')
            ? 'Medium'
            : impRaw.includes('hol')
              ? 'Holiday'
              : 'Low';
        let ts = 0;
        const dm = d.match(/^(\d{2})-(\d{2})-(\d{4})$/);
        if (dm) {
          let hh = 12;
          let mm = 0;
          const tm = t.match(/^(\d{1,2}):(\d{2})(am|pm)$/i);
          if (tm) {
            hh = parseInt(tm[1], 10) % 12;
            if (tm[3].toLowerCase() === 'pm') hh += 12;
            mm = parseInt(tm[2], 10);
          }
          // FairEconomy XML times are US Eastern (approx UTC-5)
          ts = Date.UTC(parseInt(dm[3], 10), parseInt(dm[1], 10) - 1, parseInt(dm[2], 10), hh + 5, mm, 0);
        }
        return {
          id: `ffx_${idx}_${ts || idx}`,
          title,
          country,
          date: ts ? new Date(ts).toISOString() : '',
          timestamp: ts,
          impact,
          forecast: tag(blk, 'forecast'),
          previous: tag(blk, 'previous'),
          actual: '',
        };
      })
      .filter((e) => e.timestamp > 0);
  } catch {
    return null;
  }
}

app.get('/api/news/calendar', async (_req, res) => {
  const now = Date.now();
  if (newsCache && newsCache.expiresAt > now) {
    res.json(newsCache.data);
    return;
  }
  try {
    const events =
      (await fetchTradingViewCalendar()) ||
      (await fetchFairEconomyJson()) ||
      (await fetchFairEconomyXml());

    if (!events || !events.length) {
      if (newsCache) {
        res.json(newsCache.data);
        return;
      }
      res.status(502).json({ error: 'Calendar feed unavailable.' });
      return;
    }

    const payload = { events, updatedAt: now };
    newsCache = { data: payload, expiresAt: now + 600000 };
    res.json(payload);
  } catch {
    if (newsCache) {
      res.json(newsCache.data);
      return;
    }
    res.status(502).json({ error: 'Unable to load economic calendar.' });
  }
});

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('/{*path}', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`FX Journal server running on http://localhost:${PORT}`);
  });
}

startServer();
