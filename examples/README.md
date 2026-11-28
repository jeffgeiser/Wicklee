# Examples

Small, dependency-free programs (Node 18+) that show how to consume Wicklee.
Nothing here ships in the agent binary.

## `fanout.mjs` — ask every node the same question

Wicklee has no aggregator: each node answers for itself, and the caller fans out
across them. This is that caller.

```bash
# On each node, once: let it be reached from the network, with a token.
#   config.toml:  bind_address = "0.0.0.0"
#                 auth_token   = "<a long random string>"
# The agent refuses to start on a non-loopback address without a token.

export WICKLEE_TOKEN=<the token>
node examples/fanout.mjs --nodes gpu-01,gpu-02,gpu-03:7800 --model llama3.1:8b
```

```
NODE           MODEL         READINESS                     HEADROOM  NOTE
gpu-01:7700    llama3.1:8b   ready_now                     18.2 GB   41 ms
gpu-02:7700    llama3.1:8b   requires_loading (unverified) 9.1 GB    38 ms
gpu-03:7800    -             -                             -         unreachable (ECONNREFUSED)
```

(Illustrative layout; the numbers are not from a run.)

- `--nodes-file nodes.txt` takes one `host[:port]` per line, `#` comments allowed.
- Omit `--model` to get every model each node knows about.
- `--json` prints the per-node results plus `example_policy_choice`.
- Exit status is 0 if every node answered, 1 if any did not.
- A failing node is a row in the table, not a crash: unreachable, timed out,
  needs a token, rejected the token, or model not installed there.

**The "example policy" line is not Wicklee's.** It picks the best-ranked answer
so the output has something to show. Wicklee publishes evidence and does not
route or schedule; replace it with your own rule. An answer marked
`(unverified)` fits by accounting only and may still displace a resident model,
which is the known readiness issue described in `docs/PHASE1_RESULTS.md`.

**The token authenticates you and does not encrypt anything.** Over plain http it
crosses the network readable, and the script says so when it sends one to a
non-loopback host. Use a trusted network or put the nodes behind TLS.

Tests: `node --test examples/fanout.test.mjs`. They use local fake nodes; the
auth paths were also checked by hand against two real agents bound to a
non-loopback address with a token. The answer rendering has not been exercised
against a live Ollama host yet.

## `dispatch.mjs` — ask before you load a model

The Stage 2 consumer: a job dispatcher that would otherwise just call Ollama,
and instead reads readiness first. It speaks MCP (JSON-RPC over HTTP, the same
`wicklee_readiness` tool an editor or agent framework calls), runs the job on
the model it chose, and sends the completion metadata back as a receipt.

```bash
# Decide only. Sends nothing to the runtime.
node examples/dispatch.mjs --acceptable llama3.1:8b,qwen3.5:4b --dry-run

# Decide, run, and report.
node examples/dispatch.mjs --acceptable llama3.1:8b,qwen3.5:4b \
  --num-ctx 8192 --prompt "Summarise this changelog: ..."
```

```
ask   llama3.1:8b: may_require_eviction; qwen3.5:4b: ready_now
decision  run qwen3.5:4b — ready_now
ran   qwen3.5:4b in 1180 ms (load 6 ms, 212 tokens)
receipt sent to Wicklee: HTTP 200
```

(Illustrative layout; the numbers are not from a run.)

**The rule is yours.** Wicklee answers `ready_now`, `requires_loading`,
`may_require_eviction` or `cannot_determine` per model; it does not choose. The
rule in the file is: run the first acceptable model that is `ready_now`;
otherwise wait and ask again; after `--defer-timeout` seconds either run nothing
(`--on-timeout fail`, the default, exit 3) or run the first model anyway
(`--on-timeout proceed`, recorded as an override). Replace it with your own.

**`requires_loading` is not treated as safe.** While another model is resident
the answer carries `coexistence: "unverified"`, and on the one host measured the
runtime evicted a resident model in 5 of 6 such cases
(`docs/PHASE1_RESULTS.md`). `--accept-unverified` opts in, and the decision
record says that you did.

**`ready_now` is checked against the context you are about to use.** Readiness
takes no context, so it answers about the copy that is resident. Measured live on
the M4: `llama3.2:1b` resident at 8192, a job asking for 4096, readiness said
`ready_now`, and the runtime reloaded it (541 ms). The dispatcher therefore reads
each loaded model's running context from `wicklee_state` and treats a `ready_now`
whose context differs from `--num-ctx` as not ready. `--accept-context-reload` opts
in. If `wicklee_state` cannot be read the check is skipped, and the decision record
says so.

**`--num-ctx` is required.** Leaving it out reloads the model at the runtime's
4096 default, which is the finding `context_reset`; the example refuses to run
without it.

**Your prompt and the output stay between you and your runtime.** The receipt is
built from an allowlist of numeric fields. Ollama's reply also contains
`response` and `context`, which Wicklee's receipts route refuses; they are never
copied, and a test asserts neither the prompt nor the output reaches the agent.

Tests: `node --test examples/dispatch.test.mjs` (a fake agent that speaks MCP and
a fake runtime). The MCP calls were also checked by hand against a real agent with
no runtime behind it, where every model is `cannot_determine` and the dispatcher
waits, times out and runs nothing. **It has not been run against a live Ollama
host**, so there is no measurement yet of avoided reloads; that is W3 and the
`reference-controller` re-run.

## `prometheus-textfile.mjs` — Wicklee's findings in Prometheus

**An experiment, not an agent feature.** It reads three routes the agent already
serves and writes their evidence as Prometheus metrics for node_exporter's textfile
collector, to find out whether anyone wants it before the agent commits to metric
names (`docs/proposals/METRICS_ENDPOINT.md`). The names are experimental. It
exports only what node_exporter and DCGM do not already have: open findings, which
rules could not run, per-model readiness, thermal state, headroom.

```bash
# node_exporter started with --collector.textfile.directory=/var/lib/node_exporter/textfile
node examples/prometheus-textfile.mjs --out /var/lib/node_exporter/textfile/wicklee.prom

# or keep it running
node examples/prometheus-textfile.mjs --out /var/lib/node_exporter/textfile/wicklee.prom --interval 15
```

Run it on each node, next to that node's node_exporter. For a token-protected
agent, set `WICKLEE_TOKEN`. `--stdout` prints instead of writing, which is the
quickest way to look at it.

| Metric | Meaning |
| --- | --- |
| `wicklee_up` | 1 if the agent answered, 0 if not |
| `wicklee_finding_open{rule,severity,model}` | Open findings; alert on `> 0`, because findings with the same labels add up |
| `wicklee_findings_open{severity}` | Count by severity, zero included |
| `wicklee_rule_not_checked{rule}` | 1 for a rule that could not run, so "no findings" is not read as "all clear" |
| `wicklee_model_readiness{model,state}` | State set over `ready_now`, `requires_loading`, `may_require_eviction`, `cannot_determine` |
| `wicklee_model_coexistence_unverified{model}` | 1 while a fit is by accounting only |
| `wicklee_model_resident`, `wicklee_model_resident_bytes` | Loaded now, and its measured size |
| `wicklee_headroom_bytes{source}` | Free accelerator memory and where the number came from |
| `wicklee_thermal_state{state}` | OS thermal state, where reported |
| `wicklee_evaluated_timestamp_seconds`, `wicklee_textfile_generated_timestamp_seconds` | How old the agent's evaluation and this file are |

- **A dead agent cannot look healthy.** If the agent cannot be reached the file is
  replaced with `wicklee_up 0` and nothing else, and the script exits 1. Old values
  are never left in place.
- **The file is written atomically** (a sibling `.tmp`, then a rename), and the
  collector only reads `*.prom`, so it is never half-read.
- **No content leaves.** A finding's statements, its ID and a rule's reason are not
  exported; `wicklee inspect` has them. Model names are label values, so they go
  wherever your Prometheus is.
- **Cardinality** is bounded by rules, severities and the models installed on a
  node. A host with hundreds of models would multiply the model-labelled series.

`examples/prometheus-alerts.yml` has sample alert rules. **They have not been run
against Prometheus**: the file was only checked as YAML, not with `promtool`. The
script's output was parsed with the official `prometheus_client` parser against a
real agent, and by unit tests (`node --test examples/prometheus-textfile.test.mjs`).
It has not been scraped by a real node_exporter, and has not run against a host with
models loaded, so the readiness and residency series are covered only by tests built
from the agent's JSON shapes.
