# ADR-0001: Transactional persistence for Agent Runtime

- Status: Accepted (architecture direction; production rollout gated)
- Date: 2026-12-04
- Scope: Agent Runtime durable state; not a binding implementation/library selection

## Context

Agent Runtime acceptance must atomically persist the user message, run, idempotency receipt, and initial event. Completion must persist the assistant message, terminal run state, and final event with a durable sequence. Separate JSON snapshots cannot provide this multi-record transaction.

The repository already has an isolated SQLite transaction spike with rollback injection, pre/post-COMMIT process termination, ambiguous-COMMIT acknowledgement recovery by operation receipt, WAL reader/writer contention probes, bounded busy retries, backup/restore smoke coverage, and repeated FULL/NORMAL benchmark workflows. These are useful contract and reproducibility evidence, but hosted CI measurements are not representative physical-device evidence and process termination is not a power-loss test.

The application currently declares Node.js >=22. Node.js 22 documentation still labels the built-in SQLite API experimental; Node.js 24.15 documents it as Release Candidate. Its API is synchronous, so calling it directly on the HTTP/event-loop thread risks blocking request and stream delivery. See official Node.js documentation:
- https://nodejs.org/download/release/latest-v22.x/docs/api/sqlite.html
- https://nodejs.org/download/release/latest-v24.x/docs/api/sqlite.html

## Accepted direction

1. Adopt **SQLite as the target transactional persistence model** for the local-first host. Keep Workspace, Session, message, run, operation receipt, and durable event records in one database transaction domain.
2. Introduce a transport/domain-neutral persistence adapter boundary. Domain services must not import SQLite APIs or expose SQL to the renderer.
3. Keep the current JSON stores as the existing prototype and migration source until a tested migration and rollback path is ready. Do not dual-write and claim atomicity.
4. Do not select the production Node binding in this ADR. Evaluate the built-in `node:sqlite` and a mature Node-API binding against the supported runtime range, API stability, Windows/macOS/Linux packaging, licensing/provenance, backup/restore, and physical-device tests.
5. Put synchronous SQLite work behind a dedicated host-owned worker boundary if the selected binding is synchronous. Define bounded request queues, backpressure, shutdown, and worker-crash recovery. No database handles cross the worker boundary.
6. Use WAL + synchronous=FULL as the initial conservative durability baseline. NORMAL remains an explicit comparison and cannot be adopted based on throughput alone.
7. Keep single-host ownership. Multi-process writers, network filesystems, cloud sync folders, and concurrent app instances remain unsupported until separately designed and tested.

## Decision gates before production adoption

- [ ] Binding and exact supported Node runtime range are selected and pinned.
- [ ] CI covers supported Node versions on Ubuntu, Windows, and macOS.
- [ ] Representative physical-device runs are completed on each target OS; hosted CI data is not substituted.
- [ ] Schema migrations, backup/restore, integrity checks, and rollback are tested.
- [ ] Injected failures prove zero partial accepted operations and correct ambiguous-commit receipt recovery.
- [ ] Worker queue bounds, cancellation/shutdown, busy retry, and crash recovery are tested.
- [ ] Packaging, license, provenance, and upgrade/rollback behavior are reviewed.
- [ ] An explicit follow-up ADR accepts production adoption.

## Consequences

Positive:
- One transaction boundary can cover message/run/receipt/event state.
- Foreign keys and uniqueness constraints can enforce durable relationships and idempotency.
- Durable event sequences can support reconnect and replay without relying on process-local SSE revisions.

Costs and risks:
- SQLite binding and packaging remain unresolved.
- Synchronous APIs require worker isolation to protect the host event loop.
- Migration from existing JSON snapshots needs a one-time import, verification, backup, and rollback protocol.
- FULL durability has a throughput cost; correctness and data safety take priority over microbenchmark throughput.

## Current decision

The project accepts SQLite as the target production persistence architecture for the local-first host, with a domain-neutral persistence adapter boundary. This decision does **not** authorize an immediate production storage switch. JSON remains the active prototype store until a tested migration and rollback path is ready. The production binding, exact supported runtime range, and rollout remain blocked on every gate above. A follow-up implementation and adoption review must confirm the evidence before production cutover.