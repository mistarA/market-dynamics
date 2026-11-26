import { mapPool } from '../concurrency.js';
import { fetchConstituents } from '../sources/indices.js';
import type { IndexInfo } from '../types.js';
import { loadCatalogue } from './catalogue.js';
import type { Runtime } from './runtime.js';

/**
 * Symbol → containing indices reverse map, built from NSE's cheap
 * `getConstituents` call for every index in the catalogue. The map powers the
 * dashboard search box: symbols that are not in the current index still report
 * which indices hold them, so the client can switch over on selection.
 *
 * The first build costs one constituents call per index (~119) and is persisted;
 * afterwards each request refreshes at most a small stale batch, so the map
 * self-heals without ever blocking a lookup on NSE again.
 */

export type SymbolIndexRef = { key: string; short: string };
export type SymbolLookupResult = { symbol: string; indices: SymbolIndexRef[] };

type IndexEntry = { at: number; symbols: string[] };
type SymbolMapCache = {
  generatedAt: string;
  indices: Record<string, IndexEntry>;
};

export type SymbolCoverage = { total: number; loaded: number; stale: number };

/** Constituents change rarely; a day per index is plenty. */
const TTL = 24 * 60 * 60 * 1000;
/** Stale indices refreshed per request once the map exists. */
const REFRESH_BUDGET = 12;
const FULL_CONCURRENCY = 10;
const STALE_CONCURRENCY = 5;

async function availableCatalogue(rt: Runtime): Promise<IndexInfo[]> {
  const all = await loadCatalogue(rt);
  const available = new Set(['NIFTY 50', 'NIFTY NEXT 50', 'NIFTY BANK']);
  return all.filter((info) => available.has(info.key));
}

async function fetchIndexSymbols(info: IndexInfo): Promise<IndexEntry> {
  const symbols = await fetchConstituents(info.key);
  return { at: Date.now(), symbols };
}

async function fetchSome(
  infos: IndexInfo[],
  concurrency: number,
): Promise<{ info: IndexInfo; entry: IndexEntry | null }[]> {
  return mapPool(infos, concurrency, async (info) => {
    try {
      return { info, entry: await fetchIndexSymbols(info) };
    } catch (error) {
      // A single index failing must not sink the map; it is retried on a
      // later request while it stays missing/stale.
      console.error(
        JSON.stringify({
          phase: 'symbols',
          ok: false,
          index: info.key,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return { info, entry: null };
    }
  });
}

/**
 * Read the cached map, building it in full when missing and refreshing a
 * bounded batch of stale entries otherwise. Returns the map plus coverage.
 */
export async function loadSymbolMap(
  rt: Runtime,
  options: { refresh?: boolean } = {},
): Promise<{ cache: SymbolMapCache; catalogue: IndexInfo[]; stale: number }> {
  const catalogue = await availableCatalogue(rt);
  const cache = options.refresh
    ? null
    : await rt.store.read<SymbolMapCache>(rt.path.symbols);

  if (!cache?.indices || Object.keys(cache.indices).length === 0) {
    const fetched = await fetchSome(catalogue, FULL_CONCURRENCY);
    const indices: Record<string, IndexEntry> = {};
    for (const { info, entry } of fetched) {
      if (entry) indices[info.key] = entry;
    }
    if (Object.keys(indices).length === 0) {
      throw new Error('Could not fetch constituents for any index');
    }
    const next: SymbolMapCache = {
      generatedAt: new Date().toISOString(),
      indices,
    };
    await rt.store.write(rt.path.symbols, next);
    return { cache: next, catalogue, stale: catalogue.length - Object.keys(indices).length };
  }

  const now = Date.now();
  const staleList = catalogue.filter((info) => {
    const entry = cache.indices[info.key];
    return !entry || now - entry.at > TTL;
  });

  let remaining = staleList.length;
  if (staleList.length > 0) {
    const batch = staleList.slice(0, REFRESH_BUDGET);
    const fetched = await fetchSome(batch, STALE_CONCURRENCY);
    let added = 0;
    for (const { info, entry } of fetched) {
      if (entry) {
        cache.indices[info.key] = entry;
        added += 1;
      }
    }
    if (added > 0) {
      cache.generatedAt = new Date().toISOString();
      await rt.store.write(rt.path.symbols, cache);
    }
    remaining = staleList.length - added;
  }

  return { cache, catalogue, stale: remaining };
}

/**
 * Symbols matching the query across every index in the map. Exact matches
 * first, then prefixes, then substring hits; each result carries its indices
 * in catalogue order.
 */
export function lookupSymbols(
  cache: SymbolMapCache,
  catalogue: IndexInfo[],
  query: string,
  limit = 24,
): SymbolLookupResult[] {
  const needle = query.trim().toUpperCase();
  if (!needle) return [];

  // Only search indices the user can actually open.
  const available = new Set(['NIFTY 50', 'NIFTY NEXT 50', 'NIFTY BANK']);
  const filteredCatalogue = catalogue.filter((info) => available.has(info.key));

  const memberships = new Map<string, SymbolIndexRef[]>();
  for (const info of filteredCatalogue) {
    const entry = cache.indices[info.key];
    if (!entry) continue;
    const ref = { key: info.key, short: info.short };
    for (const symbol of entry.symbols) {
      const list = memberships.get(symbol);
      if (list) list.push(ref);
      else memberships.set(symbol, [ref]);
    }
  }

  const scored: (SymbolLookupResult & { score: number })[] = [];
  for (const [symbol, indices] of memberships) {
    let score: number;
    if (symbol === needle) score = 0;
    else if (symbol.startsWith(needle)) score = 1;
    else if (symbol.includes(needle)) score = 2;
    else continue;
    scored.push({ symbol, indices, score });
  }

  scored.sort((a, b) => a.score - b.score || (a.symbol < b.symbol ? -1 : 1));
  return scored.slice(0, limit).map(({ symbol, indices }) => ({
    symbol,
    indices,
  }));
}

/** How much of the catalogue the map currently covers. */
export function symbolCoverage(
  cache: SymbolMapCache,
  catalogue: IndexInfo[],
  stale: number,
): SymbolCoverage {
  return {
    total: catalogue.length,
    loaded: Object.keys(cache.indices).length,
    stale,
  };
}
