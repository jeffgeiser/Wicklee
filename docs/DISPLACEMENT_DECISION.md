# Displacement decision

2026-12-23 · W4 of [`FIVE_DAY_PLAN.md`](FIVE_DAY_PLAN.md) · **Evidence write-up. No option is chosen here.** The
choice is the maintainer's (W5), and `docs/PHASE1_RESULTS.md` already records why it
was not made on one host's evidence.

## What is being decided

When one model is resident and in use, and a caller asks whether another model can
be loaded, what should `/v1/readiness` promise about the first model being evicted?

Today it promises nothing it can back. A model that fits by memory accounting is
answered `requires_loading` with `coexistence: "unverified"`, and the
`wicklee_readiness` tool tells agents not to treat that as safe. The question is
what, if anything, can replace "unverified" with something better, and what that
should cost.

## What readiness does today

From `agent/src/readiness.rs`:

- **Fit test:** a model fits when `footprint + 0.5 GiB safety margin <= headroom.free_bytes`.
- **Footprint:** the last size *measured* while the model was loaded, at whatever
  context that was, otherwise an installed-file-size estimate corrected by a
  per-host calibration ratio. The answer reports the context that footprint was
  measured at, but there is **no context parameter** on the route, so a caller cannot
  ask about a different one.
- **Headroom:** on NVIDIA, NVML's real free VRAM. On Apple Silicon, a computed
  figure: the GPU budget (75% of RAM when `iogpu.wired_limit_mb` reads 0, which is
  12.88 GB here) minus what Ollama's resident models occupy. The code's own comment
  says this misses every other consumer on the machine and is optimistic.
- **Answer for a model that fits** while another is resident: `requires_loading`,
  `coexistence: "unverified"`. `may_require_eviction` is reported only when the model
  does **not** fit.

## The evidence

All measured on one machine, an M4 Mac mini with 16 GB unified memory, Ollama
0.40.16. Raw transcripts are in `docs/`.

| Run | Models | Context | Pairs | Evicted | Readiness said | Result |
| --- | --- | --- | --- | --- | --- | --- |
| 2026-11-15 | `qwen3.5:4b`, `qwen3.5:9b`, `llama3.1:8b` | 8192 | 6 ordered | **5** | `requires_loading`, nothing displaced, every time | **5 optimistic, 1 correct** |
| 2026-11-28 | `llama3.2:1b`, `qwen2.5:1.5b`, `gemma3:1b` | 8192 | 6 ordered | 0 | same | 6 correct |
| 2026-11-28 | same three | 131072 | 6 ordered | 0 | same | 6 correct |

The 15 November bracket: largest pair that coexisted **9.32 GB**, smallest that
evicted **9.03 GB**, against a 12.88 GB budget. The 28 November runs had nothing to
bracket: no pair evicted, and the largest coexisting pairs were 3.10 GB (8192) and
8.22 GB (131072). A hand-run bisection on `llama3.2:1b` + `qwen2.5:1.5b` has no
transcript and is quoted in `PHASE1_RESULTS.md`.

### What the evidence supports

1. **Eviction on this host is not a function of combined resident size against the
   agent's budget.** Two bracket crossings: 9.32 GB coexisted while 9.03 GB evicted
   (4B to 9B models), and 6.12 GB coexisted at context 65536 while 5.95 GB evicted at
   69632 (1b models). No "budget minus a constant" reproduces either.
2. **It depends on load order.** `llama3.1:8b` then `qwen3.5:4b` kept both resident
   at 9.32 GB; the opposite order evicted the first. Reproduced twice each way.
3. **The same pair at the same context gave opposite outcomes 35 minutes apart.**
   `llama3.2:1b` + `qwen2.5:1.5b` evicted at 69632 and above at about 08:30, then
   coexisted at 69632, 98304 and 131072 in both orders (8.32 GB) at about 09:05. Free
   system memory rose from 3.5 GB to 5.8 GB between the two; swap stayed near 7.4 of
   8 GB. That is a correlation from one session, **not a demonstrated cause.**
4. **Readiness's footprint is wrong in both directions when the context differs.** It
   predicted 6.2 GB for an 8192 load that came in at 1.73 GB, and 1.73 GB for a
   131072 load that came in at 6.2 GB. The outcome was right only because nothing
   was evicted.
5. **When readiness says "unverified", treating it as a risk worked.** On the 4B to
   9B models, a controller that did so displaced the in-use model in 0 of 5 runs
   against 5 of 5 for two baselines. It tied a size-sorting heuristic.
6. **`eviction_churn` cannot tell a deliberate unload from an eviction.** It fired on
   the harness's own `keep_alive: 0` unloads while the controller recorded 0
   displacements. (A4.)

### What it does not say

- **Nothing about discrete VRAM.** Every run is Apple unified memory. NVIDIA headroom
  comes from NVML's measured free memory, a different mechanism from the computed
  Apple figure, so the optimism may not exist there at all.
- **Nothing about other runtimes or Ollama versions.** One runtime, one version.
- **Neither headroom transcript recorded free memory or swap.** The harness records
  agent and Ollama versions only. So the 15 November "5 of 6" result has no memory
  state attached, and the finding in point 3 was only noticed because of a hand-run
  bisection. It is possible the November result itself depended on memory state.
- **The 1b runs never reproduced a failure.** Readiness was not tested where it failed
  before. "6 correct" means no pair evicted, not that the prediction was good.

## The three options

Options 1 to 3 are the ones `PHASE1_RESULTS.md` named. None is a margin tweak. The
evidence is set out for and against each, and how each could be tested.

### Option 1: report `may_require_eviction` whenever another model is resident and in use

*What changes.* A model that fits by accounting would no longer be `requires_loading`
plus "unverified" while an in-use model is resident. It would be
`may_require_eviction`, naming that model.

*For it.* It was right on 5 of the 6 4B-to-9B pairs, and in each of those five the
model that was evicted was the in-use one. It is the safe-side error: the failure is
an unnecessary deferral, not a lost job.

*Against it.* It was wrong on the other 13 pairs it would have covered: the one
4B-to-9B pair that coexisted, and all 12 of the 1b rows, none of which evicted. Across
all 18 pairs it matches the outcome in 5. On a host where small models coexist freely
it would say "may evict" about almost everything while anything is in use, which
removes most of what `ready` tells a caller.

*What it costs.* Little to implement. The cost is in information: it collapses a case
the data says is sometimes fine and sometimes not.

*Open questions.* It depends on the "in use" signal, which is `None` when the runtime
gives no activity signal. What should it say then?

### Option 2: carry the uncertainty in the answer instead of a boolean

*What changes.* Report the evidence a caller can reason with, for example how much
headroom would remain after the load, the basis of the footprint, and, from the
agent's own transition log, how often loads on this host with a similar resident set
evicted something. Today's `coexistence: "unverified"` is the smallest version of this.

*For it.* It matches the finding that no single constant fits (points 1 to 3). It
lets the consumer pick its own risk threshold, and it fits the strategy's
controller-neutral line: Wicklee reports evidence, it does not decide.

*Against it.* It moves the decision to consumers, and the measured consumers are
binary: the `loaded_check` baseline and the dispatcher both reduce any answer to
run or wait. It is also weak for an LLM agent reading text. And if the real predictor
is not known (point 1), any number it reports could mislead more than the word
"unverified" does.

*What it costs.* More: the tracker would need to record co-load outcomes, and the
answer's schema grows. A per-host history needs enough eviction events to mean
anything, and a quiet host may never produce them.

### Option 3: find a signal that does predict it

*Candidates, in order of how much the evidence points at them.*

- **Free system memory or memory pressure.** Point 3 is the only lead. The agent
  already collects `available_memory_mb` and `memory_pressure_percent` and does not
  use them in readiness. The evidence is one session and a correlation.
- **Context-keyed footprints.** Fixes point 4, a separate and certain error, but not
  the eviction question on its own. (A2.)
- **Ollama's own scheduler accounting.** `PHASE1_RESULTS.md` records that `/api/ps`
  does not expose it, so it is not available without a runtime change.
- **NVML real free VRAM on discrete NVIDIA.** Already used for headroom there. If the
  optimism is specific to the computed Apple figure, this option could already be
  satisfied on that platform.

*Against it.* Any signal is tied to one runtime version's scheduler behaviour and
could break when it changes. macOS memory compression and swap make "free" a
slippery number. And the one lead is a single session's correlation.

*What it costs.* The most research, the least code if a signal exists, and the
highest payoff: it is the only option that could make `ready_now`-style answers true
rather than caveated.

## Separate problems the choice does not settle

These are independent of which option is picked, and two of them are plain errors.

| Item | Problem | Note |
| --- | --- | --- |
| A2 | Readiness has no context parameter and reuses the last measured footprint at any context | Measured live: `ready_now` for a model resident at 8192 while the job asked for 4096, and the runtime reloaded it (541 ms). The dispatcher now works around it by checking the resident context itself |
| A4 | `eviction_churn` fires on deliberate unloads | A rule fix or a documented limit |
| A5 | The `wicklee` policy in `reference-controller.mjs` overrides the operator's first preference when every option fits | This is the benchmark's policy, not the agent, but it decides the Stage 2 tie |
| A3 | Receipts list installed-but-not-loaded models as `co_resident` | A plain bug in `agent/src/receipts.rs` |

## What a second host would add

The NVIDIA host is not only another machine; it is a different headroom mechanism.

| If the second host shows | It would suggest |
| --- | --- |
| Optimistic rows like the M4's, with NVML free memory as the headroom | The problem is not specific to Apple's computed budget, and options 1 or 2 stay live unless a signal is found |
| Every pair predicted correctly, including pairs that evict | The optimism is a property of the Apple headroom figure, and any change could be platform-specific |
| Evictions that NVML free memory predicts | Option 3 is already satisfied on discrete GPUs, and what remains is the unified-memory case |
| No evictions at all | Nothing; the same weakness as the 1b runs. The host needs pairs large enough to contend |

The DGX Spark is unified memory with an NVIDIA GPU, so it separates "unified" from
"Apple" if it becomes available.

## Experiments that could run before any second host

1. **E0: record the memory state. Built 2026-12-23.** Free memory, swap and memory
   pressure (and `nvidia-smi` memory on NVIDIA) are now recorded by
   `scripts/bench/lib/memstate.mjs`: per pair in `headroom-margin.mjs`, per scenario in
   `fault-inject.mjs`, and at the start and end of every bench script. The parsers are
   tested against macOS and Linux output, **but the macOS formats were written from
   memory of the real commands and have not yet been checked on a Mac**: the first run
   there must confirm they parse. Without this, no result can be compared across runs or
   hosts.
2. **E1: a controlled free-memory sweep. Tool built 2026-12-23, not yet run.**
   `scripts/bench/memory-sweep.mjs` holds one pair and one context fixed, varies free
   memory with a RAM-holding child process, and records where, if anywhere, the outcome
   flips. This tests point 3 directly. It could confirm or kill option 3's lead in an
   afternoon. It deliberately consumes memory, so it has a hog cap, skips points when
   the machine is already short, and always stops the hog.
3. **E2: repeat the 15 November run now**, with E0 in place and swap low, to see whether
   the original bracket still crosses. If it does not, the "5 of 6" depended on memory
   state and every option above needs re-reading.
4. **E3: context-keyed footprints** (A2): measure each model's footprint at each
   context and compare with readiness's prediction. Part of this exists in the current
   transcripts.

## What not to do

- **Do not tune the 0.5 GiB margin.** The brackets cross, so no value of it fits.
- **Do not ship a threshold from one host.** That was the reason for deferring.
- **Do not upgrade `unverified` to anything stronger on this evidence.** No run has
  shown readiness predicting an eviction correctly where it mattered.
- **Do not read the 1b results as support for readiness.** They show only that small
  models coexist.

## Decision criteria

1. **Error asymmetry.** A false "safe" displaces in-use work. A false alarm costs a
   deferral. Which the maintainer weights more decides option 1 against the rest.
2. **Evidence strength.** Only option 3's lead is untested, and it is one session.
3. **Generality.** Whether the answer has to be true on Apple and NVIDIA alike, or may
   differ by platform.
4. **Honesty under the evidence labels.** A statement must be observed, inferred or
   verified. Options 2 and 3 produce numbers whose label must be argued for.
5. **Cost and reversibility.** Option 1 is cheap and easy to undo, option 3 is
   research, and option 2 changes a schema consumers will have read.

## Open questions for the maintainer

- Is the Stage 2 claim worth a platform-specific readiness if the optimism turns out to
  be Apple-only?
- Should E0 and E1 run before the second host is rented, since they cost nothing but
  time on a machine you already have?
- Is a conservative `may_require_eviction` acceptable to ship as an interim, clearly
  labelled, while option 3 is researched, given that it is right in only 5 of 18
  measured pairs?
