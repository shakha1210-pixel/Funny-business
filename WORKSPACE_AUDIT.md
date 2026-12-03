# Funny-business — Workspace Phase 0 Baseline Audit

Status: source-level baseline recorded; runtime/browser validation remains outstanding.
Audit date: 2026-12-03
Audited revision: `46806ad7b6797882afac83b4280992b0420fd238` (main after PR #19 and PR #20)
Scope: current browser prototype, frontend event wiring, local HTTP API, host/domain contracts, persistence adapters, and automated test entry points.

This is an evidence-based repository inspection, not a claim that the application was launched or exercised in a browser. No local build, test, or manual browser session was run as part of this audit.

## 1. Executive summary

The repository contains a real but narrow Workspace vertical slice. Workspace and Session metadata, user-message capture, explicit read-only filesystem grants, bounded file listing/reading, and host event feeds have actual host/domain implementations. The browser client connects to those capabilities.

Several visible surfaces are placeholders or static presentation: model, notebook, extension, and settings navigation; search; notifications/help; attachment and voice controls; mode pills; and several dashboard status/usage cards. The message composer stores a user message but does not invoke a model or agent. There is no production Agent Runtime coordinator, assistant/tool message persistence, terminal/process broker, Git integration, notebook runtime, or model provider.

The largest immediate product-quality issue is not the absence of advanced features by itself; it is that some static UI elements resemble live status or working controls. These must be labelled as placeholders or connected to real host-owned capabilities before being presented as operational.

## 2. Capability inventory

Statuses follow `WORKSPACE_REQUIREMENTS.md`: Existing, Partial, Missing, Broken, Proposed, or Deferred.

| Capability | Status | Repository evidence | Finding |
|---|---|---|---|
| Workspace list/create/select | Partial | `public/app.js`; `src/ui/server.ts`; `src/host/workspace-host.ts`; `src/core/workspace-registry.ts` | Real API-backed creation/listing/selection exists. Current UI does not expose the full lifecycle. |
| Workspace rename/unregister | Partial | `src/ui/server.ts`; `src/host/workspace-host.ts`; registry tests | Host/API operations exist; corresponding user-facing controls are not present in the current page. |
| Session create/select/resume | Partial | `public/app.js`; `src/ui/server.ts`; `src/host/workspace-host.ts` | Creation, selection and resume paths exist, but no visible rename/archive controls were found. |
| Session rename/archive | Partial | `src/ui/server.ts`; host and registry methods | API/domain operations exist; UI workflow is absent. |
| User-message capture | Existing (narrow scope) | `src/core/session-message-registry.ts`; `src/core/session-message-store.ts`; `src/core/session-message-registry.test.ts` | User-only messages are size-bounded, serialized per Session, and saved through the JSON store. |
| Assistant/tool messages and agent execution | Missing | `src/core/agent-runtime-contract.ts`; `src/core/agent-runtime-contract.test.ts` | Contracts/state transitions exist, but there is no coordinator, provider adapter, executor, or assistant/tool persistence. |
| Workspace filesystem listing/reading | Partial | `src/core/workspace-filesystem.ts`; `src/ui/server.ts`; filesystem tests | Explicit grants, list/read-only operations, bounded reads/listing, cursors and version checks exist. No writes or editor workflow. |
| Filesystem security boundary | Partial | `ARCHITECTURE.md` security caveat; `src/core/workspace-filesystem.ts` | Symlink/path checks exist, but intermediate-component TOCTOU risk remains; this is not an OS sandbox. |
| Workspace/Session live feeds | Partial | `src/host/workspace-host.ts`; `src/ui/server.ts`; feed tests | Host-owned revisioned feeds and SSE adapter exist. Browser reconnect/recovery behavior needs runtime validation. |
| Models navigation/provider configuration | Deferred | `public/index.html`; `public/app.js` | Navigation click only displays a “module is coming next” notice; no provider UI/API exists. |
| Notebooks navigation/compute | Deferred | `public/index.html`; `public/app.js` | Placeholder navigation; no notebook/compute runtime found in the source inventory. |
| Extensions navigation | Partial | `src/core/plugin-manager.ts`; `src/core/plugin.ts`; `public/app.js` | Plugin lifecycle exists in the core, but the visible Extensions navigation is a placeholder and no management UI is wired. |
| Settings | Missing | `public/index.html`; `public/app.js` | Placeholder navigation; no settings surface or settings API found in this audit. |
| Search | Missing | `public/app.js` | Search button only displays a notice that search will be connected to a host index. |
| Notifications/help | Missing | `public/index.html` | Visible controls have no corresponding functional workflow found in the current frontend event wiring. |
| Terminal/process execution | Missing | `WORKSPACE_REQUIREMENTS.md` scope; source tree | No process broker or terminal lifecycle implementation found. |
| Git operations/status | Missing | `public/index.html`; source tree | Branch/status cards are static markup; no Git API integration found in the audited host routes. |
| Browser preview | Missing | source tree and server routes | No isolated preview/browser gateway found. |
| Dashboard resource/status cards | Deferred / static | `public/index.html` | Memory usage, local runtime readiness, Git status, background task count, and saved-state copy are hard-coded presentation, not live telemetry. |

## 3. Frontend control wiring

The browser UI is served from `public/index.html`, `public/styles.css`, and `public/app.js`. The main frontend uses direct DOM event listeners and `fetch()` against the loopback host API.

### Wired to real behavior
- Workspace dialog and create flow.
- Workspace card selection and project switcher cycling.
- Session creation, selection, resume, and message history loading.
- User-message submission to the Session message API.
- Explicit filesystem grant/revoke, directory listing, pagination, and text preview.
- Sidebar and agent-panel collapse controls.
- Suggested prompts prefill the composer; they do not execute an agent.

### Placeholder or static behavior
- Rail destinations `models`, `notebooks`, `extensions`, and `settings` only change the active rail button and show a “coming next” notice.
- Search displays a placeholder notice.
- Help and notification controls have no implemented workflow found in the current event wiring.
- Attach-context and voice-input controls are presentational only.
- “Auto” and “Tools” mode pills are not connected to model/tool routing.
- Dashboard Git, memory, background-task, runtime-ready, and save-status values are static markup.
- The composer explicitly reports that the message was saved and agent execution is not connected.

## 4. Host/API and domain map

The local HTTP API in `src/ui/server.ts` exposes:
- `GET/POST /api/workspaces`
- `PATCH/DELETE /api/workspaces/:id`
- Workspace Session listing/creation and Session event stream routes
- Session message list/append, rename, and archive routes
- Filesystem grant list/create/revoke routes
- Bounded Workspace file list and read routes
- `GET /api/health` and `GET /api/diagnostics`

The host facade in `src/host/workspace-host.ts` delegates to Workspace, Session, message, and filesystem registries. Current persistence is JSON snapshot/journal based. SQLite v2 remains an isolated benchmark/evaluation spike; PR #20 did not change production persistence.

## 5. Verification inventory

The package test script runs:
- JavaScript syntax check for `public/app.js`;
- Node test-runner suites for host lock, plugin manager, Workspace/Session registries, message registry, Agent Runtime contracts, filesystem, creation journal, Workspace host, and HTTP server;
- SQLite vertical-slice and benchmark v2 schema/workload/contention/recovery/matrix tests.

The HTTP server tests currently cover allowlisted assets/health, Workspace and Session lifecycle API, explicit filesystem grants and bounded reads, and rejection of cross-origin mutations.

No browser automation/E2E test runner or accessibility test suite is configured in the current `package.json` scripts/dependencies. This is a repository inventory finding, not proof that no manual browser testing has ever been performed.

## 6. Risks and priority

### P0 — Honesty of visible state
Static dashboard telemetry and placeholder controls can be mistaken for live capabilities. Before expanding the UI, label these explicitly as unavailable/demo values or remove them until backed by real state.

### P1 — Close the core workflow gaps
- Add Session rename/archive UI and Workspace rename/unregister UI only with confirmation and recovery semantics.
- Add browser-level tests for create/select/resume, message persistence, filesystem grant/revoke, navigation and failure states.
- Define how stale requests, SSE disconnects, and page reload restore selected Workspace/Session state.

### P1 — Persistence and Agent Runtime dependency
The Agent Runtime coordinator remains blocked on a production transaction boundary. Do not build a durable run lifecycle on top of unrelated JSON snapshots while claiming atomic user-message/run/event acceptance. SQLite benchmark results alone do not select SQLite for production.

### P2 — Optional surfaces
Search, model providers, terminal, Git, notebook/compute, browser preview, extension management UI, and settings each need a host-owned capability and security model before being presented as functional.

## 7. Audit limitations and next actions

Not performed in this source-level pass:
- launching the application and manually exercising it in a browser;
- running the test/typecheck/build suite locally;
- keyboard-only and screen-reader checks;
- viewport/responsive inspection;
- measuring startup, interaction latency, memory, or CPU;
- fault injection against a live host/SSE connection.

Next actions:
1. Run the current main build/test/typecheck in a reproducible environment and record exact results.
2. Launch the local host and verify the core Workspace → Session → message → restart workflow in a real browser.
3. Add browser E2E coverage for the verified happy path and key failure/recovery paths.
4. Finish the control-by-control inventory with observed runtime behavior, then proceed to reference-product workflow research and prioritized gap analysis.

## 8. Evidence files

- `public/index.html`
- `public/app.js`
- `src/ui/server.ts`
- `src/ui/server.test.ts`
- `src/host/workspace-host.ts`
- `src/core/workspace-registry.ts`
- `src/core/session-registry.ts`
- `src/core/session-message-registry.ts`
- `src/core/workspace-filesystem.ts`
- `src/core/agent-runtime-contract.ts`
- `package.json`
- `ARCHITECTURE.md`
