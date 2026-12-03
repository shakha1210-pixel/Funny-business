# SQLite benchmark v2 — physical-device validation protocol

Status: protocol ready; physical-device runs not yet performed.

This protocol defines how to collect comparable local evidence for the SQLite v2 evaluation. It does not authorize a production persistence change. Keep the current JSON prototype as the active production store until a separate architecture decision passes every acceptance gate.

## 1. Scope and comparison rules

- Physical-device runs on representative Windows, macOS, and Linux hardware remain the target for device-specific conclusions. GitHub-hosted runners are virtualized CI environments: use them for repeatable cross-OS hosted comparisons only, label them as hosted, and never pool them with physical-device measurements.
- Compare FULL and NORMAL as separate durability configurations. FULL is the conservative baseline. NORMAL is a comparison only; throughput alone cannot justify changing durability policy.
- Use the same commit, Node version, benchmark scripts, seed, iteration count, warm-up count, schema, workload fingerprint, and sync modes on every device.
- Run one benchmark at a time on a device. Do not run the matrix concurrently with builds, tests, backups, indexing, or other disk-heavy work.
- Do not compare results across different workload fingerprints, dataset definitions, runtime versions, or benchmark commits as if they were a controlled experiment.

## 2. Device metadata to record

For each device, create a metadata record alongside its raw artifacts:

| Field | Required value |
|---|---|
| Device ID | Stable anonymized label, e.g. `win-dev-01`; do not include owner name |
| Hardware | Manufacturer/model and CPU model |
| CPU | Core/thread count; architecture |
| Memory | Installed RAM |
| Storage | Device type (NVMe SSD/SATA SSD/HDD/unknown), filesystem, free space; avoid serial numbers |
| OS | Edition/distribution, version/build, architecture |
| Runtime | Exact Node.js version and pnpm version |
| Repository | Git commit SHA and clean/dirty working-tree state |
| Power | AC/battery, OS power mode, power saver state |
| Environment | Thermal state if known, background load, antivirus/indexer activity, virtualization status |
| Date | UTC start/end timestamps |

Do not publish usernames, home-directory paths, serial numbers, machine IDs, private project names, or other identifying data in shared artifacts.

## 3. Preparation

1. Check out the exact PR commit under test and record its full SHA. Use a clean working tree.
2. Install dependencies using the repository's pinned pnpm version and frozen lockfile.
3. Record `node --version`, `pnpm --version`, OS version, CPU, RAM, storage type, and available disk space.
4. Connect to AC power where possible. Select a stable, documented power mode; do not silently change power settings between FULL and NORMAL.
5. Close unnecessary applications and wait for OS updates, antivirus scans, indexing, cloud sync, and other heavy background tasks to settle. Record unavoidable background activity.
6. Ensure sufficient free space and use a new, empty output directory for each matrix run. The runner intentionally refuses to overwrite existing raw artifacts.
7. Do not disable filesystem journaling, OS security, antivirus, or durability features to improve a score.

## 4. Standard run

Use the same settings on every device. The standard profile is 10 fresh-process repetitions per sync mode, 5,000 measured iterations and 500 warm-up iterations per repetition:

```sh
node spikes/sqlite-benchmark/matrix-v2.mjs \
  --output=benchmark-results/physical/<device-id>/<run-id> \
  --repeats=10 \
  --iterations=5000 \
  --warmup=500 \
  --seed=funny-business-sqlite-v2-v1 \
  --sync=FULL,NORMAL \
  --timeout-ms=120000
```

Replace `<device-id>` and `<run-id>` with non-identifying, unique labels. Use a separate empty output directory for every new run. Do not combine artifacts from separate invocations into one directory: each invocation has its own manifest/run ID and the summarizer deliberately rejects mixed run metadata within a comparison group.

Then summarize that invocation:

```sh
node spikes/sqlite-benchmark/summarize-v2.mjs \
  benchmark-results/physical/<device-id>/<run-id> \
  --expected-repeats=10
```

The summary must contain exactly one complete group for each requested sync mode on that device/runtime/architecture/dataset/workload. Preserve the entire output directory, including every `repeat-*.json` file and `manifest.json`. Do not keep only the summary table.

## 5. Repetition and order

- Perform one complete matrix invocation after preparation; it includes both FULL and NORMAL and uses a fresh database/process for each repetition.
- For a second independent run, use a new output directory and a new run ID. Prefer a separate session after the device has returned to a comparable thermal/background state.
- If investigating order or thermal effects, repeat the complete matrix with the order of sync modes reversed only after adding explicit runner support and tests; do not hand-edit raw artifacts or change the runner between comparison arms.
- Record interruptions, crashes, thermal throttling, unexpected background load, low disk space, and reruns. Never silently discard an inconvenient sample. If a run is invalid, preserve it and mark the reason in the accompanying notes.

## 6. Validity checks before interpreting performance

A device run is valid only if:

- The manifest and every raw artifact have the expected schema version, one run ID, complete repetition indexes, and the same requested configuration.
- All samples in a group share the same workload fingerprint and dataset.
- SQLite integrity is `ok`; foreign-key violations are zero.
- Expected writes, operation receipts, and change-log records reconcile; no unexpected failed or exhausted operations are hidden.
- The summarizer exits successfully with `--expected-repeats=10`.
- Runtime, architecture, OS, device metadata, commit, and power/background notes are recorded.
- No artifact has been modified after collection.

Any failed correctness or integrity check invalidates the run for performance comparison. Investigate and rerun; do not average failed data into a healthy group.

## 7. Analysis and reporting

For each device and sync mode, report:

- Throughput median and min–max across repetitions.
- Operation latency p50/p95/p99 medians across repetitions; retain the per-run values.
- Read and write latency, busy errors/retries/exhaustion, failed operations, checkpoint outcomes, database/WAL size, and resource metrics when emitted by the harness.
- Repetition count, workload fingerprint, Node version, OS, CPU/storage metadata, and run ID.
- Any outliers and their documented environmental context.

Compare FULL against NORMAL only on the same device and within the same controlled run/configuration. Compare devices only as separate strata; do not pool unlike devices into one average. Report variability and tail latency, not just median throughput. Do not infer a universal minimum performance threshold from hosted runners.

## 8. Durability and production decision boundary

- The process-termination recovery tests validate transaction/replay behavior for the tested process failure points. They are not power-loss, kernel-crash, storage-controller, or physical-media failure tests.
- FULL and NORMAL have different durability trade-offs. Keep the durability requirement explicit and review SQLite's documented guarantees for the exact SQLite build, filesystem, OS, and storage stack before any decision.
- Physical benchmark success is necessary evidence, not sufficient approval. A separate review must cover package provenance and licensing, supported platform/build distribution, backup/restore, migration and rollback, corruption handling, checkpoint policy, single-host locking, observability, and recovery drills.
- Do not switch production persistence, alter the active JSON stores, or claim SQLite is selected based on this protocol alone. Record the final decision in a separate ADR after all gates pass.

## 9. Results checklist

- [ ] Physical Windows device run complete and valid
- [ ] Physical macOS device run complete and valid
- [ ] Physical Linux device run complete and valid
- [ ] Raw JSON and manifests retained for every run
- [ ] Device metadata and environment notes retained without personal identifiers
- [ ] FULL/NORMAL comparison reviewed per device
- [ ] Correctness, recovery, durability, backup/restore, migration/rollback, provenance and license gates reviewed
- [ ] Separate architecture decision drafted and reviewed


## 10. GitHub-hosted extended run

The repository includes a manually triggered workflow at `.github/workflows/sqlite-benchmark-extended.yml`. After that workflow is available on the repository's default branch, run it from **GitHub → Actions → SQLite Benchmark (GitHub-hosted extended) → Run workflow**.

It runs the same extended profile on GitHub-hosted Ubuntu, Windows, and macOS runners: 10 fresh-process repetitions, 5,000 measured iterations, 500 warm-up iterations, and both FULL and NORMAL. Each OS job validates its summary and uploads the complete raw JSON artifacts and manifest for 30 days.

Treat these outputs as **GitHub-hosted virtual-runner results**, not physical-device results. Runner hardware and virtualization are provider-managed and may change between runs; record the workflow run ID and compare only like-for-like runner strata. The workflow does not establish performance on a user's own computer and cannot replace the physical-device protocol above.
