import { useEffect, useMemo, useRef, useState } from 'react';
import { useNarrow } from './Table';
import { Dropdown } from './Dropdown';
import { useBackClose } from '../lib/backPress';
import { fetchDeals } from '../lib/api';
import { formatDate, formatDateShort } from '../lib/date';
import { formatPrice, formatShares, formatValue } from '../lib/format';
import type {
  Deal,
  DealSide,
  DealType,
  DealsResponse,
} from '../lib/types';

type SideFilter = 'all' | DealSide;
type SortKey = 'symbol' | 'qty' | 'value' | 'count';

type Props = {
  /** Set when the page was opened for one symbol from the detail drawer. */
  symbol: string | null;
  onClose: () => void;
  /** Open the symbol's research overlay without leaving the deals page. */
  onResearch: (symbol: string) => void;
};

type DealGroup = {
  symbol: string;
  name: string;
  deals: Deal[];
  count: number;
  qty: number;
  value: number;
  buyQty: number;
  sellQty: number;
  lastDate: string;
};

const SORT_OPTIONS: { key: SortKey; label: string }[] = [
  { key: 'symbol', label: 'Symbol' },
  { key: 'qty', label: 'Shares' },
  { key: 'value', label: 'Deal value' },
  { key: 'count', label: 'Deals' },
];

const TYPE_OPTIONS: { value: DealType; label: string }[] = [
  { value: 'bulk', label: 'Bulk deals' },
  { value: 'block', label: 'Block deals' },
];

const SIDE_OPTIONS: { value: SideFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'BUY', label: 'Buy' },
  { value: 'SELL', label: 'Sell' },
];

/** Collapse caret for company groups: subtle chevron that rotates when shut. */
function GroupCaret({ collapsed }: { collapsed: boolean }) {
  return (
    <svg
      className={`deals__chevron ${collapsed ? 'is-collapsed' : ''}`}
      viewBox="0 0 8 8"
      width="8"
      height="8"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M1.6 3 4 5.4 6.4 3" />
    </svg>
  );
}

/** ↑/→ arrow shown next to a column header when it drives the sort. */
function sortIndicator(
  sort: { key: SortKey; dir: 'asc' | 'desc' },
  key: SortKey,
): string {
  if (sort.key !== key) return '';
  return sort.dir === 'asc' ? ' ↑' : ' ↓';
}

function DealRow({
  deal,
  onResearch,
}: {
  deal: Deal;
  onResearch: (symbol: string) => void;
}) {
  return (
    <div
      className={`deals__grid-row deals__row ${
        deal.side === 'BUY' ? 'is-buy' : 'is-sell'
      }`}
    >
      <span className="deals__caret" />
      <span className="deals__symbol">{deal.symbol}</span>
      <span className="deals__company">
        <a
          className="deals__company-link"
          href={`#/research/${encodeURIComponent(deal.symbol)}`}
          title={`Research ${deal.name}`}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onResearch(deal.symbol);
          }}
        >
          {deal.name}
        </a>
      </span>
      <span className="deals__client">{deal.client ?? '—'}</span>
      <span className={deal.side === 'BUY' ? 'up' : 'down'}>
        {deal.side === 'BUY' ? 'Buy' : 'Sell'}
      </span>
      <span className="num">{formatShares(deal.qty)}</span>
      <span className="num">{formatPrice(deal.price)}</span>
      <span className="num">{formatValue(deal.value)}</span>
    </div>
  );
}

/**
 * Full-screen bulk and block deal browser for the latest NSE session, with a
 * buy/sell filter, search, sorting and company grouping. (NSE retired the
 * historical bulk/block report API and bot-blocks its replacement, so older
 * date ranges are no longer offered.)
 */
export function DealsPage({ symbol, onClose, onResearch }: Props) {
  const narrow = useNarrow();
  const [typeFilter, setTypeFilter] = useState<DealType>('bulk');
  const [side, setSide] = useState<SideFilter>('all');
  const [query, setQuery] = useState('');
  const [sheet, setSheet] = useState<'filters' | 'sort' | null>(null);
  // Deal value is what the page is about; newest disclosures are already
  // the only ones shown, so date sorting adds nothing.
  const [sort, setSort] = useState<{ key: SortKey; dir: 'asc' | 'desc' }>({
    key: 'value',
    dir: 'desc',
  });
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [data, setData] = useState<DealsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [failed, setFailed] = useState<DealType[]>([]);
  const [reload, setReload] = useState(0);
  const freshRef = useRef(false);


  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetchDeals({
      latest: true,
      symbol: symbol ?? undefined,
      type: 'all',
      fresh: freshRef.current,
    })
      .then((response) => {
        if (cancelled) return;
        freshRef.current = false;
        setData(response);
        setFailed(response.failed);
        setLoading(false);
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        freshRef.current = false;
        setError(
          caught instanceof Error ? caught.message : 'Unable to load deals',
        );
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [symbol, reload]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (sheet) {
        setSheet(null);
        return;
      }
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, sheet]);

  useBackClose(sheet !== null, () => setSheet(null));

  // The snapshot endpoint only returns the latest disclosures; rows keep
  // their own trade dates (a block disclosed today may be dated earlier), so
  // no date filtering is applied here.
  const baseRows = useMemo(() => data?.deals ?? [], [data]);

  const typeCounts = useMemo(() => {
    let bulk = 0;
    let block = 0;
    for (const deal of baseRows) {
      if (deal.type === 'bulk') bulk += 1;
      else block += 1;
    }
    return { bulk, block };
  }, [baseRows]);

  const visible = useMemo(() => {
    let rows = baseRows.filter((deal) => deal.type === typeFilter);
    if (side !== 'all') rows = rows.filter((deal) => deal.side === side);
    const needle = query.trim().toLowerCase();
    if (needle) {
      rows = rows.filter(
        (deal) =>
          deal.symbol.toLowerCase().includes(needle) ||
          deal.name.toLowerCase().includes(needle) ||
          (deal.client ?? '').toLowerCase().includes(needle),
      );
    }
    return rows;
  }, [baseRows, typeFilter, side, query]);

  const groups = useMemo(() => {
    const map = new Map<string, DealGroup>();
    for (const deal of visible) {
      const group =
        map.get(deal.symbol) ?? {
          symbol: deal.symbol,
          name: deal.name,
          deals: [],
          count: 0,
          qty: 0,
          value: 0,
          buyQty: 0,
          sellQty: 0,
          lastDate: deal.date,
        };
      group.deals.push(deal);
      group.count += 1;
      group.qty += deal.qty;
      group.value += deal.value;
      if (deal.side === 'BUY') group.buyQty += deal.qty;
      else group.sellQty += deal.qty;
      if (deal.date > group.lastDate) group.lastDate = deal.date;
      map.set(deal.symbol, group);
    }

    // Alphabetical by client inside each group so one client's buys and sells
    // sit together, instead of every buy followed by every sell.
    for (const group of map.values()) {
      group.deals.sort((a, b) => {
        const an = (a.client ?? '').toLowerCase();
        const bn = (b.client ?? '').toLowerCase();
        if (an !== bn) {
          if (!an) return 1; // unnamed clients go last
          if (!bn) return -1;
          return an < bn ? -1 : 1;
        }
        if (a.side !== b.side) return a.side === 'BUY' ? -1 : 1;
        return b.value - a.value;
      });
    }

    const dir = sort.dir === 'asc' ? 1 : -1;
    return [...map.values()].sort((a, b) => {
      switch (sort.key) {
        case 'symbol':
          return (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0) * dir;
        case 'qty':
          return (a.qty - b.qty) * dir;
        case 'value':
          return (a.value - b.value) * dir;
        case 'count':
          return (a.count - b.count) * dir;
        case 'value':
        default:
          return (a.value - b.value) * dir;
      }
    });
  }, [visible, sort]);

  const handleSort = (key: SortKey) => {
    setSort({ key, dir: key === 'symbol' ? 'asc' : 'desc' });
  };

  /** Column-header click: toggles direction, like the dashboard table. */
  const handleSortClick = (key: SortKey) => {
    setSort((current) =>
      current.key === key
        ? { key, dir: current.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: key === 'symbol' ? 'asc' : 'desc' },
    );
  };

  /** Groups start collapsed; the one the page was opened for starts open. */
  const groupDefaultCollapsed = (key: string) => !(symbol !== null && symbol === key);
  const toggleGroup = (key: string) => {
    setCollapsed((current) => ({
      ...current,
      [key]: !(current[key] ?? groupDefaultCollapsed(key)),
    }));
  };

  const isGroupCollapsed = (key: string) =>
    collapsed[key] ?? groupDefaultCollapsed(key);

  const handleRefresh = () => {
    freshRef.current = true;
    setReload((value) => value + 1);
  };

  const sideLabel =
    side === 'all' ? 'All sides' : side === 'BUY' ? 'Buy' : 'Sell';
  const filtersSummary = sideLabel;
  const sortLabel =
    SORT_OPTIONS.find((option) => option.key === sort.key)?.label ??
      'Deal value';
  const sortSummary = `${sortLabel} ${sort.dir === 'asc' ? '↑' : '↓'}`;

  const filtersActive = side !== 'all' || query.trim() !== '';

  // One prominent date for the page. Rows keep their own trade dates, so a
  // block disclosed today may be dated earlier; say so when that happens.
  const dataDates = useMemo(() => {
    const counts = new Map<string, number>();
    for (const deal of visible) {
      counts.set(deal.date, (counts.get(deal.date) ?? 0) + 1);
    }
    const dates = [...counts.entries()].sort((a, b) =>
      a[0] < b[0] ? 1 : -1,
    );
    return { primary: dates[0]?.[0] ?? null, older: dates.slice(1) };
  }, [visible]);


  return (
    <>
      <div
        className="deals"
        role="dialog"
        aria-modal="true"
        aria-label="Bulk and block deals"
      >
      <header className="deals__head">
        <button className="btn btn--ghost deals__back" onClick={onClose}>
          ← Dashboard
        </button>
        <div className="deals__id">
          <div className="deals__eyebrow">
            NSE disclosures
            {failed.length > 0 ? ' · partial data' : ''}
          </div>
          <h1>Bulk &amp; block deals</h1>
          {dataDates.primary && (
            <p className="deals__asof">
              <span className="deals__asof-date">
                {formatDate(dataDates.primary)}
              </span>
              {dataDates.older.length > 0 && (
                <span className="deals__asof-sub">
                  {' · '}
                  {dataDates.older
                    .map(([date, count]) => `${count} dated ${formatDateShort(date)}`)
                    .join(', ')}
                </span>
              )}
            </p>
          )}
        </div>
        <div className="deals__head-actions">
          <button className="btn btn--ghost" onClick={handleRefresh} disabled={loading}>
            {loading ? <span className="spinner" aria-hidden="true" /> : null}
            Refresh
          </button>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
      </header>

      <div className="deals__tabs" role="tablist" aria-label="Deal type">
        {TYPE_OPTIONS.map((option) => (
          <button
            key={option.value}
            role="tab"
            aria-selected={typeFilter === option.value}
            className={`deals__tab ${typeFilter === option.value ? 'is-active' : ''}`}
            onClick={() => setTypeFilter(option.value)}
          >
            {option.label}
            <span className="deals__tab-count">
              {option.value === 'bulk' ? typeCounts.bulk : typeCounts.block}
            </span>
          </button>
        ))}
      </div>

      <div className="deals__bar">
        <div className="controls">
          <Dropdown
            className="controls__dropdown"
            label={
              <>
                <span>Filters</span>
                <span className="controls__filters-sum" aria-hidden="true">
                  {filtersSummary}
                </span>
              </>
            }
          >
            <div className="dropdown__group">
              <span className="dropdown__label">Side</span>
              <div className="segmented" role="group" aria-label="Buy or sell">
                {SIDE_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    className={side === option.value ? 'is-active' : ''}
                    onClick={() => setSide(option.value)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>

          </Dropdown>

          <Dropdown
            className="controls__dropdown"
            label={
              <>
                <span>Sort</span>
                <span className="controls__filters-sum" aria-hidden="true">
                  {sortSummary}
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
                    onClick={() => handleSort(option.key)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="dropdown__group dropdown__group--row">
              <span className="dropdown__label">Order</span>
              <div className="segmented" role="group" aria-label="Sort order">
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

          <input
            className="controls__search"
            type="search"
            aria-label="Search deals"
            placeholder="Symbol, company or client"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
      </div>

      {failed.length > 0 && (
        <p className="deals__warn">
          Couldn’t load {failed.join(' and ')} deals from NSE; showing the rest.
        </p>
      )}

      {symbol && (
        <div className="deals__symbol">
          <span>
            Showing <strong>{symbol}</strong>
          </span>
          <a
            href="#/deals"
            onClick={(event) => {
              event.preventDefault();
              window.location.hash = '#/deals';
            }}
          >
            Clear
          </a>
        </div>
      )}

      {error && (
        <div className="deals__empty">
          <p>{error}</p>
          <button className="btn btn--ghost" onClick={handleRefresh}>
            Retry
          </button>
        </div>
      )}

      {!error && visible.length === 0 && !loading && (
        <div className="deals__empty">
          <p>
            No {typeFilter === 'bulk' ? 'bulk' : 'block'} deals found for this
            session.
          </p>
          {filtersActive && (
            <button
              className="btn btn--ghost"
              onClick={() => {
                setSide('all');
                setQuery('');
              }}
            >
              Clear filters
            </button>
          )}
        </div>
      )}

      {!error && (visible.length > 0 || loading) && (narrow ? (
        <div className="deals__cards">
          {loading && (
            <div className="deals__status">
              <span className="spinner" aria-hidden="true" />
              Loading deals…
            </div>
          )}
          {!loading &&
            groups.map((group) => {
              const isCollapsed = isGroupCollapsed(group.symbol);
              return (
                <div
                  key={group.symbol}
                  className="deals__card deals__card--group"
                >
                  <div
                    className="deals__card-head"
                    onClick={() => toggleGroup(group.symbol)}
                  >
                    <span className="deals__caret">
                      <GroupCaret collapsed={isCollapsed} />
                    </span>
                    <span className="deals__symbol">{group.symbol}</span>
                    <a
                      className="deals__card-name"
                      href={`#/research/${encodeURIComponent(group.symbol)}`}
                      title={`Research ${group.name}`}
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        onResearch(group.symbol);
                      }}
                    >
                      {group.name}
                    </a>
                    <span className="deals__group-count">
                      {group.count} {group.count === 1 ? 'deal' : 'deals'}
                    </span>
                  </div>
                  <div className="deals__card-meta deals__card-meta--group">
                    <span className={group.buyQty > 0 ? 'up' : 'is-empty'}>
                      {group.buyQty > 0
                        ? `Buy ${formatShares(group.buyQty)}`
                        : ''}
                    </span>
                    <span className="num">{formatShares(group.qty)} sh</span>
                    <span className={group.sellQty > 0 ? 'down' : 'is-empty'}>
                      {group.sellQty > 0
                        ? `Sell ${formatShares(group.sellQty)}`
                        : ''}
                    </span>
                    <span className="num">{formatValue(group.value)}</span>
                  </div>
                  {!isCollapsed &&
                    group.deals.map((deal) => (
                      <div
                        key={deal.id}
                        className={`deals__card deals__card--deal ${
                          deal.side === 'BUY' ? 'is-buy' : 'is-sell'
                        }`}
                      >
                        <span className="sr-only">
                          {deal.side === 'BUY' ? 'Buy' : 'Sell'} deal
                        </span>
                        <div className="deals__card-head">
                          <span className="deals__card-client">
                            {deal.client ?? '—'}
                          </span>
                          <span className="num deals__card-value">
                            {formatValue(deal.value)}
                          </span>
                        </div>
                        <div className="deals__card-meta">
                          <span className="num">
                            {formatShares(deal.qty)} sh
                          </span>
                          <span className="num">@ {formatPrice(deal.price)}</span>
                        </div>
                      </div>
                    ))}
                </div>
              );
            })}
        </div>
      ) : (
        <div className="deals__board">
          <div className="deals__grid-head">
            <span className="deals__caret" aria-hidden="true" />
            <span
              className="sortable"
              onClick={() => handleSortClick('symbol')}
              aria-sort={
                sort.key === 'symbol'
                  ? sort.dir === 'asc'
                    ? 'ascending'
                    : 'descending'
                  : 'none'
              }
            >
              Symbol{sortIndicator(sort, 'symbol')}
            </span>
            <span>Company</span>
            <span>Client</span>
            <span>Side</span>
            <span
              className="num sortable"
              onClick={() => handleSortClick('qty')}
              aria-sort={
                sort.key === 'qty'
                  ? sort.dir === 'asc'
                    ? 'ascending'
                    : 'descending'
                  : 'none'
              }
            >
              Shares{sortIndicator(sort, 'qty')}
            </span>
            <span className="num">Price</span>
            <span
              className="num sortable"
              onClick={() => handleSortClick('value')}
              aria-sort={
                sort.key === 'value'
                  ? sort.dir === 'asc'
                    ? 'ascending'
                    : 'descending'
                  : 'none'
              }
            >
              Value{sortIndicator(sort, 'value')}
            </span>
          </div>

          {loading && (
            <div className="deals__status">
              <span className="spinner" aria-hidden="true" />
              Loading deals…
            </div>
          )}

          {!loading &&
            groups.map((group) => {
              const isCollapsed = isGroupCollapsed(group.symbol);
              return (
                <div key={group.symbol} className="deals__group-box">
                  <div
                    className="deals__grid-row deals__group-row"
                    onClick={() => toggleGroup(group.symbol)}
                  >
                    <span className="deals__caret">
                      <GroupCaret collapsed={isCollapsed} />
                    </span>
                    <span className="deals__symbol">{group.symbol}</span>
                    <span className="deals__company deals__company--wide">
                      <a
                        className="deals__company-link"
                        href={`#/research/${encodeURIComponent(group.symbol)}`}
                        title={`Research ${group.name}`}
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          onResearch(group.symbol);
                        }}
                      >
                        {group.name}
                      </a>
                      <span className="deals__group-count">
                        {group.count}{' '}
                        {group.count === 1 ? 'deal' : 'deals'}
                      </span>
                    </span>
                    <span>
                      <span className="deals__split">
                        {group.buyQty > 0 && (
                          <span className="up">
                            Buy {formatShares(group.buyQty)}
                          </span>
                        )}
                        {group.sellQty > 0 && (
                          <span className="down">
                            Sell {formatShares(group.sellQty)}
                          </span>
                        )}
                      </span>
                    </span>
                    <span className="num">{formatShares(group.qty)}</span>
                    <span className="num muted">—</span>
                    <span className="num">{formatValue(group.value)}</span>
                  </div>
                  {!isCollapsed &&
                    group.deals.map((deal) => (
                      <DealRow
                        key={deal.id}
                        deal={deal}
                        onResearch={onResearch}
                      />
                    ))}
                </div>
              );
            })}
        </div>
      ))}
      </div>

      <nav className="dock deals__dock" aria-label="Deal controls">
        <button
          className="dock__btn"
          onClick={() => setSheet('filters')}
          aria-haspopup="dialog"
          aria-expanded={sheet === 'filters'}
        >
          <span className="dock__label">Filters</span>
          <span className="dock__value">{sideLabel}</span>
        </button>
        <button
          className="dock__btn"
          onClick={() => setSheet('sort')}
          aria-haspopup="dialog"
          aria-expanded={sheet === 'sort'}
        >
          <span className="dock__label">Sort</span>
          <span className="dock__value">{sortSummary}</span>
        </button>
      </nav>

      {sheet && (
        <div className="sheet-layer deals__sheet" role="presentation">
          <button
            className="sheet-backdrop"
            aria-label={sheet === 'sort' ? 'Close sort' : 'Close filters'}
            onClick={() => setSheet(null)}
          />
          <section
            className="sheet"
            role="dialog"
            aria-modal="true"
            aria-label={sheet === 'sort' ? 'Sort' : 'Filters'}
          >
            <header className="sheet__head">
              <strong>{sheet === 'sort' ? 'Sort by' : 'Filters'}</strong>
              <button
                className="icon-btn"
                onClick={() => setSheet(null)}
                aria-label="Close"
              >
                ✕
              </button>
            </header>

            {sheet === 'sort' ? (
              <>
                <div className="sheet__group">
                  <span className="sheet__label">Sort by</span>
                  <div className="sheet__options" role="group" aria-label="Sort">
                    {SORT_OPTIONS.map((option) => (
                      <button
                        key={option.key}
                        className={sort.key === option.key ? 'is-active' : ''}
                        onClick={() => handleSort(option.key)}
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

                <div className="sheet__group">
                  <span className="sheet__label">Order</span>
                  <div
                    className="segmented sheet__seg"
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
              </>
            ) : (
              <>
                <div className="sheet__group">
                  <span className="sheet__label">Side</span>
                  <div
                    className="segmented sheet__seg"
                    role="group"
                    aria-label="Buy or sell"
                  >
                    {SIDE_OPTIONS.map((option) => (
                      <button
                        key={option.value}
                        className={side === option.value ? 'is-active' : ''}
                        onClick={() => setSide(option.value)}
                      >
                        {option.label}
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
    </>
  );
}
