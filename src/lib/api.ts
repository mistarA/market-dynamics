import type {
  Deal,
  DealType,
  DeliveryInfo,
  DealsResponse,
  EpsInfo,
  IndexDataset,
  IndexInfo,
  Filing,
  ResultDetail,
  ResultInfo,
  ResultSummary,
  Snapshot,
  SnapshotSymbol,
} from './types';
import { addDays, istMarketState, isoDate } from './date';

const SNAPSHOT_URL =
  (import.meta.env.VITE_SNAPSHOT_URL as string | undefined) ||
  '/data/snapshot.json';

/**
 * Fetch the core snapshot. In production this points at Vercel Blob via
 * VITE_SNAPSHOT_URL; in local dev it is the file written by `npm run backfill`.
 *
 * The core payload carries rows + meta but no 3-year bars, so the first paint
 * is small. Bars are fetched lazily via `fetchBars` for variants, detail and
 * charts.
 */
export function coreUrl(): string {
  const base = SNAPSHOT_URL;
  return base.endsWith('snapshot.json') ? base.replace('snapshot.json', 'core.json') : base;
}

export function barsUrl(): string {
  const base = SNAPSHOT_URL;
  return base.endsWith('snapshot.json') ? base.replace('snapshot.json', 'bars.json') : base.replace(/[^/]+$/, 'bars.json');
}

export async function fetchSnapshot(): Promise<Snapshot> {
  const response = await fetch(coreUrl(), { cache: 'no-store' });
  if (!response.ok) {
    throw new Error(`Snapshot request failed (${response.status})`);
  }
  const core = (await response.json()) as Snapshot;
  if (!core.symbols) core.symbols = {};
  return core;
}

export async function fetchBars(): Promise<{
  version: string;
  asOf: string;
  symbols: Record<string, SnapshotSymbol>;
}> {
  const response = await fetch(barsUrl(), { cache: 'no-store' });
  if (!response.ok) {
    throw new Error(`Bars request failed (${response.status})`);
  }
  return (await response.json()) as {
    version: string;
    asOf: string;
    symbols: Record<string, SnapshotSymbol>;
  };
}

/**
 * Cheap freshness probe against the serverless function. Absent locally, so
 * every failure is treated as "unknown" and is non-fatal.
 */
export async function fetchServerVersion(): Promise<string | null> {
  try {
    const response = await fetch('/api/version', { cache: 'no-store' });
    if (!response.ok) return null;
    const payload = (await response.json()) as { version?: string };
    return payload.version ?? null;
  } catch {
    return null;
  }
}

async function readError(response: Response): Promise<string> {
  try {
    const payload = (await response.json()) as { error?: string };
    return payload.error ?? `Request failed (${response.status})`;
  } catch {
    return `Request failed (${response.status})`;
  }
}

type IndexPayload = Partial<IndexDataset> & {
  url?: string;
  cached?: boolean;
};

/**
 * Load one non-primary index from the server on demand.
 *
 * On Vercel the function returns a small pointer to a Blob URL so large lazy
 * datasets are CDN-served and avoid the 4.5 MB function response limit. Local
 * dev returns the dataset inline.
 */
export async function fetchIndexDataset(key: string): Promise<IndexDataset> {
  const response = await fetch(`/api/index?key=${encodeURIComponent(key)}`, {
    cache: 'no-store',
  });
  if (!response.ok) throw new Error(await readError(response));

  const payload = (await response.json()) as IndexPayload;
  if (payload.url) {
    const datasetResponse = await fetch(payload.url, { cache: 'no-store' });
    if (!datasetResponse.ok) {
      throw new Error(`Index dataset download failed (${datasetResponse.status})`);
    }
    return validateDataset((await datasetResponse.json()) as IndexPayload);
  }
  return validateDataset(payload);
}

function validateDataset(payload: IndexPayload): IndexDataset {
  if (!payload?.index?.symbols || !payload.version || !payload.data) {
    throw new Error('Malformed index response');
  }
  return payload as IndexDataset;
}

/** Full catalogue, used only as a fallback when an old snapshot lacks it. */
export async function fetchIndexCatalogue(): Promise<IndexInfo[]> {
  const response = await fetch('/api/indices', { cache: 'no-store' });
  if (!response.ok) throw new Error(await readError(response));
  const payload = (await response.json()) as { indices?: IndexInfo[] };
  if (!Array.isArray(payload.indices)) throw new Error('Malformed catalogue');
  return payload.indices;
}

export type SymbolIndexRef = { key: string; short: string };
export type SymbolLookupResult = { symbol: string; indices: SymbolIndexRef[] };
export type SymbolLookup = {
  results: SymbolLookupResult[];
  coverage: { total: number; loaded: number; stale: number };
};

/**
 * Cross-index symbol lookup backed by the server's symbol → index reverse
 * map. Results carry the indices holding each symbol so the dashboard can
 * switch over on selection.
 */
export async function fetchSymbolLookup(query: string): Promise<SymbolLookup> {
  const response = await fetch(
    `/api/symbols?q=${encodeURIComponent(query)}`,
    { cache: 'no-store' },
  );
  if (!response.ok) throw new Error(await readError(response));
  return (await response.json()) as SymbolLookup;
}

export async function triggerRefresh(): Promise<boolean> {
  try {
    const response = await fetch('/api/refresh', { method: 'POST' });
    return response.ok;
  } catch {
    return false;
  }
}

type ResultsPayload = {
  results?: Record<string, ResultInfo | null>;
};

/**
 * Result dates for a batch of symbols. Missing or unavailable data is not an
 * error: the row simply renders without the result line.
 */
export async function fetchResults(
  symbols: string[],
): Promise<Record<string, ResultInfo | null>> {
  if (symbols.length === 0) return {};
  try {
    const response = await fetch(
      `/api/results?symbols=${encodeURIComponent(symbols.join(','))}`,
      { cache: 'no-store' },
    );
    if (!response.ok) return {};
    const payload = (await response.json()) as ResultsPayload;
    return payload.results ?? {};
  } catch {
    return {};
  }
}

/** Per-symbol, short-lived browser cache so opening a dialog or hovering a row
 * twice does not re-hit NSE. */
const detailCache = new Map<string, { at: number; detail: ResultDetail }>();
const DETAIL_TTL_MS = 5 * 60 * 1000;

/**
 * The result summary and recent exchange filings for one symbol, loaded only
 * when the hover, mobile dialog or research page asks for them.
 */
export async function fetchResultDetail(
  symbol: string,
): Promise<ResultDetail> {
  const cached = detailCache.get(symbol);
  if (cached && Date.now() - cached.at < DETAIL_TTL_MS) return cached.detail;

  try {
    const response = await fetch(
      `/api/results?detail=1&symbol=${encodeURIComponent(symbol)}`,
      { cache: 'no-store' },
    );
    if (!response.ok) throw new Error(`Detail request failed (${response.status})`);
    const payload = (await response.json()) as {
      summary?: ResultSummary | null;
      filings?: Filing[];
    };
    const detail: ResultDetail = {
      summary: payload.summary ?? null,
      filings: Array.isArray(payload.filings) ? payload.filings : [],
    };
    detailCache.set(symbol, { at: Date.now(), detail });
    return detail;
  } catch {
    return { summary: null, filings: [] };
  }
}

/** Keep each serverless EPS call well inside its execution limit. */
const EPS_CHUNK = 12;

/**
 * Quarterly EPS trends for a batch of symbols. Each symbol costs one filings
 * call plus one XBRL document per quarter, so the batch is split into small
 * parallel requests: a cold cache cannot time out the whole index, and rows
 * fill in as each chunk lands. A failure is silent.
 */
export async function fetchEps(
  symbols: string[],
): Promise<Record<string, EpsInfo>> {
  if (symbols.length === 0) return {};
  const chunks: string[][] = [];
  for (let i = 0; i < symbols.length; i += EPS_CHUNK) {
    chunks.push(symbols.slice(i, i + EPS_CHUNK));
  }

  const parts = await Promise.all(
    chunks.map(async (chunk) => {
      try {
        const response = await fetch(
          `/api/eps?symbols=${encodeURIComponent(chunk.join(','))}`,
          { cache: 'no-store' },
        );
        if (!response.ok) return {};
        const payload = (await response.json()) as {
          eps?: Record<string, EpsInfo>;
        };
        return payload.eps ?? {};
      } catch {
        return {};
      }
    }),
  );

  return Object.assign({}, ...parts) as Record<string, EpsInfo>;
}

export type DealsQuery = {
  from?: string;
  to?: string;
  symbol?: string;
  type?: 'bulk' | 'block' | 'all';
  /** Use NSE's live snapshot (latest session only). */
  latest?: boolean;
  /** Bypass the server's one-hour cache. */
  fresh?: boolean;
};

/**
 * Bulk and block deal disclosures for a date range. Missing `from`/`to` lets the
 * server default to the last week.
 */
export async function fetchDeals(query: DealsQuery = {}): Promise<DealsResponse> {
  const params = new URLSearchParams();
  if (query.latest) params.set('latest', '1');
  if (query.from) params.set('from', query.from);
  if (query.to) params.set('to', query.to);
  if (query.symbol) params.set('symbol', query.symbol);
  if (query.type && query.type !== 'all') params.set('type', query.type);
  if (query.fresh) params.set('fresh', '1');

  const response = await fetch(`/api/deals?${params.toString()}`, {
    cache: 'no-store',
  });
  if (!response.ok) {
    let message = `Deal request failed (${response.status})`;
    try {
      message = await readError(response);
    } catch {
      /* keep the status message */
    }
    throw new Error(message);
  }
  const payload = (await response.json()) as Partial<DealsResponse>;
  if (!Array.isArray(payload.deals)) throw new Error('Malformed deal response');
  return {
    from: payload.from ?? '',
    to: payload.to ?? '',
    asOf: payload.asOf ?? null,
    deals: payload.deals,
    failed: Array.isArray(payload.failed) ? payload.failed : [],
    cached: Boolean(payload.cached),
  };
}

/** Per-symbol, short-lived cache so reopening a drawer does not re-hit NSE. */
const symbolDealsCache = new Map<string, { at: number; deals: Deal[] }>();
const SYMBOL_DEALS_TTL_MS = 10 * 60 * 1000;

/**
 * Recent bulk and block deals for one symbol, for the detail drawer. The range
 * is wide enough to show a meaningful history without loading the whole market.
 */
export async function fetchSymbolDeals(
  symbol: string,
  days = 90,
): Promise<Deal[]> {
  const key = `${symbol.toUpperCase()}|${days}`;
  const cached = symbolDealsCache.get(key);
  if (cached && Date.now() - cached.at < SYMBOL_DEALS_TTL_MS) {
    return cached.deals;
  }

  const to = istMarketState().today;
  const from = isoDate(addDays(new Date(`${to}T00:00:00Z`), -days));
  const response = await fetch(
    `/api/deals?from=${from}&to=${to}&symbol=${encodeURIComponent(
      symbol.toUpperCase(),
    )}&type=all`,
    { cache: 'no-store' },
  );
  if (!response.ok) return [];
  const payload = (await response.json()) as Partial<DealsResponse>;
  const deals = Array.isArray(payload.deals) ? payload.deals : [];
  symbolDealsCache.set(key, { at: Date.now(), deals });
  return deals;
}

/** Seven-day delivery vs intraday split for a batch of symbols. */
export async function fetchDelivery(
  symbols: string[],
): Promise<Record<string, DeliveryInfo>> {
  if (symbols.length === 0) return {};
  try {
    const response = await fetch(
      `/api/delivery?symbols=${encodeURIComponent(symbols.join(','))}`,
      { cache: 'no-store' },
    );
    if (!response.ok) return {};
    const payload = (await response.json()) as {
      delivery?: Record<string, DeliveryInfo>;
    };
    return payload.delivery ?? {};
  } catch {
    return {};
  }
}
