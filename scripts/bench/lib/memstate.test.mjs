// node --test scripts/bench/lib/memstate.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { parseVmStat, parseSwapUsage, parseMemoryPressure, parseMeminfo, parsePsi, parseNvidiaSmi, captureMemState, describeMemState } from "./memstate.mjs";

// Shape of real macOS output, including the quoted "Translation faults" line vm_stat prints.
const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               214485.
Pages active:                             300210.
Pages inactive:                           290544.
Pages speculative:                         10312.
Pages throttled:                               0.
Pages wired down:                         150031.
Pages purgeable:                           20118.
"Translation faults":                  912345678.
Pages copy-on-write:                    12345678.
Pages zero filled:                     800000000.
Pages reactivated:                       1234567.
Pages purged:                             654321.
File-backed pages:                        180000.
Anonymous pages:                          420000.
Pages stored in compressor:               400000.
Pages occupied by compressor:             100500.
Decompressions:                          1000000.
Compressions:                            1100000.
Pageins:                                 5000000.
Pageouts:                                  40000.
Swapins:                                  300000.
Swapouts:                                 350000.
`;

test("vm_stat: page size, free pages, and the derived byte figures", () => {
  const v = parseVmStat(VM_STAT);
  assert.equal(v.page_size, 16384);
  assert.equal(v.free_pages, 214485);
  assert.equal(v.free_bytes, 214485 * 16384);
  assert.equal(v.available_bytes, (214485 + 290544 + 10312) * 16384);
  assert.equal(v.compressor_pages, 100500);
  // The figure the 2026-11-28 notes quote: 214,485 free pages is about 3.5 GB.
  assert.ok(Math.abs(v.free_bytes / 1024 ** 3 - 3.27) < 0.05, String(v.free_bytes / 1024 ** 3));
  assert.equal(parseVmStat("not vm_stat output"), null);
  assert.equal(parseVmStat("Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPages active: 5.\n"), null, "no free pages line");
});

test("swap, memory_pressure, meminfo, PSI and nvidia-smi parse", () => {
  const sw = parseSwapUsage("vm.swapusage: total = 8192.00M  used = 7490.12M  free = 701.88M  (encrypted)");
  assert.equal(sw.total_bytes, 8192 * 1024 ** 2);
  assert.ok(Math.abs(sw.used_bytes - 7490.12 * 1024 ** 2) < 2);
  assert.equal(parseSwapUsage("vm.swapusage: total = 2.00G  used = 0.00M  free = 2.00G").total_bytes, 2 * 1024 ** 3);
  assert.equal(parseSwapUsage("garbage"), null);
  assert.deepEqual(parseMemoryPressure("The system has 17179869184 (1048576 pages with a page size of 16384).\nSystem-wide memory free percentage: 41%\n"), { free_percent: 41 });
  assert.equal(parseMemoryPressure("nothing here"), null);
  const mi = parseMeminfo("MemTotal:       16000000 kB\nMemFree:         1000000 kB\nMemAvailable:    9000000 kB\nSwapTotal:       2000000 kB\nSwapFree:        1500000 kB\n");
  assert.equal(mi.total_bytes, 16000000 * 1024);
  assert.equal(mi.available_bytes, 9000000 * 1024);
  assert.equal(mi.swap_free_bytes, 1500000 * 1024);
  const psi = parsePsi("some avg10=1.50 avg60=0.80 avg300=0.10 total=12345\nfull avg10=0.20 avg60=0.10 avg300=0.00 total=999\n");
  assert.equal(psi.some.avg10, 1.5);
  assert.equal(psi.full.avg60, 0.1);
  const g = parseNvidiaSmi("24576, 1024, 23552\n24576, 0, 24576\n");
  assert.equal(g.length, 2);
  assert.equal(g[0].free_bytes, 23552 * 1024 ** 2);
  assert.equal(parseNvidiaSmi("No devices were found"), null);
});

test("macOS capture: reads the four sources and records them", async () => {
  const outputs = {
    "vm_stat": VM_STAT,
    "sysctl -n hw.memsize": "17179869184\n",
    "sysctl vm.swapusage": "vm.swapusage: total = 8192.00M  used = 7490.12M  free = 701.88M  (encrypted)\n",
    "memory_pressure": "System-wide memory free percentage: 41%\n",
  };
  const run = async (cmd, args) => {
    const k = [cmd, ...args].join(" ");
    if (k.startsWith("nvidia-smi")) { const e = new Error("spawn nvidia-smi ENOENT"); e.code = "ENOENT"; throw e; }
    if (!(k in outputs)) throw new Error(`unexpected command: ${k}`);
    return outputs[k];
  };
  const s = await captureMemState({ platform: "darwin", run, label: "pair_start" });
  assert.equal(s.label, "pair_start");
  assert.equal(s.memory.total_bytes, 17179869184);
  assert.equal(s.memory.free_pages, 214485);
  assert.equal(s.swap.used_bytes > 7e9, true);
  assert.equal(s.pressure.free_percent, 41);
  assert.equal(s.gpus, null, "no NVIDIA GPU is normal, not an error");
  assert.deepEqual(s.errors, []);
  assert.match(describeMemState(s), /swap 7\.\d\/8\.0 GB.*mem free 41%/);
});

test("a missing or failing tool is a null and an error entry, never a throw", async () => {
  const run = async () => { const e = new Error("spawn vm_stat ENOENT"); e.code = "ENOENT"; throw e; };
  const s = await captureMemState({ platform: "darwin", run });
  assert.equal(s.memory, null);
  assert.equal(s.swap, null);
  assert.equal(s.pressure, null);
  assert.ok(s.errors.some((e) => e.startsWith("vm_stat: not found")), s.errors.join("; "));
  assert.match(describeMemState(s), /unavailable/);
  const other = await captureMemState({ platform: "freebsd", run });
  assert.ok(other.errors.some((e) => e.includes("no memory reader")));
});

test("Linux capture uses /proc and reports swap as used = total - free", async () => {
  const files = {
    "/proc/meminfo": "MemTotal: 8000000 kB\nMemFree: 500000 kB\nMemAvailable: 4000000 kB\nSwapTotal: 1000000 kB\nSwapFree: 250000 kB\n",
    "/proc/pressure/memory": "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n",
  };
  const run = async () => { throw Object.assign(new Error("nope"), { code: "ENOENT" }); };
  const s = await captureMemState({ platform: "linux", run, read: async (p) => files[p] });
  assert.equal(s.memory.available_bytes, 4000000 * 1024);
  assert.equal(s.swap.used_bytes, 750000 * 1024);
  assert.equal(s.pressure.some.avg10, 0);
  assert.deepEqual(s.errors, []);
});

test("the real reader works here and never throws", async () => {
  const s = await captureMemState({ label: "live" });
  assert.equal(s.label, "live");
  assert.ok(typeof s.captured_at === "string");
  assert.ok(Array.isArray(s.errors));
});
