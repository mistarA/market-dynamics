import type { Bar, BarTuple } from './types';

/**
 * Ratios between the ex-date open and the previous close for a one-day price
 * reset. A 1:2 split, a 1:1 bonus and a 10:5 split all land on 0.5; the list
 * also covers the common 2:5, 3:5 and 2:3 actions and the rare reverse split.
 */
const ACTION_RATIOS = [
  1 / 10,
  1 / 8,
  1 / 6,
  1 / 5,
  1 / 4,
  1 / 3,
  2 / 5,
  1 / 2,
  3 / 5,
  2 / 3,
  3 / 4,
  4 / 3,
  3 / 2,
  2,
  3,
  4,
  5,
  10,
];

/** Max distance between the ex-date open ratio and a known action ratio. */
const TOLERANCE = 0.015;

function detect(
  length: number,
  openAt: (index: number) => number,
  closeAt: (index: number) => number,
): Map<number, number> {
  const events = new Map<number, number>();
  for (let i = 1; i < length; i += 1) {
    const previous = closeAt(i - 1);
    const open = openAt(i);
    if (!(previous > 0) || !(open > 0)) continue;
    const ratio = open / previous;
    let best: number | null = null;
    let bestError = Number.POSITIVE_INFINITY;
    for (const factor of ACTION_RATIOS) {
      const error = Math.abs(ratio - factor) / factor;
      if (error < bestError) {
        bestError = error;
        best = factor;
      }
    }
    if (best !== null && bestError <= TOLERANCE) events.set(i, best);
  }
  return events;
}

/**
 * Factor for each bar: the product of every action that happened after it.
 * Bars on or after an event stay unchanged; older bars are rescaled.
 */
function scaleFactors(length: number, events: Map<number, number>): number[] {
  const factors = new Array<number>(length).fill(1);
  let cumulative = 1;
  for (let i = length - 1; i >= 0; i -= 1) {
    factors[i] = cumulative;
    const event = events.get(i);
    if (event !== undefined) cumulative *= event;
  }
  return factors;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Rescale history before each split, bonus or similar one-day action so the
 * series is continuous at today's price scale. Prices are multiplied by the
 * action ratio and volume is divided by it, keeping the share count comparable.
 * Running this on every ingest is idempotent: once the gap is gone it is no
 * longer detected.
 */
export function adjustBars(bars: Bar[]): Bar[] {
  if (bars.length < 2) return bars;
  const events = detect(
    bars.length,
    (index) => bars[index].o,
    (index) => bars[index].c,
  );
  if (events.size === 0) return bars;
  const factors = scaleFactors(bars.length, events);
  return bars.map((bar, index) => {
    const factor = factors[index];
    if (factor === 1) return bar;
    return {
      ...bar,
      o: round2(bar.o * factor),
      h: round2(bar.h * factor),
      l: round2(bar.l * factor),
      c: round2(bar.c * factor),
      v: Math.round(bar.v / factor),
    };
  });
}

/** Tuple variant used by the snapshot/bhavcopy stores. */
export function adjustTuples(rows: BarTuple[]): BarTuple[] {
  if (rows.length < 2) return rows;
  const events = detect(
    rows.length,
    (index) => rows[index][1],
    (index) => rows[index][4],
  );
  if (events.size === 0) return rows;
  const factors = scaleFactors(rows.length, events);
  return rows.map((row, index) => {
    const factor = factors[index];
    if (factor === 1) return row;
    return [
      row[0],
      round2(row[1] * factor),
      round2(row[2] * factor),
      round2(row[3] * factor),
      round2(row[4] * factor),
      Math.round(row[5] / factor),
    ];
  });
}
