# SQLite Agent Runtime — Migration and Recovery Design

Status: proposed design for the experimental Worker Thread spike. This document does not authorize production startup wiring, a storage cutover, or selection of a Node SQLite binding.

## Goals

- Make schema evolution explicit, ordered, repeatable, and auditable.
- Ensure a failed migration cannot leave a partially applied schema version.
- Detect modified historical migrations and databases created by a newer application.
- Preserve the existing JSON application stores until the production adoption gates in ADR-0001 pass.
- Make recovery behavior deterministic after worker termination or process restart.

## Migration ledger

Use a dedicated `schema_migrations` table with:

- `version INTEGER PRIMARY KEY`: monotonically increasing migration number.
- `name TEXT NOT NULL`: stable, human-readable migration identifier.
- `checksum TEXT NOT NULL`: SHA-256 of the canonical migration source or canonical migration descriptor.
- `applied_at INTEGER NOT NULL`: UTC epoch timestamp recorded by the host/worker clock.

The migration registry is an ordered, immutable list compiled into the application. A migration has a unique positive version, stable name, checksum, and an `up(db)` operation. Do not derive executable SQL from database contents or user input.

## Startup algorithm

1. Open the database in the owning Worker Thread and apply connection-local safety settings (foreign keys, bounded busy timeout, WAL, and the selected synchronous policy).
2. Start an immediate transaction and create the migration ledger if it does not exist.
3. Read all applied versions in ascending order. Reject duplicate, non-positive, gapped (if contiguous numbering is required by the registry), unknown, or future versions.
4. For every applied version, compare the stored name and checksum with the immutable registry. Fail closed on any mismatch; never silently rewrite migration history.
5. For each pending migration, use its own `BEGIN IMMEDIATE` transaction:
   - execute the migration's fixed schema/data transformation;
   - validate required postconditions and foreign-key integrity;
   - insert its version, name, checksum, and applied timestamp;
   - commit.
6. If any operation fails, roll back that migration and fail worker startup. Do not accept RPC requests until migration and postcondition checks complete.
7. After all migrations, verify the database's schema invariants and report the applied schema version in diagnostics.

The worker is the only connection owner in this spike. The transaction lock serializes competing migration attempts, but production must separately enforce the documented single-host ownership policy and test multi-process startup behavior before adoption.

## Migration rules

- Migrations are forward-only and append-only. Never edit a migration after it has shipped; add a new version to correct it.
- No automatic destructive/down migration. Recovery from a bad release uses a verified backup restore or a separately reviewed forward repair migration.
- Keep each migration bounded. Do not perform network I/O, wait on providers, or hold a transaction across asynchronous work.
- Use parameterized statements for data values. Identifiers and SQL structure must be static, reviewed code.
- Prefer additive changes first. For table rebuilds, document copy/verify/swap steps and preserve indexes, triggers, constraints, and foreign keys.
- Record explicit data transformation semantics, including treatment of malformed legacy rows. Never silently discard records.
- Do not treat `CREATE TABLE IF NOT EXISTS` as a substitute for versioned migrations.
- A checksum mismatch, unknown future version, malformed ledger, or failed integrity check is a startup error with actionable diagnostics, not an invitation to reset the database.

## Crash and retry semantics

- SQLite transactional DDL/data changes and the ledger insert must commit together for each migration.
- If the worker or process stops before commit, SQLite recovery should expose the prior committed schema and the migration remains pending.
- If commit succeeds but the acknowledgement is lost, the next startup reads the ledger and verifies the checksum; it must not reapply the migration.
- If the commit outcome is ambiguous, do not guess or run a different migration. Reopen the database and reconcile from the ledger.
- Do not automatically retry arbitrary migration failures. A bounded busy retry policy is a separate design item; only retry lock/busy errors before any transaction has committed, with bounded attempts, jitter/backoff, and cancellation/shutdown awareness.
- A worker failure during normal RPC handling remains an ambiguous-operation case. Reconcile using the original operation ID/receipt; do not submit a new operation ID.

## Required tests before implementation is considered complete

1. Empty database applies all registered migrations and records exact checksums.
2. Existing database upgrades one version at a time in deterministic order.
3. Reopening an up-to-date database is a no-op.
4. A migration that throws after one or more DDL/DML statements rolls back both schema/data changes and its ledger row.
5. A simulated worker/process exit before commit leaves the migration pending; restart safely applies it.
6. A successful commit with lost acknowledgement is recognized from the ledger on restart and is not replayed.
7. A modified historical migration fails checksum validation before new migrations execute.
8. A database with a future/unknown version fails closed without changing it.
9. Duplicate, invalid, or out-of-order registry entries are rejected before touching the database.
10. Foreign-key and application-level postconditions are checked after each migration.
11. Busy/locked behavior is bounded and does not create unbounded pending RPC work.
12. Tests run on the supported Node matrix and Windows, macOS, and Linux.

Use temporary database files per test. Preserve failing database files as CI artifacts where practical so failures can be inspected rather than hidden by cleanup.

## JSON migration boundary

JSON-to-SQLite migration is a separate, later project. It must not be bundled into schema migration startup.

Before any cutover:
- define a versioned export/import format and deterministic mapping for Workspace, Session, messages, and all related metadata;
- validate source JSON before writing and preserve unknown fields or reject them explicitly;
- import into a new SQLite database, never overwrite the only source copy;
- verify record counts, stable IDs, relationships, ordering, and content hashes;
- run application-level integrity checks and SQLite integrity/foreign-key checks;
- preserve the original JSON files and a tested rollback path until explicit user-approved cutover;
- document backup, restore, interrupted-import recovery, and downgrade/rollback behavior;
- require a separate ADR/update after physical-device, package/license, and durability gates pass.

## Out of scope

This proposal does not implement migrations, choose `node:sqlite` as the production binding, promote the spike to the production adapter, switch application persistence, or add providers/tools/process execution.