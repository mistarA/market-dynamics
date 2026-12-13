/**
 * Housekeeping CLI for market-dynamics.
 *
 * One entry point for keeping index datasets fresh. Wraps the bhavcopy backfill
 * so a single documented command covers "backfill a new index" and
 * "recalibrate an existing one".
 *
 * Usage:
 *   npx tsx scripts/housekeeping.ts <command> [options]
 *
 * Commands:
 *   list                       List every index in the catalogue (key + name).
 *   status                     Show which indices have a backfilled dataset
 *                              and their coverage / asOf.
 *   backfill <INDEX_KEY>        Backfill one index from the bhavcopy archive.
 *                              Re-running on an existing index recalibrates it
 *                              (new constituents added, removed ones dropped).
 *   recalibrate                Re-backfill every index that already has a
 *                              dataset (picks up rebalances).
 *
 * Options:
 *   --years=N                  History depth (default 3).
 *   --dry-run                  Resolve constituents and report, but do not
 *                              write or publish.
 *
 * Required env (set in .env.local or export):
 *   NSE_PROXY_URL              Cloudflare Worker proxy URL.
 *   NSE_PROXY_KEY              Shared secret for the proxy.
 *   BLOB_READ_WRITE_TOKEN      Vercel Blob token (writes go to production Blob).
 *
 * Examples:
 *   npx tsx scripts/housekeeping.ts list
 *   npx tsx scripts/housekeeping.ts status
 *   npx tsx scripts/housekeeping.ts backfill 'NIFTY BANK'
 *   npx tsx scripts/housekeeping.ts backfill 'NIFTY SMLCAP 50' --years=1
 *   npx tsx scripts/housekeeping.ts recalibrate
 *   npx tsx scripts/housekeeping.ts backfill 'NIFTY NEXT 50' --dry-run
 *
 * Notes:
 *   - One index takes ~6 min for 3 years (750 files, ~300 MB download).
 *   - Backfilled indices must also be added to the `available` set in
 *     src/App.tsx so they show up in the UI.
 *   - The cron does NOT backfill; it only appends daily sessions. Run this
 *     manually (or via GitHub Actions) after an NSE rebalance.
 */

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { put } from '@vercel/blob';
import { fetchCatalogue, fetchConstituents } from '../src/lib/sources/indices.js';
import { resolveSymbol } from '../src/lib/sources/charting.js';
import { adjustTuples } from '../src/lib/adjust.js';
import { readBhavcopyDay, sessionLabels } from '../src/lib/server/bhavcopy.js';
import { runtime } from '../src/lib/server/runtime.js';
import { readCoreSnapshot, readScripcodes, writeScripcodes } from '../src/lib/server/state.js';
import type { IndexDataset, SnapshotSymbol } from '../src/lib/types.js';

const args = process.argv.slice(2);
const command = args[0];
const flags = {
  years: Number(args.find((a) => a.startsWith('--years='))?.split('=')[1] ?? 3),
  dryRun: args.includes('--dry-run'),
};
const indexKey = args.find((a) => !a.startsWith('--') && a !== command);

function log(msg: string) {
  console.log(msg);
}

async function cmdList() {
  const catalogue = await fetchCatalogue();
  console.log(`${catalogue.length} indices:\n`);
  for (const i of catalogue) console.log(`  ${i.key.padEnd(28)} ${i.name}`);
}

async function cmdStatus() {
  const rt = runtime();
  const core = await readCoreSnapshot(rt);
  if (!core) { console.error('No core snapshot'); return; }
  const catalogue = await fetchCatalogue();
  console.log(`core asOf ${core.asOf}  version ${core.version}\n`);
  console.log('index                          data  coverage  asOf');
  for (const info of catalogue) {
    const slug = info.slug;
    const path = `snapshots/indexes/${slug}.json`;
    try {
      const ds = await rt.store.read<any>(path);
      if (!ds) { console.log(`${info.key.padEnd(30)} -     -         -`); continue; }
      const n = Object.keys(ds.data ?? {}).length;
      const cov = ds.coverage != null ? (ds.coverage * 100).toFixed(0) + '%' : '-';
      console.log(`${info.key.padEnd(30)} ${String(n).padEnd(5)} ${cov.padEnd(9)} ${ds.asOf ?? '-'}`);
    } catch {
      console.log(`${info.key.padEnd(30)} ?     ?         ?`);
    }
  }
}

async function backfillOne(indexKey: string, dryRun: boolean) {
  const rt = runtime();
  const core = await readCoreSnapshot(rt);
  if (!core) throw new Error('No core snapshot');

  const catalogue = await fetchCatalogue();
  const info = catalogue.find((i) => i.key === indexKey);
  if (!info) throw new Error(`Unknown index: ${indexKey}`);

  const symbols = await fetchConstituents(info.key);
  console.log(`\n[${indexKey}] ${symbols.length} constituents`);

  const meta: Record<string, { name: string; scripcode: string }> = {};
  for (const sym of symbols) {
    try {
      const r = await resolveSymbol(sym, { type: 'Equity' });
      meta[sym] = { name: r.description, scripcode: r.scripcode };
      process.stdout.write('.');
    } catch {
      meta[sym] = { name: sym, scripcode: '' };
      process.stdout.write('x');
    }
  }
  console.log(`\nresolved ${Object.keys(meta).length}`);

  const today = new Date();
  const start = new Date(Date.UTC(today.getUTCFullYear() - (flags.years ?? 3), today.getUTCMonth(), today.getUTCDate()));
  const labels = sessionLabels(start.toISOString().slice(0, 10), today.toISOString().slice(0, 10));
  console.log(`probing ${labels.length} calendar days`);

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
    if (fetched % 100 === 0) console.log(`  sessions ${fetched} latest ${day.date}`);
  }
  const sessions = [...byDate.keys()].sort();
  console.log(`sessions ${sessions.length}  first ${sessions[0]}  last ${sessions[sessions.length - 1]}`);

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
  console.log(`symbols with bars ${Object.keys(data).length} / ${symbols.length}`);

  if (dryRun) {
    console.log('--dry-run: not writing');
    return;
  }

  const dataset: IndexDataset = {
    version: core.version,
    asOf: sessions[sessions.length - 1],
    index: { ...info, symbols },
    data,
    coverage: Object.keys(data).length / symbols.length,
    carried: 0,
  };

  const slug = info.slug;
  const versionedPath = `snapshots/indexes/${slug}.${core.version}.json`;
  const unversionedPath = `snapshots/indexes/${slug}.json`;
  await rt.store.write(unversionedPath, dataset);
  await rt.store.write(versionedPath, dataset);
  console.log(`written ${unversionedPath} + ${versionedPath}`);

  // Update scripcodes cache.
  const scripcodes = await readScripcodes(rt);
  for (const sym of symbols) {
    if (!scripcodes[sym] && meta[sym]?.scripcode) {
      scripcodes[sym] = { symbol: sym, scripcode: meta[sym].scripcode, description: meta[sym].name, type: 'Equity' };
    }
  }
  await writeScripcodes(rt, scripcodes);
  console.log('scripcodes updated');
  console.log(`DONE: ${indexKey} (${Object.keys(data).length}/${symbols.length} symbols, ${sessions.length} sessions)`);
  console.log(`\nReminder: add '${indexKey}' to the 'available' Set in src/App.tsx, then redeploy.`);
}

async function cmdRecalibrate() {
  const rt = runtime();
  const catalogue = await fetchCatalogue();
  const available: string[] = [];
  for (const info of catalogue) {
    const path = `snapshots/indexes/${info.slug}.json`;
    const ds = await rt.store.read<any>(path).catch(() => null);
    if (ds && Object.keys(ds.data ?? {}).length > 0) available.push(info.key);
  }
  console.log(`recalibrating ${available.length} indices: ${available.join(', ')}`);
  for (const key of available) {
    await backfillOne(key, flags.dryRun);
  }
}

async function main() {
  if (!command || command === 'help' || command === '--help') {
    console.log('Usage: npx tsx scripts/housekeeping.ts <command> [options]\n');
    console.log('Commands: list, status, backfill <INDEX_KEY>, recalibrate');
    console.log('Options: --years=N (default 3), --dry-run');
    return;
  }
  if (command === 'list') return cmdList();
  if (command === 'status') return cmdStatus();
  if (command === 'backfill') {
    if (!indexKey) { console.error('Usage: backfill <INDEX_KEY>'); process.exit(1); }
    return backfillOne(indexKey, flags.dryRun);
  }
  if (command === 'recalibrate') return cmdRecalibrate();
  console.error(`Unknown command: ${command}`);
  process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });