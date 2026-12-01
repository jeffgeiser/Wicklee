//! Runtime process discovery — cross-platform, port-free detection.
//!
//! Instead of probing hardcoded ports, the agent scans running processes on a
//! regular interval. For each known inference runtime it resolves the listening
//! port through a three-tier **Priority of Truth** chain:
//!
//! 1. **TOML override** — `[runtime_ports]` in `~/.wicklee/config.toml`
//!    (handled by the caller, not this module).
//! 2. **Cmdline arg scan** — reads `--port <N>` / `--port=<N>` from the
//!    process's argv via [`sysinfo`]. Works for processes owned by the same OS
//!    user. Prefers the process with an explicit `--port` flag over worker
//!    sub-processes that inherit the default.
//! 3. **Socket inode scan** (Linux only) — when cmdline is empty (cross-user
//!    process) or contains no explicit port, resolves the listening port by
//!    reading `/proc/{pid}/fd/` for socket inodes and cross-referencing with
//!    `/proc/net/tcp` and `/proc/net/tcp6` (both world-readable, no elevated
//!    permissions needed).
//!
//! For zero-config cross-user deployments (e.g. vLLM running as a different OS
//! user), grant `cap_sys_ptrace` so sysinfo can read the foreign process's
//! cmdline:
//! ```text
//! sudo setcap cap_sys_ptrace+ep $(which wicklee)
//! ```
//! Without `cap_sys_ptrace` the socket scan still resolves the port as long as
//! the process has at least one open listening socket (which is always true for
//! a running inference server).
//!
//! # Extensibility
//! To add a new inference runtime, append one entry to [`RUNTIME_SPECS`].
//! The scanner, discovery loop, and harvester watch-channel lifecycle are
//! fully generic — no per-runtime code is required anywhere else.
//!
//! # Platform support
//! Uses [`sysinfo`] for process enumeration, which is cross-platform: Linux
//! (`/proc`), macOS (`sysctl`), and Windows (`CreateToolhelp32Snapshot`).
//! The Tier-3 socket scan is Linux-only; on macOS/Windows the scan gracefully
//! skips Tier 3 and falls back to the default port.
//! No elevated permissions are required for Tier 2 or Tier 3.

use std::collections::HashMap;
use tokio::sync::watch;

/// Declarative description of a single inference runtime.
///
/// All discovery logic is derived entirely from this struct — no per-runtime
/// code lives outside [`RUNTIME_SPECS`].
pub struct RuntimeSpec {
    /// Human-readable name used in logs and as the map key in harvesters.
    pub name: &'static str,

    /// Process binary names (case-insensitive basename) that unambiguously
    /// identify this runtime without inspecting further arguments.
    ///
    /// Example: `["ollama"]` — any process named `ollama` is the daemon.
    pub exact_binary: &'static [&'static str],

    /// Substrings searched across all command-line arguments.
    ///
    /// A match here identifies module-based runtimes launched through an
    /// interpreter (e.g. `python -m vllm.entrypoints.openai.api_server`).
    /// Ignored when `exact_binary` already matched.
    pub cmdline_markers: &'static [&'static str],

    /// CLI flag that carries the listening port in the process's argv.
    pub port_arg: &'static str,

    /// Port used when `port_arg` is absent from the command line.
    pub default_port: u16,
}

impl RuntimeSpec {
    /// Returns `true` if the described process matches this runtime.
    ///
    /// Markers are matched against the **full joined command line**, not against
    /// individual argv entries. This handles invocations like
    /// `python3 /path/to/bin/vllm serve --port 18010` where the runtime name
    /// and subcommand appear in adjacent-but-separate argv slots.
    pub fn matches(&self, binary_name: &str, cmd: &[String]) -> bool {
        // Exact binary name is the cheapest check — do it first.
        if self
            .exact_binary
            .iter()
            .any(|&b| binary_name.eq_ignore_ascii_case(b))
        {
            return true;
        }
        // Join all argv entries into one string so markers that span arg
        // boundaries (e.g. "vllm serve" as two separate tokens) still match.
        if !self.cmdline_markers.is_empty() {
            let full_cmd = cmd.join(" ");
            return self.cmdline_markers.iter().any(|&m| full_cmd.contains(m));
        }
        false
    }

    /// Returns `true` if this process has an explicit `--port <N>` or
    /// `--port=<N>` argument. Used by the scanner to prefer the main server
    /// process over worker sub-processes that inherit the default port.
    pub fn has_explicit_port(&self, cmd: &[String]) -> bool {
        let eq_prefix = format!("{}=", self.port_arg);
        cmd.iter().enumerate().any(|(i, arg)| {
            (arg == self.port_arg && cmd.get(i + 1).and_then(|v| v.parse::<u16>().ok()).is_some())
                || arg.strip_prefix(&eq_prefix).and_then(|s| s.parse::<u16>().ok()).is_some()
        })
    }

    /// Extracts the listening port from cmdline args.
    ///
    /// Handles both `--port 8001` (space-separated) and `--port=8001` (equals)
    /// forms. Falls back to [`Self::default_port`] when the flag is absent.
    pub fn extract_port(&self, cmd: &[String]) -> u16 {
        let eq_prefix = format!("{}=", self.port_arg);
        for (i, arg) in cmd.iter().enumerate() {
            // --port 8001
            if arg == self.port_arg
                && let Some(val) = cmd.get(i + 1).and_then(|v| v.parse::<u16>().ok()) {
                    return val;
                }
            // --port=8001
            if let Some(suffix) = arg.strip_prefix(&eq_prefix)
                && let Ok(val) = suffix.parse::<u16>() {
                    return val;
                }
        }
        self.default_port
    }
}

// ── Ollama's own runners ──────────────────────────────────────────────────────

/// Runtimes that are llama.cpp builds. Ollama 0.40 and later run their models
/// through a `llama-server` of their own, so a process matching one of these is
/// a standalone server only if Ollama did not start it.
///
/// Found on 2026-11-28: a private agent connected to the *default* Ollama's
/// runner (read-only `/health` and `/slots` in the 15 seconds observed). The
/// llama.cpp idle probe sends completions, so left alone an installed agent could
/// have sent inference requests straight to a runner Ollama owns, around Ollama.
const OLLAMA_EMBEDS: &[&str] = &["llamacpp", "llama-box"];

/// Names of the processes that make up Ollama: the `ollama` binary (and
/// `ollama.exe`), and the desktop app on macOS and Windows ("Ollama",
/// "ollama app.exe").
fn is_ollama_process_name(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    n == "ollama" || n.starts_with("ollama.") || n.starts_with("ollama ")
}

/// True when the executable lives in a directory that is exactly `ollama` or
/// `Ollama.app`, which is where Ollama ships its runners
/// (`/Applications/Ollama.app/Contents/Resources/`, `/usr/lib/ollama/`). Whole
/// path components only: a user's `~/ollama-bench/llama-server` is not Ollama's.
fn argv0_in_ollama_dir(cmd: &[String]) -> bool {
    let Some(argv0) = cmd.first() else { return false };
    argv0
        .split(['/', '\\'])
        .any(|c| {
            let c = c.to_ascii_lowercase();
            c == "ollama" || c == "ollama.app"
        })
}

/// Whether a process that matched a llama.cpp spec is Ollama's own runner:
/// started by Ollama (an `ollama` ancestor) or installed inside it. Pure, so the
/// rule is testable without a process table.
pub(crate) fn is_ollama_managed(cmd: &[String], ancestor_names: &[String]) -> bool {
    ancestor_names.iter().any(|n| is_ollama_process_name(n)) || argv0_in_ollama_dir(cmd)
}

/// Names of a process's ancestors, nearest first. Capped, and stops on a missing
/// parent, so a cycle or a vanished process cannot loop.
fn ancestor_names(sys: &sysinfo::System, process: &sysinfo::Process) -> Vec<String> {
    let mut names = Vec::new();
    let mut cur = process.parent();
    for _ in 0..8 {
        let Some(pid) = cur else { break };
        let Some(p) = sys.process(pid) else { break };
        names.push(p.name().to_string());
        cur = p.parent();
    }
    names
}

/// Each ignored runner is reported once, not on every scan.
static IGNORED_RUNNERS: std::sync::Mutex<Option<std::collections::HashSet<u32>>> =
    std::sync::Mutex::new(None);

fn note_ignored_runner(pid: u32, spec: &str) {
    let mut guard = IGNORED_RUNNERS.lock().unwrap();
    if guard.get_or_insert_with(Default::default).insert(pid) {
        eprintln!(
            "[discovery] ignoring a {spec} process (pid {pid}): it is Ollama's own runner, not a \
             standalone server. Set WICKLEE_{}_PORT or [runtime_ports] if you run one yourself.",
            spec.to_ascii_uppercase().replace('-', "_"),
        );
    }
}

// ── Runtime registry ──────────────────────────────────────────────────────────

/// All known inference runtimes.
///
/// **To add a new runtime: append one entry here. Nothing else changes.**
/// The scanner and harvesters are fully generic over this slice.
pub const RUNTIME_SPECS: &[RuntimeSpec] = &[
    RuntimeSpec {
        name:            "ollama",
        exact_binary:    &["ollama"],
        cmdline_markers: &[],
        port_arg:        "--port",
        default_port:    11434,
    },
    RuntimeSpec {
        name:            "vllm",
        // vLLM ships both a native `vllm` CLI and Python module invocations.
        exact_binary:    &["vllm"],
        cmdline_markers: &["vllm.entrypoints", "vllm serve", "-m vllm"],
        port_arg:        "--port",
        default_port:    8000,
    },
    // ── Add future runtimes below — one entry each ────────────────────────────
    // llama.cpp: port discovery only in v0.4.37.
    // inference_active harvester (GET /health) deferred to v0.4.38.
    RuntimeSpec {
        name:            "llamacpp",
        exact_binary:    &["llama-server"],
        cmdline_markers: &["llama-server", "llama_server"],
        port_arg:        "--port",
        default_port:    8080,
    },
    // llama-box (llama.cpp single-binary distribution)
    RuntimeSpec {
        name:            "llama-box",
        exact_binary:    &["llama-box"],
        cmdline_markers: &["llama-box"],
        port_arg:        "--port",
        default_port:    8080,
    },
    // LM Studio — popular macOS GUI for local inference (llama.cpp backend).
    // Exposes OpenAI-compatible API on port 1234 by default.
    RuntimeSpec {
        name:            "lmstudio",
        exact_binary:    &["LM Studio", "lms"],
        cmdline_markers: &["LM Studio", "lmstudio", "lms server"],
        port_arg:        "--port",
        default_port:    1234,
    },
    // SGLang — emerging vLLM alternative with Prometheus metrics
    RuntimeSpec {
        name:            "sglang",
        exact_binary:    &["sglang"],
        cmdline_markers: &["sglang.launch_server", "sglang serve", "-m sglang"],
        port_arg:        "--port",
        default_port:    30000,
    },
    // RuntimeSpec { name: "lmstudio",  exact_binary: &["lms"],                       cmdline_markers: &[],              port_arg: "--port", default_port: 1234 },
    // RuntimeSpec { name: "tgi",       exact_binary: &["text-generation-launcher"],  cmdline_markers: &[],              port_arg: "--port", default_port: 3000 },
    // RuntimeSpec { name: "triton",    exact_binary: &["tritonserver"],              cmdline_markers: &[],              port_arg: "--http-port", default_port: 8000 },
];

/// Look up the default port for a runtime by name.
pub fn default_port_for(name: &str) -> Option<u16> {
    RUNTIME_SPECS.iter().find(|s| s.name == name).map(|s| s.default_port)
}

// ── vLLM CLI flag capture (dtype / quantization) ──────────────────────────────
//
// vLLM's /v1/models and Prometheus endpoints omit the engine's runtime dtype
// and quantization, so the Model Fit calculator had to assume FP16 for
// un-tagged model names — overestimating weight size up to 4× for AWQ/GPTQ
// deployments. The flags ARE visible on the process command line, which this
// scanner already reads. Captured once per scan cycle and exposed via
// `vllm_effective_dtype()` for the metrics payload (`vllm_dtype` on the wire).

static VLLM_DTYPE: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// The effective weight dtype/quant of the running vLLM server, normalized to
/// the quant-tag vocabulary `bytes_per_weight()` understands (FP16 / BF16 /
/// FP8 / AWQ / GPTQ / …). None when vLLM isn't running, the flags are absent
/// (`--dtype auto` with no quantization), or the cmdline is unreadable.
pub fn vllm_effective_dtype() -> Option<String> {
    VLLM_DTYPE.lock().unwrap().clone()
}

/// Extract the value of `--flag value` or `--flag=value` from argv.
fn extract_string_flag(cmd: &[String], flag: &str) -> Option<String> {
    let eq_prefix = format!("{flag}=");
    for (i, arg) in cmd.iter().enumerate() {
        if arg == flag
            && let Some(v) = cmd.get(i + 1)
                && !v.starts_with('-') { return Some(v.clone()); }
        if let Some(suffix) = arg.strip_prefix(&eq_prefix)
            && !suffix.is_empty() { return Some(suffix.to_string()); }
    }
    None
}

/// Normalize vLLM `--quantization` / `--dtype` values to the canonical quant
/// tags used by `bytes_per_weight()` across the agent and frontend.
///
/// Quantization wins over dtype when both are present (weights are stored at
/// the quantized width; dtype then describes activations). `--dtype auto` —
/// vLLM's default, meaning "use the model config's torch_dtype" — yields
/// None so downstream sizing falls back to name parsing / the FP16 default.
fn normalize_vllm_dtype(quantization: Option<&str>, dtype: Option<&str>) -> Option<String> {
    if let Some(q) = quantization {
        let q = q.to_ascii_lowercase();
        return Some(match q.as_str() {
            "awq" | "awq_marlin"                      => "AWQ".into(),
            "gptq" | "gptq_marlin" | "gptq_bitblas"   => "GPTQ".into(),
            "fp8" | "fp8_e4m3" | "fp8_e5m2"           => "FP8".into(),
            "bitsandbytes"                            => "BNB-4BIT".into(),
            "aqlm"                                    => "AQLM".into(),
            "hqq"                                     => "HQQ".into(),
            _ => q.to_ascii_uppercase(),
        });
    }
    let d = dtype?.to_ascii_lowercase();
    match d.as_str() {
        "auto"                 => None,
        "half" | "float16"     => Some("FP16".into()),
        "bfloat16"             => Some("BF16".into()),
        "float" | "float32"    => Some("F32".into()),
        "fp8" | "fp8_e4m3" | "fp8_e5m2" => Some("FP8".into()),
        _ => Some(d.to_ascii_uppercase()),
    }
}

/// How a runtime's port was decided.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PortSource {
    /// `[runtime_ports]` in config.toml.
    Config,
    /// `WICKLEE_<RUNTIME>_PORT`.
    Env,
    /// The process scan.
    Discovered,
}

impl PortSource {
    /// Pinned by the operator, so nothing downstream may override it.
    pub fn is_pinned(self) -> bool {
        self != PortSource::Discovered
    }

    /// How the startup box names it.
    pub fn label(self) -> &'static str {
        match self {
            PortSource::Config => "config.toml",
            PortSource::Env => "env",
            PortSource::Discovered => "auto",
        }
    }
}

/// The environment variable that overrides one runtime's port.
pub fn env_port_var(runtime: &str) -> String {
    format!("WICKLEE_{}_PORT", runtime.to_ascii_uppercase().replace('-', "_"))
}

/// `WICKLEE_OLLAMA_PORT`, `WICKLEE_VLLM_PORT`, and so on.
pub fn env_port(runtime: &str) -> Option<u16> {
    std::env::var(env_port_var(runtime)).ok().and_then(|v| v.parse().ok())
}

/// The one place a runtime's port is resolved: `[runtime_ports]`, then
/// `WICKLEE_<RUNTIME>_PORT`, then the process scan.
///
/// Returned with its source, because where the number came from is what
/// decides whether anything downstream may override it. Three separate copies
/// of this precedence is how an explicitly set port came to be honoured by the
/// discovery loop, silently discarded by the harvester, and ignored outright
/// by the startup box.
///
/// Pure: the caller reads the environment with [`env_port`] and passes the
/// result in, so the precedence can be tested without touching process-wide
/// state from a parallel test runner.
pub fn resolve_port(
    configured: Option<u16>,
    from_env: Option<u16>,
    discovered: Option<u16>,
) -> Option<(u16, PortSource)> {
    if let Some(p) = configured {
        return Some((p, PortSource::Config));
    }
    if let Some(p) = from_env {
        return Some((p, PortSource::Env));
    }
    discovered.map(|p| (p, PortSource::Discovered))
}

/// Receives the current state of a runtime: `Some(port)` = running, `None` = not found.
pub type PortRx = watch::Receiver<Option<u16>>;
/// Sends runtime state updates into a harvester's watch channel.
pub type PortTx = watch::Sender<Option<u16>>;

/// Collects all socket inodes held open by `pid` by reading `/proc/{pid}/fd/`.
///
/// Each fd that is a socket symlink looks like `socket:[12345678]`.
/// Returns an empty set when the directory is unreadable (cross-user, missing
/// `cap_sys_ptrace`).
#[cfg(target_os = "linux")]
fn socket_inodes_for_pid(pid: u32) -> std::collections::HashSet<u64> {
    let fd_dir = format!("/proc/{}/fd", pid);
    let mut inodes = std::collections::HashSet::new();
    let Ok(entries) = std::fs::read_dir(&fd_dir) else {
        return inodes;
    };
    for entry in entries.flatten() {
        if let Ok(target) = std::fs::read_link(entry.path()) {
            let s = target.to_string_lossy();
            if let Some(inner) = s.strip_prefix("socket:[").and_then(|s| s.strip_suffix(']'))
                && let Ok(inode) = inner.parse::<u64>() {
                    inodes.insert(inode);
                }
        }
    }
    inodes
}

/// Parses a `/proc/net/tcp` or `/proc/net/tcp6` file and returns a map of
/// `inode → local_port` for sockets in LISTEN state (hex state field `0A`).
///
/// Both files are world-readable — no elevated permissions required.
#[cfg(target_os = "linux")]
fn listening_inode_to_port(path: &str) -> HashMap<u64, u16> {
    let mut map = HashMap::new();
    let Ok(content) = std::fs::read_to_string(path) else {
        return map;
    };
    for line in content.lines().skip(1) {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 10 {
            continue;
        }
        if cols[3] != "0A" {
            continue;
        }
        let local_addr = cols[1];
        let Some(colon_pos) = local_addr.rfind(':') else { continue };
        let port_hex = &local_addr[colon_pos + 1..];
        let Ok(port) = u16::from_str_radix(port_hex, 16) else { continue };
        let Ok(inode) = cols[9].parse::<u64>() else { continue };
        map.insert(inode, port);
    }
    map
}

/// **Tier-3 discovery**: resolves the port a process is listening on via
/// socket inodes — no cmdline access required.
///
/// Algorithm:
/// 1. Read `/proc/{pid}/fd/` symlinks to collect this process's socket inodes.
/// 2. Cross-reference with `/proc/net/tcp6` then `/proc/net/tcp` (both
///    world-readable) for entries in LISTEN state.
/// 3. Return the first matching local port.
///
/// Returns `Some(port)` on success, `None` when:
/// - Not running on Linux (compile-time excluded on other platforms).
/// - `/proc/{pid}/fd/` is unreadable (cross-user without `cap_sys_ptrace`).
/// - No matching LISTEN socket is found for this PID.
///
/// Note: `/proc/net/tcp` and `/proc/net/tcp6` are **world-readable** regardless
/// of the process owner — only reading `/proc/{pid}/fd/` requires same-user or
/// `cap_sys_ptrace`. This means even when cmdline is empty (other-user process),
/// the socket scan succeeds as long as the agent can read the fd directory.
/// `listen_maps` holds one `inode → listening_port` map per kernel TCP table,
/// in priority order (tcp6 first — dual-stack servers bind on ":::" which
/// appears there even for IPv4-mapped connections; tcp second for IPv4-only
/// servers). The caller builds these once per scan so this stays O(inodes) per
/// PID instead of re-reading and re-parsing the full TCP tables on every call.
#[cfg(target_os = "linux")]
fn socket_port_for_pid(pid: u32, listen_maps: &[HashMap<u64, u16>]) -> Option<u16> {
    let inodes = socket_inodes_for_pid(pid);
    if inodes.is_empty() {
        return None;
    }
    for listen_map in listen_maps {
        for inode in &inodes {
            if let Some(&port) = listen_map.get(inode) {
                return Some(port);
            }
        }
    }
    None
}

/// Stub for non-Linux targets — Tier 3 is a no-op; always returns `None`.
#[cfg(not(target_os = "linux"))]
fn socket_port_for_pid(_pid: u32, _listen_maps: &[HashMap<u64, u16>]) -> Option<u16> {
    None
}

/// Scans all running processes and returns a map of `runtime_name → port`
/// for every runtime that is currently active.
///
/// Port resolution follows the **Priority of Truth** chain (Tiers 2–3):
///
/// 1. If a process has an explicit `--port <N>` flag in its argv → use that.
/// 2. If cmdline is unavailable (cross-user) or has no `--port` flag, attempt
///    a Linux socket-inode scan ([`socket_port_for_pid`]) to read the actual
///    listening port from the kernel's TCP table.
/// 3. Fall back to the runtime's `default_port` if neither tier resolves.
///
/// Tier-1 (TOML override) is applied by the caller before the scan result is
/// used — this function returns only auto-discovered ports.
///
/// When multiple processes match the same runtime (e.g. main server + worker
/// sub-processes), the one with an **explicit `--port` flag** wins over a
/// default-port candidate, and an explicit-port candidate suppresses Tier 3.
///
/// Synchronous: walks /proc (or the platform equivalent). Async callers on a
/// hot path should run it via `spawn_blocking` (see [`start_discovery_loop`]).
pub fn scan_runtimes() -> HashMap<&'static str, u16> {
    // Only name (always populated) and argv are read below. The plain
    // `refresh_processes()` gathers memory/CPU/disk/exe for every process but
    // NOT argv — sysinfo 0.30 defaults `cmd` to `UpdateKind::Never`, which left
    // `cmd` empty and silently disabled cmdline-marker and `--port` detection.
    // `OnlyIfNotSet` reads /proc/<pid>/cmdline once per process lifetime.
    let mut sys = sysinfo::System::new();
    sys.refresh_processes_specifics(
        sysinfo::ProcessRefreshKind::new().with_cmd(sysinfo::UpdateKind::OnlyIfNotSet),
    );

    // Per-runtime candidate state:
    //   explicit  — true when at least one matching process had an explicit --port flag.
    //   port      — the resolved port (explicit wins; default used as placeholder).
    //   pids      — ALL matching PIDs accumulated for Tier-3 socket scanning.
    //               Multiple processes match the same runtime when a main server
    //               spawns worker subprocesses (e.g. vLLM + its Torch workers).
    //               We need all of them so Tier 3 can scan each and find the one
    //               actually listening on the user-configured non-default port.
    struct Candidate {
        explicit: bool,
        port:     u16,
        pids:     Vec<u32>,
    }
    let mut candidates: HashMap<&'static str, Candidate> = HashMap::new();

    let mut vllm_dtype: Option<String> = None;
    let mut vllm_dtype_from_explicit = false;

    for process in sys.processes().values() {
        let all_confirmed = candidates.len() == RUNTIME_SPECS.len()
            && candidates.values().all(|c| c.explicit);
        if all_confirmed { break; }

        let name = process.name().to_string();
        let cmd: Vec<String> = process.cmd().to_vec();
        let pid = process.pid().as_u32();

        for spec in RUNTIME_SPECS {
            if candidates.get(spec.name).is_some_and(|c| c.explicit) {
                continue;
            }
            if !spec.matches(&name, &cmd) { continue; }

            // Ollama's own runner is not a separate runtime to attach to.
            if OLLAMA_EMBEDS.contains(&spec.name)
                && is_ollama_managed(&cmd, &ancestor_names(&sys, process))
            {
                note_ignored_runner(pid, spec.name);
                break;
            }

            let explicit = spec.has_explicit_port(&cmd);
            let port     = spec.extract_port(&cmd);

            if spec.name == "vllm" && (explicit || !vllm_dtype_from_explicit) {
                let quant_flag = extract_string_flag(&cmd, "--quantization")
                    .or_else(|| extract_string_flag(&cmd, "-q"));
                let dtype_flag = extract_string_flag(&cmd, "--dtype");
                let captured = normalize_vllm_dtype(quant_flag.as_deref(), dtype_flag.as_deref());
                if captured.is_some() || explicit {
                    vllm_dtype = captured;
                    vllm_dtype_from_explicit = explicit;
                }
            }

            match candidates.get_mut(spec.name) {
                Some(c) if explicit => {
                    c.explicit = true;
                    c.port     = port;
                    c.pids     = vec![pid];
                }
                Some(c) => {
                    c.pids.push(pid);
                }
                None => {
                    candidates.insert(spec.name, Candidate { explicit, port, pids: vec![pid] });
                }
            }
            break;
        }
    }

    *VLLM_DTYPE.lock().unwrap() = vllm_dtype;

    let listen_maps: Vec<HashMap<u64, u16>> = {
        #[cfg(target_os = "linux")]
        {
            if candidates.values().any(|c| !c.explicit) {
                vec![
                    listening_inode_to_port("/proc/net/tcp6"),
                    listening_inode_to_port("/proc/net/tcp"),
                ]
            } else {
                Vec::new()
            }
        }
        #[cfg(not(target_os = "linux"))]
        { Vec::new() }
    };

    let mut resolved: HashMap<&'static str, u16> = HashMap::with_capacity(candidates.len());
    for (name, c) in candidates {
        if c.explicit {
            resolved.insert(name, c.port);
            continue;
        }
        let spec = RUNTIME_SPECS.iter().find(|s| s.name == name).unwrap();
        let mut result = c.port; // start with default as fallback
        for pid in &c.pids {
            if let Some(sp) = socket_port_for_pid(*pid, &listen_maps) {
                if sp != spec.default_port {
                    // Non-default → this is the main server, not a worker.
                    // (Logged only by the discovery loop on change, not per-scan.)
                    result = sp;
                    break;
                }
                // Confirms the runtime is running; keep scanning for non-default.
                result = sp;
            }
        }
        resolved.insert(name, result);
    }
    resolved
}

// ── Discovery loop ────────────────────────────────────────────────────────────

/// Spawns a background task that scans processes every `interval_secs` seconds
/// and pushes discovered ports into the provided watch channels.
///
/// - When a runtime appears or changes port: sends `Some(port)`.
/// - When a runtime disappears: sends `None`.
/// - Sends are suppressed when the value has not changed, so harvesters are
///   never woken spuriously between scan cycles.
pub fn start_discovery_loop(txs: HashMap<&'static str, PortTx>, interval_secs: u64) {
    tokio::spawn(async move {
        let mut ticker =
            tokio::time::interval(std::time::Duration::from_secs(interval_secs));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut first_scan = true;

        loop {
            ticker.tick().await;

            let Ok(scan) = tokio::task::spawn_blocking(scan_runtimes).await else { continue };
            let active: HashMap<&str, u16> = scan.into_iter().collect();

            for (name, tx) in &txs {
                let new_val = active.get(name).copied();
                if *tx.borrow() != new_val {
                    let _ = tx.send(new_val);
                    match new_val {
                        Some(p) => {
                            let spec = RUNTIME_SPECS.iter().find(|s| s.name == *name);
                            let is_default = spec.is_some_and(|s| p == s.default_port);
                            if is_default && first_scan {
                                eprintln!("[discovery] {name} → :{p} (default port — if {name} uses a non-default port, set [runtime_ports] {name} = <port> in config.toml)");
                            } else {
                                eprintln!("[discovery] {name} → :{p}");
                            }
                        }
                        None => eprintln!("[discovery] {name} not running"),
                    }
                }
            }
            first_scan = false;
        }
    });
}

#[cfg(test)]
mod port_resolution_tests {
    use super::*;

    #[test]
    fn config_beats_env_beats_discovery() {
        assert_eq!(
            resolve_port(Some(1111), Some(2222), Some(3333)),
            Some((1111, PortSource::Config))
        );
        assert_eq!(
            resolve_port(None, Some(2222), Some(3333)),
            Some((2222, PortSource::Env))
        );
        assert_eq!(resolve_port(None, None, Some(3333)), Some((3333, PortSource::Discovered)));
        assert_eq!(resolve_port(None, Some(2222), None), Some((2222, PortSource::Env)));
        assert_eq!(resolve_port(None, None, None), None);
    }

    /// The distinction the harvester's fallback and the discovery loop both
    /// read. A guess may be overridden; a stated intention may not.
    #[test]
    fn only_a_discovered_port_is_unpinned() {
        assert!(PortSource::Config.is_pinned());
        assert!(PortSource::Env.is_pinned());
        assert!(!PortSource::Discovered.is_pinned());
    }

    /// These names are already in use and in the docs, so the derivation has
    /// to keep producing exactly them.
    #[test]
    fn the_env_var_names_are_the_ones_already_documented() {
        assert_eq!(env_port_var("ollama"), "WICKLEE_OLLAMA_PORT");
        assert_eq!(env_port_var("vllm"), "WICKLEE_VLLM_PORT");
        assert_eq!(env_port_var("llamacpp"), "WICKLEE_LLAMACPP_PORT");
        assert_eq!(env_port_var("sglang"), "WICKLEE_SGLANG_PORT");
        assert_eq!(env_port_var("llama-box"), "WICKLEE_LLAMA_BOX_PORT");
    }
}

#[cfg(test)]
mod vllm_flag_tests {
    use super::*;

    fn argv(s: &str) -> Vec<String> {
        s.split_whitespace().map(str::to_string).collect()
    }

    #[test]
    fn extracts_space_and_equals_forms() {
        let cmd = argv("vllm serve Qwen/Qwen2.5-32B --dtype bfloat16 --port 8000");
        assert_eq!(extract_string_flag(&cmd, "--dtype").as_deref(), Some("bfloat16"));
        let cmd = argv("python -m vllm.entrypoints.openai.api_server --quantization=awq");
        assert_eq!(extract_string_flag(&cmd, "--quantization").as_deref(), Some("awq"));
        let cmd = argv("vllm serve model --dtype --port 8000");
        assert_eq!(extract_string_flag(&cmd, "--dtype"), None);
    }

    #[test]
    fn quantization_wins_over_dtype() {
        assert_eq!(
            normalize_vllm_dtype(Some("awq_marlin"), Some("float16")).as_deref(),
            Some("AWQ"),
        );
    }

    #[test]
    fn normalizes_to_canonical_quant_tags() {
        assert_eq!(normalize_vllm_dtype(Some("gptq_marlin"), None).as_deref(), Some("GPTQ"));
        assert_eq!(normalize_vllm_dtype(Some("fp8"), None).as_deref(),         Some("FP8"));
        assert_eq!(normalize_vllm_dtype(Some("bitsandbytes"), None).as_deref(), Some("BNB-4BIT"));
        assert_eq!(normalize_vllm_dtype(None, Some("half")).as_deref(),        Some("FP16"));
        assert_eq!(normalize_vllm_dtype(None, Some("bfloat16")).as_deref(),    Some("BF16"));
        assert_eq!(normalize_vllm_dtype(None, Some("float32")).as_deref(),     Some("F32"));
    }

    #[test]
    fn dtype_auto_yields_none() {
        assert_eq!(normalize_vllm_dtype(None, Some("auto")), None);
        assert_eq!(normalize_vllm_dtype(None, None), None);
    }
}

#[cfg(test)]
mod ollama_runner_tests {
    use super::*;

    fn v(xs: &[&str]) -> Vec<String> { xs.iter().map(|s| s.to_string()).collect() }

    /// The case from 2026-11-28: `llama-server` started by `ollama serve`.
    #[test]
    fn a_runner_started_by_ollama_is_ollamas() {
        let cmd = v(&["llama-server", "--port", "51238", "-c", "4096"]);
        assert!(is_ollama_managed(&cmd, &v(&["ollama", "launchd"])));
        assert!(is_ollama_managed(&cmd, &v(&["ollama.exe", "explorer.exe"])));
        // The macOS and Windows apps, and an ancestor several levels up.
        assert!(is_ollama_managed(&cmd, &v(&["sh", "Ollama"])));
        assert!(is_ollama_managed(&cmd, &v(&["wrapper", "ollama app.exe"])));
    }

    #[test]
    fn a_runner_installed_inside_ollama_is_ollamas_even_without_the_parent() {
        for argv0 in [
            "/Applications/Ollama.app/Contents/Resources/llama-server",
            "/usr/local/lib/ollama/llama-server",
            "/usr/lib/ollama/runners/llama-server",
            "C:\\Users\\me\\AppData\\Local\\Programs\\Ollama\\llama-server.exe",
        ] {
            assert!(is_ollama_managed(&v(&[argv0, "--port", "1"]), &[]), "{argv0}");
        }
    }

    /// The point of the whole change: a real llama.cpp server must still be found.
    #[test]
    fn a_users_own_llama_server_is_not_ollamas() {
        let cmd = v(&["/Users/me/llama.cpp/build/bin/llama-server", "--port", "8080", "-m", "x.gguf"]);
        assert!(!is_ollama_managed(&cmd, &v(&["zsh", "Terminal", "launchd"])));
        assert!(!is_ollama_managed(&cmd, &[]));
        // Whole path components, not substrings.
        assert!(!is_ollama_managed(&v(&["/home/me/ollama-bench/llama-server"]), &v(&["bash"])));
        assert!(!is_ollama_managed(&v(&["/srv/not-ollama.app-tools/llama-server"]), &[]));
        // Names that merely start with the letters are not Ollama.
        assert!(!is_ollama_managed(&cmd, &v(&["ollama-proxy", "ollamafoo"])));
    }

    #[test]
    fn an_empty_command_line_is_not_decided_by_the_path() {
        assert!(!is_ollama_managed(&[], &v(&["bash"])));
    }

    #[test]
    fn only_the_llama_cpp_family_is_screened() {
        assert!(OLLAMA_EMBEDS.contains(&"llamacpp"));
        assert!(OLLAMA_EMBEDS.contains(&"llama-box"));
        for other in ["ollama", "vllm", "lmstudio", "sglang"] {
            assert!(!OLLAMA_EMBEDS.contains(&other), "{other}");
        }
    }
}
