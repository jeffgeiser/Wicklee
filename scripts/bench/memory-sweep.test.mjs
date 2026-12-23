// node --test scripts/bench/memory-sweep.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { rng, buildPlan, hogCapGb, checkHogSizes, skipReason, summarize, HOG_SOURCE } from "./memory-sweep.mjs";

const GIB = 1024 ** 3;

test("the plan has every point once and is reproducible from its seed", () => {
  const a = buildPlan([0, 2, 4], 3, 42), b = buildPlan([0, 2, 4], 3, 42), c = buildPlan([0, 2, 4], 3, 43);
  assert.equal(a.length, 9);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
  for (const g of [0, 2, 4]) assert.equal(a.filter((p) => p.hogGb === g).length, 3);
  const r = rng(1); assert.ok([r(), r(), r()].every((x) => x >= 0 && x < 1));
});

test("the hog cap: 40% of RAM by default, an explicit value capped at 80%, zero if RAM is unknown", () => {
  assert.equal(hogCapGb(16 * GIB, NaN), 6);        // floor(6.4)
  assert.equal(hogCapGb(16 * GIB, 10), 10);        // explicit, under the ceiling
  assert.equal(hogCapGb(16 * GIB, 100), 12);       // 80% ceiling: floor(12.8)
  assert.equal(hogCapGb(16 * GIB, -3), 0);
  assert.equal(hogCapGb(0, NaN), 0, "unknown RAM refuses any hog");
  assert.equal(hogCapGb(undefined, 5), 0);
});

test("hog sizes above the cap, negative or malformed are refused", () => {
  assert.deepEqual(checkHogSizes([0, 2, 6], 6), []);
  assert.equal(checkHogSizes([0, 8], 6).length, 1);
  assert.equal(checkHogSizes([-1], 6).length, 1);
  assert.equal(checkHogSizes([NaN], 6).length, 1);
  assert.equal(checkHogSizes([], 6).length, 1);
});

test("a point is skipped, not forced, when memory is already short or unreadable", () => {
  const ok = { memory: { available_bytes: 10 * GIB }, pressure: { free_percent: 60 } };
  assert.equal(skipReason(ok, 4), null);
  assert.match(skipReason({ ...ok, pressure: { free_percent: 9 } }, 4), /below 15%/);
  assert.match(skipReason({ memory: { available_bytes: 5 * GIB }, pressure: null }, 4), /below the hog/);
  assert.match(skipReason({ memory: null, pressure: null }, 2), /unreadable/);
  assert.match(skipReason(null, 2), /unreadable/);
  assert.equal(skipReason({ memory: { available_bytes: 10 * GIB }, pressure: { some: {} } }, 4), null, "Linux PSI has no free_percent: only available memory is checked");
  assert.equal(skipReason({ memory: { available_bytes: 4 * GIB }, pressure: { free_percent: 50 } }, 0, { minAvailableGb: 1.5 }), null, "a zero hog needs only the reserve");
});

test("summarize rolls up by hog size and finds where the outcome changes", () => {
  const pt = (hog_gb, both, avail) => ({ hog_gb, repeat: 1, both_resident: both, memory: { after_hog: { memory: { available_bytes: avail * GIB } } } });
  const s = summarize([pt(0, true, 6), pt(0, true, 6), pt(2, true, 4), pt(2, false, 4), pt(4, false, 2), pt(4, false, 2), { hog_gb: 6, repeat: 1, skipped: "low memory" }]);
  assert.deepEqual(s.by_hog_gb.map((r) => [r.hog_gb, r.runs, r.both_resident, r.evicted]), [[0, 2, 2, 0], [2, 2, 1, 1], [4, 2, 0, 2]]);
  assert.equal(s.baseline_outcome, "both_resident");
  assert.equal(s.first_hog_gb_where_outcome_differs, 4);
  assert.deepEqual(s.hog_sizes_with_mixed_outcomes, [2]);
  assert.deepEqual(s.skipped, [{ hog_gb: 6, repeat: 1, reason: "low memory" }]);
  assert.deepEqual(s.by_hog_gb[0].available_gb, [6, 6]);
  const flat = summarize([pt(0, true, 6), pt(4, true, 2)]);
  assert.equal(flat.first_hog_gb_where_outcome_differs, null, "no flip is a result too");
  assert.equal(summarize([]).baseline_outcome, null);
});

test("the hog exits by itself when its parent is killed outright", async () => {
  // A parent that starts a tiny hog and prints its pid, then is killed with SIGKILL,
  // which no signal handler can catch. The hog must notice and exit on its own.
  const parentSrc = `
    const { spawn } = require("node:child_process");
    const hog = spawn(process.execPath, ["-e", ${JSON.stringify(HOG_SOURCE)}, "0.01", String(process.pid)], { stdio: "ignore" });
    console.log(hog.pid);
    setInterval(() => {}, 1000);`;
  const parent = spawn(process.execPath, ["-e", parentSrc], { stdio: ["ignore", "pipe", "inherit"] });
  const hogPid = await new Promise((resolve, reject) => {
    parent.stdout.once("data", (d) => resolve(Number(String(d).trim())));
    parent.once("exit", () => reject(new Error("parent exited before printing the hog pid")));
  });
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  assert.ok(alive(hogPid), "the hog should be running before the parent is killed");
  parent.kill("SIGKILL");
  let gone = false;
  for (let i = 0; i < 60 && !gone; i++) { await new Promise((r) => setTimeout(r, 100)); gone = !alive(hogPid); }
  if (!gone) { try { process.kill(hogPid, "SIGKILL"); } catch { /* ignore */ } }
  assert.ok(gone, "the hog was still alive 6 s after its parent was killed");
});
