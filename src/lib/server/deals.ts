import { nseText } from '../sources/nse.js';
import type { Deal, DealType } from '../types.js';
import type { Runtime } from './runtime.js';

/**
 * Bulk and block deal disclosures, from NSE's date-range report.
 *
 * The report's JSON view is capped at 70 rows, so the CSV variant is used: it
 * is complete for the requested window. Each row is one disclosed side of a
 * deal, with the client, quantity and weighted average price.
 *
 *   /api/historicalOR/bulk-block-short-deals?optionType=bulk_deals&from=…&to=…&csv=true
 *
 * A `symbol` filter asks NSE for one scrip, which keeps the response small for
 * the per-symbol drawer section.
 */

export type DealCache = {
  builtAt: string;
  deals: Deal[];
};

/** Disclosures land after the close; an hour is fresh enough for a dashboard. */
const CACHE_TTL_MS = 60 * 60 * 1000;
/** Keep one serverless request well inside its response and duration limits. */
export const MAX_RANGE_DAYS = 92;

const BASE_URL =
  'https://www.nseindia.com/api/historicalOR/bulk-block-short-deals';

const MONTHS: Record<string, string> = {
  '01': 'JAN', '02': 'FEB', '03': 'MAR', '04': 'APR',
  '05': 'MAY', '06': 'JUN', '07': 'JUL', '08': 'AUG',
  '09': 'SEP', '10': 'OCT', '11': 'NOV', '12': 'DEC',
};

const MONTH_NAMES = Object.fromEntries(
  Object.entries(MONTHS).map(([iso, name]) => [name, iso]),
);

/** `2026-11-13` -> `13-NOV-2026`, the format NSE expects. */
export function isoToNseDate(value: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const month = MONTHS[match[2]];
  if (!month) return null;
  return `${match[3]}-${month}-${match[1]}`;
}

/** `13-NOV-2026` -> `2026-11-13`. */
export function nseDateToIso(value: string): string | null {
  const match = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})/.exec(value.trim());
  if (!match) return null;
  const month = MONTH_NAMES[match[2].toUpperCase()];
  if (!month) return null;
  return `${match[3]}-${month}-${match[1].padStart(2, '0')}`;
}

function number(value: string | undefined): number {
  const parsed = Number((value ?? '').replace(/,/g, '').trim());
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Minimal RFC-4180 parser: client names contain commas and quotes. */
function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (quoted) {
      if (char === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        current += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      out.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  out.push(current);
  return out;
}

function parseDealsCsv(text: string, type: DealType): Deal[] {
  // The archive writes a byte-order mark before the header.
  const lines = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '');
  if (lines.length < 2) return [];

  const header = parseCsvLine(lines[0]).map((part) => part.trim().toLowerCase());
  if (header[0] !== 'date' || header[1] !== 'symbol') return [];
  const priceIndex = header.findIndex((part) => part.startsWith('trade price'));
  const remarksIndex = header.indexOf('remarks');

  const deals: Deal[] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const parts = parseCsvLine(lines[i]);
    if (parts.length < 7) continue;

    const date = nseDateToIso(parts[0] ?? '');
    const symbol = (parts[1] ?? '').trim().toUpperCase();
    if (!date || !symbol) continue;

    const sideRaw = (parts[4] ?? '').trim().toUpperCase();
    if (sideRaw !== 'BUY' && sideRaw !== 'SELL') continue;

    const name = (parts[2] ?? '').trim() || symbol;
    const client = (parts[3] ?? '').trim() || null;
    const qty = number(parts[5]);
    const price = priceIndex >= 0 ? number(parts[priceIndex]) : 0;
    const remarksRaw = remarksIndex >= 0 ? (parts[remarksIndex] ?? '').trim() : '';
    const remarks = remarksRaw && remarksRaw !== '-' ? remarksRaw : null;

    deals.push({
      id: `${type}|${date}|${symbol}|${i}|${sideRaw}|${qty}|${price}`,
      type,
      date,
      symbol,
      name,
      client,
      side: sideRaw,
      qty,
      price,
      value: qty * price,
      remarks,
    });
  }

  return deals;
}

function compareDeals(a: Deal, b: Deal): number {
  if (a.date !== b.date) return a.date < b.date ? 1 : -1;
  if (a.symbol !== b.symbol) return a.symbol < b.symbol ? -1 : 1;
  if (a.type !== b.type) return a.type === 'bulk' ? -1 : 1;
  return a.side === b.side ? 0 : a.side === 'BUY' ? -1 : 1;
}

export type BuildDealsOptions = {
  from: string;
  to: string;
  symbol?: string;
  types: DealType[];
};

const SNAPSHOT_URL =
  'https://www.nseindia.com/api/snapshot-capital-market-largedeal';

/** Parse the live snapshot (latest session only) into Deal rows. */
export async function buildLatestDeals(options: {
  symbol?: string;
  types: DealType[];
}): Promise<{ deals: Deal[]; failed: DealType[]; asOf: string | null }> {
  let parsed: any = null;
  try {
    const text = await nseText(SNAPSHOT_URL, {
      label: 'snapshot large deals',
      retries: 0,
      timeoutMs: 30_000,
    });
    parsed = JSON.parse(text);
  } catch (error) {
    console.error('deals: snapshot build failed', error);
    return { deals: [], failed: options.types.slice(), asOf: null };
  }

  const asOfRaw: string = parsed?.as_on_date ?? '';
  const asOf = nseDateToIso(asOfRaw);
  const symbolFilter = options.symbol?.toUpperCase() ?? null;

  const deals: Deal[] = [];
  const failed: DealType[] = [];

  for (const type of options.types) {
    const key = type === 'bulk' ? 'BULK_DEALS_DATA' : 'BLOCK_DEALS_DATA';
    const rows = Array.isArray(parsed?.[key]) ? parsed[key] : null;
    if (!rows) {
      failed.push(type);
      continue;
    }
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      const sym = String(row?.symbol ?? '').trim().toUpperCase();
      if (!sym) continue;
      if (symbolFilter && sym !== symbolFilter) continue;
      const sideRaw = String(row?.buySell ?? '').trim().toUpperCase();
      if (sideRaw !== 'BUY' && sideRaw !== 'SELL') continue;
      const date = nseDateToIso(String(row?.date ?? asOfRaw)) ?? asOf ?? '';
      if (!date) continue;
      const name = String(row?.name ?? sym).trim() || sym;
      const client = row?.clientName ? String(row.clientName).trim() || null : null;
      const qty = number(String(row?.qty ?? ''));
      const price = number(String(row?.watp ?? ''));
      const remarksRaw = row?.remarks ? String(row.remarks).trim() : '';
      const remarks = remarksRaw && remarksRaw !== '-' ? remarksRaw : null;
      deals.push({
        id: `${type}|${date}|${sym}|${i}|${sideRaw}|${qty}|${price}`,
        type,
        date,
        symbol: sym,
        name,
        client,
        side: sideRaw,
        qty,
        price,
        value: qty * price,
        remarks,
      });
    }
  }

  deals.sort(compareDeals);
  return { deals, failed, asOf };
}

/**
 * Fetch and combine the requested deal types. One failing type does not sink
 * the other: the caller gets the partial data and the failed list.
 */
export async function buildDeals(
  options: BuildDealsOptions,
): Promise<{ deals: Deal[]; failed: DealType[] }> {
  const from = isoToNseDate(options.from);
  const to = isoToNseDate(options.to);
  if (!from || !to) throw new Error('Invalid deal date range');

  const settled: { type: DealType; deals: Deal[]; failed: boolean }[] = [];
  for (const type of options.types) {
    if (settled.length > 0) {
      await new Promise((resolve) => setTimeout(resolve, 800));
    }
    const params = new URLSearchParams({
      optionType: type === 'bulk' ? 'bulk_deals' : 'block_deals',
      from,
      to,
      csv: 'true',
    });
    if (options.symbol) params.set('symbol', options.symbol.toUpperCase());
    try {
      const text = await nseText(`${BASE_URL}?${params.toString()}`, {
        label: `${type} deals ${from}…${to}`,
        retries: 0,
        timeoutMs: 45_000,
      });
      settled.push({ type, deals: parseDealsCsv(text, type), failed: false });
    } catch (error) {
      console.error(`deals: ${type} build failed`, error);
      settled.push({ type, deals: [], failed: true });
    }
  }

  const deals = settled.flatMap((part) => part.deals);
  deals.sort(compareDeals);
  return {
    deals,
    failed: settled.filter((part) => part.failed).map((part) => part.type),
  };
}

/** Stable cache key for one request shape. */
export function dealsCacheKey(
  from: string,
  to: string,
  symbol: string | null,
  types: DealType[],
): string {
  const scope = types.slice().sort().join('+');
  return `${from}_${to}_${scope}_${symbol ?? 'all'}`;
}

export function isFresh(cache: DealCache | null): boolean {
  if (!cache?.builtAt) return false;
  const age = Date.now() - Date.parse(cache.builtAt);
  return Number.isFinite(age) && age >= 0 && age < CACHE_TTL_MS;
}

export async function readDealCache(
  rt: Runtime,
  key: string,
): Promise<DealCache | null> {
  return rt.store.read<DealCache>(rt.path.deals(key));
}

export async function writeDealCache(
  rt: Runtime,
  key: string,
  cache: DealCache,
): Promise<void> {
  if (!rt.persist) return;
  await rt.store.write(rt.path.deals(key), cache);
}
