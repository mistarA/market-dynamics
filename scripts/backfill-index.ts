import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { put } from '@vercel/blob';
import { fetchCatalogue, fetchConstituents } from '../src/lib/sources/indices.js';
import { resolveSymbol } from '../src/lib/sources/charting.js';
import { adjustTuples } from '../src/lib/adjust.js';
import { readBhavcopyDay, sessionLabels } from '../src/lib/server/bhavcopy.js';
import { runtime } from '../src/lib/server/runtime.js';
import { readCoreSnapshot, readScripcodes, writeScripcodes } from '../src/lib/server/state.js';
import type { IndexDataset, SnapshotSymbol } from '../src/lib/types.js';

const INDEX_KEY = process.argv[2] ?? 'NIFTY NEXT 50';
const YEARS = 3;

async function main() {
  const rt = runtime();
  if (!rt.persist) throw new Error('Need BLOB_READ_WRITE_TOKEN');

  const core = await readCoreSnapshot(rt);
  if (!core) throw new Error('No core snapshot');
  console.log('core asOf', core.asOf, 'version', core.version);

  const catalogue = await fetchCatalogue();
  const info = catalogue.find((i) => i.key === INDEX_KEY);
  if (!info) throw new Error(`Unknown index: ${INDEX_KEY}`);
  console.log('index', info.key, info.slug);

  const symbols = await fetchConstituents(info.key);
  console.log('constituents', symbols.length);

  // Resolve name + scripcode for each symbol via the charting API.
  const meta: Record<string, { name: string; scripcode: string }> = {};
  for (const sym of symbols) {
    try {
      const r = await resolveSymbol(sym, { type: 'Equity' });
      meta[sym] = { name: r.description, scripcode: r.scripcode };
      process.stdout.write('.');
    } catch (e) {
      meta[sym] = { name: sym, scripcode: '' };
      process.stdout.write('x');
    }
  }
  console.log('\nresolved', Object.keys(meta).length);

  // Walk 3 years of bhavcopy.
  const today = new Date();
  const start = new Date(Date.UTC(today.getUTCFullYear() - YEARS, today.getUTCMonth(), today.getUTCDate()));
  const labels = sessionLabels(start.toISOString().slice(0, 10), today.toISOString().slice(0, 10));
  console.log('calendar days to probe', labels.length);

  const byDate = new Map<string, Map<string, [string, number, number, number, number, number]>>();
  let fetched = 0;
  for (const label of labels) {
    const day = await readBhavcopyDay(label).catch(() => null);
    if (!day) continue;
    const bars = new Map<string, [string, number, number, number, number, number]>();
    for (const sym of symbols) {
      const b = day.bars.get(sym);
      if (b) bars.set(sym, b as any);
    }
    if (bars.size === 0) continue;
    if (byDate.has(day.date)) continue;
    byDate.set(day.date, bars);
    fetched += 1;
    if (fetched % 50 === 0) console.log('  sessions', fetched, 'latest', day.date);
  }
  const sessions = [...byDate.keys()].sort();
  console.log('sessions collected', sessions.length, 'first', sessions[0], 'last', sessions[sessions.length - 1]);

  // Build bars per symbol.
  const data: Record<string, SnapshotSymbol> = {};
  for (const sym of symbols) {
    const bars: [string, number, number, number, number, number][] = [];
    for (const date of sessions) {
      const b = byDate.get(date)?.get(sym);
      if (b) bars.push(b);
    }
    if (bars.length === 0) continue;
    // Rescale the raw bhavcopy history for splits and bonuses before it is
    // stored, so every dataset shares one continuous price scale.
    const adjusted = adjustTuples(bars);
    data[sym] = {
      name: meta[sym]?.name ?? sym,
      industry: '—',
      scripcode: meta[sym]?.scripcode ?? '',
      type: 'Equity',
      bars: adjusted,
      listedFrom: adjusted[0][0],
    };
  }
  console.log('symbols with bars', Object.keys(data).length);

  const dataset: IndexDataset = {
    version: core.version,
    asOf: sessions[sessions.length - 1],
    index: { ...info, symbols },
    data,
    coverage: Object.keys(data).length / symbols.length,
    carried: 0,
  };

  const path = `snapshots/indexes/${info.slug}.json`;
  const versionedPath = `snapshots/indexes/${info.slug}.${core.version}.json`;
  await rt.store.write(path, dataset);
  await rt.store.write(versionedPath, dataset);
  console.log('written', path, versionedPath);

  // Register this index in the core snapshot so the cron knows to keep it
  // current. Read fresh (cache-busted) to avoid clobbering.
  const freshCore = await readCoreSnapshot(rt);
  if (freshCore) {
    const list = new Set(freshCore.backfilledIndices ?? []);
    list.add(info.slug);
    freshCore.backfilledIndices = [...list];
    await rt.store.write('snapshots/snapshot.json', freshCore);
    await rt.store.write('snapshots/core.json', { ...freshCore, symbols: {}, rows: freshCore.rows });
    console.log(`registered ${info.slug} in core.backfilledIndices`);
  }

  // Update scripcodes cache.
  const scripcodes = await readScripcodes(rt);
  for (const sym of symbols) {
    if (!scripcodes[sym] && meta[sym]?.scripcode) {
      scripcodes[sym] = { symbol: sym, scripcode: meta[sym].scripcode, description: meta[sym].name, type: 'Equity' };
    }
  }
  await writeScripcodes(rt, scripcodes);
  console.log('scripcodes updated');

  // Also publish to Blob directly if token present (rt already uses Blob).
  console.log('DONE');
}

main().catch((e) => { console.error(e); process.exit(1); });