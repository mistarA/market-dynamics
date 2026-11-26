import { runtime } from '../src/lib/server/runtime.js';
import {
  loadSymbolMap,
  lookupSymbols,
  symbolCoverage,
} from '../src/lib/server/symbols.js';

/**
 * Cross-index symbol lookup for the dashboard search box.
 *
 *   /api/symbols?q=TATA        -> matches across all catalogue indices
 *   /api/symbols?refresh=1     -> force a full rebuild of the reverse map
 *
 * The first request after a cold cache builds the whole map (one cheap NSE
 * constituents call per index) and persists it; later requests refresh a
 * bounded stale batch and answer from cache.
 */

export const maxDuration = 60;

type Req = { method?: string; url?: string };
type Res = {
  status: (code: number) => Res;
  json: (body: unknown) => void;
  setHeader: (name: string, value: string) => void;
};

export default async function handler(req: Req, res: Res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method && req.method !== 'GET') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const url = new URL(req.url ?? '/', 'http://localhost');
  const query = url.searchParams.get('q') ?? '';
  const refresh = /[?&]refresh=1(?:&|$)/.test(req.url ?? '');

  try {
    const { cache, catalogue, stale } = await loadSymbolMap(runtime(), {
      refresh,
    });
    const results = lookupSymbols(cache, catalogue, query);
    const coverage = symbolCoverage(cache, catalogue, stale);
    res.status(200).json({ results, coverage });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ phase: 'symbols', ok: false, error: message }));
    res.status(502).json({ error: message });
  }
}
