import { aggregate } from './aggregate.js';
import { computeStructure } from './mss.js';
import { findPivots } from './pivots.js';
import { computeStage } from './stage.js';
import { ATR_PERIOD, EXTERNAL_ATR_MULTIPLE, findZigzagPivots } from './swings.js';
import type {
  AnalysisContext,
  Bar,
  BarTuple,
  Confirmation,
  Detail,
  Direction,
  Row,
  RowStatus,
  SnapshotSymbol,
  Stage,
  SwingMethod,
  Timeframe,
} from './types';

/** Below this many bars in the selected timeframe a ranking is meaningless. */
export const MIN_BARS = 30;

const SPARK_POINTS: Record<Timeframe, number> = {
  day: 40,
  week: 26,
  month: 12,
};

export function tuplesToBars(tuples: BarTuple[]): Bar[] {
  return tuples.map(([d, o, h, l, c, v]) => ({ d, o, h, l, c, v }));
}

export type Analysis = {
  row: Row;
  detail: Detail;
};

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Trading days in a quarter, the step IBD uses to weight the 12-month return. */
const RS_QUARTER = 63;

/**
 * Weighted 12-month return ending at `end`: the latest quarter counts double
 * (40/20/20/20), the convention behind IBD's RS Rating. Measuring from an
 * explicit end bar also gives the same score one quarter ago, which is what
 * the trend arrow compares against.
 */
function relativeStrengthScoreAt(bars: Bar[], end: number): number | null {
  if (end < RS_QUARTER * 4) return null;
  const closeAt = (back: number) => bars[end - back].c;
  const closes = [
    closeAt(0),
    closeAt(RS_QUARTER),
    closeAt(RS_QUARTER * 2),
    closeAt(RS_QUARTER * 3),
    closeAt(RS_QUARTER * 4),
  ];
  if (closes.some((close) => !(close > 0))) return null;
  const score =
    0.4 * (closes[0] / closes[1] - 1) +
    0.2 * (closes[1] / closes[2] - 1) +
    0.2 * (closes[2] / closes[3] - 1) +
    0.2 * (closes[3] / closes[4] - 1);
  return round(score * 100, 2);
}

/**
 * Relative strength score for the latest bar.
 *
 * Always measured on daily bars, whatever timeframe the table is showing, so
 * the number stays put when the view switches to weekly or monthly.
 */
export function relativeStrengthScore(bars: Bar[]): number | null {
  return relativeStrengthScoreAt(bars, bars.length - 1);
}

/**
 * Percentile rank spread over 1–99. Ties share the lower rank so a cluster of
 * identical scores does not fake a spread; the weakest name still gets 1.
 */
function percentileRatings(
  scored: { row: Row; score: number }[],
): Map<Row, number> {
  const ratings = new Map<Row, number>();
  const sorted = [...scored].sort((a, b) => a.score - b.score);
  let index = 0;
  while (index < sorted.length) {
    let next = index;
    while (next < sorted.length && sorted[next].score === sorted[index].score) {
      next += 1;
    }
    const ratio = sorted.length === 1 ? 0.5 : index / (sorted.length - 1);
    const rating = Math.min(99, Math.max(1, Math.round(ratio * 98) + 1));
    for (let i = index; i < next; i += 1) ratings.set(sorted[i].row, rating);
    index = next;
  }
  return ratings;
}

/**
 * Fill rsScore/rsRating/rsExcess/rsTrend for a whole index in one pass. The
 * rating is a percentile inside this index only, so the same stock can rate
 * differently against the Nifty 50 and the smallcap 250. Symbols without a full
 * year of bars are left out of the ranking and keep a null rating.
 *
 * rsTrend is the change in that percentile over the last quarter: the same
 * weighting applied to bars that ended 63 sessions ago, ranked against the
 * same index. It answers "is this leadership improving or fading", which the
 * level alone cannot.
 */
export function applyRelativeStrength(
  rows: Row[],
  barsFor: (symbol: string) => Bar[],
): void {
  const current: { row: Row; score: number }[] = [];
  const prior: { row: Row; score: number }[] = [];

  for (const row of rows) {
    const bars = barsFor(row.symbol);
    const score = relativeStrengthScore(bars);
    row.rsScore = score;
    if (score !== null) current.push({ row, score });

    const before = relativeStrengthScoreAt(bars, bars.length - 1 - RS_QUARTER);
    if (before !== null) prior.push({ row, score: before });
  }
  if (current.length === 0) return;

  const mean =
    current.reduce((sum, item) => sum + item.score, 0) / current.length;
  for (const item of current) {
    item.row.rsExcess = round(item.score - mean, 2);
  }

  const ratings = percentileRatings(current);
  for (const [row, rating] of ratings) row.rsRating = rating;

  const previous = percentileRatings(prior);
  for (const [row, rating] of previous) {
    const now = row.rsRating;
    if (now !== null) row.rsTrend = now - rating;
  }
}

/**
 * One pass per symbol: aggregate, detect structure over the full history, then
 * build the table row and the drawer detail from the same series.
 */
export function analyse(
  symbol: string,
  meta: SnapshotSymbol,
  timeframe: Timeframe,
  confirmation: Confirmation,
  method: SwingMethod,
  context: AnalysisContext,
  dailyBars?: Bar[],
): Analysis {
  const daily = dailyBars ?? tuplesToBars(meta.bars);
  const bars = aggregate(daily, timeframe);
  const detectionBars = context.provisional ? bars.slice(0, -1) : bars;
  const pivots =
    method === 'fractal'
      ? findPivots(detectionBars, 2)
      : findZigzagPivots(
          detectionBars,
          EXTERNAL_ATR_MULTIPLE,
          ATR_PERIOD,
        );
  const structure = computeStructure(bars, {
    confirmation,
    dropLast: context.provisional,
    pivots,
  });

  const last = bars.length ? bars[bars.length - 1] : null;
  const prev = bars.length > 1 ? bars[bars.length - 2] : null;
  const close = last?.c ?? 0;
  const changePct = last && prev ? round((close / prev.c - 1) * 100) : null;
  const event = structure.lastEvent;
  const barsSince = structure.barsSince;
  const sincePct =
    event && event.close > 0 ? round((close / event.close - 1) * 100) : null;
  const lastDate = last?.d ?? '';
  const status: RowStatus =
    bars.length < MIN_BARS
      ? 'insufficient'
      : lastDate < context.asOf
        ? 'stale'
        : 'ok';
  const spark = bars
    .slice(-SPARK_POINTS[timeframe])
    .map((bar) => round(bar.c, 2));
  // Same window as the price spark, so the volume trend follows the selected
  // timeframe (weekly/monthly bars carry summed volume).
  const volumeSpark = bars
    .slice(-SPARK_POINTS[timeframe])
    .map((bar) => Math.round(bar.v));

  /**
   * 52-week range. Filter by date rather than bar count so this stays correct
   * for daily, weekly and monthly series.
   */
  const yearBars = (() => {
    if (!lastDate) return bars;
    const end = Date.parse(`${lastDate}T00:00:00Z`);
    if (Number.isNaN(end)) return bars;
    const from = new Date(end - 365 * 86_400_000).toISOString().slice(0, 10);
    const within = bars.filter((bar) => bar.d >= from);
    return within.length ? within : bars;
  })();
  let high52: number | null = null;
  let low52: number | null = null;
  for (const bar of yearBars) {
    if (high52 === null || bar.h > high52) high52 = bar.h;
    if (low52 === null || bar.l < low52) low52 = bar.l;
  }
  const rangePos =
    high52 !== null && low52 !== null && high52 > low52
      ? Math.min(1, Math.max(0, (close - low52) / (high52 - low52)))
      : null;
  const offHighPct =
    high52 !== null && high52 > 0 ? round((close / high52 - 1) * 100) : null;

  const row: Row = {
    symbol,
    name: meta.name,
    industry: meta.industry,
    close: round(close, 2),
    changePct,
    direction: event?.direction ?? null,
    barsSince,
    eventDate: event?.date ?? null,
    eventClose: event ? round(event.close, 2) : null,
    level: event ? round(event.level, 2) : null,
    stopLevel:
      event && event.stopLevel !== null ? round(event.stopLevel, 2) : null,
    stopDate: event?.stopDate ?? null,
    breakoutPct: event ? round(event.breakoutPct, 2) : null,
    sincePct,
    trend: structure.trend,
    activeHigh: structure.activeHigh,
    activeLow: structure.activeLow,
    spark,
    volumeSpark,
    timeframe,
    high52: high52 !== null ? round(high52, 2) : null,
    low52: low52 !== null ? round(low52, 2) : null,
    rangePos: rangePos !== null ? round(rangePos, 4) : null,
    offHighPct,
    // Relative strength is ranked across the index, so analyse() leaves it
    // empty; applyRelativeStrength() fills these in one pass over the rows.
    rsScore: null,
    rsRating: null,
    rsExcess: null,
    rsTrend: null,
    stage: computeStage(daily),
    barCount: bars.length,
    lastDate,
    provisional: context.provisional && lastDate === context.today,
    status,
  };

  const detail: Detail = {
    symbol,
    name: meta.name,
    industry: meta.industry,
    timeframe,
    confirmation,
    method,
    bars,
    events: structure.events,
    pivots: structure.pivots,
    activeHigh: structure.activeHigh,
    activeLow: structure.activeLow,
    lastEvent: event,
    barsSince,
    close: round(close, 2),
    changePct,
    provisional: row.provisional,
  };

  return { row, detail };
}

export type SortKey =
  | 'recent'
  | 'symbol'
  | 'change'
  | 'since'
  | 'close'
  | 'rs'
  | 'stage'
  | 'direction'
  | 'stop';

/**
 * Stop for the last MSS shift: the swing low for a bullish flip, the swing
 * high for a bearish flip. The level is frozen at the event and does not trail.
 * `pct` measures the current CMP's distance from it as a percentage of CMP;
 * positive means price still has room, negative means it is already beyond.
 */
export function activeStop(
  row: Row,
): { level: number; pct: number; breached: boolean } | null {
  const level = row.stopLevel;
  if (
    row.direction === null ||
    level === null ||
    level === undefined ||
    !(level > 0) ||
    !(row.close > 0)
  ) {
    return null;
  }
  const pct =
    row.direction === 'bearish'
      ? ((level - row.close) / row.close) * 100
      : ((row.close - level) / row.close) * 100;
  return { level, pct, breached: pct < 0 };
}

/** Just the stop distance, for sorting. */
export function distanceToStop(row: Row): number | null {
  return activeStop(row)?.pct ?? null;
}

export function sortRows(rows: Row[], key: SortKey, direction: 'asc' | 'desc'): Row[] {
  const factor = direction === 'asc' ? 1 : -1;
  const copy = [...rows];

  copy.sort((a, b) => {
    if (key === 'symbol') return a.symbol.localeCompare(b.symbol) * factor;
    if (key === 'direction') {
      // bullish = +1, bearish = -1, null = 0
      const rank = (r: Row) =>
        r.direction === 'bullish' ? 1 : r.direction === 'bearish' ? -1 : 0;
      return (rank(a) - rank(b)) * factor || a.symbol.localeCompare(b.symbol);
    }
    if (key === 'stop') {
      const aVal = distanceToStop(a);
      const bVal = distanceToStop(b);
      if (aVal === null && bVal === null) return a.symbol.localeCompare(b.symbol);
      if (aVal === null) return 1;
      if (bVal === null) return -1;
      return (aVal - bVal) * factor || a.symbol.localeCompare(b.symbol);
    }
    if (key === 'recent') {
      // Symbols without a confirmed shift always stay at the bottom.
      const aMissing = a.status === 'insufficient' || a.barsSince === null;
      const bMissing = b.status === 'insufficient' || b.barsSince === null;
      if (aMissing && bMissing) return a.symbol.localeCompare(b.symbol);
      if (aMissing) return 1;
      if (bMissing) return -1;
      return (
        ((a.barsSince as number) - (b.barsSince as number)) * factor ||
        a.symbol.localeCompare(b.symbol)
      );
    }
if (key === 'since') {
      const aligned = (r: Row) =>
        r.sincePct === null ? null : r.direction === 'bullish' ? r.sincePct : -r.sincePct;
      const aVal = aligned(a);
      const bVal = aligned(b);
      const aMissing = aVal === null;
      const bMissing = bVal === null;
      if (aMissing && bMissing) return a.symbol.localeCompare(b.symbol);
      if (aMissing) return 1;
      if (bMissing) return -1;
      return (aVal! - bVal!) * factor || a.symbol.localeCompare(b.symbol);
    }
    if (key === 'stage') {
      // Numeric order: ascending walks basing → declining, descending puts markdown first.
      const aVal = a.stage?.current ?? null;
      const bVal = b.stage?.current ?? null;
      if (aVal === null && bVal === null) return a.symbol.localeCompare(b.symbol);
      if (aVal === null) return 1;
      if (bVal === null) return -1;
      return (aVal - bVal) * factor || a.symbol.localeCompare(b.symbol);
    }
    if (key === 'rs') {
      const aVal = a.rsRating;
      const bVal = b.rsRating;
      if (aVal === null && bVal === null) return a.symbol.localeCompare(b.symbol);
      if (aVal === null) return 1;
      if (bVal === null) return -1;
      return (aVal - bVal) * factor || a.symbol.localeCompare(b.symbol);
    }
    const field = key === 'change' ? 'changePct' : 'close';
    const aValue = a[field] ?? (factor === 1 ? Infinity : -Infinity);
    const bValue = b[field] ?? (factor === 1 ? Infinity : -Infinity);
    return (aValue - bValue) * factor || a.symbol.localeCompare(b.symbol);
  });

  return copy;
}

export function filterRows(
  rows: Row[],
  options: { direction?: Direction | 'all'; stage?: Stage | 'all'; query?: string },
): Row[] {
  const query = (options.query ?? '').trim().toUpperCase();
  const direction = options.direction ?? 'all';
  const stage = options.stage ?? 'all';

  return rows.filter((row) => {
    if (direction !== 'all' && row.direction !== direction) return false;
    if (stage !== 'all' && row.stage?.current !== stage) return false;
    if (!query) return true;
    return (
      row.symbol.includes(query) ||
      row.name.toUpperCase().includes(query) ||
      row.industry.toUpperCase().includes(query)
    );
  });
}

export function summarise(rows: Row[]): {
  bullish: number;
  bearish: number;
  fresh: number;
  medianBars: number | null;
} {
  let bullish = 0;
  let bearish = 0;
  let fresh = 0;
  const ages: number[] = [];

  for (const row of rows) {
    if (row.direction === 'bullish') bullish += 1;
    if (row.direction === 'bearish') bearish += 1;
    if (row.barsSince !== null) {
      ages.push(row.barsSince);
      if (row.barsSince <= 5) fresh += 1;
    }
  }

  ages.sort((a, b) => a - b);
  const medianBars = ages.length
    ? ages[Math.floor(ages.length / 2)]
    : null;

  return { bullish, bearish, fresh, medianBars };
}
