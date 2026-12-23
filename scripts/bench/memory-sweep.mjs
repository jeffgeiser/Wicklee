#!/usr/bin/env node
// E1: does the outcome of a model pair depend on free system memory?
//
//   node scripts/bench/memory-sweep.mjs --scenarios <file> --first A --second B \
//        --context 8192 --hog-gb 0,2,4,6 --repeats 3 --plan
//   node scripts/bench/memory-sweep.mjs ... --yes --out sweep.json
//
// The question (docs/DISPLACEMENT_DECISION.md, E1). On 2026-11-28 the same pair
// of models at the same context evicted and then coexisted 35 minutes apart,
// while free system memory rose from 3.5 GB to 5.8 GB. Readiness does not look
// at system memory. If that correlation is real, holding the pair and the
// context fixed and varying free memory on purpose should flip the outcome at
// some free-memory level, whatever the models weigh. If it does not flip, the
// lead is dead and option 3's best candidate goes with it. Either answer is
// useful.
//
// For each point it: unloads everything; takes a memory snapshot; starts a
// child process that holds --hog-gb of RAM (touched, so it is really resident);
// loads the first model and uses it; asks readiness about the second; loads the
// second; records whether both stayed resident; and stops the hog. Points are
// shuffled so drift in the machine does not line up with hog size.
//
// THIS DELIBERATELY CONSUMES MEMORY ON THE MACHINE IT RUNS ON. Safety:
//   - it needs --yes, and refuses :11434 and :7700 like the other bench scripts;
//   - the hog is capped (default 40% of RAM; --max-hog-gb can change that but
//     never above 80% of RAM);
//   - a point is SKIPPED, not run, if the machine is already short of memory;
//   - the hog is stopped on every exit path, including Ctrl-C and errors, and it
//     exits by itself within a second if this process is killed outright, and
//     after 15 minutes regardless;
//   - run it on a machine you can leave alone, with nothing you care about open.
//
// It loads and unloads models on the target runtime: point it at a private one.
// Reads the same scenario file as the other bench scripts.
//
// Flags
//   --scenarios <file>  scenario file (see scenarios.example.json)
//   --first <model> --second <model>   the pair, in load order (default: models small, large)
//   --context <n>       num_ctx for both (default: contexts.fits)
//   --hog-gb <list>     comma-separated GB to hold, e.g. 0,2,4,6 (default 0,2,4,6)
//   --repeats <n>       runs per hog size (default 3)
//   --max-hog-gb <n>    refuse any hog above this (default 40% of RAM; never above 80%)
//   --min-free-percent <n>  macOS: skip a point if memory free % is below this (default 15)
//   --min-available-gb <n>  skip a point if available memory is below hog + this reserve (default 1.5)
//   --seed <n>          shuffle seed, for a reproducible order
//   --plan              print the plan and exit
//   --yes               run it
//   --out <path>        transcript (default ./memory-sweep-<ts>.json)

import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { loadScenarios, DEFAULT_SCENARIOS_PATH } from "./lib/scenarios.mjs";
import { captureMemState, describeMemState } from "./lib/memstate.mjs";

const GIB = 1024 ** 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── pure parts, tested ────────────────────────────────────────────────────────

/** A small seeded PRNG (mulberry32) so a shuffle can be reproduced. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Every (hogGb, repeat) pair, shuffled. */
export function buildPlan(hogGbList, repeats, seed = Date.now()) {
  const points = [];
  for (const hogGb of hogGbList) for (let r = 1; r <= repeats; r++) points.push({ hogGb, repeat: r });
  const rand = rng(seed);
  for (let i = points.length - 1; i > 0; i--) {
    const k = Math.floor(rand() * (i + 1));
    [points[i], points[k]] = [points[k], points[i]];
  }
  return points;
}

/**
 * The largest hog allowed. Default: 40% of RAM. An explicit --max-hog-gb can
 * raise or lower that, but never above 80% of RAM, so a typo cannot ask for the
 * whole machine. With unknown RAM the cap is 0, which refuses any hog.
 */
export function hogCapGb(totalBytes, maxHogGb) {
  if (!totalBytes) return 0;
  const ceiling = Math.floor((0.8 * totalBytes) / GIB);
  const byRam = Math.floor((0.4 * totalBytes) / GIB);
  return Number.isFinite(maxHogGb) ? Math.max(0, Math.min(maxHogGb, ceiling)) : byRam;
}

/** Validate the requested sizes against the cap. Returns a list of problems. */
export function checkHogSizes(hogGbList, capGb) {
  const problems = [];
  if (!hogGbList.length) problems.push("--hog-gb is empty");
  for (const g of hogGbList) {
    if (!Number.isFinite(g) || g < 0) problems.push(`${g} is not a valid hog size`);
    else if (g > capGb) problems.push(`${g} GB is above the cap of ${capGb} GB (raise --max-hog-gb if you mean it)`);
  }
  return problems;
}

/**
 * Should this point be skipped because the machine is already short of memory?
 * Conservative on purpose: a point that cannot be run safely is recorded as
 * skipped with the reason, never forced.
 */
export function skipReason(mem, hogGb, { minFreePercent = 15, minAvailableGb = 1.5 } = {}) {
  if (!mem || (!mem.memory && !mem.pressure)) return "memory state unreadable, so safety cannot be checked";
  const free = mem.pressure?.free_percent;
  if (free !== undefined && free < minFreePercent) return `memory free is ${free}%, below ${minFreePercent}%`;
  const avail = mem.memory?.available_bytes;
  if (avail !== undefined && avail !== null && avail < (hogGb + minAvailableGb) * GIB) {
    return `available memory ${(avail / GIB).toFixed(1)} GB is below the hog (${hogGb} GB) plus a ${minAvailableGb} GB reserve`;
  }
  return null;
}

/** Roll the points up by hog size, and find where the outcome changes. */
export function summarize(points) {
  const by = new Map();
  for (const p of points) {
    if (p.skipped) continue;
    const g = by.get(p.hog_gb) ?? { hog_gb: p.hog_gb, runs: 0, both_resident: 0, evicted: 0, available_gb: [] };
    g.runs++;
    if (p.both_resident) g.both_resident++; else g.evicted++;
    const a = p.memory?.after_hog?.memory?.available_bytes;
    if (Number.isFinite(a)) g.available_gb.push(Math.round((a / GIB) * 10) / 10);
    by.set(p.hog_gb, g);
  }
  const rows = [...by.values()].sort((x, y) => x.hog_gb - y.hog_gb);
  // A flip: some hog size where the majority outcome differs from the smallest hog's.
  const majority = (r) => (r.both_resident >= r.evicted ? "both_resident" : "evicted");
  const base = rows.length ? majority(rows[0]) : null;
  const flipAt = rows.find((r) => majority(r) !== base);
  const mixed = rows.filter((r) => r.both_resident > 0 && r.evicted > 0).map((r) => r.hog_gb);
  return {
    by_hog_gb: rows,
    baseline_outcome: base,
    first_hog_gb_where_outcome_differs: flipAt ? flipAt.hog_gb : null,
    hog_sizes_with_mixed_outcomes: mixed,
    skipped: points.filter((p) => p.skipped).map((p) => ({ hog_gb: p.hog_gb, repeat: p.repeat, reason: p.skipped })),
  };
}

// ── the hog ───────────────────────────────────────────────────────────────────

// The hog must not outlive the sweep. The parent stops it on every exit it can
// catch, but a hard kill (kill -9, a closed terminal, a dropped remote session)
// cannot be caught, and nothing reaps an orphan on macOS. So the hog watches its
// parent itself and exits within a second of it disappearing, and it also has a
// hard lifetime, so even a stuck parent cannot hold the memory for long.
const HOG_MAX_LIFETIME_S = 900;
export const HOG_SOURCE = `
const gb = Number(process.argv[1]);
const parent = Number(process.argv[2]);
setInterval(() => { try { process.kill(parent, 0); } catch { process.exit(0); } }, 1000);
setTimeout(() => process.exit(0), ${HOG_MAX_LIFETIME_S} * 1000);
const chunk = 64 * 1024 * 1024;
const bufs = [];
let left = Math.round(gb * 1024 ** 3);
while (left > 0) {
  const n = Math.min(chunk, left);
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i += 4096) b[i] = (i / 4096) & 255; // touch every page
  bufs.push(b);
  left -= n;
}
process.stdout.write("READY\\n");
setInterval(() => { for (const b of bufs) b[0] ^= 1; }, 1000); // keep it resident
`;

function startHog(gb) {
  if (gb === 0) return { stop: () => {}, ready: Promise.resolve() };
  const child = spawn(process.execPath, ["-e", HOG_SOURCE, String(gb), String(process.pid)], { stdio: ["ignore", "pipe", "inherit"] });
  const ready = new Promise((resolve, reject) => {
    let buf = "";
    child.stdout.on("data", (d) => { buf += d; if (buf.includes("READY")) resolve(); });
    child.on("exit", (code) => reject(new Error(`hog exited early (${code})`)));
    setTimeout(() => reject(new Error("hog did not become ready in 120 s")), 120000).unref();
  });
  return { stop: () => { try { child.kill("SIGKILL"); } catch { /* already gone */ } }, ready };
}

// ── main ──────────────────────────────────────────────────────────────────────

async function main(argv) {
  const flag = (n, fb) => { const i = argv.indexOf(`--${n}`); if (i === -1) return fb; const v = argv[i + 1]; return v && !v.startsWith("--") ? v : true; };
  const cfg = await loadScenarios(String(flag("scenarios", DEFAULT_SCENARIOS_PATH)));
  const OLLAMA = String(cfg.ollama_base_url).replace(/\/+$/, "");
  const AGENT = String(cfg.agent_base_url).replace(/\/+$/, "");
  const first = String(flag("first", cfg.models.small?.name ?? ""));
  const second = String(flag("second", cfg.models.large?.name ?? ""));
  const CTX = Number(flag("context", cfg.contexts?.fits ?? 8192));
  const hogs = String(flag("hog-gb", "0,2,4,6")).split(",").map((s) => Number(s.trim()));
  const repeats = Number(flag("repeats", 3));
  const seed = flag("seed") !== undefined ? Number(flag("seed")) : Date.now();
  const minFreePercent = Number(flag("min-free-percent", 15));
  const minAvailableGb = Number(flag("min-available-gb", 1.5));
  const OUT = String(flag("out", `./memory-sweep-${new Date().toISOString().replace(/[:.]/g, "-")}.json`));

  if (!first || !second || first === second) { console.error("need two different models: --first and --second"); process.exit(2); }
  if (OLLAMA.includes(":11434") || AGENT.includes(":7700")) {
    console.log("Refusing: :11434 and :7700 are the default runtime and the installed agent.");
    process.exit(2);
  }

  const mem0 = await captureMemState({ label: "plan" });
  const total = mem0.memory?.total_bytes ?? 0;
  const cap = hogCapGb(total, flag("max-hog-gb") === undefined ? NaN : Number(flag("max-hog-gb")));
  const problems = checkHogSizes(hogs, cap);
  if (problems.length) { for (const p of problems) console.error(`  - ${p}`); process.exit(2); }
  const plan = buildPlan(hogs, repeats, seed);

  console.log(`Memory sweep — ${cfg.host?.label ?? "unlabelled host"}`);
  console.log(`  pair      ${first}  then  ${second}   at context ${CTX}`);
  console.log(`  hog sizes ${hogs.join(", ")} GB, ${repeats} runs each = ${plan.length} points, shuffled (seed ${seed})`);
  console.log(`  cap       ${cap} GB (40% of RAM by default; at most 80% with --max-hog-gb)`);
  console.log(`  memory    ${describeMemState(mem0)}`);
  console.log(`  safety    a point is skipped if memory free < ${minFreePercent}% or available < hog + ${minAvailableGb} GB`);
  console.log("");
  if (argv.includes("--plan")) { plan.forEach((p, i) => console.log(`  ${String(i + 1).padStart(2)}. hog ${p.hogGb} GB (run ${p.repeat})`)); process.exit(0); }
  if (!argv.includes("--yes")) { console.log("This holds that much RAM on this machine and loads/unloads models. Re-run with --yes to proceed."); process.exit(1); }

  const j = async (url, init) => { const r = await fetch(url, init); const t = await r.text(); try { return { status: r.status, body: JSON.parse(t) }; } catch { throw new Error(`${url} did not return JSON (HTTP ${r.status})`); } };
  const generate = (name, o = {}) => j(`${OLLAMA}/api/generate`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: name, prompt: o.prompt ?? "hi", stream: false, keep_alive: o.keep_alive ?? "900s", options: { num_ctx: CTX, num_predict: o.num_predict ?? 2 } }) }).then((r) => r.body);
  const unloadAll = async () => { for (const m of [first, second]) await generate(m, { keep_alive: 0, prompt: "" }).catch(() => {}); };
  const ps = async () => (await j(`${OLLAMA}/api/ps`)).body.models ?? [];
  const nameOf = (m) => m.name ?? m.model;
  const predict = async () => {
    const { body } = await j(`${AGENT}/v1/readiness?model=${encodeURIComponent(second)}`);
    const r = body.readiness ?? null;
    return { readiness: r?.readiness ?? null, coexistence: r?.coexistence ?? null, footprint_bytes: r?.footprint?.bytes ?? null, headroom_bytes: body.headroom?.free_bytes ?? null, headroom_source: body.headroom?.source ?? null };
  };

  const transcript = { started_at: new Date().toISOString(), host: cfg.host ?? null, pair: [first, second], context: CTX, hog_gb: hogs, repeats, seed, caps: { max_hog_gb: cap, minFreePercent, minAvailableGb }, env: { memory_start: mem0 }, points: [] };
  try { transcript.env.agent_version = (await j(`${AGENT}/api/health`)).body.agent_version; } catch { /* reported by predict */ }
  try { transcript.env.ollama_version = (await j(`${OLLAMA}/api/version`)).body.version; } catch { /* not fatal */ }

  let hog = null;
  const cleanup = () => { try { hog?.stop(); } catch { /* ignore */ } };
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => { cleanup(); process.exit(130); });
  process.on("exit", cleanup);

  try {
    let n = 0;
    for (const pt of plan) {
      n++;
      process.stdout.write(`  ${String(n).padStart(2)}/${plan.length} hog ${pt.hogGb} GB … `);
      await unloadAll();
      await sleep(1500);
      const before = await captureMemState({ label: "before_hog" });
      const why = skipReason(before, pt.hogGb, { minFreePercent, minAvailableGb });
      if (why) { transcript.points.push({ hog_gb: pt.hogGb, repeat: pt.repeat, skipped: why, memory: { before_hog: before } }); console.log(`SKIPPED: ${why}`); continue; }

      hog = startHog(pt.hogGb);
      let point;
      try {
        await hog.ready;
        await sleep(3000); // let the OS settle after the allocation
        const afterHog = await captureMemState({ label: "after_hog" });
        await generate(first, { num_predict: 4 });
        await sleep(9000); // make it recently used, so it reads as in use
        const afterFirst = await captureMemState({ label: "after_first" });
        const predicted = await predict().catch((e) => ({ error: e.message }));
        await generate(second, { num_predict: 2 });
        await sleep(1500);
        const resident = (await ps()).map(nameOf);
        const afterSecond = await captureMemState({ label: "after_second" });
        const both = resident.includes(first) && resident.includes(second);
        point = { hog_gb: pt.hogGb, repeat: pt.repeat, both_resident: both, resident_after: resident, predicted, memory: { before_hog: before, after_hog: afterHog, after_first: afterFirst, after_second: afterSecond } };
        console.log(`${both ? "both resident" : "EVICTED"}  [${describeMemState(afterHog)}]`);
      } catch (e) {
        point = { hog_gb: pt.hogGb, repeat: pt.repeat, skipped: `error: ${e.message}`, memory: { before_hog: before } };
        console.log(`ERROR: ${e.message}`);
      } finally {
        cleanup();
        hog = null;
        await sleep(3000);
      }
      transcript.points.push(point);
    }
  } finally {
    cleanup();
    await unloadAll().catch(() => {});
  }

  transcript.summary = summarize(transcript.points);
  transcript.env.memory_end = await captureMemState({ label: "run_end" });
  transcript.finished_at = new Date().toISOString();
  await writeFile(OUT, JSON.stringify(transcript, null, 2));

  console.log("");
  console.log("hog GB   runs   both resident   evicted   available GB after hog");
  for (const r of transcript.summary.by_hog_gb) {
    console.log(`${String(r.hog_gb).padEnd(8)} ${String(r.runs).padEnd(6)} ${String(r.both_resident).padEnd(15)} ${String(r.evicted).padEnd(9)} ${r.available_gb.join(", ")}`);
  }
  const s = transcript.summary;
  console.log("");
  console.log(s.first_hog_gb_where_outcome_differs === null
    ? "The majority outcome did not change across the hog sizes tried."
    : `The majority outcome changed at ${s.first_hog_gb_where_outcome_differs} GB of hog (baseline: ${s.baseline_outcome}).`);
  if (s.hog_sizes_with_mixed_outcomes.length) console.log(`Mixed outcomes at: ${s.hog_sizes_with_mixed_outcomes.join(", ")} GB.`);
  if (s.skipped.length) console.log(`${s.skipped.length} point(s) skipped; reasons are in the transcript.`);
  console.log(`transcript: ${OUT}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main(process.argv.slice(2));
