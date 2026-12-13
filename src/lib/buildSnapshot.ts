import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fetchCatalogue, fetchMemberships, unionSymbols } from './sources/indices.js';
import { adjustTuples } from './adjust.js';
import { fetchSymbols, type ScripcodeMap, type SymbolReport } from './symbols.js';
import { analyse, applyRelativeStrength, tuplesToBars } from './rank.js';
import { createCooldown, sleep } from './concurrency.js';
import { istMarketState } from './date.js';
import type {
  IndexInfo,
  Row,
  Snapshot,
  SnapshotIndex,
  SnapshotSymbol,
} from './types.js';

/**
 * Leading catalogue entries loaded up front. One is enough now that every
 * other index builds on demand: the cron does half the NSE calls, the initial
 * payload halves, and the selected index is rebuilt whenever the version bumps.
 */
export const PRIMARY_COUNT = 1;

/** Wall-clock budget for the fetch, leaving room to publish inside 60s. */
const DEFAULT_BUDGET_MS = 45_000;
/** Cool-down before retrying failed symbols, so NSE's throttle can clear. */
const RETRY_PAUSE_MS = 8_000;

export type BuildOptions = {
  root?: string;
  /** Years of daily history to request. Default 3. */
  years?: number;
  /** Parallel NSE requests. Default 8. */
  concurrency?: number;
  /** Last date to include (ISO). Defaults to today in IST. */
  toDate?: string;
  /** Write public/data/snapshot.json. Disable in read-only serverless runtimes. */
  writeLocal?: boolean;
  /** Existing scripcode cache; the updated map is returned. */
  scripcodes?: ScripcodeMap;
  /**
   * Last published snapshot. Symbols that still fail after the retry pass keep
   * their old bars, so one throttled symbol cannot block the whole refresh.
   */
  previous?: Snapshot | null;
  /** Fetch budget in ms. Defaults to 45s, sized for a 60s function limit. */
  budgetMs?: number;
  /** Absolute epoch ms deadline, overriding budgetMs. */
  deadlineAt?: number;
  /**
   * Catalogue to use when NSE refuses the live one (it 403s cloud runtimes).
   * Defaults to the previous snapshot's catalogue.
   */
  catalogue?: IndexInfo[];
  onProgress?: (done: number, total: number, symbol: string) => void;
};

export type BuildReport = {
  asOf: string;
  generatedAt: string;
  durationMs: number;
  total: number;
  ok: number;
  failed: number;
  /** Symbols served from the previous snapshot because this run failed them. */
  carried: number;
  /** Symbols re-attempted after the cool-down, and how many came back. */
  retried: number;
  recovered: number;
  stale: number;
  short: number;
  /** Freshly fetched fraction of the universe (the quality gate). */
  coverage: number;
  /** Fresh plus carried: what the published snapshot actually contains. */
  covered: number;
  catalogueCount: number;
  indexCounts: Record<string, number>;
  warnings: string[];
  timings: { catalogueMs: number; fetchMs: number; writeMs: number };
  symbols: SymbolReport[];
};

export type BuildResult = {
  snapshot: Snapshot;
  report: BuildReport;
  scripcodes: ScripcodeMap;
};

const DAY_MS = 86_400_000;

function messageOf(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const text = raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

function isoDaysAgo(days: number, from: Date): string {
  return new Date(from.getTime() - days * DAY_MS).toISOString().slice(0, 10);
}

export function versionFor(asOf: string, generatedAt: string): string {
  const stamp = generatedAt.replace(/[-:TZ.]/g, '').slice(0, 14);
  return `${asOf}.${stamp}`;
}

export function primaryInfos(catalogue: IndexInfo[]): IndexInfo[] {
  return catalogue.slice(0, PRIMARY_COUNT);
}

/**
 * Build the core snapshot from the NSE catalogue.
 *
 * Everything comes from the API: the 119-index catalogue, the first four
 * memberships, and daily bars for their union. No index or constituent data is
 * packaged with the app.
 */
export async function buildSnapshot(
  options: BuildOptions = {},
): Promise<BuildResult> {
  const root = options.root ?? process.cwd();
  const years = options.years ?? 3;
  const concurrency = options.concurrency ?? 8;
  const writeLocal = options.writeLocal ?? true;
  const scripcodes = options.scripcodes ?? {};
  const warnings: string[] = [];

  const catalogueStarted = Date.now();
  let catalogue: IndexInfo[];
  try {
    catalogue = await fetchCatalogue();
  } catch (error) {
    // NSE 403s cloud runtimes on this endpoint. A cached catalogue keeps the
    // refresh alive; without one there is nothing to build from.
    const fallback = options.catalogue ?? options.previous?.catalogue ?? [];
    if (fallback.length === 0) throw error;
    warnings.push(
      `Catalogue fetch failed (${messageOf(error)}); using the cached copy.`,
    );
    catalogue = fallback;
  }
  if (catalogue.length <= PRIMARY_COUNT) {
    warnings.push(
      `Catalogue returned only ${catalogue.length} indices; all are primary.`,
    );
  }
  const primary = primaryInfos(catalogue);

  let indices: SnapshotIndex[];
  try {
    const memberships = await fetchMemberships(primary, 4);
    indices = memberships.map(({ info, symbols }) => {
      if (symbols.length === 0) {
        warnings.push(`${info.name} returned no constituents.`);
      }
      return { ...info, symbols };
    });
  } catch (error) {
    // Membership changes rarely; the previous snapshot's lists are a safe
    // stand-in when the constituent endpoint is unreachable.
    const fallback = (options.previous?.indices ?? []).filter(
      (index) => index.symbols.length > 0,
    );
    if (fallback.length === 0) throw error;
    warnings.push(
      `Membership fetch failed (${messageOf(error)}); reusing the previous membership.`,
    );
    indices = fallback;
  }
  const catalogueMs = Date.now() - catalogueStarted;

  const market = istMarketState();
  const toDate = options.toDate ?? market.today;
  const fromDate = isoDaysAgo(
    Math.round(years * 365),
    new Date(`${toDate}T00:00:00Z`),
  );

  const tickers = unionSymbols(indices);
  const deadlineAt =
    options.deadlineAt ?? Date.now() + (options.budgetMs ?? DEFAULT_BUDGET_MS);
  const started = Date.now();
  const cooldown = createCooldown();
  const fetched = await fetchSymbols(tickers, {
    scripcodes,
    fromDate,
    toDate,
    concurrency,
    cooldown,
    deadlineAt,
    onProgress: options.onProgress,
  });

  // Second pass over just the failures. The cool-down is what makes this work:
  // by now the shared gate has stopped every worker, so NSE has had quiet time.
  const failedReports = fetched.reports.filter((report) => report.bars === 0);
  const failed = failedReports.map((report) => report.symbol);
  // An empty series is an NSE outage, not throttling. Retrying only burns the
  // budget the bhavcopy fallback needs.
  const outage = failedReports.every((report) => report.error === 'empty series');
  let retried = 0;
  let recovered = 0;
  const retryReadyAt = Date.now() + RETRY_PAUSE_MS + 5_000;
  if (!outage && failed.length > 0 && retryReadyAt < deadlineAt) {
    const pause = Math.min(
      RETRY_PAUSE_MS,
      Math.max(0, deadlineAt - Date.now() - 5_000),
    );
    if (pause > 0) await sleep(pause);
    const retry = await fetchSymbols(failed, {
      scripcodes,
      fromDate,
      toDate,
      concurrency: 3,
      cooldown,
      deadlineAt: deadlineAt - 3_000,
    });
    retried = failed.length;
    const reports = new Map(retry.reports.map((row) => [row.symbol, row]));
    fetched.reports = fetched.reports.map(
      (row) => reports.get(row.symbol) ?? row,
    );
    for (const [symbol, meta] of Object.entries(retry.data)) {
      fetched.data[symbol] = meta;
      recovered += 1;
    }
    fetched.latest = fetched.reports.reduce<string | null>(
      (max, row) =>
        row.last && (!max || row.last > max) ? row.last : max,
      null,
    );
  }

  // Carry forward anything still missing, so a partial run still publishes.
  const merged: Record<string, SnapshotSymbol> = {};
  let carried = 0;
  for (const ticker of tickers) {
    const fresh = fetched.data[ticker];
    if (fresh) {
      merged[ticker] = fresh;
      continue;
    }
    const old = options.previous?.symbols[ticker];
    if (old) {
      merged[ticker] = old;
      carried += 1;
    }
  }

  // Carried series can predate this adjustment; normalise every symbol here
  // too. Freshly fetched bars are already adjusted, so this is a no-op for them.
  for (const [ticker, meta] of Object.entries(merged)) {
    merged[ticker] = { ...meta, bars: adjustTuples(meta.bars) };
  }

  const asOf = fetched.latest ?? toDate;
  const generatedAt = new Date().toISOString();
  const okReports = fetched.reports.filter((report) => report.bars > 0);
  const coverage = tickers.length ? okReports.length / tickers.length : 0;
  const lastDateOf = (meta: SnapshotSymbol) =>
    meta.bars.length > 0 ? meta.bars[meta.bars.length - 1][0] : '';
  const published = Object.values(merged);
  const stale = published.filter((meta) => lastDateOf(meta) !== asOf).length;
  const short = published.filter((meta) => meta.bars.length < 300).length;

  // Precompute the default table view (day / 1 / fractal, EOD) so the client
  // does not need to ship 3 years of bars to render the first paint.
  const primarySymbols = indices[0]?.symbols ?? [];
  const barsFor = (symbol: string) =>
    tuplesToBars(merged[symbol]?.bars ?? []);
  const defaultRows: Row[] = [];
  const analysisContext = {
    provisional: false,
    today: toDate,
    asOf,
  };
  for (const symbol of primarySymbols) {
    const meta = merged[symbol];
    if (!meta) continue;
    try {
      defaultRows.push(
        analyse(symbol, meta, 'day', 1, 'atr', analysisContext).row,
      );
    } catch {
      // A single bad symbol must not block the snapshot.
    }
  }
  applyRelativeStrength(defaultRows, barsFor);

  const snapshot: Snapshot = {
    version: versionFor(asOf, generatedAt),
    asOf,
    generatedAt,
    source: 'nse-charting',
    historyFrom: fromDate,
    catalogue,
    indices,
    symbols: merged,
    rows: defaultRows,
    rowsMethod: 'atr',
    backfilledIndices: options.previous?.backfilledIndices ?? [],
    coverage,
    carried,
  };

  const writeStarted = Date.now();
  if (writeLocal) {
    const outPath = resolve(root, 'public/data/snapshot.json');
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, JSON.stringify(snapshot), 'utf8');
    await writeFile(
      resolve(root, 'public/data/core.json'),
      JSON.stringify({ ...snapshot, symbols: {}, rows: defaultRows }),
      'utf8',
    );
    await writeFile(
      resolve(root, 'public/data/bars.json'),
      JSON.stringify({
        version: snapshot.version,
        asOf: snapshot.asOf,
        symbols: snapshot.symbols,
      }),
      'utf8',
    );
  }
  const writeMs = Date.now() - writeStarted;

  const report: BuildReport = {
    asOf,
    generatedAt,
    durationMs: Date.now() - started,
    total: tickers.length,
    ok: okReports.length,
    failed: tickers.length - okReports.length,
    carried,
    retried,
    recovered,
    stale,
    short,
    coverage,
    covered: tickers.length ? published.length / tickers.length : 0,
    catalogueCount: catalogue.length,
    indexCounts: Object.fromEntries(
      indices.map((index) => [index.slug, index.symbols.length]),
    ),
    warnings,
    timings: { catalogueMs, fetchMs: fetched.fetchMs, writeMs },
    symbols: fetched.reports,
  };

  return { snapshot, report, scripcodes };
}
