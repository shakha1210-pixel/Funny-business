# SQLite Agent Runtime Worker Spike

This is an **experimental implementation proof**, not the production persistence adapter.

## What it proves

- Synchronous `node:sqlite` access and the database handle stay inside a dedicated Worker Thread.
- The host talks to the worker through a request/response message protocol; no database handle crosses the boundary.
- The worker enables foreign keys, WAL, and `synchronous=FULL`.
- Acceptance commits the user message, queued run, operation receipt, and queued event in one `BEGIN IMMEDIATE` transaction.
- A repeated operation ID with the same payload hash returns the original receipt; a different payload hash is rejected.
- Event sequence is global and durable across runs through SQLite's `AUTOINCREMENT` sequence.
- Run start and terminal completion/failure are persisted with their corresponding event in one transaction.
- The host client bounds all admitted in-flight RPC requests, including calls waiting for worker startup, and rejects new work when the configured limit is reached.
- A worker restart can recover a committed operation by reading the original receipt.

## Run

```sh
node --test spikes/sqlite-agent-runtime/worker.test.mjs
```

The repository CI runs this suite on Ubuntu, Windows, and macOS using its Node.js 22 matrix.

## Deliberate limitations

- The built-in `node:sqlite` API remains an evaluation candidate for the repository's Node.js support range. This spike does not select it as the production binding.
- This worker does not implement the full `AgentRuntimePersistence` TypeScript adapter, production migrations, JSON import/export, backup/restore policy, or app startup wiring.
- The schema is created idempotently for the test database but has no versioned migration runner yet.
- Queue bounds are by request count, not payload bytes or execution deadlines.
- Busy handling currently relies on SQLite's bounded `busy_timeout`; retry/backoff policy still needs explicit design and tests.
- Worker termination rejects outstanding requests. It does not automatically retry them; callers must reconcile an ambiguous outcome using the original operation ID and receipt.
- No model provider, tool execution, filesystem access, shell, or process capability is exposed.
- The existing JSON stores remain unchanged and continue to be the active application persistence.

## Promotion gates

Before this can become production code, complete the binding/runtime decision and all ADR-0001 gates: supported Node version coverage, physical-device tests, versioned migrations, backup/restore and rollback, worker queue/backpressure/shutdown/crash tests, packaging and license/provenance review, and a follow-up adoption decision.
