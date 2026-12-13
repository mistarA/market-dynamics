import { put } from '@vercel/blob';
import { buildSnapshot } from '../src/lib/buildSnapshot.js';
import type { BuildReport } from '../src/lib/buildSnapshot.js';
import { istMarketState } from '../src/lib/date.js';
import { adjustTuples } from '../src/lib/adjust.js';
import { appendFromBhavcopy, collectSessions } from '../src/lib/server/append.js';
import type { AppendResult } from '../src/lib/server/append.js';
import { runtime } from '../src/lib/server/runtime.js';
import {
  readCoreSnapshot,
  readScripcodes,
  writeScripcodes,
} from '../src/lib/server/state.js';
import type { CatalogueCache } from '../src/lib/server/catalogue.js';
import { fetchSymbols, type ScripcodeMap } from '../src/lib/symbols.js';
import {
  analyse,
  applyRelativeStrength,
  tuplesToBars,
} from '../src/lib/rank.js';
import type { AnalysisContext, Row, Snapshot } from '../src/lib/types.js';

/**
 * Rebuild the core snapshot from the NSE charting API and publish it to Blob.
 *
 * Authorisation: the browser Refresh button POSTs without credentials. The
 * scheduled cron (GET) must present `Authorization: Bearer <secret>` when
 * CRON_SECRET (or REFRESH_SECRET) is configured.
 */

type Req = {
  method?: string;
  headers?: Record<string, string | string[] | undefined>;
};

type Res = {
  status: (code: number) => Res;
  json: (body: unknown) => void;
  setHeader: (name: string, value: string) => void;
};

const SNAPSHOT_PATH = 'snapshots/snapshot.json';
const VERSION_PATH = 'snapshots/version.json';

/**
 * Publish once at least this share of the universe came back fresh. Below it
 * NSE is blocked broadly, the carried-forward data would dominate, and the
 * previous snapshot is the better answer.
 */
const MIN_FRESH_COVERAGE = 0.7;
/** Fetch budget; the function is capped at 60s including the Blob writes. */
const FETCH_BUDGET_MS = 42_000;

function headerValue(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

/** NSE gateway pages are HTML; keep them out of API responses and logs. */
function cleanMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const text = raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > 220 ? `${text.slice(0, 220)}…` : text;
}

/**
 * One cheap symbol decides whether the charting API is serving bars at all.
 * While it answers with empty series, running the full 50-symbol build only
 * burns the function budget that the bhavcopy catch-up needs.
 */
async function chartingHasBars(
  scripcodes: ScripcodeMap,
  fromDate: string,
  toDate: string,
): Promise<boolean> {
  const probe = await fetchSymbols(['RELIANCE'], {
    scripcodes,
    fromDate,
    toDate,
    concurrency: 1,
    deadlineAt: Date.now() + 15_000,
  }).catch(() => null);
  return (probe?.reports[0]?.bars ?? 0) > 0;
}

export default async function handler(req: Req, res: Res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method && !['GET', 'POST'].includes(req.method)) {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const token = process.env.BLOB_READ_WRITE_TOKEN;
  const local = !token && !process.env.VERCEL;

  if (!token && !local) {
    res.status(503).json({
      error:
        'Blob storage is not configured. Set BLOB_READ_WRITE_TOKEN, or run `npm run backfill` locally.',
    });
    return;
  }

  const secret = process.env.CRON_SECRET ?? process.env.REFRESH_SECRET;
  // The browser Refresh button POSTs without credentials; the scheduled cron
  // (GET) must present the secret when one is configured.
  if (req.method !== 'POST' && secret) {
    const auth = headerValue(req.headers?.authorization);
    if (auth !== `Bearer ${secret}`) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
  }

  const started = Date.now();
  const rt = runtime();

  try {
    const scripcodes = await readScripcodes(rt);
    const previous = await readCoreSnapshot(rt);
    const cachedCatalogue = await rt.store.read<CatalogueCache>(rt.path.catalogue);

    // Nothing to do: the snapshot already covers today. Returning early avoids
    // re-publishing identical data and churning the client's version check.
    const market = istMarketState();
    if (previous?.asOf && market.today <= previous.asOf) {
      res.status(200).json({
        ok: true,
        version: previous.version,
        asOf: previous.asOf,
        source: previous.source,
        sessions: 0,
        coverage: previous.coverage ?? 1,
        covered: 1,
        carried: previous.carried ?? 0,
        retried: 0,
        recovered: 0,
        durationMs: Date.now() - started,
        note: 'already current',
      });
      return;
    }

    // Save resolved scripcodes even when the run is partial. They are what lets
    // the next refresh skip symbolsDynamic, the endpoint that 403s under load.
    const build = async () => {
      try {
        return await buildSnapshot({
          years: 3,
          // Gentle enough to stay under NSE's throttle on a normal evening.
          concurrency: 6,
          writeLocal: local,
          scripcodes,
          previous,
          catalogue: cachedCatalogue?.indices,
          budgetMs: FETCH_BUDGET_MS,
        });
      } finally {
        try {
          await writeScripcodes(rt, scripcodes);
        } catch (error) {
          console.error(
            JSON.stringify({
              phase: 'scripcodes',
              ok: false,
              error: cleanMessage(error),
            }),
          );
        }
      }
    };

    let snapshot: Snapshot | null = null;
    let report: BuildReport | null = null;
    let failure: string | null = null;

    const probeFrom = new Date(
      Date.parse(`${market.today}T00:00:00Z`) - 30 * 86_400_000,
    )
      .toISOString()
      .slice(0, 10);
    const chartingLive = await chartingHasBars(
      scripcodes,
      probeFrom,
      market.today,
    );

    if (!chartingLive) {
      failure = 'NSE charting returned no bars (outage)';
      console.error(
        JSON.stringify({ phase: 'probe', ok: false, charting: 'empty' }),
      );
    } else {
      try {
        const built = await build();
        if (built.report.coverage >= MIN_FRESH_COVERAGE) {
          snapshot = built.snapshot;
          report = built.report;
        } else {
          failure = `NSE returned fresh bars for only ${Math.round(
            built.report.coverage * 100,
          )}% of symbols`;
          console.error(
            JSON.stringify({
              phase: 'validate',
              ok: false,
              coverage: built.report.coverage,
              covered: built.report.covered,
              carried: built.report.carried,
              failed: built.report.failed,
            }),
          );
        }
      } catch (error) {
        failure = cleanMessage(error);
        console.error(
          JSON.stringify({ phase: 'build', ok: false, error: failure }),
        );
      }
    }

    // The charting API currently answers with empty series for every symbol.
    // Rather than publish nothing, move the snapshot forward from the daily
    // bhavcopy archive, which still works.
    let appended: AppendResult | null = null;
    if (!snapshot) {
      try {
        appended = previous ? await appendFromBhavcopy(previous) : null;
      } catch (error) {
        console.error(
          JSON.stringify({
            phase: 'bhavcopy',
            ok: false,
            error: cleanMessage(error),
          }),
        );
      }
      if (!appended) {
        // Already current (or no newer session yet): re-publish the existing
        // snapshot with the split payload so core/bars stay in sync.
        const daysBehind = previous
          ? Math.round(
              (Date.parse(`${market.today}T00:00:00Z`) -
                Date.parse(`${previous.asOf}T00:00:00Z`)) /
                86_400_000,
            )
          : 999;
        if (previous && daysBehind <= 2) {
          snapshot = previous;
          console.log(
            JSON.stringify({
              phase: 'bhavcopy',
              ok: true,
              asOf: previous.asOf,
              sessions: 0,
              note: 'already current',
            }),
          );
        } else {
          res.status(502).json({
            error: failure ?? 'Refresh failed',
            detail: previous
              ? `No bhavcopy session newer than ${previous.asOf}`
              : 'No previous snapshot to append to',
          });
          return;
        }
      } else {
        snapshot = appended.snapshot;
        console.log(
          JSON.stringify({
            phase: 'bhavcopy',
            ok: true,
            asOf: snapshot.asOf,
            sessions: appended.sessions,
            covered: appended.covered,
            total: appended.total,
          }),
        );
      }
    }

    if (report && report.carried > 0) {
      console.warn(
        JSON.stringify({
          phase: 'validate',
          ok: true,
          partial: true,
          coverage: report.coverage,
          covered: report.covered,
          carried: report.carried,
          retried: report.retried,
          recovered: report.recovered,
          stale: report.stale,
        }),
      );
    }

    const coverage = report?.coverage ?? snapshot.coverage ?? 0;
    const covered =
      report?.covered ??
      (appended && appended.total > 0 ? appended.covered / appended.total : 1);
    const carried = report?.carried ?? snapshot.carried ?? 0;
    const retried = report?.retried ?? 0;
    const recovered = report?.recovered ?? 0;
    const stale = report?.stale ?? 0;

    const body = JSON.stringify(snapshot);
    const version = {
      version: snapshot.version,
      asOf: snapshot.asOf,
      generatedAt: snapshot.generatedAt,
      symbols: Object.keys(snapshot.symbols).length,
      indices: snapshot.catalogue.length,
      bytes: body.length,
    };

    if (!local) {
      await put(SNAPSHOT_PATH, body, {
        access: 'public',
        contentType: 'application/json',
        addRandomSuffix: false,
        cacheControlMaxAge: 60,
      });
      await put(VERSION_PATH, JSON.stringify(version), {
        access: 'public',
        contentType: 'application/json',
        addRandomSuffix: false,
        cacheControlMaxAge: 0,
      });
      // Split payload: first paint only needs rows + meta. Bars are lazy.
      const coreBody = JSON.stringify({ ...snapshot, symbols: {}, rows: snapshot.rows });
      const barsBody = JSON.stringify({
        version: snapshot.version,
        asOf: snapshot.asOf,
        symbols: snapshot.symbols,
      });
      await put('snapshots/core.json', coreBody, {
        access: 'public',
        contentType: 'application/json',
        addRandomSuffix: false,
        cacheControlMaxAge: 60,
      });
      await put('snapshots/bars.json', barsBody, {
        access: 'public',
        contentType: 'application/json',
        addRandomSuffix: false,
        cacheControlMaxAge: 60,
      });
    }

    const catalogueCache: CatalogueCache = {
      generatedAt: snapshot.generatedAt,
      indices: snapshot.catalogue,
    };
    await rt.store.write(rt.path.catalogue, catalogueCache);
    await writeScripcodes(rt, scripcodes);

    // Keep cached index datasets (Nifty Next 50, Bank, …) current too. They are
    // built once from bhavcopy and never touched by the cron otherwise.
    try {
      const backfilled = snapshot.backfilledIndices ?? [];
      for (const slug of backfilled) {
        const info = snapshot.catalogue.find((i: any) => i.slug === slug);
        if (!info) continue;
        const path = rt.path.index(slug);
        const dataset = await rt.store.read<any>(path).catch(() => null);
        if (!dataset?.data || !dataset.asOf || dataset.asOf >= snapshot.asOf) continue;
        const { sessions, byDate } = await collectSessions(
          dataset.asOf,
          snapshot.asOf,
          12,
        );
        if (sessions.length === 0) continue;
        const data = { ...dataset.data } as Record<string, any>;
        const newest = sessions[sessions.length - 1];
        let covered = 0;
        for (const [sym, meta] of Object.entries(data)) {
          const bars = [...(meta.bars ?? [])];
          for (const session of sessions) {
            const bar = byDate.get(session)?.bars.get(sym);
            if (!bar) continue;
            const last = bars[bars.length - 1];
            if (last && last[0] >= session) continue;
            bars.push(bar);
          }
          // Normalise corporate actions in the appended sessions so the
          // index history stays on one price scale.
          const adjusted = adjustTuples(bars);
          data[sym] = { ...meta, bars: adjusted };
          const last = adjusted[adjusted.length - 1];
          if (last && last[0] === newest) covered += 1;
        }
        const updated = {
          ...dataset,
          version: snapshot.version,
          asOf: newest,
          data,
          coverage:
            Object.keys(data).length > 0
              ? covered / Object.keys(data).length
              : dataset.coverage,
        };
        // Rebuild the precomputed table rows too; appending bars alone leaves
        // the client's instant-paint rows frozen at the dataset's build date.
        try {
          const metaFor = (sym: string) => snapshot.symbols[sym] ?? data[sym];
          const barsFor = (sym: string) => {
            const meta = metaFor(sym);
            return meta ? tuplesToBars(meta.bars) : [];
          };
          const rows: Row[] = [];
          const context: AnalysisContext = {
            provisional: false,
            today: snapshot.asOf,
            asOf: snapshot.asOf,
          };
          let staleSymbols = 0;
          for (const sym of dataset.index?.symbols ?? Object.keys(data)) {
            const meta = metaFor(sym);
            if (!meta) continue;
            try {
              rows.push(analyse(sym, meta, 'day', 1, 'atr', context).row);
              const last = meta.bars[meta.bars.length - 1];
              if (!last || last[0] < newest) staleSymbols += 1;
            } catch {
              // A single bad symbol must not block the dataset.
            }
          }
          applyRelativeStrength(rows, barsFor);
          updated.rows = rows;
          updated.rowsMethod = 'atr';
          updated.carried = staleSymbols;
        } catch (error) {
          console.error(
            JSON.stringify({
              phase: 'index-rows',
              ok: false,
              key: info.key,
              error: cleanMessage(error),
            }),
          );
        }
        await rt.store.write(rt.path.index(slug, snapshot.version), updated);
        await rt.store.write(rt.path.index(slug), updated);
      }
    } catch (error) {
      console.error(
        JSON.stringify({
          phase: 'index-datasets',
          ok: false,
          error: cleanMessage(error),
        }),
      );
    }

    const durationMs = Date.now() - started;
    console.log(
      JSON.stringify({
        phase: 'refresh',
        mode: local ? 'local' : 'blob',
        ok: true,
        version: snapshot.version,
        asOf: snapshot.asOf,
        source: snapshot.source,
        sessions: appended?.sessions.length ?? 0,
        coverage,
        covered,
        carried,
        retried,
        recovered,
        stale,
        indices: snapshot.catalogue.length,
        fetchMs: report?.timings.fetchMs ?? 0,
        writeMs: report?.timings.writeMs ?? 0,
        durationMs,
        bytes: body.length,
      }),
    );

    res.status(200).json({
      ok: true,
      ...version,
      source: snapshot.source,
      coverage,
      covered,
      carried,
      retried,
      recovered,
      sessions: appended?.sessions.length ?? 0,
      durationMs,
    });
  } catch (error) {
    const message = cleanMessage(error);
    console.error(JSON.stringify({ phase: 'refresh', ok: false, error: message }));
    res.status(500).json({ error: message });
  }
}
