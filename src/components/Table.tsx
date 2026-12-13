import { useEffect, useState } from 'react';
import { cleanIndustry, formatPrice } from '../lib/format';
import { formatDateShort } from '../lib/date';
import { activeStop, type SortKey } from '../lib/rank';
import { STAGE_HINT, STAGE_NAMES, stageAge, stageRead } from '../lib/stage';
import type {
  DeliveryInfo,
  Direction,
  EpsInfo,
  Row,
  ResultInfo,
  StageInfo,
} from '../lib/types';
import { IndicatorDialog } from './IndicatorDialog';
import { DeliveryMarker } from './DeliveryMarker';
import { EpsTrend } from './EpsTrend';
import { RangeBar } from './RangeBar';
import { ResultTrack } from './ResultTrack';
import { Trajectory } from './Trajectory';
import { VolumeTrend } from './VolumeTrend';

/** Cards replace the table below this width; keep the breakpoint in sync with CSS. */
const NARROW = '(max-width: 620px)';

type Props = {
  rows: Row[];
  selected: string | null;
  sort: { key: SortKey; dir: 'asc' | 'desc' };
  onSort: (key: SortKey) => void;
  onSelect: (symbol: string) => void;
  /** Opens the symbol straight into the full-screen chart. */
  onChart: (symbol: string) => void;
  /** Result dates per symbol, loaded separately from the snapshot. */
  results: Record<string, ResultInfo | null>;
  /** Quarterly EPS per symbol, loaded separately again. */
  eps: Record<string, EpsInfo>;
  /** Seven-day delivery split per symbol. */
  delivery: Record<string, DeliveryInfo>;
  /** Symbol to flash-highlight (used by the search "jump to row" flow). */
  flashSymbol?: string | null;
};

function sortIndicator(
  sort: Props['sort'],
  key: SortKey,
): string {
  if (sort.key !== key) return '';
  return sort.dir === 'asc' ? ' ↑' : ' ↓';
}

function ageClass(barsSince: number | null): string {
  if (barsSince === null) return 'age age--none';
  if (barsSince <= 2) return 'age age--hot';
  if (barsSince <= 5) return 'age age--warm';
  return 'age';
}

function ageText(barsSince: number | null): string {
  if (barsSince === null) return 'No shift';
  if (barsSince === 0) return 'This bar';
  return barsSince === 1 ? '1 bar ago' : `${barsSince} bars ago`;
}

function pctText(value: number | null): string {
  if (value === null) return '—';
  return `${value > 0 ? '+' : ''}${value.toFixed(2)}%`;
}

function sinceClass(row: Row): string {
  if (row.sincePct === null || row.sincePct === 0) return 'flat';
  const aligned =
    row.direction === 'bullish'
      ? row.sincePct > 0
      : row.sincePct < 0;
  if (aligned) return 'right';
  return row.sincePct > 0 ? 'up' : 'down';
}

/** A quarter-on-quarter percentile move smaller than this is just noise. */
const RS_TREND_MIN = 5;

/** RS bands: strong top fifth, weak bottom fifth, everything else neutral. */
function rsClass(rating: number | null): string {
  if (rating === null) return 'rs--none';
  if (rating >= 80) return 'rs--strong';
  if (rating <= 20) return 'rs--weak';
  return 'rs--mid';
}

function signed(value: number, digits = 1): string {
  return `${value > 0 ? '+' : ''}${value.toFixed(digits)}`;
}

/** One sentence behind the number: the score, the index average, the gap. */
function stageTitle(stage: StageInfo, direction: Direction | null): string {
  return `Stage · ${STAGE_NAMES[stage.current]}, ${stageAge(
    stage.sessions,
  )}. ${stageRead(stage.current, direction)}`;
}

/**
 * Distance from the current CMP (the latest close) to the stop carried by the
 * last MSS shift. Positive means price still has room; negative means the CMP
 * is already beyond the stop. Measured from CMP, not from the historical MSS
 * price, so it answers "how far is the stop from here".
 */
function stopDistance(
  row: Row,
): { level: number; pct: number; breached: boolean } | null {
  return activeStop(row);
}

/**
 * Distance from CMP to the nearer 52-week extreme, as a percentage of CMP:
 * below the high when the high is closer, above the low when the low is.
 * Replaces printing the raw low/high numbers in every row.
 */
function nearest52(row: Row): { pct: number; text: string } | null {
  const { low52: low, high52: high, close } = row;
  if (low === null || high === null || !(close > 0) || high <= low) return null;
  const toHigh = ((high - close) / close) * 100;
  const toLow = ((close - low) / close) * 100;
  if (toHigh <= toLow) {
    return {
      pct: Math.abs(toHigh),
      text: `${Math.abs(toHigh).toFixed(1)}% ${close <= high ? 'below high' : 'above high'}`,
    };
  }
  return {
    pct: Math.abs(toLow),
    text: `${Math.abs(toLow).toFixed(1)}% ${close >= low ? 'above low' : 'below low'}`,
  };
}

function rsTitle(row: Row): string {
  if (row.rsRating === null || row.rsScore === null) {
    return 'Relative strength needs a full year of daily bars';
  }
  const excess = row.rsExcess ?? 0;
  const average = row.rsScore - excess;
  const parts = [
    `RS ${row.rsRating} of 99 against this index`,
    `12-month weighted return ${signed(row.rsScore)}% vs ${signed(average)}% index average (${signed(excess)} pp)`,
  ];
  if (row.rsTrend !== null && Math.abs(row.rsTrend) >= RS_TREND_MIN) {
    parts.push(
      `${row.rsTrend > 0 ? 'up' : 'down'} ${Math.abs(row.rsTrend)} points over the last quarter (was ${
        row.rsRating - row.rsTrend
      })`,
    );
  }
  return parts.join(' — ');
}

/** The trend caret only appears when the rank actually moved last quarter. */
function rsTrend(row: Row): { direction: 'up' | 'down'; label: string } | null {
  if (row.rsTrend === null || Math.abs(row.rsTrend) < RS_TREND_MIN) return null;
  const up = row.rsTrend > 0;
  return {
    direction: up ? 'up' : 'down',
    label: up ? '▲' : '▼',
  };
}

/** Opens the symbol's dedicated research page. Plain hash link, so it shares. */
function ResearchLink({
  symbol,
  className,
  book = false,
}: {
  symbol: string;
  className: string;
  /** Mobile cards use a book (read the research); desktop keeps the external arrow. */
  book?: boolean;
}) {
  return (
    <a
      className={className}
      href={`#/research/${encodeURIComponent(symbol)}`}
      title={`Research links for ${symbol}`}
      aria-label={`Research links for ${symbol}`}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      {book ? (
        <svg
          viewBox="0 0 16 16"
          width="15"
          height="15"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M8 4.4C6.5 3.2 4.6 2.8 2.4 3v9.1c2.2-.2 4.1.2 5.6 1.4 1.5-1.2 3.4-1.6 5.6-1.4V3c-2.2-.2-4.1.2-5.6 1.4z" />
          <path d="M8 4.4v9.1" />
        </svg>
      ) : (
        <svg
          viewBox="0 0 16 16"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M6.4 9.6 13.6 2.4" />
          <path d="M8.6 2.4h5v5" />
          <path d="M12.2 9.4v3.2a1.4 1.4 0 0 1-1.4 1.4H3.8a1.4 1.4 0 0 1-1.4-1.4V5.6a1.4 1.4 0 0 1 1.4-1.4h3.2" />
        </svg>
      )}
    </a>
  );
}

export function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(NARROW).matches,
  );
  useEffect(() => {
    const query = window.matchMedia(NARROW);
    const onChange = () => setNarrow(query.matches);
    query.addEventListener('change', onChange);
    // Emulation and a few mobile browsers only report the resize.
    window.addEventListener('resize', onChange);
    onChange();
    return () => {
      query.removeEventListener('change', onChange);
      window.removeEventListener('resize', onChange);
    };
  }, []);
  return narrow;
}

export function Table({
  rows,
  selected,
  sort,
  onSort,
  onSelect,
  onChart,
  results,
  eps,
  delivery,
  flashSymbol = null,
}: Props) {
  const narrow = useNarrow();
  // Hover card for the RS gauge; fixed-positioned so the table's scroll box
  // cannot clip it. Holds the row plus where to anchor the card.
  const [rsTip, setRsTip] = useState<{
    row: Row;
    left: number;
    top: number;
  } | null>(null);
  const [stageTip, setStageTip] = useState<{
    row: Row;
    left: number;
    top: number;
  } | null>(null);
  // A fixed card would float away from its row on scroll or a re-sort.
  useEffect(() => {
    setRsTip(null);
    setStageTip(null);
  }, [rows, sort.key, sort.dir]);
  if (narrow) {
    return (
      <MobileRows
        rows={rows}
        selected={selected}
        onSelect={onSelect}
        onChart={onChart}
        results={results}
        eps={eps}
        delivery={delivery}
        flashSymbol={flashSymbol}
      />
    );
  }
  return (
    <>
    <div
      className="table-wrap"
      onScroll={() => {
        if (rsTip) setRsTip(null);
        if (stageTip) setStageTip(null);
      }}
    >
      <table className="grid">
        <thead>
          <tr>
            <th
              className="col-stock sortable"
              onClick={() => onSort('symbol')}
              aria-sort={sort.key === 'symbol' ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
            >
              Stock{sortIndicator(sort, 'symbol')}
            </th>
            <th
              className="col-ltp num sortable"
              onClick={() => onSort('close')}
              aria-sort={sort.key === 'close' ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
              title="Last traded price, with today's change underneath. Click to sort by price."
            >
              Price{sortIndicator(sort, 'close')}
            </th>
            <th
              className="col-structure sortable"
              onClick={() => onSort('stop')}
              aria-sort={sort.key === 'stop' ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
              title="Frozen stop from the last MSS shift: the swing low for a bullish shift, the swing high for a bearish shift. The percentage is the current CMP’s distance from it. Click to sort by distance to the stop."
            >
              Stop{sortIndicator(sort, 'stop')}
            </th>
            <th className="col-break num">Broke</th>
            <th
              className="col-since num sortable"
              onClick={() => onSort('since')}
              aria-sort={sort.key === 'since' ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
            >
              Since{sortIndicator(sort, 'since')}
            </th>
            <th
              className="col-rs num sortable"
              onClick={() => onSort('rs')}
              aria-sort={sort.key === 'rs' ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
              title="Relative strength: the 12-month weighted return, ranked 1–99 against the stocks in this index"
            >
              RS{sortIndicator(sort, 'rs')}
            </th>
            <th
              className="col-stage sortable"
              onClick={() => onSort('stage')}
              aria-sort={sort.key === 'stage' ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
              title="Weinstein stage around the 150-day average: basing, advancing, topping, declining"
            >
              Stage{sortIndicator(sort, 'stage')}
            </th>
            <th className="col-range" title="CMP's distance to the nearer 52-week extreme — % below the high or % above the low, whichever is closer. Hover the track for the exact low/high.">
              52W
            </th>
            <th className="col-flow" title="Latest quarterly EPS with its four-quarter trend, and the last result date">
              EPS / Qtr
            </th>
            <th className="col-flow col-flow--part" title="Last seven sessions: delivered to demat vs squared off intraday, and traded volume">
              Del / Vol
            </th>
            <th className="col-research" aria-label="Actions" />
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => {
            const isSelected = selected === row.symbol;
            const insufficient = row.status === 'insufficient';
            const industry = cleanIndustry(row.industry);
            const trend = rsTrend(row);
            const stop = stopDistance(row);
            const cmpAboveStop = stop
              ? (row.direction === 'bullish') !== stop.breached
              : false;
            const volAvg = row.volumeSpark.length
              ? row.volumeSpark.reduce((sum, value) => sum + value, 0) /
                row.volumeSpark.length
              : 0;
            const volRatio =
              volAvg > 0
                ? row.volumeSpark[row.volumeSpark.length - 1] / volAvg
                : null;
            const fiftyTwo = nearest52(row);
            return (
              <tr
                key={row.symbol}
                data-symbol={row.symbol}
                className={[
                  isSelected ? 'is-selected' : '',
                  insufficient ? 'is-insufficient' : '',
                  flashSymbol === row.symbol ? 'is-flash' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                onClick={() => onSelect(row.symbol)}
                tabIndex={0}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    onSelect(row.symbol);
                  }
                }}
                aria-label={`Open details for ${row.symbol}`}
              >
                <td className="col-stock">
                  <div className="rstock">
                    <div className="rstock__line">
                      <span className="rstock__symbol">
                        {row.symbol}
                        {row.status === 'stale' && (
                          <span className="badge badge--stale">stale</span>
                        )}
                      </span>
                      {row.direction ? (
                        <span className={`pill pill--${row.direction}`}>
                          <span className="pill__dot" aria-hidden="true" />
                          {row.direction === 'bullish' ? 'Bullish' : 'Bearish'}
                        </span>
                      ) : (
                        <span className="badge badge--muted">No shift</span>
                      )}
                    </div>
                    <div className="rstock__sub">
                      {row.status === 'insufficient' ? (
                        'Insufficient history'
                      ) : (
                        <>
                          <span>
                            {row.barsSince === null
                              ? 'No confirmed shift'
                              : row.barsSince === 0
                                ? 'Breakout this bar'
                                : `Breakout ${ageText(row.barsSince)}`}
                          </span>
                          {row.eventDate && (
                            <>
                              <span aria-hidden="true">•</span>
                              <span>{formatDateShort(row.eventDate)}</span>
                            </>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                </td>
                <td className="col-ltp num">
                  <div className="ltp">
                    <span className="ltp__price">{formatPrice(row.close)}</span>
                    <span
                      className={`ltp__chg ${
                        row.changePct === null
                          ? 'flat'
                          : row.changePct > 0
                            ? 'up'
                            : row.changePct < 0
                              ? 'down'
                              : 'flat'
                      }`}
                    >
                      {row.changePct === null
                        ? '—'
                        : `${row.changePct > 0 ? '▲ +' : row.changePct < 0 ? '▼ ' : ''}${row.changePct.toFixed(2)}%`}
                    </span>
                  </div>
                </td>
                <td className="col-structure">
                  {stop ? (
                    <div className="mstat">
                      <span className="mstat__label">Stop</span>
                      <span
                        className={`mstat__value mstat__value--pct num${stop.breached ? ' down' : ''}`}
                        title={`CMP is ${Math.abs(stop.pct).toFixed(
                          1,
                        )}% ${cmpAboveStop ? 'above' : 'below'} the MSS stop at ${formatPrice(
                          stop.level,
                        )}${
                          row.stopDate
                            ? ` (set ${formatDateShort(row.stopDate)})`
                            : ''
                        }`}
                      >
                        {Math.abs(stop.pct).toFixed(1)}%{' '}
                        {stop.breached ? 'past' : 'away'}
                      </span>
                      <span className="mstat__sub mstat__sub--level">
                        at {formatPrice(stop.level)}
                      </span>
                    </div>
                  ) : (
                    <span className="muted">—</span>
                  )}
                </td>
                <td className="col-break num">
                  {row.level !== null ? (
                    <div className="mstat">
                      <span className="mstat__label">Broke</span>
                      <span className="mstat__value num">
                        {formatPrice(row.level)}
                      </span>
                      <span className="mstat__sub">Pivot level</span>
                    </div>
                  ) : (
                    <span className="muted">—</span>
                  )}
                </td>
                <td className="col-since num">
                  <div className="mstat">
                    <span className="mstat__label">Since</span>
                    <span className={`mstat__value num ${sinceClass(row)}`}>
                      {pctText(row.sincePct)}
                    </span>
                    <span className="mstat__sub">
                      {row.sincePct === null
                        ? ''
                        : row.sincePct >= 0
                          ? 'Gain from pivot'
                          : 'Drop from pivot'}
                    </span>
                  </div>
                </td>
                <td className="col-rs num">
                  {row.rsRating === null ? (
                    <span className="muted">—</span>
                  ) : (
                    <span
                      className={`rs ${rsClass(row.rsRating)}`}
                      role="img"
                      aria-label={rsTitle(row)}
                      onMouseEnter={(event) => {
                        // Sit beside the gauge, not over the rows below it,
                        // so the neighbouring ratings stay readable.
                        const rect = event.currentTarget.getBoundingClientRect();
                        const width = 252;
                        const height = 212;
                        const gap = 14;
                        let left = rect.left - width - gap;
                        if (left < 12) {
                          left = Math.min(
                            rect.right + gap,
                            window.innerWidth - width - 12,
                          );
                        }
                        const top = Math.max(
                          12,
                          Math.min(
                            rect.top + rect.height / 2 - height / 2,
                            window.innerHeight - height - 12,
                          ),
                        );
                        setRsTip({ row, left, top });
                      }}
                      onMouseLeave={() => setRsTip(null)}
                    >
                      <span className="rs__value">
                        {row.rsRating}
                        {trend && (
                          <span
                            className={`rs__trend rs__trend--${trend.direction}`}
                            aria-hidden="true"
                          >
                            {trend.label}
                          </span>
                        )}
                      </span>
                    </span>
                  )}
                </td>
                <td className="col-stage">
                  {row.stage === null ? (
                    <span className="muted">—</span>
                  ) : (
                    <span
                      className={`stage stage--${row.stage.current}`}
                      role="img"
                      aria-label={stageTitle(row.stage, row.direction)}
                      onMouseEnter={(event) => {
                        const rect = event.currentTarget.getBoundingClientRect();
                        const width = 268;
                        const height = 262;
                        const gap = 14;
                        let left = rect.left - width - gap;
                        if (left < 12) {
                          left = Math.min(
                            rect.right + gap,
                            window.innerWidth - width - 12,
                          );
                        }
                        const top = Math.max(
                          12,
                          Math.min(
                            rect.top + rect.height / 2 - height / 2,
                            window.innerHeight - height - 12,
                          ),
                        );
                        setStageTip({ row, left, top });
                      }}
                      onMouseLeave={() => setStageTip(null)}
                    >
                      <span className="stage-pill">
                        {STAGE_NAMES[row.stage.current]}
                      </span>
                      <span className="stage__meta">
                        {stageAge(row.stage.sessions)} •{' '}
                        {row.stage.distancePct >= 0 ? 'above' : 'below'} 150D
                      </span>
                    </span>
                  )}
                </td>
                <td className="col-range">
                  {fiftyTwo && row.low52 !== null && row.high52 !== null ? (
                    <div className="mstat">
                      <span className="mstat__label">52W nearest</span>
                      <span
                        className="mstat__value mstat__value--52w num"
                        title={`52W low ${formatPrice(row.low52)} · high ${formatPrice(row.high52)} · CMP ${formatPrice(row.close)} — ${fiftyTwo.text} (nearest extreme)`}
                      >
                        {fiftyTwo.text}
                      </span>
                      <RangeBar
                        low={row.low52}
                        high={row.high52}
                        value={row.close}
                        compact
                        showBounds={false}
                      />
                    </div>
                  ) : (
                    <span className="muted">—</span>
                  )}
                </td>
                <td className="col-flow">
                  <div className="mstat">
                    <span className="mstat__label">EPS / Qtr</span>
                    <div className="flow__row">
                      <EpsTrend info={eps[row.symbol]} />
                    </div>
                    <div className="flow__row">
                      <ResultTrack
                        symbol={row.symbol}
                        info={results[row.symbol]}
                      />
                    </div>
                  </div>
                </td>
                <td className="col-flow col-flow--part">
                  <div className="mstat">
                    <span className="mstat__label">Del / Vol</span>
                    <div className="flow__row">
                      <DeliveryMarker info={delivery[row.symbol]} />
                    </div>
                    <div className="flow__row">
                      <VolumeTrend
                        values={row.volumeSpark}
                        timeframe={row.timeframe}
                      />
                      {volRatio !== null && (
                        <span className="flow__ratio num">
                          {volRatio.toFixed(1)}× avg
                        </span>
                      )}
                    </div>
                  </div>
                </td>
                <td className="col-research">
                  <div className="row-actions">
                    <button
                      type="button"
                      className="row-action"
                      aria-label={`Open ${row.symbol} chart full screen`}
                      onClick={(event) => {
                        event.stopPropagation();
                        onChart(row.symbol);
                      }}
                      onKeyDown={(event) => event.stopPropagation()}
                    >
                      <svg
                        viewBox="0 0 16 16"
                        width="15"
                        height="15"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.35"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <path d="M2.2 1.9v11.9h11.9" />
                        <path d="M4.6 10.6 7 7.7l2.2 1.9 3.2-4.6" />
                        <path d="M12.4 5h1.9v1.9" />
                      </svg>
                    </button>
                    <ResearchLink
                      symbol={row.symbol}
                      className="row-action"
                      book
                    />
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
    {rsTip && (
      <div
        className="rs-tip"
        style={{ left: rsTip.left, top: rsTip.top }}
        role="tooltip"
      >
        <div className="rs-tip__head">
          <span>Relative strength</span>
          <span className={`rs-tip__score ${rsClass(rsTip.row.rsRating)}`}>
            {rsTip.row.rsRating}
            <small>/99</small>
          </span>
        </div>
        <div className="rs-tip__rows">
          <div>
            <span>12-month weighted</span>
            <b>{signed(rsTip.row.rsScore ?? 0)}%</b>
          </div>
          <div>
            <span>Index average</span>
            <b>{signed((rsTip.row.rsScore ?? 0) - (rsTip.row.rsExcess ?? 0))}%</b>
          </div>
          <div>
            <span>vs average</span>
            <b className={(rsTip.row.rsExcess ?? 0) >= 0 ? 'up' : 'down'}>
              {signed(rsTip.row.rsExcess ?? 0)} pp
            </b>
          </div>
          <div>
            <span>Last quarter</span>
            {rsTip.row.rsTrend === null ? (
              <b className="flat">no data</b>
            ) : (
              <b
                className={
                  rsTip.row.rsTrend === 0
                    ? 'flat'
                    : rsTip.row.rsTrend > 0
                      ? 'up'
                      : 'down'
                }
              >
                {rsTip.row.rsTrend === 0
                  ? 'flat'
                  : `${rsTip.row.rsTrend > 0 ? '▲' : '▼'} ${Math.abs(
                      rsTip.row.rsTrend,
                    )} pts`}{' '}
                <small>was {rsTip.row.rsRating! - rsTip.row.rsTrend}</small>
              </b>
            )}
          </div>
        </div>
        <p className="rs-tip__note">
          Ranked 1–99 against the other stocks in this index. 90 means it beat
          90% of them over the year, not that a trade is due.
        </p>
      </div>
    )}
    {stageTip && stageTip.row.stage && (
      <div
        className="rs-tip stage-tip"
        style={{ left: stageTip.left, top: stageTip.top }}
        role="tooltip"
      >
        <div className="rs-tip__head">
          <span>Weinstein stage</span>
        </div>
        <div className="stage-tip__now">
          <span className={`stage-pill stage--${stageTip.row.stage.current}`}>
            {STAGE_NAMES[stageTip.row.stage.current]}
          </span>
          <span>{stageAge(stageTip.row.stage.sessions)} in this stage</span>
        </div>
        <div className="rs-tip__rows">
          <div>
            <span>150-day average</span>
            <b className={stageTip.row.stage.slopePct >= 0 ? 'up' : 'down'}>
              {signed(stageTip.row.stage.slopePct)}% / month
            </b>
          </div>
          <div>
            <span>Price vs average</span>
            <b className={stageTip.row.stage.distancePct >= 0 ? 'up' : 'down'}>
              {signed(stageTip.row.stage.distancePct)}%
            </b>
          </div>
        </div>
        <p className="stage-tip__read">
          {stageRead(stageTip.row.stage.current, stageTip.row.direction)}
        </p>
        <p className="rs-tip__note">
          {STAGE_HINT[stageTip.row.stage.current]}
        </p>
      </div>
    )}
    </>
  );
}

function MobileRows({
  rows,
  selected,
  onSelect,
  onChart,
  results,
  eps,
  delivery,
  flashSymbol = null,
}: {
  rows: Row[];
  selected: string | null;
  onSelect: (symbol: string) => void;
  onChart: (symbol: string) => void;
  results: Record<string, ResultInfo | null>;
  eps: Record<string, EpsInfo>;
  delivery: Record<string, DeliveryInfo>;
  flashSymbol?: string | null;
}) {
  const [detailsSymbol, setDetailsSymbol] = useState<string | null>(null);
  const detailsRow = detailsSymbol
    ? (rows.find((item) => item.symbol === detailsSymbol) ?? null)
    : null;

  return (
    <>
    <ul className="mcards" aria-label="Structure shifts">
      {rows.map((row) => {
        const isSelected = selected === row.symbol;
        const insufficient = row.status === 'insufficient';
        const trend = rsTrend(row);
        const stop = stopDistance(row);
        const cmpAboveStop = stop
          ? (row.direction === 'bullish') !== stop.breached
          : false;
        return (
          <li
            key={row.symbol}
            data-symbol={row.symbol}
            className={[
              'mcard',
              isSelected ? 'is-selected' : '',
              insufficient ? 'is-insufficient' : '',
              flashSymbol === row.symbol ? 'is-flash' : '',
            ]
              .filter(Boolean)
              .join(' ')}
            onClick={() => onSelect(row.symbol)}
            tabIndex={0}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onSelect(row.symbol);
              }
            }}
            aria-label={`Open details for ${row.symbol}`}
          >
            <div className="mcard__main">
              <div className="mcard__body">
                <div className="mcard__head">
                  <div className="mcard__id">
                    <div className="mcard__title">
                      <span className="mcard__symbol">
                        {row.symbol}
                        {row.status === 'stale' && (
                          <span className="badge badge--stale">stale</span>
                        )}
                      </span>
                      {row.direction ? (
                        <span className={`pill pill--${row.direction}`}>
                          <span className="pill__dot" aria-hidden="true" />
                          {row.direction === 'bullish' ? 'Bullish' : 'Bearish'}
                        </span>
                      ) : (
                        <span className="badge badge--muted">No shift</span>
                      )}
                    </div>
                    <div className="mcard__subline">
                      <span>
                        {row.barsSince === null
                          ? 'No confirmed shift'
                          : row.barsSince === 0
                            ? 'Breakout this bar'
                            : `Breakout ${ageText(row.barsSince)}`}
                      </span>
                      {row.eventDate && (
                        <>
                          <span aria-hidden="true">•</span>
                          <span>{formatDateShort(row.eventDate)}</span>
                        </>
                      )}
                    </div>
                  </div>
                  <div className="mcard__head-right">
                    <div className="mcard__quote">
                      <span className="mcard__price num">
                        {formatPrice(row.close)}
                      </span>
                      <span
                        className={`mcard__chg num ${
                          row.changePct === null
                            ? 'flat'
                            : row.changePct > 0
                              ? 'up'
                              : row.changePct < 0
                                ? 'down'
                                : 'flat'
                        }`}
                      >
                        {row.changePct !== null && row.changePct !== 0 && (
                          <span aria-hidden="true">
                            {row.changePct > 0 ? '▲' : '▼'}{' '}
                          </span>
                        )}
                        {pctText(row.changePct)}
                      </span>
                    </div>
                    <div className="mcard__actions">
                      <button
                        type="button"
                        className="mcard__action"
                        aria-label={`Open ${row.symbol} chart full screen`}
                        onClick={(event) => {
                          event.stopPropagation();
                          onChart(row.symbol);
                        }}
                        onKeyDown={(event) => event.stopPropagation()}
                      >
                        <svg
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
                          <path d="M2.2 1.9v11.9h11.9" />
                          <path d="M4.6 10.6 7 7.7l2.2 1.9 3.2-4.6" />
                          <path d="M12.4 5h1.9v1.9" />
                        </svg>
                      </button>
                      <ResearchLink
                        symbol={row.symbol}
                        className="mcard__action mcard__research"
                        book
                      />
                    </div>
                  </div>
                </div>

                {insufficient ? (
                  <div className="mcard__mid">
                    <span className="badge badge--muted">
                      Insufficient history
                    </span>
                  </div>
                ) : (
                  <>
                    <div className="mcard__grid">
                      {stop && (
                        <div
                          className={`mcard__cell mcard__stop${
                            stop.breached ? ' is-breached' : ''
                          }`}
                          title={`CMP is ${Math.abs(stop.pct).toFixed(
                            1,
                          )}% ${cmpAboveStop ? 'above' : 'below'} the MSS stop at ${formatPrice(
                            stop.level,
                          )}${
                            row.stopDate
                              ? ` (set ${formatDateShort(row.stopDate)})`
                              : ''
                          }`}
                        >
                          <span className="mcard__cell-label">Stop</span>
                          <span className="mcard__cell-value mcard__stop-pct num">
                            {Math.abs(stop.pct).toFixed(1)}%{' '}
                            {stop.breached ? 'past' : 'away'}
                          </span>
                          <span className="mcard__cell-sub">
                            at {formatPrice(stop.level)}
                          </span>
                        </div>
                      )}
                      {row.level !== null && (
                        <div className="mcard__cell">
                          <span className="mcard__cell-label">Broke</span>
                          <span className="mcard__cell-value num">
                            {formatPrice(row.level)}
                          </span>
                          <span className="mcard__cell-sub">Pivot level</span>
                        </div>
                      )}
                      {row.sincePct !== null && (
                        <div className="mcard__cell">
                          <span className="mcard__cell-label">Since</span>
                          <span
                            className={`mcard__cell-value num ${sinceClass(row)}`}
                          >
                            {pctText(row.sincePct)}
                          </span>
                          <span className="mcard__cell-sub">
                            from pivot
                          </span>
                        </div>
                      )}
                    </div>

                    <div className="mcard__grid mcard__grid--regime">
                      {row.rsRating !== null && (
                        <div
                          className={`mcard__cell mcard__rs ${rsClass(row.rsRating)}`}
                          title={rsTitle(row)}
                        >
                          <span className="mcard__cell-label">RS rating</span>
                          <span className="mcard__cell-line">
                            <span className="mcard__cell-value num">
                              {row.rsRating}
                            </span>
                            {trend && (
                              <span
                                className={`mcard__trend mcard__trend--${trend.direction}`}
                                aria-hidden="true"
                              >
                                {trend.label}
                              </span>
                            )}
                          </span>
                        </div>
                      )}
                      {row.stage !== null && (
                        <div
                          className={`mcard__cell mcard__cell--stage stage--${row.stage.current}`}
                          title={stageTitle(row.stage, row.direction)}
                        >
                          <span className="mcard__cell-label">Stage</span>
                          <span className="mcard__cell-line">
                            <span className="stage-pill">
                              {STAGE_NAMES[row.stage.current]}
                            </span>
                            <span className="mcard__stage-pill num">
                              {stageAge(row.stage.sessions)} •{' '}
                              {row.stage.distancePct >= 0 ? 'above' : 'below'}{' '}
                              150D
                            </span>
                          </span>
                        </div>
                      )}
                    </div>
                  </>
                )}
              </div>

            </div>

            {!insufficient && (
              <div className="mcard__range">
                <Trajectory
                  row={row}
                  info={results[row.symbol]}
                  eps={eps[row.symbol]}
                  delivery={delivery[row.symbol]}
                  onActivate={() => setDetailsSymbol(row.symbol)}
                  compact
                />
              </div>
            )}
          </li>
        );
      })}
    </ul>
    {detailsRow && (
      <IndicatorDialog
        symbol={detailsRow.symbol}
        row={detailsRow}
        info={results[detailsRow.symbol]}
        eps={eps[detailsRow.symbol]}
        delivery={delivery[detailsRow.symbol]}
        onClose={() => setDetailsSymbol(null)}
      />
    )}
    </>
  );
}