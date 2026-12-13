import type { Bar, Direction, Stage, StageInfo } from './types';

/**
 * Weinstein stage analysis on daily bars.
 *
 *   basing        price around a flattening 150-day line after a decline
 *   advancing     price above a rising 150-day line
 *   topping       price loses the line while it is still flat or rising
 *   declining     price below a falling 150-day line
 *
 * The prior stage decides the ambiguous band around the line, which is what
 * gives a top real time in topping instead of jumping from advancing to
 * declining in one print.
 * A stage is only committed after a few bars of agreement, so a single close
 * through the line cannot relabel a stock.
 */

const MA_PERIOD = 150;
/** 22 sessions ~ one month; the slope window Weinstein uses for direction. */
const SLOPE_PERIOD = 22;
/** A line moving less than this over a month counts as flat. */
const RISE_PCT = 1;
const FALL_PCT = -1;
/** Price must clear the line by this much before the stage changes. */
const BUFFER_PCT = 2;
/** Bars of agreement before a transition (declines confirm faster). */
const CONFIRM = 3;
const CONFIRM_DECLINE = 2;
/** A close this far below the line is a breakdown, not a top in progress. */
const HARD_BREAK_PCT = -10;

/** Daily bars needed before the first stage can be assigned. */
export const STAGE_MIN_BARS = MA_PERIOD + SLOPE_PERIOD;

export const STAGE_NAMES: Record<Stage, string> = {
  1: 'Basing',
  2: 'Advancing',
  3: 'Topping',
  4: 'Declining',
};

/** What the stage means for a position, independent of the MSS trigger. */
export const STAGE_HINT: Record<Stage, string> = {
  1: 'No primary trend: price is working around a flat 150-day line after a decline. Wait for the advancing stage to confirm demand, or a decline if the base gives way.',
  2: 'Price is above a rising 150-day line. Pullbacks into it are demand; a bearish MSS inside an advance is usually a pullback, not a short.',
  3: 'The advance has stalled and price has lost the 150-day line while it is still flat or rising. Failed breakouts and bearish MSSs here are the first short candidates; longs should tighten.',
  4: 'Price is below a falling 150-day line. Rallies into it are supply; a bearish MSS here is aligned with the primary trend.',
};

function smaSeries(closes: number[]): (number | null)[] {
  const out: (number | null)[] = new Array(closes.length).fill(null);
  let sum = 0;
  for (let i = 0; i < closes.length; i += 1) {
    sum += closes[i];
    if (i >= MA_PERIOD) sum -= closes[i - MA_PERIOD];
    if (i >= MA_PERIOD - 1) out[i] = sum / MA_PERIOD;
  }
  return out;
}

function nextStage(
  close: number,
  ma: number,
  slope: number,
  current: Stage | null,
): Stage {
  if (current === null) return close >= ma ? 2 : 1;

  if (close < ma * (1 + HARD_BREAK_PCT / 100)) return 4;

  const above = close > ma * (1 + BUFFER_PCT / 100);
  const below = close < ma * (1 - BUFFER_PCT / 100);

  if (current === 2 || current === 3) {
    if (below) return slope <= FALL_PCT ? 4 : 3;
    if (above && slope >= 0) return 2;
    return current;
  }

  // Stage 1 or 4: the line has to turn before a new trend exists.
  if (above) return slope >= RISE_PCT ? 2 : 1;
  if (below && slope <= FALL_PCT) return 4;
  return current;
}

/**
 * Classify the whole series once and report the latest stage plus the
 * transition into it. Always call with daily bars: the stage is a primary
 * trend read and must not move when the table switches to weekly or monthly.
 */
export function computeStage(bars: Bar[]): StageInfo | null {
  if (bars.length < STAGE_MIN_BARS) return null;

  const closes = bars.map((bar) => bar.c);
  const sma = smaSeries(closes);
  const history: { idx: number; stage: Stage }[] = [];
  let current: Stage | null = null;
  let candidate: Stage | null = null;
  let streak = 0;

  for (let i = MA_PERIOD + SLOPE_PERIOD - 1; i < bars.length; i += 1) {
    const ma = sma[i] as number;
    const slope = ((ma / (sma[i - SLOPE_PERIOD] as number)) - 1) * 100;
    const raw = nextStage(closes[i], ma, slope, current);

    if (current === null) {
      current = raw;
      history.push({ idx: i, stage: raw });
      continue;
    }
    if (raw === current) {
      candidate = null;
      streak = 0;
    } else if (raw === candidate) {
      streak += 1;
    } else {
      candidate = raw;
      streak = 1;
    }

    const needed = raw === 4 ? CONFIRM_DECLINE : CONFIRM;
    if (streak >= needed) {
      current = raw;
      history.push({ idx: i, stage: raw });
      candidate = null;
      streak = 0;
    }
  }

  const last = history[history.length - 1];
  if (!last) return null;
  const previous = history.length > 1 ? history[history.length - 2] : null;

  const lastIdx = bars.length - 1;
  const ma = sma[lastIdx] as number;
  const slope =
    ((ma / (sma[lastIdx - SLOPE_PERIOD] as number)) - 1) * 100;

  return {
    current: last.stage,
    previous: previous?.stage ?? null,
    since: bars[last.idx].d,
    sessions: lastIdx - last.idx,
    previousSessions: previous ? last.idx - previous.idx : null,
    slopePct: Math.round(slope * 10) / 10,
    distancePct: Math.round((closes[lastIdx] / ma - 1) * 1000) / 10,
  };
}

/** "3 wks" / "5 bars" / "4 mo" for the duration line. */
export function stageAge(sessions: number): string {
  const bars = Math.max(1, sessions);
  if (bars < 5) return `${bars} bar${bars === 1 ? '' : 's'}`;
  const weeks = Math.round(bars / 5);
  if (weeks < 9) return `${weeks} wks`;
  return `${Math.round(bars / 21)} mo`;
}

/**
 * The one-line read for a stock: stage regime plus the structure shift it
 * currently carries. This is what keeps a bearish pill honest — a short while
 * advancing is counter-trend; the same pill while declining is with the
 * primary trend.
 */
export function stageRead(stage: Stage, direction: Direction | null): string {
  if (stage === 2) {
    if (direction === 'bearish') return 'Pullback in an uptrend — not a short.';
    if (direction === 'bullish') return 'Trend-aligned long.';
    return 'Primary uptrend.';
  }
  if (stage === 4) {
    if (direction === 'bearish') return 'Trend-aligned short.';
    if (direction === 'bullish') return 'Counter-trend bounce.';
    return 'Primary downtrend.';
  }
  if (stage === 3) {
    if (direction === 'bearish') return 'Topping breakdown — short setup.';
    if (direction === 'bullish') return 'Late stage: tighten stops.';
    return 'Topping: the advance has stalled.';
  }
  if (direction === 'bearish') return 'Base breakdown risk.';
  if (direction === 'bullish') return 'Base breakout attempt.';
  return 'No primary trend yet.';
}
