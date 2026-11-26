import { runtime } from '../src/lib/server/runtime.js';
import {
  buildDeals,
  buildLatestDeals,
  dealsCacheKey,
  isFresh,
  readDealCache,
  writeDealCache,
  MAX_RANGE_DAYS,
} from '../src/lib/server/deals.js';
import { addDays, istMarketState, isoDate } from '../src/lib/date.js';
import type { DealType, DealsResponse } from '../src/lib/types.js';

/**
 * Bulk and block deal disclosures for a date range.
 *
 *   GET /api/deals?from=2026-11-01&to=2026-11-14&type=all&symbol=MEESHO
 *
 * `from`/`to` are ISO dates. Omitting them defaults to the last week, which is
 * what the "Latest" view needs: it asks for a week and then shows only the most
 * recent session present in the response. `type` is bulk, block or all; the
 * symbol filter is for the per-symbol drawer section. `fresh=1` bypasses the
 * one-hour cache.
 */

type Req = {
  method?: string;
  url?: string;
  query?: Record<string, string | string[] | undefined>;
};

type Res = {
  status: (code: number) => Res;
  json: (body: unknown) => void;
  setHeader: (name: string, value: string) => void;
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function requestParams(req: Req): URLSearchParams {
  if (req.url) {
    try {
      return new URL(req.url, 'http://localhost').searchParams;
    } catch {
      // fall through to query
    }
  }
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(req.query ?? {})) {
    const first = Array.isArray(value) ? value[0] : value;
    if (first) params.set(key, first);
  }
  return params;
}

function parseRange(
  params: URLSearchParams,
): { from: string; to: string } | { error: string } {
  const today = istMarketState().today;
  const toRaw = params.get('to') ?? today;
  if (!ISO_DATE.test(toRaw)) return { error: 'to must be an ISO date' };

  const to = toRaw <= today ? toRaw : today;
  const fromRaw = params.get('from');
  if (fromRaw === null) {
    return { from: isoDate(addDays(new Date(`${to}T00:00:00Z`), -6)), to };
  }
  if (!ISO_DATE.test(fromRaw)) return { error: 'from must be an ISO date' };
  if (fromRaw > to) return { error: 'from must not be after to' };

  const earliest = isoDate(
    addDays(new Date(`${to}T00:00:00Z`), -(MAX_RANGE_DAYS - 1)),
  );
  return { from: fromRaw < earliest ? earliest : fromRaw, to };
}

function parseTypes(params: URLSearchParams): DealType[] {
  const value = (params.get('type') ?? 'all').toLowerCase();
  if (value === 'bulk') return ['bulk'];
  if (value === 'block') return ['block'];
  return ['bulk', 'block'];
}

export default async function handler(req: Req, res: Res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method && req.method !== 'GET') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const params = requestParams(req);
  const range = parseRange(params);
  if ('error' in range) {
    res.status(400).json({ error: range.error });
    return;
  }

  const types = parseTypes(params);
  const symbol = (params.get('symbol') ?? '').trim().toUpperCase() || null;
  const forceFresh = params.get('fresh') === '1';
  const latest = params.get('latest') === '1';
  const rt = runtime();

  if (latest) {
    const key = dealsCacheKey('latest', 'latest', symbol, types);
    if (!forceFresh) {
      const cached = await readDealCache(rt, key);
      if (isFresh(cached)) {
        const deals = cached?.deals ?? [];
        const asOf = deals.reduce<string | null>(
          (latestDate, deal) =>
            latestDate === null || deal.date > latestDate ? deal.date : latestDate,
          null,
        );
        const body: DealsResponse = {
          from: asOf ?? istMarketState().today,
          to: asOf ?? istMarketState().today,
          asOf,
          deals,
          failed: [],
          cached: true,
        };
        res.status(200).json(body);
        return;
      }
    }
    try {
      const { deals, failed, asOf } = await buildLatestDeals({
        symbol: symbol ?? undefined,
        types,
      });
      if (failed.length === types.length && deals.length === 0) {
        res.status(502).json({ error: 'NSE deal data is unavailable' });
        return;
      }
      await writeDealCache(rt, key, { builtAt: new Date().toISOString(), deals });
      const body: DealsResponse = {
        from: asOf ?? istMarketState().today,
        to: asOf ?? istMarketState().today,
        asOf,
        deals,
        failed,
        cached: false,
      };
      res.status(200).json(body);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ phase: 'deals', ok: false, error: message }));
      res.status(502).json({ error: message });
    }
    return;
  }

  const key = dealsCacheKey(range.from, range.to, symbol, types);

  if (!forceFresh) {
    const cached = await readDealCache(rt, key);
    if (isFresh(cached)) {
      const deals = cached?.deals ?? [];
      const asOf = deals.reduce<string | null>(
        (latestDate, deal) =>
          latestDate === null || deal.date > latestDate ? deal.date : latestDate,
        null,
      );
      const body: DealsResponse = {
        from: range.from,
        to: range.to,
        asOf,
        deals,
        failed: [],
        cached: true,
      };
      res.status(200).json(body);
      return;
    }
  }

  try {
    const { deals, failed } = await buildDeals({
      from: range.from,
      to: range.to,
      symbol: symbol ?? undefined,
      types,
    });

    if (failed.length === types.length) {
      res.status(502).json({ error: 'NSE deal data is unavailable' });
      return;
    }

    const asOf = deals.reduce<string | null>(
      (latestDate, deal) =>
        latestDate === null || deal.date > latestDate ? deal.date : latestDate,
      null,
    );
    await writeDealCache(rt, key, { builtAt: new Date().toISOString(), deals });

    const body: DealsResponse = {
      from: range.from,
      to: range.to,
      asOf,
      deals,
      failed,
      cached: false,
    };
    res.status(200).json(body);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ phase: 'deals', ok: false, error: message }));
    res.status(502).json({ error: message });
  }
}
