import { mapPool } from '../concurrency.js';
import type { DeliveryDay, DeliveryInfo } from '../types.js';
import { readBhavcopyDay, sessionLabels, type BhavcopyDay } from './bhavcopy.js';
import type { Runtime } from './runtime.js';

/**
 * Delivery vs intraday volume, from NSE's daily bhavcopy.
 *
 * `sec_bhavdata_full_<DDMMYYYY>.csv` carries DELIV_QTY, DELIV_PER,
 * TTL_TRD_QNTY and NO_OF_TRADES for every EQ symbol in one ~400 KB file, so
 * seven trading days is seven requests for the whole universe — not per stock.
 * DELIV_PER is delivered quantity as a share of traded quantity; the rest is
 * volume squared off intraday.
 *
 * The CSV parsing itself lives in `bhavcopy.ts`, shared with the bar fallback.
 */

export type DeliveryCache = {
  builtAt: string;
  delivery: Record<string, DeliveryInfo>;
};

/** A new bhavcopy appears after each close; six hours is plenty. */
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const DAYS = 7;
/** Look back far enough to skip weekends and exchange holidays. */
const LOOKBACK_DAYS = 16;

/** Build the seven-day delivery split for every EQ symbol in the bhavcopies. */
export async function buildDelivery(): Promise<Record<string, DeliveryInfo>> {
  const today = new Date();
  const start = new Date(
    Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()),
  );
  const first = new Date(start.getTime() - (LOOKBACK_DAYS - 1) * 86_400_000);
  const labels = sessionLabels(
    first.toISOString().slice(0, 10),
    start.toISOString().slice(0, 10),
  );

  const seenDates = new Set<string>();
  const days = (await mapPool(labels, 5, readBhavcopyDay))
    .filter((day): day is BhavcopyDay => day !== null)
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
    .filter((day) => {
      if (seenDates.has(day.date)) return false;
      seenDates.add(day.date);
      return true;
    })
    .slice(0, DAYS)
    .reverse();

  const bySymbol = new Map<string, DeliveryDay[]>();
  for (const day of days) {
    for (const [symbol, value] of day.rows) {
      const list = bySymbol.get(symbol) ?? [];
      list.push(value);
      bySymbol.set(symbol, list);
    }
  }

  const result: Record<string, DeliveryInfo> = {};
  for (const [symbol, values] of bySymbol) {
    result[symbol] = { days: values };
  }
  return result;
}

export function isFresh(cache: DeliveryCache | null): boolean {
  if (!cache?.builtAt) return false;
  const age = Date.now() - Date.parse(cache.builtAt);
  return Number.isFinite(age) && age >= 0 && age < CACHE_TTL_MS;
}

export async function readDeliveryCache(
  rt: Runtime,
): Promise<DeliveryCache | null> {
  return rt.store.read<DeliveryCache>(rt.path.delivery);
}

export async function writeDeliveryCache(
  rt: Runtime,
  cache: DeliveryCache,
): Promise<void> {
  if (!rt.persist) return;
  await rt.store.write(rt.path.delivery, cache);
}
