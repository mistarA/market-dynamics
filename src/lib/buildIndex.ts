import { fetchConstituents } from './sources/indices.js';
import { adjustTuples } from './adjust.js';
import { fetchSymbols, type ScripcodeMap, type SymbolReport } from './symbols.js';
import { analyse, applyRelativeStrength, tuplesToBars } from './rank.js';
import { createCooldown, sleep } from './concurrency.js';
import type {
  AnalysisContext,
  IndexDataset,
  IndexInfo,
  Row,
  Snapshot,
  SnapshotSymbol,
} from './types.js';

/** Keeps a lazy index build inside the 60s function limit. */
const DEFAULT_BUDGET_MS = 40_000;
/** Cool-down before retrying the constituents that failed. */
const RETRY_PAUSE_MS = 5_000;

export type BuildIndexOptions = {
  info: IndexInfo;
  core: Snapshot;
  scripcodes?: ScripcodeMap;
  concurrency?: number;
  /** Previous build of this index; failed symbols fall back to its bars. */
  previous?: IndexDataset | null;
  budgetMs?: number;
  deadlineAt?: number;
  onProgress?: (done: number, total: number, symbol: string) => void;
};

export type BuildIndexReport = {
  key: string;
  requested: number;
  reused: number;
  fetched: number;
  failed: number;
  /** Symbols served from the previous build of this index. */
  carried: number;
  /** Fresh share of the supplementary symbols. */
  coverage: number;
  /** Fresh plus carried: what the dataset actually holds. */
  covered: number;
  durationMs: number;
  fetchMs: number;
  symbols: SymbolReport[];
};

export type BuildIndexResult = {
  dataset: IndexDataset;
  report: BuildIndexReport;
  scripcodes: ScripcodeMap;
};

/**
 * Load one non-primary index on demand.
 *
 * Members already present in the core snapshot are reused, so only the
 * remaining symbols hit the charting API. The dataset is versioned with the
 * core snapshot; a refresh invalidates it naturally.
 *
 * A build is best-effort: failures are retried once after a cool-down, and
 * anything still missing is carried from the previous build of this index, so
 * a throttled NSE leaves the tab slightly stale instead of half empty.
 */
export async function buildIndexDataset(
  options: BuildIndexOptions,
): Promise<BuildIndexResult> {
  const started = Date.now();
  const scripcodes = options.scripcodes ?? {};
  const deadlineAt =
    options.deadlineAt ?? Date.now() + (options.budgetMs ?? DEFAULT_BUDGET_MS);
  const cooldown = createCooldown();
  const symbols = await fetchConstituents(options.info.key);
  const missing = symbols.filter((symbol) => !options.core.symbols[symbol]);

  let fetchMs = 0;
  const fresh: Record<string, SnapshotSymbol> = {};
  let reports: SymbolReport[] = [];

  if (missing.length > 0) {
    const first = await fetchSymbols(missing, {
      scripcodes,
      fromDate: options.core.historyFrom,
      toDate: options.core.asOf,
      concurrency: options.concurrency ?? 8,
      cooldown,
      deadlineAt,
      onProgress: options.onProgress,
    });
    fetchMs += first.fetchMs;
    reports = first.reports;
    Object.assign(fresh, first.data);

    const failed = first.reports
      .filter((report) => report.bars === 0)
      .map((report) => report.symbol);
    if (failed.length > 0 && Date.now() + RETRY_PAUSE_MS + 5_000 < deadlineAt) {
      const pause = Math.min(
        RETRY_PAUSE_MS,
        Math.max(0, deadlineAt - Date.now() - 5_000),
      );
      if (pause > 0) await sleep(pause);
      const retry = await fetchSymbols(failed, {
        scripcodes,
        fromDate: options.core.historyFrom,
        toDate: options.core.asOf,
        concurrency: 3,
        cooldown,
        deadlineAt: deadlineAt - 3_000,
      });
      fetchMs += retry.fetchMs;
      const bySymbol = new Map(retry.reports.map((row) => [row.symbol, row]));
      reports = reports.map((row) => bySymbol.get(row.symbol) ?? row);
      Object.assign(fresh, retry.data);
    }
  }

  const data: Record<string, SnapshotSymbol> = { ...fresh };
  let carried = 0;
  for (const symbol of missing) {
    if (data[symbol]) continue;
    const old = options.previous?.data[symbol];
    if (old) {
      data[symbol] = old;
      carried += 1;
    }
  }

  // Normalise carried series that predate the corporate-action adjustment.
  for (const [symbol, meta] of Object.entries(data)) {
    data[symbol] = { ...meta, bars: adjustTuples(meta.bars) };
  }

  // Precompute the default table view so the client renders without compute.
  const barsFor = (symbol: string) => {
    const meta = options.core.symbols[symbol] ?? data[symbol];
    return meta ? tuplesToBars(meta.bars) : [];
  };
  const defaultRows: Row[] = [];
  const analysisContext: AnalysisContext = {
    provisional: false,
    today: options.core.asOf,
    asOf: options.core.asOf,
  };
  for (const symbol of symbols) {
    const meta = options.core.symbols[symbol] ?? data[symbol];
    if (!meta) continue;
    try {
      defaultRows.push(
        analyse(symbol, meta, 'day', 1, 'atr', analysisContext).row,
      );
    } catch {
      // A single bad symbol must not block the dataset.
    }
  }
  applyRelativeStrength(defaultRows, barsFor);

  const freshCount = Object.keys(fresh).length;
  const allHaveBars = symbols.every((s) => Boolean(options.core.symbols[s] || data[s]));
  const coverage = allHaveBars ? 1 : missing.length > 0 ? freshCount / missing.length : 1;
  const covered =
    missing.length > 0 ? Object.keys(data).length / missing.length : 1;

  const dataset: IndexDataset = {
    version: options.core.version,
    asOf: options.core.asOf,
    index: { ...options.info, symbols },
    data,
    rows: defaultRows,
    rowsMethod: 'atr',
    coverage,
    carried,
  };

  return {
    dataset,
    report: {
      key: options.info.key,
      requested: symbols.length,
      reused: symbols.length - missing.length,
      fetched: missing.length,
      failed: missing.length - freshCount,
      carried,
      coverage,
      covered,
      durationMs: Date.now() - started,
      fetchMs,
      symbols: reports,
    },
    scripcodes,
  };
}
