# Funny-business — Architecture & Engineering Handbook

Status: living specification, version 0.2-draft. Targets: Windows, macOS, Linux.

This is the canonical technical document. It consolidates system architecture, interface contracts, security baseline, performance guidance, architecture decisions, and research findings. Proposals are not implemented features; implementation status lives in TASKS.md.

## 1. Product vision

Funny-business is an independent, local-first, cross-platform AI workspace and development environment. It combines project Workspaces, durable Sessions, an agent runtime, local and hosted model providers, repository/GitHub integrations, notebook/compute gateways, plugins, and carefully controlled self-evolution.

The browser UI is currently a local development/test client. Desktop-first delivery is the target; Tauri 2 is the preferred candidate, not yet an accepted production decision. The implementation must remain visually and structurally independent from products studied for architectural learning.

### Product principles
- Windows, macOS, and Linux are first-class targets.
- Local project files remain local; remote sync and external writes are explicit.
- Providers, tools, gateways, plugins, and UI panels are replaceable behind narrow contracts.
- The host owns authoritative state, permissions, persistence, and execution policy.
- Untrusted code runs outside the privileged core with OS-enforced resource and permission limits.
- Self-evolution uses isolated branches/worktrees, tests, review, approval, health checks, and rollback.
- Prefer lazy activation, bounded work, event-driven updates, and measured performance.

## 2. System architecture

    EXPERIENCE: Desktop UI | Local Web UI | CLI | Notebook / Project views
                                |
    HOST / APPLICATION CORE: Lifecycle | Config | Events | Policy | Persistence
                                |
    DOMAIN: Workspaces | Sessions | Messages | Agent Runs | Artifacts
                                |
    AGENT RUNTIME: Planner | Context | Model Router | Tool Registry | Run Control
                                |
    PROVIDERS: Local Models | Hosted Models | Deterministic Test Provider
                                |
    GATEWAYS: Git | GitHub | Jupyter | Kaggle | Storage | Browser | APIs
                                |
    CONTROL PLANE: Permission Broker | Sandbox Supervisor | Secret Store
                   Approval Queue | Resource Limits | Audit | Backup / Rollback
                                |
    LOCAL DATA: Projects | Repositories | Environments | Models
                Datasets | Notebooks | Artifacts | Logs

### Host boundary
- Domain services own invariants; UI and transport adapters are projections/clients.
- Renderers never access registries, stores, arbitrary filesystem paths, secrets, or process APIs directly.
- The current Node development host binds only to loopback and adapts host contracts to HTTP/SSE.
- A future Tauri adapter must expose narrow typed commands and reuse domain policy; it must not duplicate Workspace or permission rules in Rust and TypeScript.
- The UI may cache state, but host-owned state is authoritative.
- Workspace identity, filesystem authorization, and process isolation are distinct boundaries.

## 3. Domain contracts and current implementation

### Workspace
A Workspace is a durable record for a canonical project directory, not a Session and not a security boundary. It has a stable ID, canonical path, title, timestamps, and ordered Session IDs.
- Canonicalize existing directories; aliases resolving to the same canonical directory collide.
- Validate Session membership against the Session's canonical working directory.
- Startup rejects missing, duplicate, multiply attached, or path-mismatched Session references.
- Unregister removes only the Workspace registry record. It never deletes project files, Session records, or conversation history.
- Workspace registry membership does not grant filesystem access.

### Session
A Session is an independently identified unit of work with canonical cwd, title, timestamps, and active/archived status. Session metadata is stored independently from Workspace registration.
- Session registry initializes before Workspace registry.
- Mutations are serialized and persisted before in-memory publication.
- Session creation currently uses a durable pending-operation journal to coordinate Session creation and Workspace attachment. This is a narrow recovery protocol, not a general multi-record transaction.
- Startup recovery preserves an already attached Session and preserves Sessions if their Workspace was unregistered.
- The host acquires a single-host data-directory guard before loading stores. A crash may leave a stale lock; manual cleanup is allowed only after verifying no process still owns the directory.

### Conversation messages
The current message vertical slice persists ordered user messages in one atomic JSON snapshot per Session under the application data directory. Filenames are SHA-256-derived opaque identifiers, not user-controlled paths.
- User message size is bounded (64 KiB UTF-8 by default).
- Concurrent appends are serialized per Session.
- Archived Sessions reject new messages.
- The current message schema only supports role user.
- Assistant messages, tool messages, run linkage, streaming deltas, and resumable execution are not implemented.
- Message snapshots are atomic individually, but are not transactionally coupled to Session/Workspace snapshots or the SQLite spike.

### Host feeds
Workspace and Session feeds provide atomic baseline-plus-subscription, ordered in-process revisions, bounded queues, overflow replacement snapshots, and cancellation. Loopback SSE adapts the Workspace-scoped Session feed to the browser UI. Revisions are process-local and reset on restart; they are not a durable event log and do not provide multi-process delivery.

## 4. Filesystem capability model

The first host-owned filesystem adapter is explicitly read-only.
- A persisted grant is scoped to one Workspace root and explicit operations (list, read); missing grants deny access.
- Grants are revoked explicitly and pruned when the Workspace is unregistered or its canonical root changes. A grant is never silently rebound to a different path.
- Relative paths reject absolute paths, drive paths, traversal segments, empty/dot segments, backslashes, and NUL.
- Symlink entries are visible as disabled; traversal rejects symlink components.
- File reads require regular files and use O_NOFOLLOW for the final component where supported.
- Directory enumeration is capped at 5,000 entries; pages default to 200 and cap at 500. Cursors are bound to the target directory identity and metadata version.
- UTF-8 preview reads are bounded (1 MiB default) and use metadata-derived version tokens to reject stale reads.
- The UI supports explicit grant/revoke, directory navigation, pagination, and bounded preview.

**Critical residual risk:** portable Node filesystem APIs do not provide a race-free openat-style chain for intermediate components. Symlink swaps and TOCTOU races remain possible between validation and open. O_NOFOLLOW only protects the final component where supported. This adapter is not an OS sandbox and must not be exposed to untrusted remote clients. Do not add writes, deletes, moves, or untrusted agent access until a native host can provide stronger directory-handle guarantees, atomic replacement, backups, and rollback.

## 5. Agent runtime — contract foundation implemented; coordinator not yet implemented

The first provider/storage-neutral contract slice now lives in src/core/agent-runtime-contract.ts with transition tests in src/core/agent-runtime-contract.test.ts. It defines AgentRun, AgentMessage, ordered AgentRunEvent, provider request/event contracts, AbortSignal propagation, and a strict state-transition helper. The helper enforces terminal-state immutability, timestamps, structured failure details, and startup recovery of queued/running runs to interrupted. This is domain scaffolding only: no run coordinator, persistence adapter, provider implementation, tool executor, HTTP route, or UI execution flow exists. Do not mistake the current message composer for an agent.

### Core entities
- AgentRun: stable run ID, Session ID, operation/idempotency ID, status, timestamps, provider/model identity (non-secret), cancellation/failure metadata, and durable sequence references.
- Message: stable ID, Session ID, role (user, assistant, tool), content or structured payload, timestamp, optional run ID, and optional tool-call correlation.
- Run event: ordered, typed lifecycle event such as queued, started, assistant delta, tool requested, approval required, tool result, completed, failed, cancelled, or interrupted.

### Lifecycle
Proposed statuses: queued → running → completed | failed | cancelled; persisted running runs discovered after restart become interrupted unless a future provider explicitly supports safe resumption. Never silently repeat a model request after a crash.

### Provider boundary
A provider receives a normalized request and AbortSignal, and emits typed deltas/events. It must not receive renderer authority, raw filesystem paths without a grant, or credentials from UI state. Provider credentials remain in host-owned secret storage. Start with a deterministic test provider for contract tests; do not ship a fake model as production behavior. If no real provider is configured, the host must return a clear unavailable response rather than pretending a run executed.

### Execution and safety
- The host owns run creation, state transitions, persistence, cancellation, and event publication.
- Persist the user message and run acceptance coherently before reporting accepted work.
- Persist assistant/tool messages and terminal run state with a defined commit boundary.
- Cancellation uses AbortController and must be reflected durably; cancellation is best-effort once an external provider has accepted a request.
- Tool calls are proposals until validated by a host-owned tool registry and permission broker.
- Destructive/external actions require approval; tool execution runs in an OS-enforced sandbox with resource limits.
- On startup, reconcile incomplete runs and never blindly reissue external side effects.
- Keep audit, secrets, permission evaluation, sandbox supervision, and recovery protected from self-modification.

### Storage dependency
The current JSON stores are separate atomic snapshots and cannot atomically commit a user message, run, assistant response, and event sequence. The SQLite spike demonstrates a candidate transaction contract, not a production store. Do not build a misleading durable run lifecycle on top of unrelated JSON writes. First choose and validate the production persistence adapter/transaction coordinator, or explicitly scope a safe prototype with crash semantics documented.

## 6. Persistence and transaction strategy

### Current state
- Workspace and Session metadata use versioned JSON snapshots with staged temp files, fsync, and atomic rename.
- Session creation/Workspace attachment uses a durable pending marker and startup reconciliation.
- Message history uses separate per-Session JSON snapshots.
- A single-host atomic-directory guard prevents two app hosts opening the same data directory. It is not a kernel advisory lock or multi-writer design.
- JSON stores do not yet provide general schema migrations or multi-process locking.

### SQLite evaluation
An isolated Node 22 node:sqlite vertical slice currently verifies:
- versioned schema migration with checksum;
- foreign-key constraints and unique Session membership;
- Session + Workspace membership + operation receipt + change-log writes in one transaction;
- idempotent operation-ID replay and payload mismatch rejection;
- rollback on injected failures;
- child-process death before COMMIT and immediately after COMMIT;
- recovery from a lost COMMIT acknowledgement by reopening and querying the operation receipt;
- two-process writer contention, WAL reader/writer behavior, checkpoint behavior, and VACUUM INTO backup/restore smoke tests.

This is contract-level test evidence, not proof of power-loss durability, production performance, or selected runtime binding. The Node and Rust benchmark harnesses and a manual Ubuntu/Windows/macOS GitHub Actions matrix workflow exist. The workflow now runs repeated Node sync, Node worker-thread, and Rust transactions under both WAL + synchronous=FULL and WAL + synchronous=NORMAL, emitting per-OS JSON results and a summary. The first FULL-only run (45915331479) is retained as historical evidence. A summarizer defect initially combined FULL and NORMAL samples; PR #6 fixed the grouping key to include OS, synchronous mode, and adapter/mode, and added regression coverage. Corrected run 45971533752 completed successfully on Ubuntu, Windows, and macOS. Each OS produced 30 JSON files (five repetitions × two synchronous modes × three adapter/mode combinations) plus summary.md.

Corrected median throughput (ops/s, with min–max) is:

| OS | Sync | Node main-thread | Node worker-thread | Rust rusqlite |
|---|---|---:|---:|---:|
| Linux | FULL | 2,700.8 (2,448.1–3,067.7) | 2,679.9 (1,610.1–3,719.0) | 3,236.6 (1,914.4–3,670.9) |
| Linux | NORMAL | 4,314.4 (3,551.5–5,010.1) | 4,356.8 (4,004.7–5,169.1) | 4,394.9 (3,943.2–4,814.8) |
| macOS | FULL | 3,198.3 (1,343.7–3,982.0) | 2,798.3 (1,546.2–3,073.1) | 3,212.5 (1,070.8–4,097.7) |
| macOS | NORMAL | 7,630.1 (5,708.6–9,388.2) | 6,940.5 (5,545.9–9,090.1) | 10,126.5 (7,993.3–10,701.3) |
| Windows | FULL | 104.2 (78.0–119.1) | 105.4 (96.9–134.1) | 105.7 (70.9–135.6) |
| Windows | NORMAL | 487.8 (264.7–569.2) | 391.6 (232.0–581.7) | 489.8 (381.2–523.6) |

The main-thread synchronous runs measured the delay of a single zero-delay timer scheduled immediately before the 5,000-transaction workload. Median pre-scheduled timer callback delay (ms): Linux FULL 1,851.63 / NORMAL 1,159.24; macOS FULL 1,563.93 / NORMAL 655.63; Windows FULL 47,988.24 / NORMAL 10,251.50. This is the time until the event loop can run that callback after synchronous work; it is not a frame-time, input-latency, or recurring heartbeat metric. In worker-thread runs, a separate recurring 10 ms main-thread heartbeat measured median maximum callback delays (ms): Linux FULL 1.20 / NORMAL 1.20; macOS FULL 5.57 / NORMAL 4.60; Windows FULL 15.86 / NORMAL 15.74. These probes use different measurement methods and must not be compared as if they were the same metric.

Within this workload, NORMAL increased median throughput relative to FULL on all three OSes, but NORMAL has a different durability trade-off and these numbers do not justify weakening the durability setting. The pre-scheduled timer delay confirms that a long synchronous workload prevents the main event loop from running a queued timer until the work completes. The worker heartbeat indicates that its recurring timer continued to run during the worker-owned workload, but it is a distinct probe; this supports further evaluation of worker ownership without claiming a direct latency comparison or a UI responsiveness guarantee. Windows remained much slower than Linux/macOS across all adapters and modes; a shared runner/filesystem/storage-sync effect is plausible but unproven. Hosted CI runners are noisy: compare adapters only within the same OS, sync mode, and identical workload/settings. This evidence does not select a binding or prove power-loss durability or production performance. SQLite remains an evaluation candidate; JSON remains the active production prototype store. Before a binding decision, review methodology and validate on representative local devices, including crash-recovery, packaging, and license evidence.

### Follow-up corrected FULL vs NORMAL run (46024330392)

The follow-up workflow completed successfully on Ubuntu, macOS, and Windows. Each OS artifact contained 30 JSON samples (five repetitions × two synchronous modes × three adapter/mode combinations) and a summary; all 90 samples and all summaries were inspected. The run used 5,000 measured iterations and 500 warmup iterations. Artifact IDs: Ubuntu `15210388378`, macOS `15210484156`, Windows `15211883740`.

Median throughput in ops/s (min–max):

| OS | Sync | Node main-thread | Node worker-thread | Rust rusqlite |
|---|---|---:|---:|---:|
| Linux | FULL | 3,411.2 (2,675.0–3,464.2) | 3,190.4 (2,931.0–3,335.2) | 3,815.0 (3,670.8–3,969.1) |
| Linux | NORMAL | 7,651.1 (7,288.6–8,089.2) | 7,285.2 (6,952.5–7,540.7) | 9,815.4 (8,686.7–10,198.5) |
| macOS | FULL | 2,972.5 (1,382.5–4,739.6) | 2,863.1 (1,402.0–4,717.2) | 3,325.6 (2,230.2–4,180.3) |
| macOS | NORMAL | 7,233.3 (6,510.1–7,838.8) | 6,206.8 (5,631.8–8,031.6) | 9,032.5 (4,905.0–9,523.2) |
| Windows | FULL | 133.5 (116.8–146.2) | 144.7 (68.2–159.4) | 148.8 (119.9–159.0) |
| Windows | NORMAL | 513.8 (408.2–710.3) | 509.3 (447.4–795.2) | 473.9 (461.5–547.5) |

Median pre-scheduled zero-delay timer callback delay for the synchronous main-thread workload (ms): Linux FULL 1,466.09 / NORMAL 653.83; macOS FULL 1,682.80 / NORMAL 691.60; Windows FULL 37,464.98 / NORMAL 9,733.09. This measures how long the callback waits while synchronous work occupies the main thread; it is not UI-frame or input latency. The separate worker-thread recurring 10 ms heartbeat median maximum delays (ms) were: Linux FULL 0.89 / NORMAL 0.38; macOS FULL 4.86 / NORMAL 5.04; Windows FULL 15.63 / NORMAL 15.07. The two probes are not directly comparable.

NORMAL increased median throughput over FULL on all three OSes and all three adapters in this workload, including Windows Rust (473.9 vs 148.8 ops/s). This is a throughput observation only; FULL remains the more conservative durability setting, and these numbers do not justify weakening durability. Rust had the highest median on Linux and macOS in both modes; Windows adapter medians were close, with wider spread in some groups. Windows remained far slower than Linux/macOS across adapters and modes. A shared hosted-runner, filesystem, or storage-sync effect is plausible but unproven. Hosted CI runners are noisy and do not replace representative local-device measurements. This run does not select a binding or prove power-loss durability or production performance. SQLite remains an evaluation candidate; JSON remains the active production prototype store. Methodology review and representative local-device validation remain open.

### Normative transaction coordinator contract
1. Validate: normalize input and check domain invariants.
2. Prepare: allocate stable entity and operation IDs; construct immutable changes.
3. Begin: acquire the serialized writer and start transaction.
4. Apply: write domain records, membership constraints, operation receipt, and change log.
5. Commit: the only logical publication point.
6. Project: update/rebuild in-memory projections from committed data.
7. Notify: publish ordered durable-sequence events only after projection coherence.
8. Return: return the committed result; notification failure cannot undo a commit.

Commit outcomes must distinguish not committed, committed, and unknown. For an unknown outcome, reopen/recover and query the original operation receipt. Never compensate, blindly retry with a new ID, or publish speculative events. If still unresolved, fail closed. Consumers deduplicate by durable sequence/operation ID; do not claim exactly-once transport.


### Benchmark v2 methodology and acceptance criteria (planned)

The existing benchmark is a controlled sequential `session.create` microbenchmark. It is useful for comparing adapter overhead under a narrow transaction, but it is not a representative application workload and must not be used alone to select production persistence. Benchmark v2 is a separate evaluation phase; it does not change the active JSON stores.

#### Workload matrix

Use a deterministic, seeded dataset and identical logical operations, schema, indexes, transaction boundaries, payload sizes, SQLite version/build, WAL mode, and synchronous setting across adapters.

| Workload | Required behavior | Purpose |
|---|---|---|
| Sequential write baseline | One writer; repeatable append/commit operations | Preserve a comparable low-contention baseline |
| Mixed application workload | Workspace/Session metadata changes, user/assistant message appends, run lifecycle/event appends, and point reads | Exercise the transaction shapes expected by the host |
| Reader/writer contention | One serialized writer plus 4 concurrent read clients; readers issue bounded point and ordered-feed queries | Measure read latency and writer interference without inventing multi-writer semantics |
| WAL/checkpoint | Record WAL growth during writes; run passive and truncate checkpoints as separately reported phases where supported | Measure checkpoint duration, bytes before/after, and effect on readers/writer |
| Recovery/integrity | Inject failures before commit, after commit, and after commit before acknowledgement; reopen and verify receipts, ordering, and invariants | Verify process-crash recovery and ambiguous-commit handling |

The mixed workload's operation mix and payload distribution must be versioned in the harness and emitted in every result. Do not tune one adapter's schema, indexes, batching, or transaction boundaries independently. Keep the current sequential benchmark as a separately labeled baseline, not as the headline result.

#### Measurements

Every workload reports:
- committed operations/second and successful/failed operation counts;
- transaction and read latency p50/p95/p99;
- lock/busy retries, timeout count, and terminal errors;
- database bytes and WAL bytes at phase boundaries; checkpoint duration and checkpointed/busy frame counts where available;
- process RSS/peak RSS and CPU time;
- main-thread event-loop delay for sync mode, and a separately named recurring heartbeat delay for worker mode. These probes are different metrics and must never be combined or compared as equivalent.

Report raw per-repetition JSON, median and min–max (and p95/p99 from raw operation samples where practical). Summaries must group by OS, adapter, execution mode, workload, and synchronous setting. A run with missing samples, mismatched workload fingerprints, failed integrity checks, or unequal adapter configuration is invalid rather than partially comparable.

#### Fairness and execution matrix

- CI: Ubuntu, Windows, and macOS hosted runners; use the same pinned Node/Rust toolchains and workload fingerprint. Treat CI as regression/comparability evidence, not representative device performance.
- Local validation: at least one representative physical device on each target OS before a persistence decision. Record device model/class, OS version, CPU, RAM, storage type where known, runtime/toolchain, commit, power mode, and background-load notes. Do not pool local and hosted-runner results.
- Settings: WAL + synchronous=FULL is the conservative durability baseline. WAL + NORMAL is a separately labeled comparison only; never infer that its throughput advantage justifies changing the durability policy.
- Repetitions: warm up each scenario, then run at least 5 measured repetitions. Randomize adapter/scenario order when practical and retain every raw sample.
- Baselines: compare adapters only within the same machine, workload fingerprint, SQLite configuration, and repetition protocol. Include the current JSON implementation only for operations with equivalent semantics; explicitly label non-transactional JSON behavior rather than pretending it has SQLite atomicity.

#### Acceptance gates

1. **Semantic parity:** adapters execute the same logical operation contract, schema constraints, indexes, and commit boundaries. Differences are documented before measurement.
2. **Correctness:** zero lost acknowledged commits, duplicate durable sequence numbers, invalid foreign-key/membership states, or idempotency-receipt mismatches across normal and injected-failure runs.
3. **Recovery:** pre-COMMIT failures leave no partial transaction; post-COMMIT and lost-ack cases are resolved by reopening and querying the original operation receipt. Process termination is not described as a power-loss test.
4. **Concurrency:** readers observe only committed, internally consistent state; writer contention is bounded and reported; no silent dropped writes or unbounded retry loops.
5. **Checkpoint/space:** WAL growth and checkpoint outcomes are measured and bounded by an explicit workload/device policy established from observed data. Do not invent a universal byte or time budget before local baselines exist.
6. **Performance:** establish per-OS local baselines first. Any numeric regression budget must be justified from repeated measurements and product requirements; do not promote an adapter based on one median or hosted CI alone.
7. **Operational readiness:** package provenance, license obligations, supported platform coverage, backup/restore, migration/rollback, and failure diagnostics are reviewed before selecting a binding.

A benchmark v2 pass means the evidence is complete and reproducible; it does not automatically authorize SQLite adoption. Production selection remains a separate architecture decision requiring all gates and an explicit ADR. FULL remains the conservative default unless a separately reviewed durability decision says otherwise.

#### Harness implementation status (in progress)

The benchmark-only Node adapter executes the deterministic mixed Workspace/Session/message/run-event workload sequentially. A separate WAL contention probe opens four independent reader connections and one writer connection against the same database file, then validates committed read counts, writer receipts/change-log parity, foreign keys, integrity, and a passive checkpoint. Its CI smoke test is correctness coverage only; it records per-reader and writer p50/p95/p99 latency plus elapsed time, but is not yet the full repeated measurement matrix and does not establish production performance. The v2 recovery test now covers child-process termination before COMMIT (no partial rows), termination after COMMIT (durable receipt replay), and an ambiguous COMMIT acknowledgement resolved after reopening by the original receipt; it also checks operation/entity mismatch rejection. These are process-crash simulations, not power-loss or hardware-failure tests. The contention probe now separates per-connection SQLite busy-timeout configuration from an explicit bounded SQLITE_BUSY retry policy with capped exponential backoff, and reports busy errors, scheduled retries, exhausted retries, and failed operations at worker and aggregate level. A deterministic injected writer lock exercises retry accounting in CI; it is a correctness probe, not a representative lock-contention distribution. A repeated-run matrix runner now starts a fresh benchmark process/database per repetition for FULL and NORMAL, writes complete JSON raw artifacts plus a run manifest, and a v2 summarizer groups results by OS, Node runtime, architecture, dataset, sync mode, adapter, and workload fingerprint with median and min–max throughput plus latency percentiles; it rejects duplicate repetition indexes and mixed run metadata. CI collects three repetitions per sync mode on each hosted OS and uploads the raw artifacts as a 30-day workflow artifact. The first matrix-test CI run exposed a test assertion that assumed Linux rather than using the executing platform; the test now normalizes Windows/macOS/Linux dynamically. Hosted-runner data is smoke/reproducibility evidence only; representative physical-device repetitions remain outstanding. The Workspace-level receipt has a nullable Session reference because Workspace mutations are not owned by a Session.

### Physical-device validation protocol

The detailed execution procedure is maintained in [spikes/sqlite-benchmark/PHYSICAL-VALIDATION.md](spikes/sqlite-benchmark/PHYSICAL-VALIDATION.md). It standardizes device metadata, clean-environment preparation, a 10-repetition FULL/NORMAL matrix (5,000 measured iterations and 500 warm-up iterations per repetition), raw-artifact retention, validity checks, and per-device analysis. Keep each invocation's manifest/run ID isolated; never pool hosted CI and physical-device results or unlike devices into one aggregate. The protocol is ready, but no physical-device run is claimed complete. Its process-termination coverage is not a power-loss test, and benchmark results alone cannot authorize a production persistence change.

### SQLite binding candidates
- Node 22 built-in node:sqlite: synchronous API and Active Development stability; evaluate event-loop impact and worker ownership.
- better-sqlite3: mature synchronous Node-API option with prebuild coverage; validate platform/package provenance and fallback compilation.
- Rust rusqlite/SQLx under Tauri: narrow native host adapter candidate; avoid duplicating domain rules or exposing SQL to renderer.
- Tauri SQL plugin guest API is not an acceptable direct renderer database boundary.
No binding has been selected. pnpm-lock.yaml (pnpm 10.0.0) and Rust Cargo.lock plus rust-toolchain.toml (1.100.0) are merged. Corrected benchmark runs 45971533752 and 46024330392 are complete; review cross-platform outliers and validate on representative devices before recording an evidence-based decision in a new ADR.

## 7. Plugin and extension architecture

Plugins declare stable ID, version, dependencies, services/events, requested permissions, and setup/teardown hooks. Plugins cannot grant themselves permissions.

### Current host-owned lifecycle implementation
- `PluginManager` serializes mount, unmount, explicit pending-cleanup retry, and shutdown operations.
- A plugin may depend only on plugins that are already mounted; active mounted or pending-cleanup dependents prevent dependency removal.
- Setup-time service registrations self-register cleanup. `PluginContext.defer()` registers cleanup immediately after a resource is acquired; both APIs are setup-scoped. Retained contexts cannot register services or deferred cleanup after setup settles, and a service disposer cannot be registered a second time through `defer()`.
- If setup fails, cleanup runs in reverse registration order. Successful steps are removed; failed steps remain in a manager-owned pending-cleanup record with the original setup error, latest cleanup error, and declared dependencies.
- Pending-cleanup records are not mounted plugins. They reserve their plugin IDs and pin declared dependencies until cleanup succeeds. `retryPendingCleanup(pluginId)` retries one record; `listPendingCleanup()` returns immutable diagnostic snapshots without exposing callbacks.
- After successful setup, the setup-returned disposer is registered last, so normal reverse-order teardown runs it before earlier deferred/service cleanup steps. Failed mounted-plugin cleanup remains attached to the mounted plugin for later retry.
- Shutdown treats mounted plugins and pending-cleanup records as dependency-graph nodes, cleans dependents before dependencies, continues independent branches, and distinguishes blocked acyclic graphs from actual cycles.

### Retryable setup cleanup (issue #18; implemented and cross-platform CI verified)
- Add a setup-scoped `PluginContext.defer(disposer)` registrar. A plugin calls it immediately after acquiring a resource and before the next fallible or awaited setup operation. The registrar is valid only while that plugin's `setup()` call is active; calls through a retained context after setup settles are rejected.
- `services.provide()` remains self-registering. Its returned disposer must not be passed to `defer()` again.
- Preserve the existing setup-return disposer contract. On successful setup, that returned disposer is the final cleanup registration; normal reverse-order teardown therefore runs it before earlier `defer()` registrations.
- On setup failure, run all registered cleanup steps in reverse order. Remove successful steps; retain failed steps in a manager-owned pending-cleanup record keyed by plugin ID, together with declared dependencies, the original setup error, and the latest cleanup error.
- A pending-cleanup record is not a mounted plugin and must not appear as one in mounted-plugin queries. It reserves its plugin ID against remount and pins its declared dependencies until cleanup succeeds.
- Provide explicit `retryPendingCleanup(pluginId)` in addition to shutdown retry. Provide `listPendingCleanup()` diagnostics exposing plugin ID, dependencies, and latest cleanup error without conflating pending records with mounted plugins.
- Shutdown treats pending-cleanup records as dependency-graph nodes alongside mounted plugins: clean a dependent's pending resources before its dependencies, continue independent branches, retain failures for later retry, and distinguish blocked acyclic branches from real cycles.
- **Compatibility decision:** the repository is currently `private: true`, version `0.1.0`, and does not publish a stable external plugin SDK. Adding `defer()` is therefore an additive change to the in-repository host/plugin contract; no package version bump or migration is required for this implementation. Preserve the existing `setup(context)` and setup-return disposer behavior. Before publishing an external plugin SDK, define and document its API versioning/compatibility policy; this internal decision does not promise compatibility for a future public SDK.
- Implementation and failure-injection tests are committed on `feat/retryable-plugin-setup-cleanup`. The branch is based directly on PR #17's merge commit `99aa21af798ed92899551f3884f7b6ea28920a2d`, so PR #19 contains only the retryable setup-cleanup feature. GitHub Actions run 47145042751 passed Node 22 typecheck, full tests, SQLite benchmark analysis/smoke checks, and build on Ubuntu, Windows, and macOS (PR head `2325d1eb5febe2fe5a0b776328fb36e472125d75`). PR #19 remains a draft pending final human approval.

Potential categories: model provider, agent tool, gateway, workspace provider, notebook provider, UI extension, skill pack, storage provider. Plugin isolation and manifest compatibility are not implemented yet. A plugin process is not automatically a sandbox.

## 8. Interface contract

### Application frame
- Global rail: Workspaces, repositories, models, notebooks, extensions, settings.
- Workspace navigator: project context, Sessions, search, pin/archive navigation.
- Main work surface: files, diffs, notebooks, terminal output, previews, artifacts.
- Agent panel: conversation, run state, tool activity, approvals, outputs.
- Collapsible utility area: terminal, logs, diagnostics, background task status.

### State ownership
| Concern | Authority |
|---|---|
| Workspace identity/path/membership | Host Workspace Registry |
| Session metadata/lifecycle | Host Session Registry |
| Conversation messages and run state | Host message store / Agent Runtime |
| Files and file versions | Filesystem provider |
| Grants and revocation | Permission broker / host capability service |
| Process and notebook isolation | Sandbox supervisor |
| Navigation, expanded tree, selected tab | UI client |
| Search/grouped views | Derived UI projection |

### Interaction rules
- First launch offers create Workspace, open existing folder, or connect repository; do not scan the machine.
- Folder access is requested only after user intent.
- Switching Workspaces changes context, not permissions.
- Unregister clearly explains that project files and Session history remain.
- Show loading, empty, error, stale, and permission-revoked states explicitly.
- Long-running operations expose cancellation and structured activity.
- Destructive/external operations require explicit approval.
- Keep keyboard navigation, visible focus, semantic controls, sufficient contrast, and reduced-motion support.

Visual direction: dark-first neutral developer workspace, restrained accents, dense but readable hierarchy, responsive/collapsible panels. The current browser UI is a prototype; desktop shell and native directory picker remain future work.

## 8A. Workspace product workflow and functional acceptance

The product requirements, functional-quality rubric, reference-product audit method, and phased delivery gates are maintained in [WORKSPACE_REQUIREMENTS.md](WORKSPACE_REQUIREMENTS.md). The current source-level repository baseline is recorded in [WORKSPACE_AUDIT.md](WORKSPACE_AUDIT.md); it does not claim runtime/browser verification.

The interface is a projection of real host-owned capabilities, not a substitute for them. A visible control is not considered functional unless its authorized operation, runtime behavior, state ownership, persistence/recovery behavior, and meaningful failure paths are implemented and verified. Mock or placeholder behavior must be explicitly labelled and must not be represented as production functionality.

### Accepted initial UI information-architecture decision: Conversation-first

The application opens into a **Conversation-first** home surface: a ready-to-use new-conversation composer is the primary entry point, rather than a dashboard or automatically reopening the last Session. This is an accepted initial product decision from 2026-12-03. It defines the starting screen only; it does not imply that an AI provider or Agent Runtime is already implemented.

The shell is organized into four predictable regions:
- **Left navigation:** New Conversation; Workspace/project list; Sessions within the selected project; Activity; Extensions; Automations; Settings.
- **Central work surface:** the active conversation and its outputs. Empty state offers concise, context-aware starting suggestions.
- **Bottom composer:** message input, attachment/action entry, selected model/provider when available, execution mode when implemented, and send/cancel controls. Unavailable capabilities must be visibly disabled or explained.
- **Contextual right panel:** Files, Git/diffs, run details, tool activity, approvals, and diagnostics appear only when relevant to the selected context; it is collapsible and must not duplicate global navigation.

Project selection establishes context for the central conversation and its Sessions; it must not silently change filesystem grants or execution permissions. Session selection restores that Session's conversation context. A new conversation must have an explicit, predictable Workspace association (or an explicitly unscoped state) and must never silently attach to an unrelated project.

The interface follows progressive disclosure: global navigation stays stable, task-specific tools live in contextual panels or command access, and advanced controls do not clutter the default composer. Search/command access (including a keyboard-accessible command menu) is a discovery mechanism, not a substitute for visible navigation of core objects.

Responsive behavior may collapse the left navigation and contextual panel, but must preserve clear context, keyboard access, focus restoration, and a reliable path back to both. This shell decision does not settle desktop-versus-web delivery, final panel dimensions, visual styling details, or implementation technology.

Validate this information architecture against the real Workspace → Session → message → restart workflow, control-by-control runtime inventory, accessibility, and responsive testing before treating the UI redesign as implemented.

## 9. Security baseline and threat model

Treat model output, generated code/commands, plugins, repositories, notebooks, datasets, browser content, and remote responses as untrusted.

Required controls:
1. Least privilege and default deny.
2. Grants scoped to a resource and operation.
3. Secrets stored in OS-backed credential storage; redact from prompts and logs.
4. Untrusted execution in disposable OS-enforced isolation with filesystem, network, CPU, memory, and time limits.
5. Explicit approval for external writes, destructive operations, and privileged changes.
6. Audit tool calls, permission decisions, extension versions, and evolution diffs.
7. Backup before activation or destructive changes.
8. Stop-all, revoke-grants, disable-extension, terminate-sandbox, and restore-last-known-good controls.
9. Protected control plane: permission evaluation, secret handling, sandbox supervision, audit, recovery/rollback, and provenance verification cannot be weakened by the agent without privileged human review.

A child process or path wrapper is not a secure sandbox. Use OS-level primitives (restricted users, namespaces/containers, job objects, or VMs) and document residual risks per platform. Never commit tokens, embed credentials in URLs, print secrets, or ask users to paste long-lived secrets into chat. Prefer documented OAuth/device flows and minimum scopes.

## 10. Performance and diagnostics

Status: instrumentation exists; numeric budgets are not established.

Principles:
- Lazy-start model servers, notebook kernels, Git watchers, indexers, and plugin processes.
- Prefer event-driven updates and cancellable work over permanent polling.
- Bound reads, search results, caches, queues, and concurrency.
- Avoid loading whole project trees or files when a requested slice is enough.
- Release subscriptions and idle workers when their owning view/capability closes.
- Measure before optimizing.

The loopback GET /api/diagnostics endpoint returns an on-demand snapshot: Node version, OS/architecture, host uptime, RSS, V8 heap, external/ArrayBuffer memory, and cumulative process CPU microseconds. It is not a sampler or production monitoring API and must not be network-exposed.

For each OS, record OS version, CPU/RAM, Node version, revision, cold start to interactive, idle diagnostics, representative Workspace load, background process count, and installer size. Repeat at least three times; report median and range. Numeric startup/RSS/CPU/package budgets remain open until reproducible cross-platform baselines exist.

## 11. Research provenance and design lessons

### DeepSeek Harness
Reviewed public repository https://github.com/deepseek-ai/deepseek-harness, revision 4b399c39a6d1479cd84ca591b4d7c88e24d38a96. Observed concepts: Cordis service/event scopes, typed event dispatch modes, plugin lifecycle cleanup, dependency ordering, model/tool/session contributions, profiles/bundles/patch layers, permission-gated plugin management. Upstream itself warns it is developer-preview software and that sandbox/approval mechanisms do not guarantee isolation. Funny-business uses these as architectural study points only; no upstream implementation source has been copied. Any future reuse requires exact license/provenance review and preserved notices.

### Workspace reverse-engineering
Public Workspace contract and selected implementation/tests were studied. Key observed patterns: stable Workspace identity separate from canonical path; Session header cwd validation; ordered membership; header-only bootstrap; serialized mutations; durable pending marker for multi-write recovery; non-destructive unregister; controller baseline/increment feed; filesystem capability separated from process sandbox. Funny-business implementation is independently authored and has its own explicit invariants.

### Architecture decision summaries
- Workspace/filesystem/execution separation: Workspace identity, filesystem grants, and OS process isolation are distinct. A Workspace is not a security boundary.
- Desktop shell: Tauri 2 is the preferred candidate; browser mode remains for development/tests. Acceptance depends on measured startup, idle memory, package size, OS integration, and sandbox feasibility. Not yet accepted.
- Transactional persistence: SQLite is the preferred candidate for atomic multi-record operations and durable change sequence, but binding/runtime and packaging remain unselected. JSON remains active until migration acceptance tests pass.

### Dependency reproducibility
packageManager is pinned to pnpm 10.0.0 and pnpm-lock.yaml is merged (PR #1). The Rust benchmark has Cargo.lock and an exact 1.100.0 toolchain pin (PR #2). The Rust check uses the committed lockfile; the main Node CI should next adopt pnpm install --frozen-lockfile and dependency caching.

## 12. Open decisions and explicit non-goals

Open:
- SQLite binding and host ownership split.
- Desktop shell and sidecar/native-host split.
- Per-OS sandbox implementation and threat-model acceptance.
- Durable event retention, backup/restore, export, migration policy.
- Plugin process isolation and compatibility model.
- Performance budgets from real cross-platform baselines.

Non-goals:
- Unrestricted autonomous self-modification.
- Treating a Workspace or child process as a sandbox.
- Renderer-owned SQL, secrets, filesystem, or process authority.
- Silent remote sync or external writes.
- Copying proprietary source or distinctive assets from reference products.
