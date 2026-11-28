#!/usr/bin/env node
// Write Wicklee's findings and readiness as Prometheus metrics, for
// node_exporter's textfile collector (or any scraper that reads a .prom file).
//
//   node examples/prometheus-textfile.mjs --out /var/lib/node_exporter/textfile/wicklee.prom
//   node examples/prometheus-textfile.mjs --out ... --interval 15      # keep running
//   node examples/prometheus-textfile.mjs --stdout                     # print, write nothing
//
// This is an experiment, not a feature of the agent: it reads three routes the
// agent already serves and translates them. It exists to find out whether anyone
// wants Wicklee's evidence in Prometheus before the agent commits to metric
// names (docs/proposals/METRICS_ENDPOINT.md). Names are experimental and may
// change. Node 18+, no dependencies.
//
// What it exports is only what node_exporter and DCGM do not already have:
// open findings, which rules could not run, per-model readiness, thermal state.
// It never exports a finding's statements, a prompt, or any content: the
// statements stay behind `wicklee inspect`.
//
// When the agent cannot be reached it writes `wicklee_up 0` and nothing else,
// replacing the file. Leaving the last good values in place would make a dead
// agent look healthy.
//
// Flags
//   --agent <url>     the agent (default http://127.0.0.1:7700)
//   --token <t>       bearer token; prefer the WICKLEE_TOKEN environment variable
//   --out <path>      file to write, atomically (write a sibling temp file, then rename)
//   --stdout          print the metrics instead of writing a file
//   --interval <s>    repeat every s seconds instead of running once
//   --timeout <ms>    per-request timeout (default 5000)

import { writeFile, rename, unlink } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const STATES = ["ready_now", "requires_loading", "may_require_eviction", "cannot_determine"];
const THERMAL = ["normal", "fair", "serious", "critical"];
const SEVERITIES = ["info", "warning"]; // the agent's known severities; others are added when seen

/** Prometheus label-value escaping: backslash, double quote, newline. */
export function esc(v) {
  return String(v).replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

/** One sample line. Labels are sorted so the output is stable. */
function line(name, labels, value) {
  const keys = Object.keys(labels ?? {}).sort();
  const l = keys.length ? `{${keys.map((k) => `${k}="${esc(labels[k])}"`).join(",")}}` : "";
  return `${name}${l} ${value}`;
}

/**
 * Pure: the agent's answers in, exposition text out.
 * `snap` is { health, inspect, state, thermal } where any part may be null.
 */
export function render(snap, nowSec) {
  const out = [];
  const metric = (name, type, help, samples) => {
    if (!samples.length) return;
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...samples);
  };

  metric("wicklee_up", "gauge", "1 if the agent answered, 0 if it could not be reached.", [line("wicklee_up", {}, snap ? 1 : 0)]);
  if (!snap) return out.join("\n") + "\n";

  const { health, inspect, state, thermal } = snap;
  const node = inspect?.node_id ?? health?.node_id ?? "";

  if (health) {
    metric("wicklee_info", "gauge", "Which agent answered. Always 1.", [line("wicklee_info", { node_id: node, version: health.agent_version ?? "" }, 1)]);
  }

  if (inspect) {
    // Findings: counted per (rule, severity, model). A finding about several
    // models counts once for each. The finding ID is deliberately not a label.
    const counts = new Map();
    const bySeverity = new Map(SEVERITIES.map((s) => [s, 0]));
    for (const f of inspect.findings ?? []) {
      const sev = String(f.severity ?? "");
      bySeverity.set(sev, (bySeverity.get(sev) ?? 0) + 1);
      const models = f.models?.length ? f.models : [""];
      for (const m of models) {
        const key = JSON.stringify([f.rule, sev, m]);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    metric("wicklee_finding_open", "gauge", "Open findings by rule, severity and model. Alert on > 0; `wicklee inspect` has the evidence.",
      [...counts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, n]) => {
        const [rule, severity, model] = JSON.parse(k);
        return line("wicklee_finding_open", { rule, severity, model }, n);
      }));
    metric("wicklee_findings_open", "gauge", "Open findings by severity, zero included so an alert expression never loses its series.",
      [...bySeverity].sort(([a], [b]) => (a < b ? -1 : 1)).map(([severity, n]) => line("wicklee_findings_open", { severity }, n)));

    // An empty findings list means every rule ran and found nothing only for
    // the rules not listed here.
    metric("wicklee_rule_not_checked", "gauge", "1 for each rule that could not run, so 'no findings' is not read as 'all clear'. The reason is in `wicklee inspect`.",
      (inspect.not_checked ?? []).map((n) => line("wicklee_rule_not_checked", { rule: n.rule }, 1)).sort());

    const ready = inspect.readiness ?? [];
    metric("wicklee_model_readiness", "gauge", "Per-model readiness as a state set: 1 for the current state, 0 for the others.",
      ready.flatMap((r) => STATES.map((s) => line("wicklee_model_readiness", { model: r.model, state: s }, r.readiness === s ? 1 : 0))));
    metric("wicklee_model_coexistence_unverified", "gauge", "1 while a requires_loading answer fits by accounting only and may still displace a resident model.",
      ready.map((r) => line("wicklee_model_coexistence_unverified", { model: r.model }, r.coexistence === "unverified" ? 1 : 0)));

    if (inspect.headroom && Number.isFinite(inspect.headroom.free_bytes)) {
      metric("wicklee_headroom_bytes", "gauge", "Free accelerator memory, and where the number came from.",
        [line("wicklee_headroom_bytes", { source: inspect.headroom.source ?? "unknown" }, inspect.headroom.free_bytes)]);
    }
    if (Number.isFinite(inspect.observed_at_ms)) {
      metric("wicklee_evaluated_timestamp_seconds", "gauge", "When the agent last evaluated its rules, so a stale answer is visible.",
        [line("wicklee_evaluated_timestamp_seconds", {}, inspect.observed_at_ms / 1000)]);
    }
    if (inspect.history) {
      metric("wicklee_history_persisted", "gauge", "1 if history is stored on disk, 0 if it only covers this process (the static Linux build).",
        [line("wicklee_history_persisted", {}, inspect.history.persisted ? 1 : 0)]);
    }
  }

  if (state?.models) {
    metric("wicklee_model_resident", "gauge", "1 if the runtime holds the model now.",
      state.models.map((m) => line("wicklee_model_resident", { model: m.model }, m.residency === "loaded" ? 1 : 0)));
    metric("wicklee_model_resident_bytes", "gauge", "Measured resident size of a loaded model, weights plus KV cache at its running context.",
      state.models.filter((m) => m.residency === "loaded" && Number.isFinite(m.size_bytes)).map((m) => line("wicklee_model_resident_bytes", { model: m.model }, m.size_bytes)));
  }

  const t = typeof thermal === "string" ? thermal.toLowerCase() : null;
  if (t) {
    metric("wicklee_thermal_state", "gauge", "OS-reported thermal state as a state set (Apple Silicon).",
      THERMAL.map((s) => line("wicklee_thermal_state", { state: s }, t === s ? 1 : 0)));
  }

  metric("wicklee_textfile_generated_timestamp_seconds", "gauge", "When this file was written.", [line("wicklee_textfile_generated_timestamp_seconds", {}, nowSec)]);
  return out.join("\n") + "\n";
}

/** Read the agent. Returns null if it cannot be reached or the token is refused. */
export async function collect(agent, { token, timeoutMs = 5000, fetchImpl = fetch } = {}) {
  const base = agent.replace(/\/+$/, "");
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const get = async (path) => {
    const r = await fetchImpl(`${base}${path}`, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
    return r.json();
  };
  try {
    const [health, inspect, state] = await Promise.all([get("/api/health"), get("/v1/inspect"), get("/v1/state")]);
    // Thermal state is a bonus: a snapshot that is not ready yet is not a failure.
    let thermal = null;
    try { thermal = (await get("/api/metrics/snapshot")).thermal_state ?? null; } catch { /* no frame yet */ }
    return { health, inspect, state, thermal };
  } catch (e) {
    return { error: e.message };
  }
}

export async function writeAtomic(path, text) {
  const tmp = `${path}.tmp`; // a collector only reads *.prom, so this is never half-read
  try {
    await writeFile(tmp, text);
    await rename(tmp, path);
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}

async function once({ agent, token, timeoutMs, out, stdout }) {
  const got = await collect(agent, { token, timeoutMs });
  const text = render(got.error ? null : got, Math.floor(Date.now() / 1000));
  if (got.error) console.error(`wicklee-textfile: agent not usable (${got.error}); writing wicklee_up 0`);
  if (stdout) process.stdout.write(text);
  else await writeAtomic(out, text);
  return !got.error;
}

async function main(argv) {
  const flag = (n) => { const i = argv.indexOf(`--${n}`); return i === -1 ? undefined : argv[i + 1]; };
  const stdout = argv.includes("--stdout");
  const out = flag("out");
  if (!stdout && !out) {
    console.error("usage: node examples/prometheus-textfile.mjs (--out FILE.prom | --stdout) [--agent URL] [--interval SECONDS]");
    process.exit(2);
  }
  if (out && !out.endsWith(".prom")) {
    console.error("--out must end in .prom: node_exporter's textfile collector ignores other names");
    process.exit(2);
  }
  const cfg = {
    agent: flag("agent") ?? "http://127.0.0.1:7700",
    token: flag("token") ?? process.env.WICKLEE_TOKEN,
    timeoutMs: Number(flag("timeout") ?? 5000),
    out, stdout,
  };
  const interval = flag("interval") === undefined ? 0 : Number(flag("interval"));
  if (interval < 0 || Number.isNaN(interval)) { console.error("--interval must be a number of seconds"); process.exit(2); }

  if (!interval) {
    const ok = await once(cfg);
    process.exit(ok ? 0 : 1);
  }
  for (;;) {
    try { await once(cfg); } catch (e) { console.error(`wicklee-textfile: could not write: ${e.message}`); }
    await new Promise((r) => setTimeout(r, interval * 1000));
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main(process.argv.slice(2));
