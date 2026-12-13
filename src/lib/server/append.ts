import { versionFor } from '../buildSnapshot.js';
import { adjustTuples } from '../adjust.js';
import { analyse, applyRelativeStrength, tuplesToBars } from '../rank.js';
import { istMarketState } from '../date.js';
import type { AnalysisContext, Row, Snapshot, SnapshotSymbol } from '../types.js';
import { readBhavcopyDay, sessionLabels, type BhavcopyDay } from './bhavcopy.js';

/**
 * Append sessions the charting API failed to return.
 *
 * NSE's historical endpoint is currently answering `{"status":true,"data":[]}`
 * for every symbol, which leaves the published snapshot behind. The daily
 * bhavcopy archive still works and carries OHLCV for the whole exchange, so a
 * refresh can move forward one session at a time without rebuilding history.
 *
 * Batches are capped and processed oldest-first, so a long outage converges
 * over several runs: each publish advances `asOf`, and the next run continues
 * from there. Nothing is ever fetched twice.
 */

/** Sessions appended per run; keeps a refresh inside the function limit. */
const MAX_SESSIONS = 12;

/**
 * Collect bhavcopy sessions newer than `previousAsOf`, up to `maxSessions`.
 * Oldest first, capped, so a single run stays inside the function limit.
 */
export async function collectSessions(
  previousAsOf: string,
  today: string,
  maxSessions: number = MAX_SESSIONS,
): Promise<{ sessions: string[]; byDate: Map<string, BhavcopyDay> }> {
  const byDate = new Map<string, BhavcopyDay>();
  if (today <= previousAsOf) return { sessions: [], byDate };

  const labels = sessionLabels(nextDay(previousAsOf), today);
  for (const label of labels) {
    if (byDate.size >= maxSessions) break;
    const day = await readBhavcopyDay(label).catch(() => null);
    if (!day) {
      const dd = label.slice(0, 2);
      const mm = label.slice(2, 4);
      const yyyy = label.slice(4, 8);
      const dow = new Date(`${yyyy}-${mm}-${dd}T00:00:00Z`).getUTCDay();
      if (dow === 0 || dow === 6) continue;
      break;
    }
    if (day.date <= previousAsOf) continue;
    byDate.set(day.date, day);
  }

  return { sessions: [...byDate.keys()].sort(), byDate };
}
/** Bars older than this are dropped, matching the 3-year build window. */
const HISTORY_DAYS = 3 * 365;
const DAY_MS = 86_400_000;

export type AppendResult = {
  snapshot: Snapshot;
  /** Sessions appended, oldest first. */
  sessions: string[];
  /** Symbols whose last bar is the newest appended session. */
  covered: number;
  total: number;
};

function nextDay(iso: string): string {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + DAY_MS)
    .toISOString()
    .slice(0, 10);
}

/**
 * Returns null when there is nothing newer to add: the snapshot is current, or
 * the archive has no usable session after `asOf`.
 */
export async function appendFromBhavcopy(
  previous: Snapshot,
  options: { today?: string; maxSessions?: number } = {},
): Promise<AppendResult | null> {
  if (!previous?.asOf) return null;

  const today = options.today ?? istMarketState().today;
  if (today <= previous.asOf) return null;

  const { sessions, byDate } = await collectSessions(
    previous.asOf,
    today,
    options.maxSessions,
  );
  if (sessions.length === 0) return null;

  const newest = sessions[sessions.length - 1];
  const cutoff = new Date(Date.parse(`${newest}T00:00:00Z`) - HISTORY_DAYS * DAY_MS)
    .toISOString()
    .slice(0, 10);

  const symbols: Record<string, SnapshotSymbol> = {};
  let covered = 0;

  for (const [ticker, meta] of Object.entries(previous.symbols)) {
    const bars = meta.bars.filter((bar) => bar[0] >= cutoff);
    for (const session of sessions) {
      const bar = byDate.get(session)?.bars.get(ticker);
      if (!bar) continue;
      const last = bars[bars.length - 1];
      if (last && last[0] >= session) continue;
      bars.push(bar);
    }
    // A split or bonus in the appended sessions leaves a jump in the raw
    // history; rescale it here so the published series stays continuous.
    const adjusted = adjustTuples(bars);
    symbols[ticker] = { ...meta, bars: adjusted };
    const last = adjusted[adjusted.length - 1];
    if (last && last[0] === newest) covered += 1;
  }

  const total = Object.keys(symbols).length;
  if (covered === 0) return null;

  const primarySymbols = previous.indices[0]?.symbols ?? Object.keys(symbols);
  const barsFor = (symbol: string) =>
    tuplesToBars(symbols[symbol]?.bars ?? []);
  const defaultRows: Row[] = [];
  const analysisContext: AnalysisContext = {
    provisional: false,
    today: newest,
    asOf: newest,
  };
  for (const symbol of primarySymbols) {
    const meta = symbols[symbol];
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

  const generatedAt = new Date().toISOString();
  const snapshot: Snapshot = {
    ...previous,
    version: versionFor(newest, generatedAt),
    asOf: newest,
    generatedAt,
    source: 'bhavcopy',
    symbols,
    rows: defaultRows,
    rowsMethod: 'atr',
    backfilledIndices: previous.backfilledIndices,
    coverage: total > 0 ? covered / total : 0,
    carried: total - covered,
  };

  return { snapshot, sessions, covered, total };
}
