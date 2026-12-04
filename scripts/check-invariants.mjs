#!/usr/bin/env node
/**
 * check-invariants.mjs — turn the invariants CLAUDE.md states in prose into
 * checks that fail the build.
 *
 * Each invariant here was previously guarded only by a written instruction, and
 * at least one had already drifted when this script was written: an inline copy
 * of the WES colour ladder in Overview.tsx rendered grey below 1 where the
 * frozen scale says red.
 *
 *   node scripts/check-invariants.mjs
 */

import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, relative } from 'node:path';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const fail = (check, msg) => failures.push({ check, msg });

const read = (p) => readFile(resolve(ROOT, p), 'utf8');
const readOptional = (p) => readFile(resolve(ROOT, p), 'utf8').catch(() => null);
const skipped = [];

async function walk(dir, exts) {
  const out = [];
  for (const e of await readdir(resolve(ROOT, dir), { withFileTypes: true })) {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === 'dist') continue;
      out.push(...(await walk(p, exts)));
    } else if (exts.some((x) => e.name.endsWith(x))) {
      out.push(p);
    }
  }
  return out;
}

// ── 1. The WES colour ladder lives in exactly one place ──────────────────────
//
// CLAUDE.md freezes the scale and lists the files that render it. The scale is
// implemented by wesColorClass(); anything that rebuilds the emerald → green →
// yellow → red ladder inline is a second implementation that can drift, and one
// did. Markup that merely *shows* each colour as a legend is allowed, listed
// explicitly below with the reason.
const LADDER_ALLOWED = new Set([
  // A legend documenting the scale to the reader. Renders each colour as a
  // swatch; carries no thresholds of its own.
  'src/site/DocsPage.tsx',
  // The implementation.
  'src/utils/wes.ts',
]);

async function checkWesLadder() {
  const files = await walk('src', ['.ts', '.tsx']);
  for (const f of files) {
    if (LADDER_ALLOWED.has(f)) continue;
    const src = await read(f);
    const lines = src.split('\n');
    lines.forEach((line, i) => {
      // The WES ladder is four bands, and the light-green middle band is what
      // makes it identifiable: emerald → green-300 → yellow → red. Three-band
      // severity ramps (TTFT, latency, cost) share the emerald/yellow/red
      // vocabulary with their own thresholds and are not this scale.
      if (!line.includes('green-3')) return;
      const bands = ['emerald-4', 'green-3', 'yellow-4', 'red-4'].filter((b) => line.includes(b));
      if (bands.length >= 3 && /[?:]/.test(line)) {
        fail('wes-ladder',
          `${f}:${i + 1} rebuilds the WES colour ladder inline — call wesColorClass() instead`);
      }
    });
  }
}

// ── 2. The WES thresholds in wes.ts are the frozen ones ──────────────────────
async function checkWesThresholds() {
  const src = await read('src/utils/wes.ts');
  const fn = src.match(/export function wesColorClass[\s\S]*?\n}/);
  if (!fn) {
    fail('wes-thresholds', 'wesColorClass() not found in src/utils/wes.ts');
    return;
  }
  const want = [
    [/score\s*>\s*10\b/, 'score > 10 → emerald'],
    [/score\s*>=\s*3\b/, 'score >= 3 → green'],
    [/score\s*>=\s*1\b/, 'score >= 1 → yellow'],
  ];
  for (const [re, label] of want) {
    if (!re.test(fn[0])) {
      fail('wes-thresholds', `wesColorClass() no longer carries the frozen boundary: ${label}`);
    }
  }
  if (!/return 'text-red/.test(fn[0])) {
    fail('wes-thresholds',
      'wesColorClass() must fall through to red below 1 — a grey fallback reads as "no data"');
  }
}

// ── 3. MetricsPayload stays in sync with the frontend type ───────────────────
//
// A field the agent sends and SentinelMetrics lacks is dropped silently by the
// dashboard. Checked here so it fails the build instead.
const rustFields = (body) =>
  new Set([...body.matchAll(/^\s*(?:pub(?:\(crate\))?\s+)?([a-z_][a-z0-9_]*)\s*:/gm)].map((m) => m[1]));

async function findStruct(dir, name) {
  for (const f of await walk(dir, ['.rs'])) {
    const src = await read(f);
    const m = src.match(new RegExp(`struct\\s+${name}\\s*\\{([\\s\\S]*?)\\n\\}`));
    if (m) return { file: f, fields: rustFields(m[1]) };
  }
  return null;
}

async function checkPayloadSync() {
  const agent = await findStruct('agent/src', 'MetricsPayload');
  if (!agent) {
    fail('payload-sync', 'could not locate struct MetricsPayload in agent/src');
    return;
  }

  const ts = await read('src/types.ts');
  const iface = ts.match(/interface\s+SentinelMetrics\s*\{([\s\S]*?)\n\}/);
  if (!iface) {
    fail('payload-sync', 'interface SentinelMetrics not found in src/types.ts');
    return;
  }
  const front = new Set(
    [...iface[1].matchAll(/^\s*([a-z_][a-z0-9_]*)\??\s*:/gm)].map((m) => m[1]),
  );

  for (const f of agent.fields) {
    if (!front.has(f)) {
      fail('payload-sync',
        `${f} is sent by the agent but missing from SentinelMetrics in src/types.ts`);
    }
  }

  // CLAUDE.md names the file that holds the serializer. It pointed at
  // agent/src/main.rs for months after the struct moved to metrics.rs.
  //
  // The guide is gitignored (.gitignore:61), so it exists on a developer's
  // machine and never in CI. This part therefore only ever runs locally —
  // which is the argument for checks over prose in miniature: the check is in
  // the repository and runs for everyone, the guide is on one machine.
  const guide = await readOptional('CLAUDE.md');
  if (guide === null) {
    skipped.push('payload-sync: CLAUDE.md is gitignored and absent here, so its file pointer was not checked');
    return;
  }
  const named = relative(ROOT, resolve(ROOT, agent.file));
  if (!guide.includes(named)) {
    fail('payload-sync',
      `CLAUDE.md does not mention ${named}, which is where struct MetricsPayload now lives`);
  }
}

// ── 4. unsafe stays where it is ──────────────────────────────────────────────
//
// The written rule was "no unsafe except NVML bindings", and it was already
// false: config.rs and main.rs call libc for the uid and home directory. So the
// rule is the reviewed list below. A new unsafe block, in any file, fails until
// someone adds it here on purpose.
const UNSAFE_ALLOWED = {
  'agent/src/samplers.rs': 2, // NVML: dlopen and the library handle
  'agent/src/config.rs': 3,   // libc getuid / getpwuid for the invoking user's home
  'agent/src/main.rs': 1,     // libc getuid for the root check
};

async function checkUnsafe() {
  const counts = {};
  for (const f of await walk('agent/src', ['.rs'])) {
    const n = [...(await read(f)).matchAll(/\bunsafe\s+(?:\{|fn\b|impl\b)/g)].length;
    if (n) counts[f] = n;
  }
  for (const [f, n] of Object.entries(counts)) {
    const allowed = UNSAFE_ALLOWED[f] ?? 0;
    if (n > allowed) fail('unsafe', `${f} has ${n} unsafe block(s), ${allowed} reviewed`);
  }
  for (const [f, n] of Object.entries(UNSAFE_ALLOWED)) {
    if ((counts[f] ?? 0) < n) fail('unsafe', `${f} now has ${counts[f] ?? 0} unsafe block(s); lower UNSAFE_ALLOWED to match`);
  }
}

// ── 5. Every agent route is in the discovery files ───────────────────────────
//
// llms.txt, llms-full.txt, api.md and openapi.json are what other agents read
// to find the API. The rule to keep them in sync had drifted badly by the time
// it became this check, so the existing gaps are listed and may only shrink: a
// new route must appear in all four.
const DISCOVERY = ['public/llms.txt', 'public/llms-full.txt', 'public/api.md', 'public/openapi.json'];
const ROUTE_GAPS = {
  '/api/chat': 'all',              // Ollama passthrough, not Wicklee's API
  '/api/generate': ['public/llms.txt', 'public/api.md', 'public/openapi.json'], // Ollama passthrough
  '/probe': 'all',                 // internal
  '/ws': ['public/openapi.json'],
  '/api/health': ['public/llms-full.txt'],
  '/api/metrics/snapshot': ['public/llms-full.txt', 'public/api.md', 'public/openapi.json'],
  '/api/deployment-profile': ['public/api.md', 'public/openapi.json'],
  '/api/insights/dismiss': ['public/llms.txt', 'public/openapi.json'],
  '/api/insights/dismissed': ['public/llms.txt', 'public/openapi.json'],
  ...Object.fromEntries([
    '/api/cost-by-model', '/api/events/history', '/api/events/recent', '/api/explain-slowdown',
    '/api/export', '/api/history', '/api/metrics', '/api/model-candidates', '/api/model-comparison',
    '/api/model-switches', '/api/observations', '/api/profile', '/api/tags', '/api/traces',
  ].map((r) => [r, ['public/openapi.json']])),
};

async function checkDiscoveryRoutes() {
  const routes = new Set();
  for (const f of await walk('agent/src', ['.rs'])) {
    for (const m of (await read(f)).matchAll(/\.route\(\s*"([^"]+)"/g)) {
      routes.add(m[1].replace(/\{[^}]+\}|:[a-z_]+/g, '').replace(/\/+$/, ''));
    }
  }
  const docs = Object.fromEntries(await Promise.all(DISCOVERY.map(async (d) => [d, await read(d)])));
  for (const r of routes) {
    const gap = ROUTE_GAPS[r];
    for (const d of DISCOVERY) {
      if (docs[d].includes(r)) {
        if (gap === 'all' || gap?.includes(d)) {
          fail('discovery', `${r} is now in ${d}; remove that entry from ROUTE_GAPS`);
        }
      } else if (!(gap === 'all' || gap?.includes(d))) {
        fail('discovery', `${r} is served by the agent but missing from ${d}`);
      }
    }
  }
  for (const r of Object.keys(ROUTE_GAPS)) {
    if (!routes.has(r)) fail('discovery', `${r} is in ROUTE_GAPS but no longer a route; remove it`);
  }
}

// ── 6. The dashboard is dark-only ────────────────────────────────────────────
//
// A theme toggle was removed in v0.7.10 on purpose (palette, audience, cost).
// Light mode may be respected on marketing pages under src/site/ only.
async function checkDarkOnly() {
  if (!/<html[^>]*class="[^"]*\bdark\b/.test(await read('index.html'))) {
    fail('dark-only', 'index.html no longer sets class="dark" on <html>');
  }
  for (const f of await walk('src', ['.ts', '.tsx'])) {
    if (f.startsWith('src/site/')) continue;
    const src = await read(f);
    if (/prefers-color-scheme|classList\.(?:remove|toggle)\(\s*['"]dark['"]/.test(src)) {
      fail('dark-only', `${f} switches or reads the colour scheme; the dashboard stays dark`);
    }
  }
}

// ── 7. Every node --test suite is run ────────────────────────────────────────
//
// CI's Node 20 does not expand globs for `node --test`, so test:node lists its
// files by name, and a suite left off the list never runs. Vitest takes only
// src/**/*.test.{ts,tsx}, so nothing else would catch it.
async function checkNodeTestsListed() {
  const script = JSON.parse(await read('package.json')).scripts?.['test:node'] ?? '';
  for (const dir of ['examples', 'scripts']) {
    for (const f of await walk(dir, ['.test.mjs'])) {
      if (!script.includes(f)) fail('node-tests', `${f} is not in package.json's test:node, so it never runs`);
    }
  }
}

// ── 8. Board power has one resolver ──────────────────────────────────────────
//
// metrics.rs `board_power_w` is the one place that decides which sensor is the
// node's total draw. In an ablation eval, 4 of 9 agent runs wrote their own
// chain and fell back to the CPU cluster, because four inconsistent copies
// already existed. Those copies are listed and may only shrink.
const POWER_CHAIN_ALLOWED = {
  'agent/src/store.rs': 1,     // gpu_power_w history column (nvidia first)
  'agent/src/model_fit.rs': 1, // falls back to 0.0, an invented number
};
async function checkBoardPower() {
  const counts = {};
  for (const f of await walk('agent/src', ['.rs'])) {
    const n = [...(await read(f)).matchAll(/(?:soc_power_w|nvidia_power_draw_w)\s*\.or\(/g)].length;
    if (n) counts[f] = n;
  }
  for (const [f, n] of Object.entries(counts)) {
    const allowed = POWER_CHAIN_ALLOWED[f] ?? 0;
    if (n > allowed) fail('board-power', `${f} chains power sensors itself; call metrics::board_power_w`);
  }
  for (const [f, n] of Object.entries(POWER_CHAIN_ALLOWED)) {
    if ((counts[f] ?? 0) < n) fail('board-power', `${f} no longer chains power sensors; lower POWER_CHAIN_ALLOWED to match`);
  }
}

// ── run ──────────────────────────────────────────────────────────────────────
await checkWesLadder();
await checkWesThresholds();
await checkPayloadSync();
await checkUnsafe();
await checkDiscoveryRoutes();
await checkDarkOnly();
await checkNodeTestsListed();
await checkBoardPower();

if (failures.length) {
  console.error(`[check-invariants] ${failures.length} failure(s):\n`);
  for (const { check, msg } of failures) console.error(`  [${check}] ${msg}`);
  console.error('');
  process.exit(1);
}
for (const s of skipped) console.log(`[check-invariants] skipped — ${s}`);
console.log('[check-invariants] OK — WES ladder, WES thresholds, MetricsPayload sync, unsafe, discovery routes, dark-only, node tests listed, board power.');
