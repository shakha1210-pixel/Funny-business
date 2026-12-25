# Agent Runtime — Phase 4 implementation plan

Status: proposed implementation plan; no production Agent Runtime is implemented by this document.

## Goal

Connect the Conversation Composer to a host-owned Agent Runtime without giving the renderer, model provider, or tools authority over Workspace state. Preserve the local-first product boundary and make accepted work, cancellation, failure, and recovery observable and durable.

## Verified starting point

- `src/core/agent-runtime-contract.ts` defines provider-neutral `AgentRun`, `AgentMessage`, ordered run events, provider request/events, AbortSignal propagation, strict state transitions, and queued/running recovery to `interrupted`.
- `SessionMessageRegistry` persists only user messages in per-Session JSON snapshots.
- `WorkspaceHost` exposes user-message append/list and explicit Workspace-root filesystem grants for list/read.
- The HTTP API exposes Session message GET/POST and read-only filesystem routes.
- No run coordinator, run persistence, assistant/tool message persistence, provider implementation, tool executor, approval queue, or run HTTP/SSE endpoint exists.
- The SQLite transaction spike is evaluation evidence only. JSON remains the active prototype persistence; no production persistence binding has been selected.

## Non-negotiable boundaries

1. **Host owns authority.** The host validates Session membership/status, allocates IDs, checks policy, persists state, controls cancellation, and publishes events. The renderer is a client only.
2. **Workspace is not a permission.** Workspace selection or Session creation never grants filesystem access.
3. **Least privilege.** Providers receive normalized conversation input and only explicitly approved context. They never receive raw filesystem paths, host objects, secrets, or direct tool handles.
4. **No implicit data egress.** Before sending local file contents to a hosted provider, the UI/host must disclose the destination and obtain the required user consent. Provider credentials remain host-owned.
5. **Tools are proposals.** Provider tool-call arguments are untrusted input. Validate schema, capability, target, and approval before any executor is invoked.
6. **No unsafe filesystem execution.** The current Node filesystem adapter has an intermediate-component TOCTOU risk and is not an OS sandbox. Do not expose arbitrary filesystem or process tools to an untrusted agent. No writes, deletes, shell, or process execution in the initial vertical slice.
7. **No blind replay.** A queued/running run found after restart becomes `interrupted` unless a future provider explicitly supports safe, idempotent resumption. Never repeat a provider request or external side effect just because acknowledgement was lost.
8. **No fake production provider.** A deterministic provider may be used in tests only. With no configured real provider, return an explicit unavailable result.

## Persistence direction (accepted architecture; rollout gated)

See [ADR-0001: Transactional persistence for Agent Runtime](docs/decisions/ADR-0001-sqlite-persistence.md). SQLite is accepted as the target transactional persistence architecture, with a domain-neutral adapter boundary. The production Node binding remains unselected because this repository supports Node >=22 and the built-in SQLite API has different maturity across supported Node release lines. Synchronous database work must be isolated from the HTTP/event loop. Production adoption remains gated on binding/runtime compatibility, physical-device validation, migration/rollback, packaging/license review, and durability tests.

## Required host-facing contract

The implementation should add a transport-neutral coordinator contract, with names finalized during implementation:

- `submit({ sessionId, content, operationId, contextPolicy })` — validate an active Session, apply policy, and return a durable accepted `AgentRun` only after its acceptance transaction commits.
- `getRun(runId)` / `listRuns(sessionId)` — read host-owned run state.
- `cancel(runId)` — signal AbortController and persist the terminal cancellation outcome; document best-effort cancellation once a provider has accepted work.
- `watchRun(runId, { signal })` — ordered, bounded event feed with baseline snapshot/resynchronization and cancellation.
- A provider registry resolves only host-configured provider IDs. Provider identity/model metadata is non-secret.

The exact public API and event payload schemas must be typed and validated. Do not expose arbitrary provider URLs, credentials, or model-supplied configuration through HTTP.

## Acceptance and transaction boundary

The current independent JSON snapshots cannot atomically persist a user message, run, idempotency receipt, assistant response, and ordered event sequence. Do not implement a production coordinator by chaining those writes and implying atomicity.

Before durable execution is enabled, choose and validate a production transaction adapter or explicitly label the implementation a non-durable prototype with crash semantics. The SQLite spike is supporting evaluation evidence, not sufficient by itself to authorize production rollout. The transaction boundary must support:

1. Validate Session, input bounds, provider availability, context consent, and idempotency key.
2. Prepare stable message/run/operation IDs and immutable records.
3. Commit the user message, queued run, operation receipt, and initial event atomically.
4. Only after commit, publish the accepted run and enqueue execution.
5. Persist assistant messages, terminal run state, and final ordered event with a defined commit boundary.
6. On unknown commit outcome, recover and query the original operation receipt; never retry with a new ID or publish speculative events.
7. On startup, mark accepted unfinished runs interrupted; do not silently resubmit model requests.

The adapter must define schema migration, unique constraints, transaction isolation, crash recovery, backup/restore, and single-host ownership. Durability mode must be chosen by an explicit decision; hosted benchmark throughput alone is not sufficient.

## Execution lifecycle

Proposed initial sequence:

1. HTTP request enters the host and is validated.
2. Host atomically accepts user message + run + idempotency receipt + queued event.
3. A bounded in-process scheduler claims the queued run and persists `running`.
4. Context assembler builds a bounded provider request from Session messages and explicitly approved context.
5. A configured provider streams typed deltas; host persists and sequences events.
6. Provider completion persists assistant message + completed run + terminal event.
7. Errors persist structured failure details; AbortSignal cancellation persists cancelled state.
8. Process restart reconciles unfinished runs to interrupted; the user can explicitly start a new run.

The first implementation must bound concurrent runs, queue depth, input/output size, stream event size, and runtime duration. It must not hold a database transaction open while waiting for a network provider.

## Tool and context rollout

### First vertical slice
- Deterministic test provider only in automated tests.
- No model-invoked tools and no process/shell access.
- User message, run lifecycle, assistant response, cancellation, and restart recovery.
- Optional context is off by default; only add a separate, explicit context-consent contract after provider egress rules are implemented.

### Later, separately reviewed slices
- Real provider adapter with host-owned credentials, explicit provider selection, timeout/rate limits, redaction policy, and user-visible data-egress disclosure.
- Read-only context tools only after the filesystem race risk is addressed or a stronger native capability broker is available.
- Approval queue and tool execution only after OS-enforced sandboxing, resource limits, audit, and rollback are implemented.
- External writes, shell/process, Git mutations, and self-evolution remain out of scope until separate threat models and approval flows are accepted.

## UI and transport behavior

- Composer submits to the host run endpoint, not a separate user-message append followed by an unrelated execution request.
- The UI renders run status and persisted assistant messages from host state; streaming events are provisional until their durable sequence is acknowledged.
- Show queued/running/completed/failed/cancelled/interrupted states, cancellation affordance, provider-unavailable errors, and retry as a new explicit operation.
- Reconnect by run ID and durable sequence; handle duplicate events idempotently.
- Keep current file browser read-only and separate from agent context consent.

## Ordered implementation tasks

1. Persistence adapter contract and implementation proof, retaining the production rollout gates in ADR-0001.
2. Durable run/message/event schema and migration/recovery tests.
3. Coordinator + idempotent acceptance + bounded scheduler + cancellation.
4. Test-only deterministic provider and full lifecycle tests.
5. Host API + ordered run feed + security/error mapping tests.
6. Composer integration and accessible run-state UI.
7. Real provider adapter and explicit data-egress consent (separate milestone).
8. Sandboxed tool registry/approval only after platform security prerequisites pass.

## Definition of done

- No duplicate run is created when the same operation ID and payload are retried; mismatched payload reuse is rejected.
- A committed acceptance is recoverable and visible after restart; an unknown commit is reconciled by receipt.
- User, assistant, and tool message ordering is stable and linked to the correct run.
- Cancellation, provider failure, timeout, and crash recovery have deterministic tests.
- Events are ordered, bounded, replayable from a durable sequence, and safe under reconnect/overflow.
- No provider receives secrets, raw paths, or unapproved local content.
- No model proposal can directly execute a tool.
- CI passes on Ubuntu, Windows, and macOS; browser interaction/accessibility checks cover the Composer lifecycle.
- Documentation and TASKS.md reflect only verified implementation; this plan itself does not mark implementation tasks complete.
