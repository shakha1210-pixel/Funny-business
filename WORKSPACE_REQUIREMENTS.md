# Funny-business — Workspace Requirements & Functional Audit

Status: discovery baseline; requirements are proposals until validated and accepted.
Owner: project engineering.
Related documents: [Architecture & Engineering Handbook](ARCHITECTURE.md), [Task Chain & Engineering Log](TASKS.md).

## 1. Purpose

Define the product and engineering requirements for a genuinely useful, integrated Funny-business Workspace. The goal is not to reproduce another product's interface. The goal is to learn from reference products, identify their limitations, audit our own implementation, and build a more coherent, capable, reliable workspace around real user workflows.

A polished screen is not evidence that a capability works. Every visible action must have a defined behavior, an implemented execution path, observable outcomes, and failure handling.

This document is the canonical product-requirements and audit plan for the Workspace experience. It does not claim that listed capabilities are implemented.

## 2. Product outcome

Funny-business should become one integrated environment in which a user can move between projects, conversations, files, tools, and agent work without losing context or control.

The Workspace should:
- keep project context, Sessions, files, activity, and tool surfaces connected;
- support both simple, focused tasks and complex multi-step work;
- expose what the system and agents are doing, what they changed, and what needs user approval;
- preserve user work across navigation, failures, and restarts;
- remain useful when optional providers, tools, or integrations are unavailable;
- provide predictable, accessible interactions across supported platforms.

The initial home-screen decision is accepted: **Conversation-first**. On launch, show a new-conversation surface with a persistent composer rather than a dashboard or automatically reopening the last Session. This is a starting-screen decision only; it does not assert that model execution is available. The detailed shell regions and behavior are specified below. Desktop/web delivery order, final dimensions, and implementation technology remain open until workflow and platform evidence justify them.

## 3. Non-negotiable product principles

1. **Working functionality over appearance.** No dead controls, fake progress, decorative tool panels presented as operational, or success states without verified completion.
2. **End-to-end capability.** A feature is complete only when its UI, host/API, domain/runtime, persistence, and failure paths work together.
3. **Context continuity.** Project, Session, selected resources, agent runs, and relevant tool state must have explicit ownership and predictable restoration rules.
4. **User control.** Destructive actions, external writes, network access, credentials, and privileged execution require clear policy and appropriate approval.
5. **Observable execution.** Users can inspect run status, tool activity, outputs, errors, cancellation, and recovery without guessing.
6. **Recoverability.** Failures must not silently discard user-authored content or leave ambiguous partial operations.
7. **Progressive complexity.** Common tasks stay simple; advanced capabilities remain discoverable and controllable rather than permanently cluttering the primary workflow.
8. **Composable, not fragmented.** Integrated surfaces share a coherent project context and consistent interaction model; they are not unrelated mini-apps.
9. **Performance and accessibility.** Responsiveness, keyboard access, focus management, readable status, and bounded resource use are acceptance criteria.
10. **Independent implementation.** Reference products inform requirements and trade-off analysis; their source, distinctive assets, and branding are not copied.

## 4. Scope and capability inventory

The following are capability areas to investigate and specify, not a commitment that every item will ship in the first release.

### 4.1 Workspace and project lifecycle
- Create, open, rename, close, archive, and recover projects/workspaces.
- Clear project identity and root-path semantics; handle moved, missing, or inaccessible roots.
- Switch projects without leaking Session, file, terminal, or agent context.
- Persist and restore workspace-level preferences and layout where appropriate.
- Explain unsaved, pending, or interrupted work.

### 4.2 Sessions and conversation
- Create, select, rename, archive, and resume Sessions.
- Preserve message ordering, timestamps, run associations, and relevant project context.
- Distinguish user messages, assistant responses, tool calls, tool results, system events, and approvals.
- Support cancellation, retry, branching/continuation, and interrupted-run recovery where designed.
- Make Session history searchable and navigable without loading unbounded data.

### 4.3 Files and project understanding
- Browse and search project files with bounded, cancellable operations.
- Preview and edit supported text files with explicit save/conflict behavior.
- Show changed files and diffs for agent- or user-originated edits.
- Respect filesystem grants, symlink policy, path boundaries, and platform differences.
- Avoid implying that read-only access includes write or execution permission.

### 4.4 Integrated execution surfaces
- Terminal/process lifecycle, output streaming, resize, cancellation, exit status, and cleanup.
- Browser/preview surface with explicit navigation and network policy.
- Git status, diff, branch, commit, and remote operations with clear confirmation boundaries.
- Notebook/compute sessions with resource limits and restart semantics.
- Logs, diagnostics, and background task visibility.
- Each surface must have a real host capability and a security model before it is presented as operational.

### 4.5 Agent and model experience
- Provider/model selection and availability/error states.
- Agent planning, progress, tool invocation, result presentation, and user approvals.
- Tool input/output visibility with sensitive-data redaction.
- Cancellation and timeout semantics; bounded retries; idempotency where possible.
- Durable run state and restart reconciliation.
- Clear distinction between proposed actions, approved actions, executed actions, and verified outcomes.

### 4.6 Extensions and configuration
- Discover, configure, enable, disable, and remove extensions with lifecycle visibility.
- Show permissions, dependencies, compatibility, provenance, and failure states.
- Make configuration changes reversible and avoid partial activation.
- Do not allow extensions or agents to bypass host-owned security controls.

### 4.7 Navigation, layout, and interaction

**Accepted initial information architecture — Conversation-first (2026-12-03):**
- **Left navigation:** New Conversation; Projects/Workspaces with nested Sessions; Activity; Extensions; Automations; Settings.
- **Central work surface:** active conversation, messages, outputs, and a useful empty state with context-aware suggestions.
- **Bottom composer:** message entry, attachments/actions, model/provider selection when available, execution mode when implemented, and send/cancel controls.
- **Contextual right panel:** Files, Git/diffs, run details, tool activity, approvals, and diagnostics; hidden/collapsed when irrelevant.
- Selecting a Project sets conversational context but never grants filesystem or execution permissions. Selecting a Session restores that Session. New conversations must have an explicit Workspace association or explicit unscoped state.
- Keep global navigation stable and expose advanced tools progressively through contextual panels and command access. Do not scatter duplicate controls across unrelated surfaces.
- On narrow viewports, navigation and contextual panels may collapse, but context, keyboard access, focus restoration, and discoverability must remain intact.
- This decision does not settle desktop/web delivery order, exact panel dimensions, styling, or implementation technology. Validate the structure against real workflows before implementation.

- Information architecture based on validated user workflows.
- Search/command access for frequent actions where it improves discoverability.
- Flexible panels only where they improve real workflows and can be persisted safely.
- Keyboard navigation, focus restoration, shortcuts, responsive behavior, and accessible status announcements.
- Consistent empty, loading, success, error, offline, permission-denied, and recovery states.

## 5. Functional quality model

Every audited capability receives a status and evidence.

| Status | Meaning |
|---|---|
| Existing | Implemented and verified against its acceptance criteria. |
| Partial | Some real behavior exists, but important paths or guarantees are missing. |
| Missing | No implementation exists. |
| Broken | An implementation exists but fails a required behavior or invariant. |
| Proposed | A candidate requirement or design not yet validated/accepted. |
| Deferred | Intentionally postponed with a recorded reason and dependency. |

Every capability is assessed across these layers:

1. **Presentation:** Is the action discoverable, understandable, accessible, and honest about its state?
2. **Interaction:** Do controls handle input, keyboard/focus, loading, cancellation, and repeated actions correctly?
3. **Application/host:** Does the request reach the correct API/service with validation and authorization?
4. **Domain/runtime:** Does the actual operation execute with defined invariants and lifecycle semantics?
5. **Persistence/recovery:** Is relevant state durable, ordered, and recoverable after interruption?
6. **Security:** Are permissions, trust boundaries, secrets, paths, network, and process execution constrained?
7. **Reliability:** Are concurrency, timeouts, partial failure, retries, cleanup, and offline behavior handled?
8. **Verification:** Are unit, integration, end-to-end, accessibility, and cross-platform checks appropriate and passing?

A screen or button alone never qualifies as an implemented capability.

## 6. Reference-product audit method

Study reference products as working systems, not screenshots. DeepSeek Harness is one reference, not the product specification or sole source of truth.

For each reference capability:
- identify the user problem and workflow it serves;
- reproduce the workflow through observable behavior where access permits;
- record prerequisites, successful path, failure path, recovery path, and hidden assumptions;
- assess usability, discoverability, context continuity, performance, and control;
- record limitations, friction, missing affordances, and risks;
- separate verified observations from inference or speculation;
- derive an independent requirement only when it improves Funny-business' target workflows.

Reference audit targets may include integrated development environments, AI coding workspaces, project/session managers, terminals, browser workspaces, and notebook tools. Select products based on relevant workflows rather than popularity or visual similarity.

Do not infer that a feature works because it appears in a screenshot, menu, demo, or marketing page. Mark unverified behavior explicitly.

## 7. Funny-business baseline audit

Audit the current repository and running prototype before proposing a redesign.

At minimum inspect:
- current browser UI and its real API calls;
- Workspace and Session lifecycle, selection, and persistence;
- message capture and current absence/presence of assistant/tool execution;
- file explorer, grants, path handling, and preview behavior;
- host feeds, reconnect behavior, and stale-request handling;
- current plugin/runtime boundaries and extension lifecycle;
- terminal, browser, Git, notebook, model, and agent surfaces, identifying placeholders;
- accessibility, keyboard operation, responsive behavior, and visual state consistency;
- tests, CI coverage, and untested failure paths.

For every finding, record:
- capability and user workflow;
- status from the functional quality model;
- repository evidence (paths, APIs, tests) or reproducible observation;
- user impact and severity;
- dependencies and security implications;
- recommended next action;
- verification required to close the gap.

Do not label a repository feature Existing solely because a component, type, route, or mock is present.

## 8. Workflow-first requirements

Before selecting a layout or component system, define and validate representative end-to-end workflows. Initial candidates:

1. Open or create a project, inspect its files, and start a Session.
2. Continue an existing Session and recover its context after restarting the app.
3. Ask an agent to inspect a project, review its proposed plan, and observe tool execution.
4. Review a file change, inspect a diff, approve or reject it, and recover from a failed operation.
5. Run a command in an integrated terminal, inspect output, cancel it, and understand its exit state.
6. Use browser/preview and Git capabilities without losing project/Session context.
7. Switch between multiple projects and Sessions without state leakage.
8. Handle unavailable providers, permission denial, network loss, timeouts, and interrupted runs.

For each workflow define:
- user goal and starting state;
- primary and alternate path;
- expected visible state at each step;
- host/runtime/persistence operations;
- permission and trust boundaries;
- cancellation and failure behavior;
- success criteria and measurable friction points.

Prioritize workflows by user value, frequency, risk, and dependency—not by visual novelty.

## 9. Delivery plan and gates

### Phase 0 — Establish baseline
- Confirm repository revision and current CI state.
- Map UI routes/components to real host APIs and domain services.
- Inventory existing tests and explicitly identify mocks/placeholders.
- Produce a reproducible current-state capability map.

**Exit gate:** every currently visible major capability has an evidence-backed status.

### Phase 1 — Reference-product research
- Audit DeepSeek Harness and a small, deliberately selected set of complementary workspace products.
- Capture workflows, strengths, weaknesses, failure handling, and limitations.
- Separate observations from assumptions and source/license considerations.

**Exit gate:** reference findings are documented as transferable requirements and rejected patterns, not a visual clone plan.

### Phase 2 — User workflows and requirements
- Define primary user journeys and their acceptance criteria.
- Rank capabilities by value, risk, dependency, and implementation cost.
- Identify minimum coherent Workspace scope and explicit non-goals.

**Exit gate:** requirements are testable and prioritized; unresolved product questions are visible.

### Phase 3 — Gap analysis and architecture
- Compare requirements with the repository baseline.
- Map gaps to domain, host, persistence, provider, security, and UI boundaries.
- Decide navigation/layout/form-factor only with workflow evidence.
- Record architecture decisions and rejected alternatives.

**Exit gate:** each proposed capability has an owner boundary, dependency map, failure model, and verification strategy.

### Phase 4 — Functional vertical slices
Implement one user workflow at a time, end to end. Prefer small slices that connect UI, host, domain/runtime, persistence, security, and tests. Do not build a large static shell ahead of its capabilities.

**Exit gate per slice:** real behavior works, failure/recovery behavior is covered, and no visible control is left as a fake or dead end.

### Phase 5 — Integration and product validation
- Run automated unit, integration, and browser end-to-end tests.
- Validate keyboard/accessibility and responsive behavior.
- Exercise interruption, restart, concurrency, permission denial, and unavailable dependencies.
- Measure startup, interaction responsiveness, memory, and resource use on representative devices/platforms.
- Conduct workflow-based usability review and fix the highest-impact friction.

**Exit gate:** the integrated workspace meets its agreed acceptance criteria on supported platforms; known limitations are documented.

## 10. Definition of done

A Workspace capability is done only when:
- its user problem and workflow are documented;
- behavior and state transitions are specified;
- UI actions invoke real, authorized operations;
- loading, empty, success, error, cancellation, and recovery states are defined as applicable;
- persistence and restart behavior are tested where state is durable;
- security and permission boundaries are enforced by the host, not merely hidden in the UI;
- automated tests cover meaningful success and failure paths;
- accessibility and cross-platform implications are addressed;
- docs and TASKS.md reflect the actual implementation status.

A milestone is not complete because the layout looks finished or the happy path works once.

## 11. Explicit non-goals and guardrails

- Do not clone DeepSeek Harness or any other product's distinctive UI, assets, source, or branding.
- Do not choose Desktop-first, Web-first, a shell, or a panel model before evidence supports it.
- Do not present mock data, placeholder controls, or simulated tool execution as production capability.
- Do not expand autonomous agent permissions to compensate for missing host/runtime design.
- Do not build all workspace panels before their underlying capabilities and security models exist.
- Do not treat a Workspace, renderer, plugin, or child process as a security boundary.
- Do not silently discard the existing working prototype; evolve it through verified, reversible slices.

## 12. Audit log

| Date | Activity | Result |
|---|---|---|
| 2026-11-29 | Initial requirements and functional-audit plan established | Proposed baseline; repository audit and reference workflows remain to be executed |

Update this log when an audit phase or material decision is completed. Detailed task status and verification run IDs remain in TASKS.md.
