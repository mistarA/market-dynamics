import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BacktestPanel } from './components/BacktestPanel';
import { DealsPage } from './components/DealsPage';
import { DetailDrawer } from './components/DetailDrawer';
import { Dropdown } from './components/Dropdown';
import { PerfOverlay } from './components/PerfOverlay';
import { ResearchPage } from './components/ResearchPage';
import { Table } from './components/Table';
import {
  fetchDelivery,
  fetchEps,
  fetchIndexDataset,
  fetchResults,
  fetchBars,
  fetchServerVersion,
  fetchSnapshot,
  fetchSymbolLookup,
  triggerRefresh,
  type SymbolIndexRef,
  type SymbolLookup,
} from './lib/api';
import { useBackClose } from './lib/backPress';
import {
  readCachedDataset,
  readCachedSnapshot,
  writeCachedDataset,
  writeCachedSnapshot,
} from './lib/cache';
import {
  formatDate,
  formatDateTime,
  istMarketState,
  TIMEFRAME_LABEL,
} from './lib/date';
import { bootAt, now, recordMetric, since } from './lib/perf';
import {
  filterRows,
  sortRows,
  summarise,
  type SortKey,
} from './lib/rank';
import type {
  AnalysisContext,
  BacktestTrade,
  Confirmation,
  Detail,
  Direction,
  IndexDataset,
  IndexInfo,
  DeliveryInfo,
  EpsInfo,
  ResultInfo,
  Row,
  Snapshot,
  Stage,
  SwingMethod,
  Timeframe,
} from './lib/types';
import { AnalysisClient } from './lib/workerClient';

type Theme = 'dark' | 'light';

/** `#/research/DIVISLAB` is the only route; everything else is the dashboard. */
const RESEARCH_HASH = /^#\/research\/([A-Za-z0-9&._-]+)$/;
const DEALS_HASH = /^#\/deals(?:\/([A-Za-z0-9&._-]+))?$/;

function researchSymbolFromHash(): string | null {
  const match = RESEARCH_HASH.exec(window.location.hash);
  return match ? decodeURIComponent(match[1]) : null;
}

/** Fresh share of the last build, or null when the snapshot is complete. */
function partialFreshness(
  data: Pick<Snapshot, 'coverage' | 'carried'>,
): { fresh: number; carried: number } | null {
  if (data.coverage === undefined || data.coverage >= 0.995) return null;
  return {
    fresh: Math.round(data.coverage * 100),
    carried: data.carried ?? 0,
  };
}

/** Index chosen last session, so a reload lands back on it. */
function storedIndexKey(): string | null {
  try {
    return window.localStorage.getItem('mss-index');
  } catch {
    return null;
  }
}

function dealsFromHash(): { open: boolean; symbol: string | null } {
  const match = DEALS_HASH.exec(window.location.hash);
  if (!match) return { open: false, symbol: null };
  return {
    open: true,
    symbol: match[1] ? decodeURIComponent(match[1]) : null,
  };
}

const TIMEFRAMES: Timeframe[] = ['day', 'week', 'month'];
const METHOD_OPTIONS: { value: SwingMethod; label: string; title: string }[] = [
  { value: 'atr', label: 'ATR', title: 'ATR zigzag swings (14, 2×)' },
  { value: 'fractal', label: 'Fractal', title: 'Fractal swings (k=2)' },
];
const TIMEFRAME_OPTIONS: { value: Timeframe; label: string }[] = TIMEFRAMES.map(
  (item) => ({ value: item, label: TIMEFRAME_LABEL[item] }),
);
const CONFIRMATION_OPTIONS: { value: Confirmation; label: string }[] = (
  [1, 2] as Confirmation[]
).map((item) => ({
  value: item,
  label: `${item} candle${item === 2 ? 's' : ''}`,
}));
const SORT_OPTIONS: { key: SortKey; label: string }[] = [
  { key: 'recent', label: 'Most recent shift' },
  { key: 'symbol', label: 'Symbol A–Z' },
  { key: 'change', label: 'Day change' },
  { key: 'since', label: 'Move since shift' },
  { key: 'stop', label: 'Distance to stop' },
  { key: 'rs', label: 'Relative strength' },
  { key: 'stage', label: 'Stage' },
  { key: 'direction', label: 'Direction' },
];
const SORT_SHORT: Record<SortKey, string> = {
  recent: 'Recent',
  symbol: 'A–Z',
  change: 'Day %',
  since: 'Since',
  close: 'LTP',
  rs: 'RS',
  stage: 'Stage',
  direction: 'Dir',
  stop: 'SL',
};
const TIMEFRAME_SHORT: Record<Timeframe, string> = {
  day: 'Daily',
  week: 'Weekly',
  month: 'Monthly',
};

function initialTheme(): Theme {
  try {
    const stored = localStorage.getItem('mss-theme');
    if (stored === 'dark' || stored === 'light') return stored;
  } catch {
    /* storage can be unavailable */
  }
  // The ledger look is light by default; the preference is remembered.
  return 'light';
}

function initialMethod(): SwingMethod {
  try {
    // v2 starts everyone on ATR; older saved Fractal choice is not carried over.
    const stored = localStorage.getItem('mss-method-v2');
    if (stored === 'fractal' || stored === 'atr') return stored;
  } catch {
    /* storage can be unavailable */
  }
  return 'atr';
}

function upsertDataset(
  current: IndexDataset[],
  next: IndexDataset,
): IndexDataset[] {
  const found = current.some((item) => item.index.key === next.index.key);
  if (!found) return [...current, next];
  return current.map((item) =>
    item.index.key === next.index.key ? next : item,
  );
}

/** Small segmented control shared by the toolbar and the phone filter sheet. */
function ChipGroup<T extends string | number>({
  label,
  options,
  value,
  onChange,
  className,
}: {
  label: string;
  options: { value: T; label: string; title?: string }[];
  value: T;
  onChange: (value: T) => void;
  className?: string;
}) {
  return (
    <div
      className={['segmented', className].filter(Boolean).join(' ')}
      role="group"
      aria-label={label}
    >
      {options.map((option) => (
        <button
          key={option.value}
          className={option.value === value ? 'is-active' : ''}
          title={option.title}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export default function App() {
  const market = useMemo(() => istMarketState(), []);
  const [theme, setTheme] = useState<Theme>(initialTheme);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute('content', theme === 'light' ? '#f5efe3' : '#15120e');
    try {
      localStorage.setItem('mss-theme', theme);
    } catch {
      /* storage can be unavailable */
    }
  }, [theme]);

  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [barsLoaded, setBarsLoaded] = useState(false);
  const [, setSnapshotSource] = useState<'cache' | 'network'>('network');
  const [booting, setBooting] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [indexKey, setIndexKey] = useState<string | null>(null);
  const [datasets, setDatasets] = useState<IndexDataset[]>([]);
  const [loadingKey, setLoadingKey] = useState<string | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [moreQuery, setMoreQuery] = useState('');
  const [dataRevision, setDataRevision] = useState(0);

  const [timeframe, setTimeframe] = useState<Timeframe>('day');
  const [confirmation, setConfirmation] = useState<Confirmation>(1);
  const [method, setMethod] = useState<SwingMethod>(initialMethod);
  /** Phone-only bottom sheet. Tablets and desktops use inline controls. */
  const [sheet, setSheet] = useState<'filters' | 'sort' | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem('mss-method-v2', method);
    } catch {
      /* storage can be unavailable */
    }
  }, [method]);

  useEffect(() => {
    if (!sheet) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSheet(null);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = previous;
      window.removeEventListener('keydown', onKey);
    };
  }, [sheet]);

  const [direction, setDirection] = useState<Direction | 'all'>('all');
  const [stageFilter, setStageFilter] = useState<Stage | 'all'>('all');
  const [query, setQuery] = useState('');
  /** Cross-index lookup results for the search dropdown. */
  const [lookup, setLookup] = useState<SymbolLookup | null>(null);
  const [lookupBusy, setLookupBusy] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  /** Cross-index results the user expanded to see every holding index. */
  const [expandedSymbols, setExpandedSymbols] = useState<Set<string>>(
    new Set(),
  );
  /** Row to scroll to and flash after a search jump or index switch. */
  const [flash, setFlash] = useState<{ symbol: string; token: number } | null>(
    null,
  );
  const [sort, setSort] = useState<{ key: SortKey; dir: 'asc' | 'desc' }>({
    key: 'recent',
    dir: 'asc',
  });

  const [rows, setRows] = useState<Row[]>([]);
  const [, setComputing] = useState(false);
  const [, setComputeMs] = useState<number | null>(null);
  const [workerReady, setWorkerReady] = useState(false);

  const [selected, setSelected] = useState<string | null>(null);
  /** A card chart button opens the drawer straight into the full-screen chart. */
  const [chartOnly, setChartOnly] = useState(false);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  /** Distance of the current pull-to-refresh drag, in px. */
  const [pull, setPull] = useState(0);
  const pullValue = useRef(0);
  const [backtestOpen, setBacktestOpen] = useState(false);
  const [inspectTrade, setInspectTrade] = useState<{
    method: SwingMethod;
    symbol: string;
    entryDate: string;
    direction: Direction;
  } | null>(null);
  /** Symbol whose dedicated research page is open, driven by the URL hash. */
  const [researchSymbol, setResearchSymbol] = useState<string | null>(() =>
    researchSymbolFromHash(),
  );
  /** Bulk/block deals page, driven by the URL hash. */
  const [dealsRoute, setDealsRoute] = useState(() => dealsFromHash());
  /** Result dates per symbol, fetched once per index load. */
  const [results, setResults] = useState<Record<string, ResultInfo | null>>({});
  /** Quarterly EPS trends per symbol, fetched separately from the dates. */
  const [eps, setEps] = useState<Record<string, EpsInfo>>({});
  /** Seven-day delivery vs intraday split, fetched once per index load. */
  const [delivery, setDelivery] = useState<Record<string, DeliveryInfo>>({});

  const clientRef = useRef<AnalysisClient | null>(null);

  const ensureBars = useCallback(async () => {
    if (barsLoaded) return;
    const client = clientRef.current;
    if (!client || !snapshot) return;
    const bundle = await fetchBars();
    if (bundle.version !== snapshot.version) {
      throw new Error('The snapshot changed while loading bars. Reload the page.');
    }
    await client.attachBars(bundle);
    setBarsLoaded(true);
  }, [barsLoaded, snapshot]);
  /** Symbols already requested from /api/results, so a failure cannot loop. */
  const resultsAsked = useRef<Set<string>>(new Set());
  /** Same guard for /api/eps, which is slower because it parses XBRL. */
  const epsAsked = useRef<Set<string>>(new Set());
  /** Same guard for /api/delivery (seven bhavcopy files for all symbols). */
  const deliveryAsked = useRef<Set<string>>(new Set());
  const firstTableRef = useRef(false);
  const tabsWrapRef = useRef<HTMLDivElement | null>(null);

  // Mobile back should close the topmost overlay, not leave the page.
  // Declared in increasing stacking order so the last one closes first.
  useBackClose(moreOpen, () => setMoreOpen(false));
  useBackClose(selected !== null, () => {
    setSelected(null);
    setChartOnly(false);
    setInspectTrade(null);
  });
  useBackClose(sheet !== null, () => setSheet(null));
  useBackClose(backtestOpen, () => setBacktestOpen(false));

  const provisional = Boolean(
    snapshot && market.open && snapshot.asOf === market.today,
  );
  const partial = snapshot ? partialFreshness(snapshot) : null;

  const context = useMemo<AnalysisContext | null>(
    () =>
      snapshot
        ? { provisional, today: market.today, asOf: snapshot.asOf }
        : null,
    [snapshot, provisional, market.today],
  );

  /** Version whose partial-data notice has already been shown. */
  const announced = useRef<string | null>(null);

  const applySnapshot = useCallback((next: Snapshot, source: 'cache' | 'network') => {
    setSnapshot((current) => {
      if (current && current.version === next.version) return current;
      return next;
    });
    setBarsLoaded(false);
    setSnapshotSource(source);
    setBooting(false);
    setError(null);

    if (announced.current !== next.version) {
      announced.current = next.version;
      const partial = partialFreshness(next);
      if (partial) {
        setNotice(
          `Partial update — ${partial.fresh}% of symbols refreshed` +
            (partial.carried > 0
              ? `, ${partial.carried} kept from the previous run.`
              : '.'),
        );
      }
    }
  }, []);

  /* ---------------------------------------------------------------- boot */
  useEffect(() => {
    let cancelled = false;

    const boot = async () => {
      const cacheStart = now();
      const cached = await readCachedSnapshot();
      since('app:cache-read', cacheStart);
      if (cancelled) return;
      if (cached) applySnapshot(cached, 'cache');

      const fetchStart = now();
      let fresh: Snapshot | null = null;
      try {
        fresh = await fetchSnapshot();
      } catch (caught) {
        if (!cancelled && !cached) {
          setError(
            caught instanceof Error
              ? caught.message
              : 'Unable to load the snapshot',
          );
          setBooting(false);
        }
      }
      since('app:snapshot-fetch', fetchStart);

      if (cancelled || !fresh) return;

      if (cached && cached.version === fresh.version) {
        // Cache is current; keep rendering it so the worker is not rebuilt.
        setSnapshotSource('cache');
      } else {
        applySnapshot(fresh, 'network');
        void writeCachedSnapshot(fresh);
        if (cached) setNotice('Snapshot updated from the server.');
      }

      const versionStart = now();
      const serverVersion = await fetchServerVersion();
      since('app:version-check', versionStart);
      if (cancelled || !serverVersion || serverVersion === fresh.version) return;

      // A newer build exists; replace it in the background.
      try {
        const updated = await fetchSnapshot();
        if (cancelled) return;
        applySnapshot(updated, 'network');
        void writeCachedSnapshot(updated);
        const partial = partialFreshness(updated);
        setNotice(
          partial
            ? `Newer snapshot loaded · ${partial.fresh}% fresh.`
            : 'Newer snapshot loaded.',
        );
      } catch {
        /* non-fatal: keep the current snapshot */
      }
    };

    void boot();
    return () => {
      cancelled = true;
    };
  }, [applySnapshot]);

  /**
   * Index chosen last session. Read once, before any effect can overwrite the
   * stored value with the primary index shown during boot.
   */
  const restoreIndex = useRef<string | null>(storedIndexKey());

  // Remember the index across sessions.
  useEffect(() => {
    if (!indexKey) return;
    // While the remembered lazy index is still loading, indexKey is only the
    // primary fallback; writing it would forget what the user had chosen.
    if (restoreIndex.current && restoreIndex.current !== indexKey) return;
    try {
      window.localStorage.setItem('mss-index', indexKey);
    } catch {
      /* private mode: the session still works, it just will not be remembered */
    }
  }, [indexKey]);

  // The remembered index is on screen; further writes are ordinary choices.
  useEffect(() => {
    if (restoreIndex.current === indexKey) restoreIndex.current = null;
  }, [indexKey]);

  /* ------------------------------------------------------ snapshot switch */
  useEffect(() => {
    if (!snapshot) return;
    setDatasets([]);
    setIndexKey((current) => {
      if (current && snapshot.catalogue.some((item) => item.key === current)) {
        return current;
      }
      // First paint is always the primary index; a remembered non-primary one
      // loads in the background and takes over when it arrives.
      return snapshot.indices[0]?.key ?? null;
    });
    setSelected(null);
    setMoreOpen(false);
    setDataRevision((value) => value + 1);
  }, [snapshot?.version]);

  /* -------------------------------------------------------------- worker */
  useEffect(() => {
    if (!snapshot) return;
    const client = new AnalysisClient();
    clientRef.current = client;
    let cancelled = false;
    setWorkerReady(false);
    const start = now();

    client
      .init(snapshot)
      .then(() => {
        if (cancelled) return;
        since('app:worker-init', start);
        setWorkerReady(true);
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setError(caught instanceof Error ? caught.message : 'Worker failed');
      });

    return () => {
      cancelled = true;
      client.terminate();
      if (clientRef.current === client) clientRef.current = null;
    };
  }, [snapshot]);

  /* ------------------------------------------------------------- compute */
  useEffect(() => {
    const client = clientRef.current;
    if (!snapshot || !context || !workerReady || !client || !indexKey) return;

    let cancelled = false;
    setComputing(true);
    const start = now();

    const isPrimaryIndex = snapshot.indices.some(
      (item) => item.key === indexKey,
    );
    const dataset = isPrimaryIndex
      ? undefined
      : datasets.find((item) => item.index.key === indexKey);
    const rowsMethod = isPrimaryIndex ? snapshot.rowsMethod : dataset?.rowsMethod;
    const precomputed = isPrimaryIndex ? snapshot.rows : dataset?.rows;
    // Recompute rows written before the MSS stop field existed instead of
    // rendering an empty Stop column from a matching method tag.
    const hasStopField =
      precomputed !== undefined &&
      precomputed.length > 0 &&
      precomputed[0].stopLevel !== undefined;
    const isDefault =
      timeframe === 'day' &&
      confirmation === 1 &&
      method === 'atr' &&
      rowsMethod === method &&
      hasStopField &&
      !context.provisional;

    (isDefault || barsLoaded ? Promise.resolve() : ensureBars())
      .then(() => client!.compute(indexKey, timeframe, confirmation, method, context))
      .then((result) => {
        if (cancelled) return;
        setRows(result.rows);
        setComputeMs(result.computeMs);
        setComputing(false);
        since(`app:compute:${timeframe}:${confirmation}`, start);
        if (!firstTableRef.current) {
          firstTableRef.current = true;
          recordMetric('app:first-table', performance.now() - bootAt);
        }
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setComputing(false);
        setError(caught instanceof Error ? caught.message : 'Compute failed');
      });

    return () => {
      cancelled = true;
    };
  }, [
    snapshot,
    context,
    workerReady,
    indexKey,
    timeframe,
    confirmation,
    method,
    barsLoaded,
    ensureBars,
    dataRevision,
  ]);

  /* -------------------------------------------------------------- detail */
  useEffect(() => {
    const client = clientRef.current;
    if (!selected || !context || !workerReady || !client) {
      setDetail(null);
      return;
    }

    let cancelled = false;
    setDetailLoading(true);
    (barsLoaded ? Promise.resolve() : ensureBars())
      .then(() => client!.detail(selected, timeframe, confirmation, method, context))
      .then((result) => {
        if (cancelled) return;
        setDetail(result.detail);
        setDetailLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setDetailLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [selected, context, workerReady, timeframe, confirmation, method, dataRevision, barsLoaded, ensureBars]);

  /* --------------------------------------------------------------- notice */
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(timer);
  }, [notice]);

  /* --------------------------------------------------------- dismiss more */
  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (
        tabsWrapRef.current &&
        !tabsWrapRef.current.contains(event.target as Node)
      ) {
        setMoreOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMoreOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [moreOpen]);

  const index = useMemo(() => {
    if (!snapshot || !indexKey) return null;
    return (
      snapshot.indices.find((item) => item.key === indexKey) ??
      datasets.find((item) => item.index.key === indexKey)?.index ??
      null
    );
  }, [snapshot, indexKey, datasets]);

  const catalogue = snapshot?.catalogue ?? [];

  const moreIndices = useMemo(() => {
    const primary = new Set(snapshot?.indices.map((item) => item.key) ?? []);
    // Only indices with a backfilled dataset are offered until NSE restores
    // their historical feed. Add a key here after backfilling it.
    const available = new Set(['NIFTY NEXT 50', 'NIFTY BANK']);
    const needle = moreQuery.trim().toUpperCase();
    return catalogue
      .filter((item) => !primary.has(item.key))
      .filter((item) => available.has(item.key))
      .filter((item) => {
        if (!needle) return true;
        return (
          item.key.toUpperCase().includes(needle) ||
          item.name.toUpperCase().includes(needle) ||
          item.short.toUpperCase().includes(needle)
        );
      });
  }, [catalogue, snapshot, moreQuery]);

  const loadedKeys = useMemo(
    () => new Set(datasets.map((item) => item.index.key)),
    [datasets],
  );

  /** Catalogue entries that still need loading, for the mobile index picker. */
  const pendingCatalogue = useMemo(() => {
    const primary = new Set(
      (snapshot?.indices ?? []).map((item) => item.key),
    );
    const available = new Set(['NIFTY NEXT 50', 'NIFTY BANK']);
    return catalogue.filter(
      (item) =>
        !loadedKeys.has(item.key) &&
        !primary.has(item.key) &&
        available.has(item.key),
    );
  }, [catalogue, loadedKeys, snapshot]);

  /** Symbols held by the index on screen, for search result grouping. */
  const currentSymbols = useMemo(
    () => new Set(index?.symbols ?? []),
    [index],
  );

  /** Matches inside the current index, shown first in the search panel. */
  const searchMatches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    return rows
      .filter(
        (row) =>
          row.symbol.toLowerCase().includes(needle) ||
          row.name.toLowerCase().includes(needle),
      )
      .slice(0, 8);
  }, [rows, query]);

  /** Matches from other indices, minus anything already on screen. */
  const crossMatches = useMemo(() => {
    if (!lookup) return [];
    return lookup.results
      .filter((result) => !currentSymbols.has(result.symbol))
      .slice(0, 10);
  }, [lookup, currentSymbols]);

  /**
   * Debounced cross-index lookup behind the search box. A sequence token
   * keeps a slow earlier response from overwriting a newer one.
   */
  const searchSeq = useRef(0);
  useEffect(() => {
    const needle = query.trim();
    if (needle.length < 2) {
      setLookup(null);
      setLookupBusy(false);
      return;
    }
    setLookupBusy(true);
    const seq = ++searchSeq.current;
    const timer = setTimeout(() => {
      fetchSymbolLookup(needle)
        .then((result) => {
          if (searchSeq.current === seq) setLookup(result);
        })
        .catch(() => {
          if (searchSeq.current === seq) setLookup(null);
        })
        .finally(() => {
          if (searchSeq.current === seq) setLookupBusy(false);
        });
    }, 300);
    return () => clearTimeout(timer);
  }, [query]);

  const visibleRows = useMemo(
    () => sortRows(filterRows(rows, { direction, stage: stageFilter, query }), sort.key, sort.dir),
    [rows, direction, stageFilter, query, sort],
  );

  const summary = useMemo(() => summarise(rows), [rows]);

  const selectedRow = useMemo(
    () => rows.find((row) => row.symbol === selected) ?? null,
    [rows, selected],
  );

  const handleInspectTrade = (
    method: SwingMethod,
    trade: BacktestTrade,
    targetIndex: string,
  ) => {
    setBacktestOpen(false);
    setInspectTrade({
      method,
      symbol: trade.symbol,
      entryDate: trade.entryDate,
      direction: trade.direction,
    });
    setIndexKey(targetIndex);
    setTimeframe('day');
    setSelected(trade.symbol);
  };

  // A trade inspection only belongs to the symbol that opened it. Selecting a
  // different stock, or closing the drawer, drops the overlay.
  useEffect(() => {
    if (inspectTrade && inspectTrade.symbol !== selected) {
      setInspectTrade(null);
    }
  }, [inspectTrade, selected]);

  // The research page is a hash route so it can be linked and shared, and so
  // the browser's back button returns to the dashboard.
  useEffect(() => {
    const onHash = () => {
      setResearchSymbol(researchSymbolFromHash());
      setDealsRoute(dealsFromHash());
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // Result dates are not in the snapshot; ask the server once per symbol.
  useEffect(() => {
    const asked = resultsAsked.current;
    const missing = [...new Set(rows.map((row) => row.symbol))].filter(
      (symbol) => !asked.has(symbol),
    );
    if (missing.length === 0) return;
    for (const symbol of missing) asked.add(symbol);
    // No cancellation: a rows change while this is in flight must not discard
    // the result, since the symbols are already marked as asked.
    void fetchResults(missing).then((map) => {
      if (Object.keys(map).length === 0) {
        for (const symbol of missing) asked.delete(symbol);
        return;
      }
      setResults((previous) => ({ ...previous, ...map }));
    });
  }, [rows]);

  // EPS needs the XBRL behind each filing, so it lands after the dates.
  useEffect(() => {
    const asked = epsAsked.current;
    const missing = [...new Set(rows.map((row) => row.symbol))].filter(
      (symbol) => !asked.has(symbol),
    );
    if (missing.length === 0) return;
    for (const symbol of missing) asked.add(symbol);
    void fetchEps(missing).then((map) => {
      if (Object.keys(map).length === 0) {
        for (const symbol of missing) asked.delete(symbol);
        return;
      }
      setEps((previous) => ({ ...previous, ...map }));
    });
  }, [rows]);

  // Delivery percentages come from seven daily bhavcopy files, which cover the
  // whole NSE universe in one build.
  useEffect(() => {
    const asked = deliveryAsked.current;
    const missing = [...new Set(rows.map((row) => row.symbol))].filter(
      (symbol) => !asked.has(symbol),
    );
    if (missing.length === 0) return;
    for (const symbol of missing) asked.add(symbol);
    void fetchDelivery(missing).then((map) => {
      if (Object.keys(map).length === 0) {
        for (const symbol of missing) asked.delete(symbol);
        return;
      }
      setDelivery((previous) => ({ ...previous, ...map }));
    });
  }, [rows]);

  const handleSelectSymbol = (symbol: string) => {
    setInspectTrade(null);
    setChartOnly(false);
    setSelected(symbol);
  };

  const handleSelectChart = (symbol: string) => {
    setInspectTrade(null);
    setChartOnly(true);
    setSelected(symbol);
  };

  const handleSort = (key: SortKey) => {
    setSort((current) =>
      current.key === key
        ? { key, dir: current.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: key === 'symbol' || key === 'recent' || key === 'stop' ? 'asc' : 'desc' },
    );
  };

  const handleSortSelect = (key: SortKey) => {
    setSort({
      key,
      dir: key === 'symbol' || key === 'recent' || key === 'stop' ? 'asc' : 'desc',
    });
  };

  /** The index the user last explicitly asked for; pending loads yield to it. */
  const intentRef = useRef<string | null>(null);

  const activateIndex = (key: string) => {
    if (restoreIndex.current && restoreIndex.current !== key) {
      restoreIndex.current = null;
    }
    intentRef.current = key;
    setIndexKey(key);
    setSelected(null);
    setMoreOpen(false);
  };

  /** Chained so a selection made while another load runs queues, not drops. */
  const loadQueue = useRef<Promise<void>>(Promise.resolve());

  const runLoadIndex = async (info: IndexInfo) => {
    const client = clientRef.current;
    if (!snapshot || !client) return;

    setLoadingKey(info.key);
    const started = now();

    // The user's latest explicit choice wins: apply the switch only if they
    // have not asked for a different index while this one was loading.
    const applySwitch = () => {
      if (intentRef.current !== info.key) return;
      setIndexKey(info.key);
    };

    try {
      const cached = await readCachedDataset(snapshot.version, info.key);
      if (cached) {
        await client.attach(cached);
        setDatasets((current) => upsertDataset(current, cached));
        applySwitch();
        setDataRevision((value) => value + 1);
      }

      try {
        const fresh = await fetchIndexDataset(info.key);
        if (fresh.version !== snapshot.version) {
          throw new Error('The snapshot changed while loading. Reload the page.');
        }
        await client.attach(fresh);
        setDatasets((current) => upsertDataset(current, fresh));
        applySwitch();
        setDataRevision((value) => value + 1);
        void writeCachedDataset(fresh);
        const partial = partialFreshness(fresh);
        setNotice(
          `${fresh.index.name} loaded · ${fresh.index.symbols.length} constituents, ` +
            `${Object.keys(fresh.data).length} supplementary symbols${
              cached ? ' (updated)' : ''
            }${partial ? ` · ${partial.fresh}% fresh` : ''}.`,
        );
      } catch (caught) {
        if (!cached) throw caught;
        setNotice(`Using cached ${info.name}; refresh failed.`);
      }
    } catch (caught) {
      setNotice(
        caught instanceof Error ? caught.message : `Could not load ${info.name}`,
      );
    } finally {
      since(`app:index-load:${info.slug}`, started);
      setLoadingKey(null);
    }
  };

  const loadIndex = (info: IndexInfo) => {
    if (loadingKey === info.key) return;
    // An explicit pick settles any pending restore of last session's index.
    if (restoreIndex.current && restoreIndex.current !== info.key) {
      restoreIndex.current = null;
    }
    setMoreOpen(false);
    setSelected(null);
    setNotice(null);
    intentRef.current = info.key;
    const run = loadQueue.current.then(() => runLoadIndex(info));
    loadQueue.current = run.catch(() => undefined);
    return run;
  };

  /**
   * Keep a non-primary index loaded without the user asking twice: the
   * remembered one on first paint, and the selected one after every snapshot
   * version bump (which invalidates its cached dataset).
   */
  const autoIndex = useRef<string | null>(null);
  useEffect(() => {
    if (!snapshot || !indexKey) return;
    const onPrimary = snapshot.indices.some((item) => item.key === indexKey);
    const target = onPrimary ? restoreIndex.current : indexKey;
    if (!target) return;
    if (snapshot.indices.some((item) => item.key === target)) {
      restoreIndex.current = null;
      return;
    }
    const info = snapshot.catalogue.find((item) => item.key === target);
    if (!info) {
      restoreIndex.current = null;
      return;
    }
    if (
      datasets.some(
        (item) => item.index.key === target && item.version === snapshot.version,
      )
    ) {
      return;
    }
    const stamp = `${snapshot.version}|${target}`;
    if (autoIndex.current === stamp) return;
    autoIndex.current = stamp;
    void loadIndex(info);
  }, [snapshot, indexKey, datasets]);

  const handleMoreSelect = (info: IndexInfo) => {
    if (loadedKeys.has(info.key)) {
      activateIndex(info.key);
      return;
    }
    void loadIndex(info);
  };

  /**
   * Jump to a symbol picked from the search panel. Symbols held by the index
   * on screen only need a scroll+flash; anything else switches to the first
   * index that holds it (preferring one already loaded) and then flashes.
   */
  const handleSearchSelect = (
    symbol: string,
    fromIndices: SymbolIndexRef[] = [],
  ) => {
    setSearchOpen(false);
    // The jump has happened, so a filter from the previous index would only
    // hide rows — reset it, along with any expanded index-chip lists.
    setQuery('');
    setExpandedSymbols(new Set());
    setFlash({ symbol, token: Date.now() });
    if (currentSymbols.has(symbol)) return;

    const target =
      fromIndices.find((ref) => loadedKeys.has(ref.key)) ?? fromIndices[0];
    if (!target) {
      setFlash(null);
      return;
    }
    if (loadedKeys.has(target.key)) {
      activateIndex(target.key);
      return;
    }
    const info = catalogue.find((item) => item.key === target.key);
    if (info) void loadIndex(info);
    else setFlash(null);
  };

  /**
   * Scroll to and flash the row for a search jump. The row may not exist yet
   * (the target index is still loading), so poll briefly, then give up.
   */
  useEffect(() => {
    if (!flash) return;
    const selector = `[data-symbol="${CSS.escape(flash.symbol)}"]`;
    const started = Date.now();
    const timer = window.setInterval(() => {
      const element = document.querySelector(selector);
      if (element) {
        window.clearInterval(timer);
        element.scrollIntoView({ block: 'center', behavior: 'smooth' });
        window.setTimeout(() => setFlash(null), 2400);
        return;
      }
      if (Date.now() - started > 8000) {
        window.clearInterval(timer);
        setFlash(null);
      }
    }, 250);
    return () => window.clearInterval(timer);
  }, [flash]);

  const indexPicker = (className: string) =>
    snapshot ? (
      <select
        className={className}
        aria-label="Index"
        title="Index"
        value={indexKey ?? ''}
        onChange={(event) => {
          const key = event.target.value;
          const loaded = snapshot.indices.find((item) => item.key === key);
          if (loaded) {
            activateIndex(key);
            return;
          }
          const info = catalogue.find((item) => item.key === key);
          if (info) handleMoreSelect(info);
        }}
      >
        {snapshot.indices.map((item) => (
          <option key={item.key} value={item.key}>
            {item.name} · {item.symbols.length}
          </option>
        ))}
        {datasets
          .filter(
            (dataset) =>
              !snapshot.indices.some(
                (item) => item.key === dataset.index.key,
              ),
          )
          .map((dataset) => (
            <option key={dataset.index.key} value={dataset.index.key}>
              {dataset.index.name} · {dataset.index.symbols.length}
            </option>
          ))}
        {pendingCatalogue.length > 0 && (
          <optgroup label="Load index">
            {pendingCatalogue.map((item) => (
              <option key={item.key} value={item.key}>
                {item.name}
              </option>
            ))}
          </optgroup>
        )}
      </select>
    ) : null;

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setNotice(null);
    // Result dates live outside the snapshot, so re-ask for them too.
    resultsAsked.current.clear();
    epsAsked.current.clear();
    deliveryAsked.current.clear();
    setResults({});
    setEps({});
    setDelivery({});
    const start = now();

    try {
      const ok = await triggerRefresh();
      if (!ok) {
        setNotice(
          import.meta.env.VITE_SNAPSHOT_URL
            ? 'Refresh failed on the server. Try again in a moment.'
            : 'Refresh endpoint unavailable here. Run “npm run backfill” to rebuild the local snapshot.',
        );
        return;
      }
      const fresh = await fetchSnapshot();
      applySnapshot(fresh, 'network');
      void writeCachedSnapshot(fresh);
      const serverVersion = await fetchServerVersion();
      const partial = partialFreshness(fresh);
      if (partial) {
        setNotice(
          `Snapshot rebuilt · ${partial.fresh}% refreshed` +
            (partial.carried > 0
              ? ` · ${partial.carried} carried from the previous run.`
              : '.'),
        );
      } else if (serverVersion) {
        setNotice(`Snapshot rebuilt · ${serverVersion}`);
      } else {
        setNotice('Snapshot rebuilt.');
      }
    } catch (caught) {
      setNotice(caught instanceof Error ? caught.message : 'Refresh failed');
    } finally {
      since('app:refresh-apply', start);
      setRefreshing(false);
    }
  };

  const refreshRef = useRef(handleRefresh);
  const refreshingRef = useRef(refreshing);
  useEffect(() => {
    refreshRef.current = handleRefresh;
    refreshingRef.current = refreshing;
  });

  /**
   * Pull down at the top of the page to refresh on phones, where the Refresh
   * button would only crowd the top bar.
   */
  useEffect(() => {
    const THRESHOLD = 64;
    const MAX = 96;
    let startY: number | null = null;
    let tracking = false;

    const setDistance = (value: number) => {
      pullValue.current = value;
      setPull(value);
    };

    const usable = () =>
      window.matchMedia('(max-width: 620px)').matches &&
      !refreshingRef.current &&
      window.scrollY <= 0 &&
      !document.querySelector('.drawer, .sheet-layer');

    const onStart = (event: TouchEvent) => {
      if (event.touches.length !== 1 || !usable()) return;
      startY = event.touches[0].clientY;
      tracking = true;
    };

    const onMove = (event: TouchEvent) => {
      if (!tracking || startY === null) return;
      const dy = event.touches[0].clientY - startY;
      if (dy <= 0) {
        setDistance(0);
        return;
      }
      if (window.scrollY > 0) {
        tracking = false;
        setDistance(0);
        return;
      }
      // Keep the page still while the indicator follows the finger.
      event.preventDefault();
      setDistance(Math.min(MAX, dy * 0.55));
    };

    const finish = () => {
      if (!tracking) return;
      tracking = false;
      startY = null;
      const distance = pullValue.current;
      setDistance(0);
      if (distance >= THRESHOLD) void refreshRef.current();
    };

    window.addEventListener('touchstart', onStart, { passive: true });
    window.addEventListener('touchmove', onMove, { passive: false });
    window.addEventListener('touchend', finish);
    window.addEventListener('touchcancel', finish);
    return () => {
      window.removeEventListener('touchstart', onStart);
      window.removeEventListener('touchmove', onMove);
      window.removeEventListener('touchend', finish);
      window.removeEventListener('touchcancel', finish);
    };
  }, []);

  return (
    <div className="app">
      {(pull > 0 || refreshing) && (
        <div className="pull" role="status" aria-live="polite">
          {refreshing ? (
            <span className="spinner" aria-hidden="true" />
          ) : (
            <span className="pull__arrow" aria-hidden="true">
              ↓
            </span>
          )}
          {refreshing
            ? 'Refreshing…'
            : pull >= 64
              ? 'Release to refresh'
              : 'Pull to refresh'}
        </div>
      )}

      <header className="topbar">
        <div className="topbar__row">
          <div className="brand">
            <span className="brand__mark" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none">
                <path
                  d="M3 16.5 8 11l4 3 5-8 4 3"
                  stroke="var(--up)"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <circle cx="8" cy="11" r="1.8" fill="var(--accent)" />
                <circle cx="17" cy="6" r="2.2" fill="var(--down)" />
              </svg>
            </span>
            <h1>Market structure</h1>
          </div>

          {indexPicker('topbar__index')}

          {snapshot && (
            <div className="tabs-wrap" ref={tabsWrapRef}>
              <nav className="tabs" aria-label="Index">
                {snapshot.indices.map((item) => (
                  <button
                    key={item.key}
                    className={`tab ${item.key === indexKey ? 'is-active' : ''}`}
                    onClick={() => activateIndex(item.key)}
                  >
                    <span>{item.name}</span>
                    <span className="tab__count">{item.symbols.length}</span>
                  </button>
                ))}
                {['NIFTY NEXT 50', 'NIFTY BANK'].map((key) => {
                  const dataset = datasets.find((d) => d.index.key === key);
                  const info = catalogue.find((i) => i.key === key);
                  if (!info) return null;
                  const isLoading = loadingKey === key;
                  return (
                    <button
                      key={key}
                      className={`tab ${key === indexKey ? 'is-active' : ''}`}
                      onClick={() => {
                        if (dataset) {
                          activateIndex(key);
                        } else {
                          void loadIndex(info);
                        }
                      }}
                      disabled={isLoading}
                    >
                      {isLoading ? <span className="spinner" /> : null}
                      <span>{info.name}</span>
                      <span className="tab__count">
                        {dataset ? dataset.index.symbols.length : ''}
                      </span>
                    </button>
                  );
                })}
                {datasets
                  .filter((d) => false)
                  .map((dataset) => (
                  <button
                    key={dataset.index.key}
                    className={`tab ${
                      dataset.index.key === indexKey ? 'is-active' : ''
                    }`}
                    onClick={() => activateIndex(dataset.index.key)}
                  >
                    <span>{dataset.index.name}</span>
                    <span className="tab__count">
                      {dataset.index.symbols.length}
                    </span>
                  </button>
                ))}
              </nav>

              {moreOpen && (
                <div className="more" role="dialog" aria-label="More indices">
                  <div className="more__head">
                    <input
                      type="search"
                      value={moreQuery}
                      autoFocus
                      placeholder="Search all NSE indices"
                      onChange={(event) => setMoreQuery(event.target.value)}
                    />
                    <span>{moreIndices.length}</span>
                  </div>
                  <ul className="more__list">
                    {moreIndices.map((item) => {
                      const loaded = loadedKeys.has(item.key);
                      const isLoading = loadingKey === item.key;
                      return (
                        <li key={item.key}>
                          <button
                            className={`more__item ${
                              item.key === indexKey ? 'is-active' : ''
                            }`}
                            onClick={() => handleMoreSelect(item)}
                            disabled={Boolean(loadingKey)}
                          >
                            <span className="more__name">{item.name}</span>
                            <span className="more__meta">
                              {item.fno ? <em>F&amp;O</em> : null}
                              {loaded ? (
                                <em className="is-loaded">loaded</em>
                              ) : null}
                              {isLoading ? <span className="spinner" /> : null}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                    {moreIndices.length === 0 && (
                      <li className="more__empty">No index matches.</li>
                    )}
                  </ul>
                </div>
              )}
            </div>
          )}

          <div className="topbar__right">
            {snapshot && (
              <div className="asof">
                <span
                  className={`marketdot ${market.open ? 'is-open' : ''}`}
                />
                <strong>{market.label}</strong>
                <span className="asof__meta">
                  {formatDate(snapshot.asOf)} ·{' '}
                  {provisional ? 'provisional' : 'EOD'}
                  {partial && (
                    <span className="asof__fresh">{partial.fresh}% fresh</span>
                  )}
                </span>
              </div>
            )}
            <button
              className="btn btn--ghost btn--theme"
              onClick={() =>
                setTheme((value) => (value === 'dark' ? 'light' : 'dark'))
              }
              aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
              title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
            >
              {theme === 'dark' ? (
                <svg
                  className="icon"
                  viewBox="0 0 16 16"
                  width="16"
                  height="16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.35"
                  strokeLinecap="round"
                  aria-hidden="true"
                >
                  <circle cx="8" cy="8" r="3.1" />
                  <path d="M8 1.4v1.3M8 13.3v1.3M1.4 8h1.3M13.3 8h1.3M3.3 3.3l.9.9M11.8 11.8l.9.9M12.7 3.3l-.9.9M4.2 11.8l-.9.9" />
                </svg>
              ) : (
                <svg
                  className="icon"
                  viewBox="0 0 16 16"
                  width="16"
                  height="16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.35"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M13.4 10.3A5.6 5.6 0 0 1 5.7 2.6a5.7 5.7 0 1 0 7.7 7.7Z" />
                </svg>
              )}
            </button>
            <button
              className="btn btn--ghost btn--deals-icon"
              onClick={() => {
                window.location.hash = '#/deals';
              }}
              title="Bulk and block deal disclosures"
              aria-label="Bulk and block deals"
            >
              <svg
                className="icon"
                viewBox="0 0 20 20"
                width="22"
                height="22"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="1.5" y="6" width="17" height="12" rx="2" />
                <path d="M6.5 6V4a3.5 3.5 0 0 1 7 0v2" />
                <path d="M9 12.4v-1.2a1 1 0 0 1 2 0v1.2" />
                <rect x="7.8" y="12.4" width="4.4" height="3.8" rx="0.8" />
                <circle cx="10" cy="14.3" r="0.45" />
              </svg>
            </button>
            <button
              className="btn btn--ghost btn--refresh"
              onClick={handleRefresh}
              disabled={refreshing || !snapshot}
            >
              {refreshing ? <span className="spinner" /> : null}
              {refreshing ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>
        </div>

        {snapshot && (
          <div className="topbar__row topbar__row--controls">
            <div className="controls">
              {indexPicker('controls__index')}

              <Dropdown
                className="controls__dropdown"
                label={
                  <>
                    <span>Screen</span>
                    <span className="controls__filters-sum" aria-hidden="true">
                      {method === 'fractal' ? 'Fractal' : 'ATR'} ·{' '}
                      {TIMEFRAME_LABEL[timeframe]} · {confirmation} candle
                      {confirmation === 2 ? 's' : ''}
                    </span>
                  </>
                }
              >
                <div className="dropdown__group">
                  <span className="dropdown__label">Direction</span>
                  <div
                    className="segmented"
                    role="group"
                    aria-label="Direction"
                  >
                    {(
                      [
                        ['all', 'All shifts'],
                        ['bullish', 'Bullish'],
                        ['bearish', 'Bearish'],
                      ] as const
                    ).map(([value, label]) => (
                      <button
                        key={value}
                        className={direction === value ? 'is-active' : ''}
                        onClick={() => setDirection(value)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="dropdown__group">
                  <span className="dropdown__label">Stage</span>
                  <div
                    className="segmented segmented--wrap"
                    role="group"
                    aria-label="Stage"
                  >
                    {(
                      [
                        ['all', 'All'],
                        [1, 'Basing'],
                        [2, 'Advancing'],
                        [3, 'Topping'],
                        [4, 'Declining'],
                      ] as const
                    ).map(([value, label]) => (
                      <button
                        key={value}
                        className={stageFilter === value ? 'is-active' : ''}
                        onClick={() => setStageFilter(value as Stage | 'all')}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="dropdown__group">
                  <span className="dropdown__label">Swing method</span>
                  <ChipGroup
                    className="dropdown__seg"
                    label="Swing method"
                    value={method}
                    onChange={setMethod}
                    options={METHOD_OPTIONS}
                  />
                </div>

                <div className="dropdown__group">
                  <span className="dropdown__label">Timeframe</span>
                  <ChipGroup
                    className="dropdown__seg"
                    label="Timeframe"
                    value={timeframe}
                    onChange={setTimeframe}
                    options={TIMEFRAME_OPTIONS}
                  />
                </div>

                <div className="dropdown__group">
                  <span className="dropdown__label">Confirmation</span>
                  <ChipGroup
                    className="dropdown__seg"
                    label="Confirmation"
                    value={confirmation}
                    onChange={setConfirmation}
                    options={CONFIRMATION_OPTIONS}
                  />
                </div>
              </Dropdown>

              <Dropdown
                className="controls__dropdown"
                label={
                  <>
                    <span>Sort</span>
                    <span className="controls__filters-sum" aria-hidden="true">
                      {SORT_SHORT[sort.key]} {sort.dir === 'asc' ? '↑' : '↓'}
                    </span>
                  </>
                }
              >
                <div className="dropdown__group">
                  <span className="dropdown__label">Sort by</span>
                  <div className="dropdown__options" role="group" aria-label="Sort">
                    {SORT_OPTIONS.map((option) => (
                      <button
                        key={option.key}
                        className={sort.key === option.key ? 'is-active' : ''}
                        onClick={() => handleSortSelect(option.key)}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="dropdown__group dropdown__group--row">
                  <span className="dropdown__label">Order</span>
                  <div
                    className="segmented"
                    role="group"
                    aria-label="Sort order"
                  >
                    <button
                      className={sort.dir === 'asc' ? 'is-active' : ''}
                      onClick={() =>
                        setSort((current) => ({ ...current, dir: 'asc' }))
                      }
                    >
                      Ascending ↑
                    </button>
                    <button
                      className={sort.dir === 'desc' ? 'is-active' : ''}
                      onClick={() =>
                        setSort((current) => ({ ...current, dir: 'desc' }))
                      }
                    >
                      Descending ↓
                    </button>
                  </div>
                </div>
              </Dropdown>

              <div className="controls__search-box">
                <input
                  className="controls__search"
                  type="search"
                  aria-label="Search"
                  title="Search"
                  value={query}
                  placeholder="Symbol or company"
                  autoComplete="off"
                  onChange={(event) => {
                    setQuery(event.target.value);
                    // Typing while already focused must reopen the panel:
                    // after a selection the input keeps focus, so onFocus
                    // alone would never fire again.
                    setSearchOpen(true);
                  }}
                  onFocus={() => setSearchOpen(true)}
                  onBlur={() => setSearchOpen(false)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      // Close just the panel, not the page behind it.
                      event.stopPropagation();
                      setSearchOpen(false);
                    }
                  }}
                />
                {searchOpen &&
                  query.trim().length > 0 &&
                  (searchMatches.length > 0 ||
                    crossMatches.length > 0 ||
                    lookupBusy) && (
                    <div
                      className="search-panel"
                      role="listbox"
                      aria-label="Search results"
                    >
                      {searchMatches.length > 0 && (
                        <>
                          <span className="search-panel__label">
                            In {index?.short ?? 'this index'}
                          </span>
                          {searchMatches.map((row) => (
                            <button
                              key={row.symbol}
                              type="button"
                              role="option"
                              aria-selected
                              className="search-panel__item"
                              onMouseDown={(event) => event.preventDefault()}
                              onClick={() => handleSearchSelect(row.symbol)}
                            >
                              <span className="search-panel__sym">
                                {row.symbol}
                              </span>
                              <span className="search-panel__name">
                                {row.name}
                              </span>
                            </button>
                          ))}
                        </>
                      )}
                      {(crossMatches.length > 0 || lookupBusy) && (
                        <>
                          <span className="search-panel__label">
                            {lookupBusy && crossMatches.length === 0
                              ? 'Other indices · searching…'
                              : 'Other indices'}
                          </span>
                          {crossMatches.map((result) => {
                            const showAll =
                              expandedSymbols.has(result.symbol) ||
                              result.indices.length <= 3;
                            return (
                              <div
                                key={result.symbol}
                                className="search-panel__item search-panel__item--multi"
                              >
                                <button
                                  type="button"
                                  className="search-panel__sym search-panel__symbtn"
                                  title={`Open ${result.symbol} in its first index`}
                                  onMouseDown={(event) => event.preventDefault()}
                                  onClick={() =>
                                    handleSearchSelect(
                                      result.symbol,
                                      result.indices,
                                    )
                                  }
                                >
                                  {result.symbol}
                                </button>
                                <span className="search-panel__chips">
                                  {(showAll
                                    ? result.indices
                                    : result.indices.slice(0, 3)
                                  ).map((ref) => (
                                    <button
                                      key={ref.key}
                                      type="button"
                                      className="search-panel__chip"
                                      title={`Open ${result.symbol} in ${ref.key}`}
                                      onMouseDown={(event) =>
                                        event.preventDefault()
                                      }
                                      onClick={() =>
                                        handleSearchSelect(result.symbol, [ref])
                                      }
                                    >
                                      {ref.short}
                                    </button>
                                  ))}
                                  {!showAll && (
                                    <button
                                      type="button"
                                      className="search-panel__chip search-panel__chip--more"
                                      title="Show every holding index"
                                      onMouseDown={(event) =>
                                        event.preventDefault()
                                      }
                                      onClick={() =>
                                        setExpandedSymbols((current) => {
                                          const next = new Set(current);
                                          next.add(result.symbol);
                                          return next;
                                        })
                                      }
                                    >
                                      +{result.indices.length - 3}
                                    </button>
                                  )}
                                </span>
                              </div>
                            );
                          })}
                        </>
                      )}
                      {lookup && lookup.coverage.loaded < lookup.coverage.total && (
                        <span className="search-panel__foot">
                          Index coverage warming up ·{' '}
                          {lookup.coverage.loaded}/{lookup.coverage.total}
                        </span>
                      )}
                    </div>
                  )}
              </div>
            </div>

            <div className="statline" aria-label="Index summary">
              <span>
                <strong className="up">{summary.bullish}</strong> bull
              </span>
              <span>
                <strong className="down">{summary.bearish}</strong> bear
              </span>
              <span>
                <strong>{summary.fresh}</strong> fresh
              </span>
              <span>
                median{' '}
                <strong>
                  {summary.medianBars === null
                    ? '—'
                    : `${summary.medianBars}b`}
                </strong>
              </span>
            </div>
          </div>
        )}
      </header>

      {booting && !snapshot && (
        <main className="boot">
          <div className="boot__card">
            <div className="boot__bars" aria-hidden="true">
              {Array.from({ length: 12 }).map((_, index) => (
                <span key={index} style={{ animationDelay: `${index * 60}ms` }} />
              ))}
            </div>
            <h2>Loading the NSE index catalogue</h2>
            <p>
              Fetching memberships and three years of daily candles for the first
              four indices.
            </p>
          </div>
        </main>
      )}

      {error && !snapshot && (
        <main className="boot">
          <div className="boot__card boot__card--error">
            <h2>Snapshot unavailable</h2>
            <p>{error}</p>
            <p className="muted">
              Generate the local snapshot with <code>npm run backfill</code>, then
              reload.
            </p>
            <button className="btn" onClick={() => location.reload()}>
              Retry
            </button>
          </div>
        </main>
      )}

      {snapshot && (
        <main className="shell">
          <section className="panel">
            {visibleRows.length === 0 ? (
              <div className="empty">
                {rows.length === 0 && direction === 'all' && stageFilter === 'all' && query === '' ? (
                  <>
                    <p>
                      No historical data for this index. NSE's historical feed is
                      currently unavailable, so only Nifty 50 has full history.
                    </p>
                    <p className="empty__hint">
                      Other indices will populate once the feed recovers.
                    </p>
                  </>
                ) : (
                  <>
                    <p>No stocks match the current filters.</p>
                    <button
                      className="btn btn--ghost"
                      onClick={() => {
                        setDirection('all');
                        setStageFilter('all');
                        setQuery('');
                      }}
                    >
                      Clear filters
                    </button>
                  </>
                )}
              </div>
            ) : (
              <Table
                rows={visibleRows}
                selected={selected}
                sort={sort}
                onSort={handleSort}
                onSelect={handleSelectSymbol}
                onChart={handleSelectChart}
                results={results}
                eps={eps}
                delivery={delivery}
                flashSymbol={flash?.symbol ?? null}
              />
            )}

            <footer className="panel__foot">
              <span>
                Detection: 3 years ·{' '}
                {method === 'fractal'
                  ? 'fractal k=2'
                  : 'ATR 14 · 2× zigzag'}{' '}
                · close beyond confirmed swing · 1 or 2 candle confirmation.
                Chart view: 6 months.
              </span>
              <span>
                Data: NSE charting API · raw OHLCV ·{' '}
                {formatDateTime(snapshot.generatedAt)}
                {partial && (
                  <>
                    {' '}
                    · {partial.fresh}% refreshed
                    {partial.carried > 0
                      ? ` · ${partial.carried} symbols carried from the previous run`
                      : ''}
                  </>
                )}
              </span>
              <span>
                52W is today’s close inside the year’s low–high; EPS is the
                latest quarter with its four-quarter trend; Qtr is the last
                filing date with that quarter’s end in brackets (a centre dot
                adds the next meeting once announced); DEL is seven sessions of
                delivered vs intraday volume; Vol is traded quantity for the
                selected timeframe. Stage is the 30-week cycle around the 150-day average
                (basing, advancing, topping, declining). Hover the cell
                for the stage the stock came from and how long it has held.
              </span>
            </footer>
          </section>

          <section className="notes">
            <div>
              <h3>How the ranking works</h3>
              <p>
                A shift is confirmed when a close crosses the latest confirmed{' '}
                {method === 'fractal'
                  ? 'fractal swing (k=2)'
                  : 'ATR zigzag swing (14, 2×)'}
                . With 2-candle confirmation, the level must be closed beyond
                twice, and only levels already confirmed at the first close
                count.
              </p>
            </div>
            <div>
              <h3>Reading the table</h3>
              <p>
                “Broken level” is the swing that failed; “close @ shift” is the
                confirming close. “Since shift” measures the move from that
                close to today. RS ranks the weighted 12-month return 1–99
                against the stocks in the selected index, and the caret beside
                it shows whether that rank rose or fell over the last quarter.
                R/S are the nearest unbroken swing high and low.
              </p>
            </div>
            <div>
              <h3>What it is not</h3>
              <p>
                Structure is a lens, not a signal. Recent listings with short
                history are labelled instead of ranked. Data is end-of-day and
                excludes intraday noise. Not investment advice.
              </p>
            </div>
          </section>

          <footer className="site-foot">
            <span>
              {snapshot.indices.length} primary indices · {datasets.length} of{' '}
              {catalogue.length} loaded · snapshot {snapshot.version}
            </span>
            <span className="site-foot__right">
              <span>
                Source: NSE charting API. Unlisted intraday moves are not included.
              </span>
              <button
                className="btn btn--ghost btn--backtest"
                onClick={() => {
                  setSelected(null);
                  setInspectTrade(null);
                  setBacktestOpen(true);
                }}
                disabled={!workerReady}
                title="Run the fractal vs ATR backtest"
              >
                Backtest
              </button>
            </span>
          </footer>
        </main>
      )}

      <DetailDrawer
        row={selectedRow}
        detail={detail}
        loading={detailLoading}
        theme={theme}
        focus={inspectTrade}
        startFull={chartOnly}
        client={clientRef.current}
        context={context}
        onClearFocus={() => setInspectTrade(null)}
        onClose={() => {
          setSelected(null);
          setChartOnly(false);
          setInspectTrade(null);
        }}
      />

      {researchSymbol && (
        <ResearchPage
          symbol={researchSymbol}
          row={rows.find((item) => item.symbol === researchSymbol) ?? null}
          onClose={() => {
            // Only rewrite the URL when the page came from its own hash route;
            // opened over the deals page it is plain state, so the deals route
            // stays intact for when the overlay closes.
            if (researchSymbolFromHash()) {
              window.history.replaceState(
                window.history.state,
                '',
                window.location.pathname + window.location.search,
              );
            }
            setResearchSymbol(null);
          }}
        />
      )}

       {dealsRoute.open && (
         <DealsPage
           symbol={dealsRoute.symbol}
           onResearch={(symbol) => setResearchSymbol(symbol)}
           onClose={() => {
             window.history.replaceState(
               window.history.state,
               '',
               window.location.pathname + window.location.search,
             );
             setDealsRoute({ open: false, symbol: null });
           }}
         />
       )}

      {snapshot && (
        <BacktestPanel
          open={backtestOpen}
          snapshot={snapshot}
          client={clientRef.current}
          workerReady={workerReady}
          provisional={provisional}
          ensureBars={ensureBars}
          onClose={() => setBacktestOpen(false)}
          onInspectTrade={handleInspectTrade}
        />
      )}

      <nav className="dock" aria-label="Table controls">
        <button
          className="dock__btn"
          onClick={() => setSheet('filters')}
          aria-haspopup="dialog"
          aria-expanded={sheet === 'filters'}
        >
          <span className="dock__label">Screen</span>
          <span className="dock__value">
            {method === 'fractal' ? 'Fractal' : 'ATR'} ·{' '}
            {TIMEFRAME_SHORT[timeframe]} · {confirmation}c
            {direction === 'all'
              ? ''
              : ` · ${direction === 'bullish' ? 'Bull' : 'Bear'}`}
          </span>
        </button>

        <button
          className="dock__btn"
          onClick={() => setSheet('sort')}
          aria-haspopup="dialog"
          aria-expanded={sheet === 'sort'}
        >
          <span className="dock__label">Sort</span>
          <span className="dock__value">
            {SORT_SHORT[sort.key]} {sort.dir === 'asc' ? '↑' : '↓'}
          </span>
        </button>
      </nav>

      {sheet && (
        <div className="sheet-layer" role="presentation">
          <button
            className="sheet-backdrop"
            aria-label={sheet === 'sort' ? 'Close sort' : 'Close filters'}
            onClick={() => setSheet(null)}
          />
          <section
            className="sheet"
            role="dialog"
            aria-modal="true"
            aria-label={sheet === 'sort' ? 'Sort' : 'Screen'}
          >
            <header className="sheet__head">
              <strong>{sheet === 'sort' ? 'Sort by' : 'Screen'}</strong>
              <button
                className="icon-btn"
                onClick={() => setSheet(null)}
                aria-label="Close"
              >
                ✕
              </button>
            </header>

            {sheet === 'sort' ? (
              <div className="sheet__options" role="group" aria-label="Sort">
                {SORT_OPTIONS.map((option) => (
                  <button
                    key={option.key}
                    className={sort.key === option.key ? 'is-active' : ''}
                    onClick={() => handleSortSelect(option.key)}
                  >
                    {option.label}
                    {sort.key === option.key
                      ? sort.dir === 'asc'
                        ? ' ↑'
                        : ' ↓'
                      : ''}
                  </button>
                ))}
              </div>
            ) : (
              <>
                <div className="sheet__group">
                  <span className="sheet__label">Swing method</span>
                  <ChipGroup
                    className="sheet__seg"
                    label="Swing method"
                    value={method}
                    onChange={setMethod}
                    options={METHOD_OPTIONS}
                  />
                </div>

                <div className="sheet__group">
                  <span className="sheet__label">Timeframe</span>
                  <ChipGroup
                    className="sheet__seg"
                    label="Timeframe"
                    value={timeframe}
                    onChange={setTimeframe}
                    options={TIMEFRAME_OPTIONS}
                  />
                </div>

                <div className="sheet__group">
                  <span className="sheet__label">Confirmation</span>
                  <ChipGroup
                    className="sheet__seg"
                    label="Confirmation"
                    value={confirmation}
                    onChange={setConfirmation}
                    options={CONFIRMATION_OPTIONS}
                  />
                </div>

                <div className="sheet__group">
                  <span className="sheet__label">Direction</span>
                  <div
                    className="segmented sheet__seg"
                    role="group"
                    aria-label="Direction"
                  >
                    {(
                      [
                        ['all', 'All shifts'],
                        ['bullish', 'Bullish'],
                        ['bearish', 'Bearish'],
                      ] as const
                    ).map(([value, label]) => (
                      <button
                        key={value}
                        className={direction === value ? 'is-active' : ''}
                        onClick={() => setDirection(value)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="sheet__group">
                  <span className="sheet__label">Stage</span>
                  <div
                    className="segmented sheet__seg sheet__seg--wrap"
                    role="group"
                    aria-label="Stage"
                  >
                    {(
                      [
                        ['all', 'All'],
                        [1, 'Basing'],
                        [2, 'Advancing'],
                        [3, 'Topping'],
                        [4, 'Declining'],
                      ] as const
                    ).map(([value, label]) => (
                      <button
                        key={value}
                        className={stageFilter === value ? 'is-active' : ''}
                        onClick={() => setStageFilter(value as Stage | 'all')}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="sheet__group sheet__sort">
                  <span className="sheet__label">Sort by</span>
                  <div className="sheet__options" role="group" aria-label="Sort">
                    {SORT_OPTIONS.map((option) => (
                      <button
                        key={option.key}
                        className={sort.key === option.key ? 'is-active' : ''}
                        onClick={() => handleSortSelect(option.key)}
                      >
                        {option.label}
                        {sort.key === option.key
                          ? sort.dir === 'asc'
                            ? ' ↑'
                            : ' ↓'
                          : ''}
                      </button>
                    ))}
                  </div>
                </div>
              </>
            )}

            <button
              className="btn btn--primary sheet__done"
              onClick={() => setSheet(null)}
            >
              Done
            </button>
          </section>
        </div>
      )}

      {notice && (
        <div className="toast" role="status">
          {notice}
        </div>
      )}

      <PerfOverlay />
    </div>
  );
}
