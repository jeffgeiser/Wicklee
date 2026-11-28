// node --test examples/prometheus-textfile.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { esc, render, collect, writeAtomic } from "./prometheus-textfile.mjs";

/** A strict reader for the text format: every line must be a comment or a well-formed sample. */
function parse(text) {
  assert.ok(text.endsWith("\n"), "must end with a newline");
  const types = new Map(), help = new Set(), samples = [];
  for (const l of text.trimEnd().split("\n")) {
    let m;
    if ((m = /^# HELP (\w+) .+$/.exec(l))) { assert.ok(!help.has(m[1]), `duplicate HELP ${m[1]}`); help.add(m[1]); continue; }
    if ((m = /^# TYPE (\w+) (gauge|counter)$/.exec(l))) { assert.ok(!types.has(m[1]), `duplicate TYPE ${m[1]}`); types.set(m[1], m[2]); continue; }
    m = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{((?:[a-zA-Z_][a-zA-Z0-9_]*="(?:[^"\\\n]|\\.)*",?)*)\})? (-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)$/.exec(l);
    assert.ok(m, `not a valid sample line: ${l}`);
    assert.ok(types.has(m[1]), `sample ${m[1]} before its TYPE`);
    samples.push({ name: m[1], labels: m[3] ?? "", value: Number(m[4]) });
  }
  return samples;
}
const val = (s, name, labels) => s.find((x) => x.name === name && x.labels === labels)?.value;

const snap = () => ({
  health: { agent_version: "0.16.0", node_id: "WK-1" },
  inspect: {
    node_id: "WK-1", observed_at_ms: 1_700_000_000_000,
    findings: [
      { id: "F-aaaaaa", rule: "context_reset", severity: "warning", models: ["m:1b"], statements: [{ label: "observed", text: "SECRET STATEMENT TEXT" }] },
      { id: "F-bbbbbb", rule: "context_reset", severity: "warning", models: ["m:1b"], statements: [] },
      { id: "F-cccccc", rule: "eviction_churn", severity: "info", models: ["a", "b"], statements: [] },
    ],
    not_checked: [{ rule: "cpu_split", reason: "unified memory" }],
    readiness: [{ model: "m:1b", readiness: "requires_loading", coexistence: "unverified" }, { model: "n:2b", readiness: "ready_now" }],
    headroom: { free_bytes: 8_000_000_000, source: "apple_wired_limit" },
    history: { persisted: true },
  },
  state: { models: [{ model: "m:1b", residency: "loaded", size_bytes: 1_730_000_000 }, { model: "n:2b", residency: "not_loaded", size_bytes: null }] },
  thermal: "Fair",
});

test("renders a valid exposition with the proposal's metrics", () => {
  const s = parse(render(snap(), 1_700_000_100));
  assert.equal(val(s, "wicklee_up", ""), 1);
  assert.equal(val(s, "wicklee_finding_open", 'model="m:1b",rule="context_reset",severity="warning"'), 2, "two findings, same labels, counted");
  assert.equal(val(s, "wicklee_finding_open", 'model="a",rule="eviction_churn",severity="info"'), 1);
  assert.equal(val(s, "wicklee_finding_open", 'model="b",rule="eviction_churn",severity="info"'), 1, "one series per model");
  assert.equal(val(s, "wicklee_findings_open", 'severity="warning"'), 2);
  assert.equal(val(s, "wicklee_rule_not_checked", 'rule="cpu_split"'), 1);
  assert.equal(val(s, "wicklee_model_readiness", 'model="m:1b",state="requires_loading"'), 1);
  assert.equal(val(s, "wicklee_model_readiness", 'model="m:1b",state="ready_now"'), 0, "a state set carries every state");
  assert.equal(val(s, "wicklee_model_coexistence_unverified", 'model="m:1b"'), 1);
  assert.equal(val(s, "wicklee_model_coexistence_unverified", 'model="n:2b"'), 0);
  assert.equal(val(s, "wicklee_model_resident", 'model="n:2b"'), 0);
  assert.equal(val(s, "wicklee_model_resident_bytes", 'model="m:1b"'), 1_730_000_000);
  assert.equal(val(s, "wicklee_model_resident_bytes", 'model="n:2b"'), undefined, "no size for a model that is not loaded");
  assert.equal(val(s, "wicklee_headroom_bytes", 'source="apple_wired_limit"'), 8_000_000_000);
  assert.equal(val(s, "wicklee_thermal_state", 'state="fair"'), 1);
  assert.equal(val(s, "wicklee_evaluated_timestamp_seconds", ""), 1_700_000_000);
  assert.equal(val(s, "wicklee_history_persisted", ""), 1);
});

test("zero-valued severities stay present so an alert expression never loses its series", () => {
  const sn = snap(); sn.inspect.findings = [];
  const s = parse(render(sn, 1));
  assert.equal(val(s, "wicklee_findings_open", 'severity="warning"'), 0);
  assert.equal(val(s, "wicklee_findings_open", 'severity="info"'), 0);
});

test("never exports a statement, a finding ID or a reason", () => {
  const text = render(snap(), 1);
  for (const forbidden of ["SECRET STATEMENT TEXT", "F-aaaaaa", "unified memory"]) assert.ok(!text.includes(forbidden), forbidden);
});

test("escapes label values and still parses", () => {
  assert.equal(esc('a"b\\c\nd'), 'a\\"b\\\\c\\nd');
  const sn = snap(); sn.state.models[0].model = 'we"ird\\name\nx';
  parse(render(sn, 1));
});

test("an unreachable agent writes wicklee_up 0 and nothing stale", () => {
  const s = parse(render(null, 1));
  assert.deepEqual(s, [{ name: "wicklee_up", labels: "", value: 0 }]);
});

test("missing optional parts are omitted, not invented", () => {
  const s = parse(render({ health: null, inspect: null, state: null, thermal: null }, 1));
  assert.equal(val(s, "wicklee_up", ""), 1);
  assert.equal(val(s, "wicklee_thermal_state", 'state="fair"'), undefined);
  assert.equal(val(s, "wicklee_headroom_bytes", 'source="x"'), undefined);
});

test("collect reads the four routes with the bearer token, and a refusal is an error not a crash", async () => {
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push([req.url, req.headers.authorization]);
    if (req.headers.authorization !== "Bearer t") { res.writeHead(401).end("{}"); return; }
    const body = { "/api/health": { agent_version: "9", node_id: "N" }, "/v1/inspect": { findings: [], not_checked: [] }, "/v1/state": { models: [] }, "/api/metrics/snapshot": { thermal_state: "Normal" } }[req.url];
    res.writeHead(body ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(body ?? {}));
  }).listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const ok = await collect(url, { token: "t" });
  const bad = await collect(url, { token: "nope" });
  srv.close();
  assert.equal(ok.thermal, "Normal");
  assert.equal(ok.health.agent_version, "9");
  assert.ok(seen.every(([, a]) => a === "Bearer t" || a === "Bearer nope"));
  assert.match(bad.error, /HTTP 401/);
  assert.ok(!JSON.stringify(bad).includes("nope"), "token not echoed");
  assert.match((await collect("http://127.0.0.1:1", {})).error, /fetch failed|ECONNREFUSED|failed/i);
});

test("a missing snapshot is not a failure", async () => {
  const srv = http.createServer((req, res) => {
    const body = { "/api/health": { agent_version: "9" }, "/v1/inspect": { findings: [], not_checked: [] }, "/v1/state": { models: [] } }[req.url];
    res.writeHead(body ? 200 : 503, { "content-type": "application/json" }).end(JSON.stringify(body ?? {}));
  }).listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  const got = await collect(`http://127.0.0.1:${srv.address().port}`, {});
  srv.close();
  assert.equal(got.error, undefined);
  assert.equal(got.thermal, null);
});

test("writeAtomic replaces the file and leaves no temp file behind", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wk-prom-"));
  const f = join(dir, "wicklee.prom");
  await writeAtomic(f, "one\n");
  await writeAtomic(f, "two\n");
  assert.equal(await readFile(f, "utf8"), "two\n");
  assert.deepEqual(await readdir(dir), ["wicklee.prom"]);
  await assert.rejects(writeAtomic(join(dir, "no", "such", "wicklee.prom"), "x"));
  await rm(dir, { recursive: true });
});
