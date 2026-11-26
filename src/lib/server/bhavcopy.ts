import { nseText } from '../sources/nse.js';
import type { BarTuple, DeliveryDay } from '../types.js';

/**
 * NSE daily bhavcopy archive.
 *
 * `sec_bhavdata_full_<DDMMYYYY>.csv` carries OHLC, volume and the delivery
 * split for every EQ symbol in one ~400 KB file, so a whole session costs one
 * request. It is served from `nsearchives`, a different host from
 * `www.nseindia.com` — which is the endpoint that 403s cloud runtimes — so this
 * is also the fallback for daily bars when the charting API refuses.
 */

const BHAV_URL =
  'https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_';

const MONTHS: Record<string, string> = {
  JAN: '01',
  FEB: '02',
  MAR: '03',
  APR: '04',
  MAY: '05',
  JUN: '06',
  JUL: '07',
  AUG: '08',
  SEP: '09',
  OCT: '10',
  NOV: '11',
  DEC: '12',
};

export type BhavcopyDay = {
  /** Session date from DATE1 inside the file, ISO. */
  date: string;
  /** Delivery split, keyed by symbol. */
  rows: Map<string, DeliveryDay>;
  /** Daily bar, keyed by symbol. */
  bars: Map<string, BarTuple>;
};

export function labelFor(date: Date): string {
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = String(date.getUTCFullYear());
  return `${dd}${mm}${yyyy}`;
}

/** `13-Nov-2026` -> `2026-11-13`. */
export function isoFromDate1(value: string): string | null {
  const match = /^(\d{2})-([A-Za-z]{3})-(\d{4})/.exec(value.trim());
  if (!match) return null;
  const month = MONTHS[match[2].toUpperCase()];
  return month ? `${match[3]}-${month}-${match[1]}` : null;
}

function number(value: string | undefined): number {
  const parsed = Number((value ?? '').replace(/,/g, '').trim());
  return Number.isFinite(parsed) ? parsed : 0;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Read one session. Returns null for weekends, holidays and any date the
 * archive answers with an HTML error page.
 */
export async function readBhavcopyDay(label: string): Promise<BhavcopyDay | null> {
  const text = await nseText(`${BHAV_URL}${label}.csv`, {
    label: `bhavcopy ${label}`,
    retries: 0,
    timeoutMs: 25_000,
  }).catch(() => null);

  if (!text || !text.startsWith('SYMBOL')) return null;

  const lines = text.split(/\r?\n/);
  const header = lines[0].split(',').map((part) => part.trim());
  const col = (name: string) => header.indexOf(name);
  const iSymbol = col('SYMBOL');
  const iSeries = col('SERIES');
  const iDate = col('DATE1');
  const iOpen = col('OPEN_PRICE');
  const iHigh = col('HIGH_PRICE');
  const iLow = col('LOW_PRICE');
  const iClose = col('CLOSE_PRICE');
  const iTotal = col('TTL_TRD_QNTY');
  const iDeliv = col('DELIV_QTY');
  const iPer = col('DELIV_PER');
  const iTrades = col('NO_OF_TRADES');
  if (
    iSymbol < 0 ||
    iSeries < 0 ||
    iTotal < 0 ||
    iDeliv < 0 ||
    iPer < 0 ||
    iTrades < 0 ||
    iDate < 0 ||
    iOpen < 0 ||
    iHigh < 0 ||
    iLow < 0 ||
    iClose < 0
  ) {
    return null;
  }

  // The archive serves the previous session's file for some missing dates, so
  // trust DATE1 inside the CSV rather than the filename.
  const date = isoFromDate1((lines[1] ?? '').split(',')[iDate] ?? '');
  if (!date) return null;

  const rows = new Map<string, DeliveryDay>();
  const bars = new Map<string, BarTuple>();

  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || !line.includes(',')) continue;
    const parts = line.split(',');
    const symbol = (parts[iSymbol] ?? '').trim().toUpperCase();
    if (!symbol || (parts[iSeries] ?? '').trim() !== 'EQ') continue;

    const open = number(parts[iOpen]);
    const high = number(parts[iHigh]);
    const low = number(parts[iLow]);
    const close = number(parts[iClose]);
    const totalQty = number(parts[iTotal]);

    if (open > 0 && high > 0 && low > 0 && close > 0) {
      bars.set(symbol, [
        date,
        round2(open),
        round2(Math.max(high, open, close)),
        round2(Math.min(low, open, close)),
        round2(close),
        Math.round(totalQty),
      ]);
    }

    const deliveryQty = number(parts[iDeliv]);
    const stated = number(parts[iPer]);
    const computed = totalQty > 0 ? (deliveryQty / totalQty) * 100 : 0;
    const deliveryPct = stated > 0 ? stated : computed;
    if (!Number.isFinite(deliveryPct) || deliveryPct <= 0) continue;

    rows.set(symbol, {
      date,
      deliveryPct: Math.round(deliveryPct * 100) / 100,
      intradayPct: Math.round((100 - deliveryPct) * 100) / 100,
      deliveryQty,
      totalQty,
      trades: number(parts[iTrades]),
    });
  }

  return bars.size > 0 || rows.size > 0 ? { date, rows, bars } : null;
}

/** Session labels for the calendar days in a window, newest last. */
export function sessionLabels(fromISO: string, toISO: string): string[] {
  const labels: string[] = [];
  const start = Date.parse(`${fromISO}T00:00:00Z`);
  const end = Date.parse(`${toISO}T00:00:00Z`);
  for (let at = start; at <= end; at += 86_400_000) {
    labels.push(labelFor(new Date(at)));
  }
  return labels;
}
