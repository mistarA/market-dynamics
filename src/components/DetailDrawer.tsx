import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ColorType,
  CrosshairMode,
  LineStyle,
  createChart,
  type AutoscaleInfo,
  type SeriesMarker,
  type Time,
} from 'lightweight-charts';
import { runSetup } from '../lib/backtest';
import { fetchSymbolDeals } from '../lib/api';
import { useBackClose } from '../lib/backPress';
import {
  formatDate,
  formatDateShort,
  TIMEFRAME_LABEL,
} from '../lib/date';
import {
  cleanIndustry,
  formatPct,
  formatPrice,
  formatShares,
  formatValue,
} from '../lib/format';
import { computeStructure } from '../lib/mss';
import { findPivots } from '../lib/pivots';
import { STAGE_NAMES, stageAge } from '../lib/stage';
import { ATR_PERIOD, EXTERNAL_ATR_MULTIPLE, findZigzagPivots } from '../lib/swings';
import type {
  AnalysisContext,
  BacktestTrade,
  Confirmation,
  Deal,
  Detail,
  Direction,
  Row,
  SwingMethod,
  Timeframe,
} from '../lib/types';
import { AnalysisClient } from '../lib/workerClient';

type TradeMode = 'off' | SwingMethod;

/** Browse overlays are paused while the dashboard is being reviewed. */
const SHOW_TRADE_OVERLAY = false;

export type FocusTrade = {
  method: SwingMethod;
  symbol: string;
  entryDate: string;
  direction: Direction;
};

const METHOD_COLOR: Record<SwingMethod, string> = {
  fractal: '#1d7a6c',
  atr: '#b98a2c',
};
const SETUP_LABEL: Record<SwingMethod, string> = {
  fractal: 'Fractal k=2',
  atr: 'ATR 14 · 2×',
};

const EXIT_COLOR: Record<BacktestTrade['exitReason'], string> = {
  target: '#1d7a6c',
  stop: '#c0482d',
  flip: '#b98a2c',
  ambiguous: '#b98a2c',
  open: '#7a7164',
};

function rValue(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${value > 0 ? '+' : ''}${value.toFixed(2)}R`;
}

function reasonText(trade: BacktestTrade, method: SwingMethod): string {
  const entry =
    `${SETUP_LABEL[method]} flip on ${formatDate(trade.signalDate)} at ` +
    `${formatPrice(trade.signalLevel)}, entered at the next open ` +
    `(${formatPrice(trade.entry)}).`;
  const ran = `${rValue(trade.mfeR)} best, ${rValue(trade.maeR)} worst while held.`;
  switch (trade.exitReason) {
    case 'target':
      return `${entry} The 2R target was reached on ${formatDate(trade.exitDate)}. ${ran}`;
    case 'stop':
      return `${entry} The frozen swing stop was hit on ${formatDate(trade.exitDate)}. ${ran}`;
    case 'flip':
      return `${entry} An opposite MSS flip closed the trade at the next open on ${formatDate(trade.exitDate)}, and the reverse trade opened there. ${ran}`;
    case 'ambiguous':
      return `${entry} This bar touched both the stop and the 2R target. Daily data cannot tell which came first, so the trade is excluded from the win rate.`;
    case 'open':
      return `${entry} Still open at the end of the series. It is excluded from the win/loss counts.`;
    default:
      return entry;
  }
}

function nearestTrade(
  trades: BacktestTrade[],
  date: string,
): number {
  if (!trades.length) return 0;
  const target = Date.parse(date);
  let best = 0;
  let bestDelta = Number.POSITIVE_INFINITY;
  trades.forEach((trade, index) => {
    const delta = Math.abs(Date.parse(trade.entryDate) - target);
    if (delta < bestDelta) {
      bestDelta = delta;
      best = index;
    }
  });
  return best;
}

type Props = {
  row: Row | null;
  detail: Detail | null;
  loading: boolean;
  theme: 'dark' | 'light';
  focus: FocusTrade | null;
  /** Opened from a card's chart button: show the chart before the drawer. */
  startFull?: boolean;
  /** Worker client used to recompute detail when timeframe/method changes. */
  client: AnalysisClient | null;
  /** Analysis context (provisional/asOf) for recomputation. */
  context: AnalysisContext | null;
  onClearFocus: () => void;
  onClose: () => void;
};

export function DetailDrawer({
  row,
  detail,
  loading,
  theme,
  focus,
  startFull = false,
  client,
  context,
  onClearFocus,
  onClose,
}: Props) {
  const chartRef = useRef<HTMLDivElement | null>(null);
  const [tradeMode, setTradeMode] = useState<TradeMode>('off');
  const [focusIndex, setFocusIndex] = useState(0);
  /** Chart fills the viewport until the user exits or picks another symbol. */
  const [chartFull, setChartFull] = useState(false);
  // The full-screen chart sits above the drawer, so back closes it first.
  useBackClose(chartFull && Boolean(row), () => setChartFull(false));
  /**
   * The root dashboard toggle sets the default method. The chip in the chart
   * overrides it for this symbol only; opening another symbol resets it.
   */
  const [chartOverride, setChartOverride] = useState<SwingMethod | null>(null);
  const chartMethod: SwingMethod =
    chartOverride ?? detail?.method ?? 'atr';
  /** Confirmation candles can be overridden here without touching the root. */
  const [confirmationOverride, setConfirmationOverride] =
    useState<Confirmation | null>(null);
  const chartConfirmation: Confirmation =
    confirmationOverride ?? detail?.confirmation ?? 1;
  /** Timeframe can be overridden here without touching the root dashboard. */
  const [timeframeOverride, setTimeframeOverride] =
    useState<Timeframe | null>(null);
  /** Local detail, re-fetched when timeframe/method/confirmation change. */
  const [localDetail, setLocalDetail] = useState<Detail | null>(detail);
  const [detailLoading, setDetailLoading] = useState(false);
  /** Recent bulk/block disclosures for the selected symbol. */
  const [symbolDeals, setSymbolDeals] = useState<Deal[] | null>(null);
  const activeDetail: Detail | null = localDetail ?? detail;
  const chartTimeframe: Timeframe = timeframeOverride ?? activeDetail?.timeframe ?? 'day';

  const reloadDetail = useCallback(
    async (tf: Timeframe, method: SwingMethod, confirmation: Confirmation) => {
      if (!row || !client || !context) return;
      setDetailLoading(true);
      try {
        const res = await client.detail(row.symbol, tf, confirmation, method, context);
        setLocalDetail(res.detail);
        setTimeframeOverride(tf);
      } finally {
        setDetailLoading(false);
      }
    },
    [row, client, context],
  );

  /**
   * External swings are found on the same confirmed bars as MSS: when today is
   * still forming, the final bar is excluded from confirmation.
   */
  const detectionBars = useMemo(() => {
    if (!activeDetail) return [];
    return activeDetail.provisional
      ? activeDetail.bars.slice(0, -1)
      : activeDetail.bars;
  }, [activeDetail]);

  /**
   * Backtest trades are daily-bar only. Recompute them here for the inspected
   * symbol so the chart can show the exact entries, stops and exits.
   */
  const trades = useMemo(() => {
    if (!activeDetail || activeDetail.timeframe !== 'day' || activeDetail.bars.length < 3) {
      return null;
    }
    const bars = activeDetail.provisional
      ? activeDetail.bars.slice(0, -1)
      : activeDetail.bars;
    return {
      fractal: runSetup(activeDetail.symbol, bars, { method: 'fractal' }).trades,
      atr: runSetup(activeDetail.symbol, bars, { method: 'atr' }).trades,
    };
  }, [activeDetail]);

  /**
   * The chart always reflects the selected algorithm: same pivots, same
   * confirmation, same MSS flips, and the stop swing of the latest flip.
   */
  const chartStructure = useMemo(() => {
    if (!activeDetail || detectionBars.length < 3) return null;
    const pivots =
      chartMethod === 'fractal'
        ? findPivots(detectionBars, 2)
        : findZigzagPivots(
            detectionBars,
            EXTERNAL_ATR_MULTIPLE,
            ATR_PERIOD,
          );
    return computeStructure(activeDetail!.bars, {
      confirmation: chartConfirmation,
      dropLast: activeDetail!.provisional,
      pivots,
    });
  }, [activeDetail, detectionBars, chartMethod, chartConfirmation]);

  const activeMethod: SwingMethod = chartMethod;
  const focusTrades = trades ? trades[activeMethod] : [];

  useEffect(() => {
    setChartOverride(null);
    setConfirmationOverride(null);
  }, [detail?.symbol]);

  /** Keep the dashboard still behind the drawer, especially on touch screens. */
  useEffect(() => {
    if (!row) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
    };
  }, [row]);

  useEffect(() => {
    if (!focus || !trades) return;
    setChartOverride(focus.method);
    setFocusIndex(
      Math.max(
        0,
        trades[focus.method].findIndex(
          (trade) =>
            trade.entryDate === focus.entryDate &&
            trade.direction === focus.direction,
        ),
      ),
    );
    setTradeMode(focus.method);
  }, [focus, trades]);

  useEffect(() => {
    if (!focus) {
      setChartOverride(null);
      setFocusIndex(0);
    }
  }, [focus]);

  const focused =
    focus &&
    detail &&
    focus.symbol === activeDetail?.symbol &&
    focusTrades.length > 0
      ? focusTrades[Math.min(focusIndex, focusTrades.length - 1)]
      : null;

  const stepFocus = (delta: number) => {
    setFocusIndex((current) =>
      Math.min(Math.max(0, current + delta), focusTrades.length - 1),
    );
  };

  const switchMethod = (next: SwingMethod) => {
    if (!trades || !focused || next === activeMethod) return;
    const list = trades[next];
    if (!list.length) return;
    setFocusIndex(nearestTrade(list, focused.entryDate));
    setChartOverride(next);
    setTradeMode(next);
  };

  /** Chart chip: override the root method for this drawer. */
  const setChartMethod = (next: SwingMethod) => {
    if (next === chartMethod) return;
    if (focused) switchMethod(next);
    setChartOverride(next);
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Escape leaves the full-screen chart before it closes the drawer.
      if (chartFull) {
        if (startFull) {
          onClose();
          return;
        }
        setChartFull(false);
        return;
      }
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, chartFull, startFull]);

  // Reset overrides and local detail when a new symbol/detail arrives.
  useEffect(() => {
    setLocalDetail(detail);
    setChartOverride(null);
    setConfirmationOverride(null);
    setTimeframeOverride(null);
  }, [detail?.symbol]);

  // Recent bulk/block disclosures for this symbol, shown only when present.
  useEffect(() => {
    const target = row?.symbol;
    if (!target) {
      setSymbolDeals(null);
      return;
    }
    let cancelled = false;
    void fetchSymbolDeals(target)
      .then((deals) => {
        if (!cancelled) setSymbolDeals(deals);
      })
      .catch(() => {
        if (!cancelled) setSymbolDeals([]);
      });
    return () => {
      cancelled = true;
    };
  }, [row?.symbol]);

  // A chart button opens straight into full screen; any other row opens the drawer.
  useEffect(() => {
    setChartFull(startFull);
  }, [row?.symbol, startFull]);

  useEffect(() => {
    const container = chartRef.current;
    if (!activeDetail || !container || activeDetail.bars.length === 0) return;

    const light = theme === 'light';
    const textColor = light ? '#7a7164' : '#9b9181';
    const gridLine = light ? 'rgba(28,25,21,0.06)' : 'rgba(236,228,210,0.05)';
    const axisLine = light ? '#d9cfbc' : '#38322a';
    const labelBg = light ? '#ece4d2' : '#25211b';
    const crosshair = light ? 'rgba(29,122,108,0.45)' : 'rgba(63,184,162,0.45)';
    const upColor = light ? '#1d7a6c' : '#3fb8a2';
    const downColor = light ? '#c0482d' : '#e0694a';
    // The pivot marker and its level line use the warm accent, so they stand
    // apart from the green/red candles.
    const pivotAccent = light ? '#b98a2c' : '#d9a53f';

    const chart = createChart(container, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: 'transparent' },
        textColor,
        fontFamily: "'Segoe UI', system-ui, sans-serif",
        fontSize: 11,
      },
      grid: {
        vertLines: { color: gridLine },
        horzLines: { color: gridLine },
      },
      rightPriceScale: {
        borderColor: axisLine,
        scaleMargins: { top: 0.12, bottom: 0.12 },
      },
      timeScale: {
        borderColor: axisLine,
        rightOffset: 4,
        barSpacing: 7,
        fixLeftEdge: false,
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: crosshair, labelBackgroundColor: labelBg },
        horzLine: { color: crosshair, labelBackgroundColor: labelBg },
      },
    });

    const series = chart.addCandlestickSeries({
      upColor,
      downColor,
      borderVisible: false,
      wickUpColor: upColor,
      wickDownColor: downColor,
    });

    series.setData(
      activeDetail!.bars.map((bar) => ({
        time: bar.d as Time,
        open: bar.o,
        high: bar.h,
        low: bar.l,
        close: bar.c,
      })),
    );

    const markers: SeriesMarker<Time>[] = [];
    const events = chartStructure?.events ?? activeDetail!.events;
    const eventLabel = chartMethod === 'atr' ? 'ATR MSS' : 'MSS';
    for (const event of events) {
      markers.push({
        time: event.date as Time,
        position: event.direction === 'bullish' ? 'belowBar' : 'aboveBar',
        color: event.direction === 'bullish' ? upColor : downColor,
        shape: event.direction === 'bullish' ? 'arrowUp' : 'arrowDown',
        text: eventLabel,
        size: 1.2,
      });
    }

    // The swing that anchors the latest flip: a low for bullish structure, a
    // high for bearish structure. A plain circle points at the pivot, with no
    // trading label attached.
    const lastEvent = chartStructure?.lastEvent ?? null;
    const pivotLevel = lastEvent?.stopLevel ?? null;
    const pivotDate = lastEvent?.stopDate ?? null;
    const pivotBullish = lastEvent?.direction === 'bullish';
    const pivotColor = pivotAccent;
    if (!focused && pivotLevel !== null && pivotDate) {
      markers.push({
        time: pivotDate as Time,
        position: pivotBullish ? 'belowBar' : 'aboveBar',
        color: pivotColor,
        shape: 'circle',
        size: 1,
      });
    }

    if (focused) {
      // Entry and exit for the inspected trade, labelled with prices.
      markers.push({
        time: focused.entryDate as Time,
        position: focused.direction === 'bullish' ? 'belowBar' : 'aboveBar',
        color: METHOD_COLOR[activeMethod],
        shape: focused.direction === 'bullish' ? 'arrowUp' : 'arrowDown',
        text: `${focused.direction === 'bullish' ? 'LONG' : 'SHORT'} ${formatPrice(focused.entry)}`,
        size: 1.4,
      });
      if (focused.exitDate) {
        markers.push({
          time: focused.exitDate as Time,
          position: focused.direction === 'bullish' ? 'aboveBar' : 'belowBar',
          color: EXIT_COLOR[focused.exitReason],
          shape: 'square',
          text:
            focused.r === null
              ? focused.exitReason.toUpperCase()
              : `${rValue(focused.r)} ${focused.exitReason.toUpperCase()}`,
          size: 1.2,
        });
      }
    } else if (SHOW_TRADE_OVERLAY && tradeMode !== 'off' && trades) {
      // Browse mode: every entry and resolved exit for the selected setup.
      for (const trade of trades[tradeMode].slice(-60)) {
        markers.push({
          time: trade.entryDate as Time,
          position: trade.direction === 'bullish' ? 'belowBar' : 'aboveBar',
          color: METHOD_COLOR[tradeMode],
          shape: trade.direction === 'bullish' ? 'arrowUp' : 'arrowDown',
          size: 0.9,
        });
        if (trade.exitDate) {
          markers.push({
            time: trade.exitDate as Time,
            position: trade.direction === 'bullish' ? 'aboveBar' : 'belowBar',
            color: EXIT_COLOR[trade.exitReason],
            shape: 'circle',
            size: 0.7,
          });
        }
      }
    }

    markers.sort((a, b) => String(a.time).localeCompare(String(b.time)));
    series.setMarkers(markers);

    if (focused) {
      // Keep the target visible even when price never reached it.
      const low = Math.min(focused.stop, focused.entry, focused.target);
      const high = Math.max(focused.stop, focused.entry, focused.target);
      series.applyOptions({
        autoscaleInfoProvider: (original: () => AutoscaleInfo | null) => {
          const base = original();
          if (!base) {
            return {
              priceRange: { minValue: low, maxValue: high },
              margins: { above: 10, below: 10 },
            };
          }
          return {
            ...base,
            priceRange: {
              minValue: Math.min(base.priceRange.minValue, low),
              maxValue: Math.max(base.priceRange.maxValue, high),
            },
          };
        },
      });

      series.createPriceLine({
        price: focused.entry,
        color: METHOD_COLOR[activeMethod],
        lineWidth: 1,
        lineStyle: LineStyle.Solid,
        axisLabelVisible: true,
        title: 'entry',
      });
      series.createPriceLine({
        price: focused.stop,
        color: downColor,
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: 'stop',
      });
      series.createPriceLine({
        price: focused.target,
        color: upColor,
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: '2R target',
      });
    } else if (pivotLevel !== null) {
      series.createPriceLine({
        price: pivotLevel,
        color: pivotColor,
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
      });
    }

    if (focused) {
      const exitIdx = focused.exitIdx ?? focused.entryIdx;
      chart.timeScale().setVisibleLogicalRange({
        from: Math.max(0, focused.entryIdx - 28),
        to: Math.min(activeDetail!.bars.length + 1, Math.max(focused.entryIdx + 14, exitIdx + 14)),
      });
    } else {
      const view =
        activeDetail!.timeframe === 'day' ? 126 : activeDetail!.timeframe === 'week' ? 26 : 7;
      chart.timeScale().setVisibleLogicalRange({
        from: Math.max(0, activeDetail!.bars.length - view),
        to: activeDetail!.bars.length + 1,
      });
    }

    return () => {
      chart.remove();
    };
  }, [
    activeDetail,
    theme,
    chartStructure,
    chartMethod,
    trades,
    tradeMode,
    focus,
    focused,
    activeMethod,
    // Re-render the chart at the new size so the bars fill the canvas.
    chartFull,
  ]);

  if (!row) return null;

  const shown = chartStructure ?? activeDetail;
  const recentEvents = shown ? [...shown.events].slice(-8).reverse() : [];
  const currentEvent = shown?.lastEvent ?? null;
  const currentBarsSince = shown?.barsSince ?? null;
  const currentHigh = shown?.activeHigh ?? null;
  const currentLow = shown?.activeLow ?? null;

  // Frozen stop from the shown structure's last shift, measured from the
  // drawer's own close so it stays consistent with the chart above.
  const stopLevel = currentEvent?.stopLevel ?? null;
  const drawerClose = activeDetail?.close ?? row.close;
  const stopPct =
    stopLevel !== null && drawerClose > 0
      ? currentEvent?.direction === 'bearish'
        ? ((stopLevel - drawerClose) / drawerClose) * 100
        : ((drawerClose - stopLevel) / drawerClose) * 100
      : null;
  const stopBreached = stopPct !== null && stopPct < 0;

  const focusPosition =
    focusTrades.length === 0 ? 0 : Math.min(focusIndex + 1, focusTrades.length);

  return (
    <div className="drawer-layer" role="presentation">
      <button
        className="drawer-backdrop"
        aria-label="Close details"
        onClick={onClose}
      />
      <aside
        className="drawer"
        role="dialog"
        aria-modal="true"
        aria-label={`${row.symbol} structure detail`}
      >
        <header className="drawer__head">
          <div>
            <div className="drawer__eyebrow">
              {cleanIndustry(row.industry) ?? 'NSE equity'}
              {row.stage && (
                <>
                  <span className="dot" />
                  <span className="drawer__stage">
                    Stage ·{' '}
                    <b className={`stage--${row.stage.current}`}>
                      {STAGE_NAMES[row.stage.current]}
                    </b>{' '}
                    · {stageAge(row.stage.sessions)}
                  </span>
                </>
              )}
              <span className="dot" />
              {activeDetail ? TIMEFRAME_LABEL[activeDetail.timeframe] : ''}
              {activeDetail ? ` · ${chartConfirmation}-bar confirmation` : ''}
              {activeDetail ? ` · ${SETUP_LABEL[chartMethod]}` : ''}
            </div>
            <h2>
              {row.symbol}
              <span className="drawer__name">{row.name}</span>
            </h2>
            <a
              className="drawer__research"
              href={`#/research/${encodeURIComponent(row.symbol)}`}
            >
              Research links ↗
            </a>
          </div>
          <div className="drawer__price">
            <strong>{formatPrice(row.close)}</strong>
            <span className={row.changePct === null ? 'flat' : row.changePct > 0 ? 'up' : row.changePct < 0 ? 'down' : 'flat'}>
              {formatPct(row.changePct)}
            </span>
          </div>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </header>

        <div className="drawer__body">
          {activeDetail && (
            <div className="drawer__toolbar">
              <div className="drawer__toolbar-group">
                <span className="drawer__toolbar-label">Timeframe</span>
                <div
                  className="segmented"
                  role="group"
                  aria-label="Chart timeframe"
                >
                  {(['day', 'week', 'month'] as Timeframe[]).map((tf) => (
                    <button
                      key={tf}
                      className={chartTimeframe === tf ? 'is-active' : ''}
                      onClick={() => reloadDetail(tf, chartMethod, chartConfirmation)}
                      aria-pressed={chartTimeframe === tf}
                      title={TIMEFRAME_LABEL[tf]}
                    >
                      {TIMEFRAME_LABEL[tf]}
                    </button>
                  ))}
                </div>
              </div>
              <div className="drawer__toolbar-group">
                <span className="drawer__toolbar-label">Swing method</span>
                <div
                  className="segmented"
                  role="group"
                  aria-label="Chart swing method"
                >
                  <button
                    className={chartMethod === 'fractal' ? 'is-active' : ''}
                    onClick={() => { setChartMethod('fractal'); reloadDetail(chartTimeframe, 'fractal', chartConfirmation); }}
                    aria-pressed={chartMethod === 'fractal'}
                    title="Fractal swings (k=2)"
                  >
                    Fractal
                  </button>
                  <button
                    className={chartMethod === 'atr' ? 'is-active' : ''}
                    onClick={() => { setChartMethod('atr'); reloadDetail(chartTimeframe, 'atr', chartConfirmation); }}
                    aria-pressed={chartMethod === 'atr'}
                    title="ATR zigzag swings (14, 2×)"
                  >
                    ATR
                  </button>
                </div>
              </div>
              <div className="drawer__toolbar-group">
                <span className="drawer__toolbar-label">Confirmation</span>
                <div
                  className="segmented"
                  role="group"
                  aria-label="Chart confirmation"
                >
                  {([1, 2] as Confirmation[]).map((item) => (
                    <button
                      key={item}
                      className={chartConfirmation === item ? 'is-active' : ''}
                      onClick={() => { setConfirmationOverride(item); reloadDetail(chartTimeframe, chartMethod, item); }}
                      aria-pressed={chartConfirmation === item}
                      title={
                        item === 1
                          ? 'Confirm on the first close beyond the swing'
                          : 'Require two consecutive closes beyond the swing'
                      }
                    >
                      {item} candle{item === 2 ? 's' : ''}
                    </button>
                  ))}
                </div>
              </div>
              {SHOW_TRADE_OVERLAY && activeDetail?.timeframe === 'day' && trades && (
                <div className="segmented" role="group" aria-label="Backtest overlay">
                  <button
                    className={tradeMode === 'off' ? 'is-active' : ''}
                    onClick={() => {
                      setTradeMode('off');
                      onClearFocus();
                    }}
                    aria-pressed={tradeMode === 'off'}
                  >
                    No trades
                  </button>
                  <button
                    className={tradeMode === 'fractal' ? 'is-active' : ''}
                    onClick={() => {
                      if (focus) switchMethod('fractal');
                      else setTradeMode('fractal');
                    }}
                    aria-pressed={tradeMode === 'fractal'}
                  >
                    Fractal trades
                  </button>
                  <button
                    className={tradeMode === 'atr' ? 'is-active' : ''}
                    onClick={() => {
                      if (focus) switchMethod('atr');
                      else setTradeMode('atr');
                    }}
                    aria-pressed={tradeMode === 'atr'}
                  >
                    ATR trades
                  </button>
                </div>
              )}
              <span className="drawer__legend">
                {focused ? (
                  <>
                    <i className="legend-dot legend-dot--entry" />
                    entry
                    <i className="legend-dot legend-dot--stop" />
                    stop
                    <i className="legend-dot legend-dot--target" />
                    2R target
                  </>
                ) : (
                  <>
                    <i className={`legend-dot legend-dot--${chartMethod}`} />
                    {SETUP_LABEL[chartMethod]}
                    <span>MSS flips · swing point</span>
                  </>
                )}
              </span>
            </div>
          )}

          {focused && (
            <section className="trade-focus" aria-label="Trade inspection">
              <div className="trade-focus__bar">
                <div className="trade-focus__title">
                  <span className="trade-focus__eyebrow">Trade inspection</span>
                  <div className="trade-focus__setup">
                    <button
                      className={activeMethod === 'fractal' ? 'is-active' : ''}
                      onClick={() => switchMethod('fractal')}
                      title="Show the fractal setup for this episode"
                    >
                      Fractal
                    </button>
                    <button
                      className={activeMethod === 'atr' ? 'is-active' : ''}
                      onClick={() => switchMethod('atr')}
                      title="Show the ATR setup for this episode"
                    >
                      ATR
                    </button>
                    <span className={`pill pill--${focused.direction}`}>
                      {focused.direction === 'bullish' ? 'Long' : 'Short'}
                    </span>
                    <span className="trade-focus__count">
                      {focusPosition} / {focusTrades.length}
                    </span>
                  </div>
                </div>
                <div className="trade-focus__nav">
                  <button
                    onClick={() => stepFocus(-1)}
                    disabled={focusIndex <= 0}
                    aria-label="Previous trade"
                  >
                    ←
                  </button>
                  <button
                    onClick={() => stepFocus(1)}
                    disabled={focusIndex >= focusTrades.length - 1}
                    aria-label="Next trade"
                  >
                    →
                  </button>
                  <button
                    className="trade-focus__exit"
                    onClick={onClearFocus}
                  >
                    Exit
                  </button>
                </div>
              </div>

              <div className="trade-focus__grid">
                <div>
                  <span>Entry</span>
                  <strong className="num">{formatPrice(focused.entry)}</strong>
                  <small>{formatDate(focused.entryDate)}</small>
                </div>
                <div>
                  <span>MSS flip</span>
                  <strong className="num">{formatPrice(focused.signalLevel)}</strong>
                  <small>{formatDate(focused.signalDate)}</small>
                </div>
                <div>
                  <span>Stop</span>
                  <strong className="num down">{formatPrice(focused.stop)}</strong>
                  <small>{focused.riskPct.toFixed(2)}% risk</small>
                </div>
                <div>
                  <span>Target</span>
                  <strong className="num up">{formatPrice(focused.target)}</strong>
                  <small>2R</small>
                </div>
                <div>
                  <span>Exit</span>
                  <strong className="num">
                    {focused.exit === null ? '—' : formatPrice(focused.exit)}
                  </strong>
                  <small>
                    {focused.exitDate ? formatDate(focused.exitDate) : 'still open'}
                  </small>
                </div>
                <div>
                  <span>Result</span>
                  <strong
                    className={`num ${focused.r === null ? 'flat' : focused.r > 0 ? 'up' : focused.r < 0 ? 'down' : 'flat'}`}
                  >
                    {rValue(focused.r)}
                  </strong>
                  <small>{focused.exitReason}</small>
                </div>
                <div>
                  <span>MFE / MAE</span>
                  <strong className="num">
                    <span className="up">{rValue(focused.mfeR)}</span>
                    {' / '}
                    <span className="down">{rValue(focused.maeR)}</span>
                  </strong>
                  <small>{focused.barsHeld ?? '—'} bars held</small>
                </div>
              </div>

              <p className="trade-focus__note">{reasonText(focused, activeMethod)}</p>
            </section>
          )}

          <div className="drawer__chart">
            <button
              className="chart-expand"
              onClick={() => setChartFull(true)}
              aria-label="Full screen chart"
              title="Full screen"
            >
              <svg
                viewBox="0 0 16 16"
                width="14"
                height="14"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M6 2H2v4M10 14h4v-4M14 6V2h-4M2 10v4h4" />
              </svg>
            </button>
            {loading && !activeDetail && (
              <div className="chart-loading">
                <span className="spinner" /> Computing structure…
              </div>
            )}
            {!chartFull && <div ref={chartRef} className="chart-canvas" />}
          </div>

          {chartFull &&
            createPortal(
              <div className="chart-full" role="dialog" aria-modal="true" aria-label={`${row.symbol} chart, full screen`}>
                <div className="chart-full__bar">
                  <strong>{row.symbol}</strong>
                  <span className="chart-full__name">{row.name}</span>
                  <div className="chart-full__controls">
                    <div className="segmented" role="group" aria-label="Chart timeframe">
                      {(['day', 'week', 'month'] as Timeframe[]).map((tf) => (
                        <button
                          key={tf}
                          className={chartTimeframe === tf ? 'is-active' : ''}
                          onClick={() => reloadDetail(tf, chartMethod, chartConfirmation)}
                          aria-pressed={chartTimeframe === tf}
                        >
                          {TIMEFRAME_LABEL[tf]}
                        </button>
                      ))}
                    </div>
                    <div className="segmented" role="group" aria-label="Chart swing method">
                      <button
                        className={chartMethod === 'fractal' ? 'is-active' : ''}
                        onClick={() => { setChartMethod('fractal'); reloadDetail(chartTimeframe, 'fractal', chartConfirmation); }}
                        aria-pressed={chartMethod === 'fractal'}
                      >
                        Fractal
                      </button>
                      <button
                        className={chartMethod === 'atr' ? 'is-active' : ''}
                        onClick={() => { setChartMethod('atr'); reloadDetail(chartTimeframe, 'atr', chartConfirmation); }}
                        aria-pressed={chartMethod === 'atr'}
                      >
                        ATR
                      </button>
                    </div>
                    <div className="segmented" role="group" aria-label="Chart confirmation">
                      {([1, 2] as Confirmation[]).map((item) => (
                        <button
                          key={item}
                          className={chartConfirmation === item ? 'is-active' : ''}
                          onClick={() => { setConfirmationOverride(item); reloadDetail(chartTimeframe, chartMethod, item); }}
                          aria-pressed={chartConfirmation === item}
                        >
                          {item}c
                        </button>
                      ))}
                    </div>
                  </div>
                  <button
                    className="icon-btn"
                    onClick={() => {
                      if (startFull) {
                        onClose();
                        return;
                      }
                      setChartFull(false);
                    }}
                    aria-label="Exit full screen"
                  >
                    ✕
                  </button>
                </div>
                <div className="chart-full__body">
                  <div ref={chartRef} className="chart-canvas" />
                </div>
              </div>,
              document.body,
            )}

          {activeDetail && (
            <>
              <div className="stat-grid">
                <div className="stat">
                  <span className="stat__label">Last shift</span>
                  <span className="stat__value">
                    {currentEvent ? (
                      <span className={`pill pill--${currentEvent.direction}`}>
                        {currentEvent.direction === 'bullish' ? 'Bullish' : 'Bearish'}
                      </span>
                    ) : (
                      'None'
                    )}
                  </span>
                  <span className="stat__sub">
                    {currentBarsSince === null
                      ? 'No confirmed shift in range'
                      : currentBarsSince === 0
                        ? `Confirmed this bar · broke ${formatPrice(currentEvent?.level)}`
                        : `${currentBarsSince} ${currentBarsSince === 1 ? 'bar' : 'bars'} ago · ${formatDate(currentEvent?.date)} · broke ${formatPrice(currentEvent?.level)}`}
                  </span>
                </div>
                <div className="stat">
                  <span className="stat__label">MSS stop</span>
                  <span
                    className={`stat__value num${stopBreached ? ' down' : ''}`}
                  >
                    {formatPrice(stopLevel)}
                  </span>
                  <span className={`stat__sub${stopBreached ? ' down' : ''}`}>
                    {stopPct === null
                      ? 'No stop recorded'
                      : `${Math.abs(stopPct).toFixed(1)}% ${
                          stopBreached ? 'past' : 'from CMP'
                        }${
                          currentEvent?.stopDate
                            ? ` · set ${formatDateShort(currentEvent.stopDate)}`
                            : ''
                        }`}
                  </span>
                </div>
                <div className="stat">
                  <span className="stat__label">Move since shift</span>
                  <span
                    className={`stat__value num ${
                      currentEvent
                        ? row.close >= currentEvent.close
                          ? 'up'
                          : 'down'
                        : ''
                    }`}
                  >
                    {formatPct(
                      currentEvent
                        ? (row.close / currentEvent.close - 1) * 100
                        : null,
                    )}
                  </span>
                  <span className="stat__sub">
                    {activeDetail?.bars.length} bars in detection range
                  </span>
                </div>
                <div className="stat">
                  <span className="stat__label">Active swing</span>
                  <span className="stat__value num">
                    {currentLow !== null
                      ? `S ${formatPrice(currentLow)}`
                      : currentHigh !== null
                        ? `R ${formatPrice(currentHigh)}`
                        : '—'}
                  </span>
                  <span className="stat__sub">
                    {currentLow !== null && currentHigh !== null
                      ? `R ${formatPrice(currentHigh)} · next flip levels`
                      : currentLow !== null
                        ? 'Next bearish flip'
                        : currentHigh !== null
                          ? 'Next bullish flip'
                          : 'One side already broken'}
                  </span>
                </div>
              </div>

              <section className="timeline">
                <h3>Recent shifts</h3>
                {recentEvents.length === 0 ? (
                  <p className="muted">No confirmed structure shift in this series.</p>
                ) : (
                  <ul>
                    {recentEvents.map((event) => (
                      <li key={`${event.date}-${event.direction}`}>
                        <span className="timeline__date">{formatDate(event.date)}</span>
                        <span className={`pill pill--${event.direction}`}>
                          {event.direction === 'bullish' ? 'Bullish' : 'Bearish'}
                        </span>
                        <span className="timeline__level num">
                          broke {formatPrice(event.level)}
                        </span>
                        <span className="timeline__close num">
                          close {formatPrice(event.close)}
                        </span>
                        <span className="timeline__pct num">
                          {formatPct(event.breakoutPct)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {symbolDeals && symbolDeals.length > 0 && (
                <section className="deals-mini" aria-label="Bulk and block deals">
                  <div className="deals-mini__head">
                    <h3>Bulk / block deals</h3>
                    <a
                      className="deals-mini__all"
                      href={`#/deals/${encodeURIComponent(row.symbol)}`}
                      onClick={(event) => event.stopPropagation()}
                    >
                      View all →
                    </a>
                  </div>
                  <ul className="deals-mini__list">
                    {symbolDeals.slice(0, 6).map((deal) => (
                      <li key={deal.id} className="deals-mini__row">
                        <span className="deals-mini__date">
                          {formatDateShort(deal.date)}
                        </span>
                        <span
                          className={`pill ${
                            deal.side === 'BUY' ? 'pill--bullish' : 'pill--bearish'
                          }`}
                        >
                          {deal.side === 'BUY' ? 'Buy' : 'Sell'}
                        </span>
                        <span className="num">{formatShares(deal.qty)}</span>
                        <span className="num">{formatPrice(deal.price)}</span>
                        <span className="num">{formatValue(deal.value)}</span>
                        <span className="deals-mini__client">
                          {deal.client ?? '—'}
                        </span>
                      </li>
                    ))}
                  </ul>
                  {symbolDeals.length > 6 && (
                    <p className="deals-mini__more">
                      +{symbolDeals.length - 6} more in the last 90 days
                    </p>
                  )}
                </section>
              )}

              <p className="drawer__note">
                Detection uses the full 3-year series; the chart starts at a
                6-month view.{' '}
                {focused
                  ? `Inspecting one ${SETUP_LABEL[activeMethod]} trade on daily bars. The MSS arrows are this setup’s own flips (1-bar confirmation), so the entry should sit on the bar right after its arrow.`
                  : `Arrows are ${SETUP_LABEL[chartMethod]} MSS flips (${chartConfirmation}-bar confirmation). The circled point is the last confirmed swing low after a bullish flip (or swing high after a bearish flip) — the pivot the shift is measured against.`}
                {activeDetail?.provisional &&
                  ' Today’s bar is still forming and is excluded from confirmation.'}
              </p>
            </>
          )}
        </div>
      </aside>
    </div>
  );
}
