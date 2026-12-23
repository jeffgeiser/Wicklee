// Memory state, recorded into bench transcripts.
//
// The 2026-11-28 bisection found the same pair of models evicting and then
// coexisting 35 minutes apart, with free system memory rising from 3.5 GB to
// 5.8 GB in between. No headroom transcript before that recorded free memory,
// swap or memory pressure, so the 2026-11-15 result ("5 of 6 evicted") cannot
// be tied to a memory state at all (docs/DISPLACEMENT_DECISION.md, E0).
//
// This module reads the state once, never throws, and says what it could not
// read. The parsers are pure and tested against real command output; the
// reader is a thin shell over them.
//
//   macOS   vm_stat, sysctl hw.memsize and vm.swapusage, memory_pressure
//   Linux   /proc/meminfo, /proc/pressure/memory (PSI)
//   NVIDIA  nvidia-smi (memory.total, memory.used, memory.free)
//
// Values are bytes unless a name says otherwise. `available_bytes` on macOS is
// an approximation (free + inactive + speculative pages); the raw page counts
// are kept so the figure can be recomputed another way later.

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";

const UNITS = { K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };

/** vm_stat output. */
export function parseVmStat(text) {
  const header = /page size of (\d+) bytes/.exec(text);
  if (!header) return null;
  const pageSize = Number(header[1]);
  const pages = {};
  for (const line of text.split("\n")) {
    const m = /^"?([^":]+?)"?:\s+(\d+)\.?\s*$/.exec(line.trim());
    if (m) pages[m[1].trim()] = Number(m[2]);
  }
  const p = (k) => (Number.isFinite(pages[k]) ? pages[k] : null);
  const free = p("Pages free");
  if (free === null) return null;
  const inactive = p("Pages inactive") ?? 0;
  const speculative = p("Pages speculative") ?? 0;
  return {
    page_size: pageSize,
    free_pages: free,
    inactive_pages: p("Pages inactive"),
    speculative_pages: p("Pages speculative"),
    active_pages: p("Pages active"),
    wired_pages: p("Pages wired down"),
    purgeable_pages: p("Pages purgeable"),
    compressor_pages: p("Pages occupied by compressor"),
    free_bytes: free * pageSize,
    available_bytes: (free + inactive + speculative) * pageSize,
  };
}

/** `sysctl vm.swapusage`: "total = 8192.00M  used = 7490.12M  free = 701.88M  (encrypted)". */
export function parseSwapUsage(text) {
  const get = (k) => {
    const m = new RegExp(`${k}\\s*=\\s*([\\d.]+)\\s*([KMGT])`, "i").exec(text);
    return m ? Math.round(Number(m[1]) * UNITS[m[2].toUpperCase()]) : null;
  };
  const total = get("total"), used = get("used");
  if (total === null || used === null) return null;
  return { total_bytes: total, used_bytes: used, free_bytes: get("free") };
}

/** `memory_pressure`: "System-wide memory free percentage: 41%". */
export function parseMemoryPressure(text) {
  const m = /memory free percentage:\s*(\d+)\s*%/i.exec(text);
  return m ? { free_percent: Number(m[1]) } : null;
}

/** /proc/meminfo (kB). */
export function parseMeminfo(text) {
  const kb = (k) => {
    const m = new RegExp(`^${k}:\\s+(\\d+)\\s*kB`, "m").exec(text);
    return m ? Number(m[1]) * 1024 : null;
  };
  const total = kb("MemTotal");
  if (total === null) return null;
  return {
    total_bytes: total,
    free_bytes: kb("MemFree"),
    available_bytes: kb("MemAvailable"),
    swap_total_bytes: kb("SwapTotal"),
    swap_free_bytes: kb("SwapFree"),
  };
}

/** /proc/pressure/memory: "some avg10=0.00 avg60=0.00 avg300=0.00 total=0" and a "full" line. */
export function parsePsi(text) {
  const out = {};
  for (const kind of ["some", "full"]) {
    const m = new RegExp(`^${kind}\\s+avg10=([\\d.]+)\\s+avg60=([\\d.]+)\\s+avg300=([\\d.]+)`, "m").exec(text);
    if (m) out[kind] = { avg10: Number(m[1]), avg60: Number(m[2]), avg300: Number(m[3]) };
  }
  return Object.keys(out).length ? out : null;
}

/** nvidia-smi --query-gpu=memory.total,memory.used,memory.free --format=csv,noheader,nounits (MiB, one line per GPU). */
export function parseNvidiaSmi(text) {
  const gpus = [];
  for (const line of text.trim().split("\n")) {
    const parts = line.split(",").map((s) => Number(s.trim()));
    if (parts.length === 3 && parts.every(Number.isFinite)) {
      gpus.push({ total_bytes: parts[0] * 1024 ** 2, used_bytes: parts[1] * 1024 ** 2, free_bytes: parts[2] * 1024 ** 2 });
    }
  }
  return gpus.length ? gpus : null;
}

const defaultRun = (cmd, args, timeoutMs = 5000) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 1 << 20 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
const defaultRead = (p) => readFile(p, "utf8");

/**
 * Read the memory state now. Never throws. Anything that could not be read is
 * null and listed in `errors`, so a missing tool is visible in the transcript
 * instead of looking like a zero.
 */
export async function captureMemState({ platform = process.platform, run = defaultRun, read = defaultRead, label = null } = {}) {
  const errors = [];
  const attempt = async (name, fn) => {
    try {
      const v = await fn();
      if (v === null || v === undefined) errors.push(`${name}: unparseable`);
      return v ?? null;
    } catch (e) {
      errors.push(`${name}: ${e.code === "ENOENT" ? "not found" : (e.message ?? String(e)).split("\n")[0]}`);
      return null;
    }
  };

  const state = { captured_at: new Date().toISOString(), label, platform, memory: null, swap: null, pressure: null, gpus: null, errors };

  if (platform === "darwin") {
    const vm = await attempt("vm_stat", async () => parseVmStat(await run("vm_stat", [])));
    const total = await attempt("sysctl hw.memsize", async () => {
      const n = Number((await run("sysctl", ["-n", "hw.memsize"])).trim());
      return Number.isFinite(n) ? n : null;
    });
    state.memory = vm ? { total_bytes: total, ...vm } : total ? { total_bytes: total } : null;
    state.swap = await attempt("sysctl vm.swapusage", async () => parseSwapUsage(await run("sysctl", ["vm.swapusage"])));
    state.pressure = await attempt("memory_pressure", async () => parseMemoryPressure(await run("memory_pressure", [])));
  } else if (platform === "linux") {
    const mi = await attempt("/proc/meminfo", async () => parseMeminfo(await read("/proc/meminfo")));
    if (mi) {
      const { swap_total_bytes, swap_free_bytes, ...rest } = mi;
      state.memory = rest;
      if (swap_total_bytes !== null) {
        state.swap = { total_bytes: swap_total_bytes, free_bytes: swap_free_bytes, used_bytes: swap_free_bytes === null ? null : swap_total_bytes - swap_free_bytes };
      }
    }
    state.pressure = await attempt("/proc/pressure/memory", async () => parsePsi(await read("/proc/pressure/memory")));
  } else {
    errors.push(`platform ${platform}: no memory reader`);
  }

  // A discrete GPU's own memory, where there is one. Absent is normal (Apple, CPU-only).
  try {
    state.gpus = parseNvidiaSmi(await run("nvidia-smi", ["--query-gpu=memory.total,memory.used,memory.free", "--format=csv,noheader,nounits"]));
  } catch { /* no NVIDIA GPU or no nvidia-smi: not an error */ }

  return state;
}

const gb = (b) => (b === null || b === undefined ? "?" : (b / 1024 ** 3).toFixed(1));

/** One line for the console, so a run shows the state it is running in. */
export function describeMemState(s) {
  const parts = [];
  const avail = s.memory?.available_bytes ?? s.memory?.free_bytes;
  if (avail !== undefined) parts.push(`free ${gb(s.memory?.free_bytes)} GB, available ${gb(s.memory?.available_bytes)} GB`);
  if (s.swap) parts.push(`swap ${gb(s.swap.used_bytes)}/${gb(s.swap.total_bytes)} GB`);
  if (s.pressure?.free_percent !== undefined) parts.push(`mem free ${s.pressure.free_percent}%`);
  if (s.pressure?.some) parts.push(`psi some10 ${s.pressure.some.avg10}`);
  if (s.gpus) parts.push(`gpu free ${s.gpus.map((g) => gb(g.free_bytes)).join("/")} GB`);
  return parts.length ? parts.join(", ") : "memory state unavailable";
}
