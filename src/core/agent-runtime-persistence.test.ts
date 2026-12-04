import assert from "node:assert/strict";
import test from "node:test";
import {
  transitionAgentRun,
  type AgentMessage,
  type AgentRun,
  type AgentRunEvent,
} from "./agent-runtime-contract.js";
import type {
  AcceptAgentRunInput,
  AcceptedAgentRun,
  AgentOperationReceipt,
  AgentRuntimePersistence,
  FinishAgentRunInput,
  FinishedAgentRun,
  StartAgentRunInput,
  StartedAgentRun,
} from "./agent-runtime-persistence.js";

function copy<T>(value: T): T {
  return structuredClone(value);
}

/** Test-only adapter: models the contract, not SQLite transaction behavior. */
class MemoryAgentRuntimePersistence implements AgentRuntimePersistence {
  readonly #runs = new Map<string, AgentRun>();
  readonly #messages = new Map<string, AgentMessage>();
  readonly #receipts = new Map<string, AgentOperationReceipt>();
  readonly #events = new Map<string, AgentRunEvent[]>();
  #nextEventSequence = 1;

  async acceptRun(input: AcceptAgentRunInput): Promise<AcceptedAgentRun> {
    const prior = this.#receipts.get(input.operationId);
    if (prior) {
      if (prior.operationKind !== "agent.run.submit" || prior.payloadHash !== input.payloadHash) {
        throw new Error("Idempotency key reused with a different payload");
      }
      const run = this.#runs.get(prior.runId);
      const userMessage = this.#messages.get(prior.userMessageId);
      const queuedEvent = this.#events.get(prior.runId)?.[0] as AgentRunEvent<{ readonly messageId: string }> | undefined;
      if (!run || !userMessage || !queuedEvent) throw new Error("Committed operation receipt is incomplete");
      return copy({ run, userMessage, receipt: prior, queuedEvent, replayed: true });
    }

    if (!input.operationId || !input.payloadHash) throw new Error("Operation identity is required");
    if (input.run.status !== "queued" || input.run.operationId !== input.operationId) {
      throw new Error("Accepted run must be queued and use the operation ID");
    }
    if (input.userMessage.role !== "user" || input.userMessage.runId !== undefined ||
      input.userMessage.sessionId !== input.run.sessionId || input.userMessage.content.length === 0) {
      throw new Error("Accepted user message does not match the run");
    }
    if (this.#runs.has(input.run.id) || this.#messages.has(input.userMessage.id)) {
      throw new Error("Agent Runtime record ID already exists");
    }

    const queuedEvent: AgentRunEvent<{ readonly messageId: string }> = {
      id: "event:" + this.#nextEventSequence,
      runId: input.run.id,
      sequence: this.#nextEventSequence,
      occurredAt: input.run.createdAt,
      type: "queued",
      payload: { messageId: input.userMessage.id },
    };
    this.#nextEventSequence += 1;
    const receipt: AgentOperationReceipt = {
      operationId: input.operationId,
      operationKind: "agent.run.submit",
      payloadHash: input.payloadHash,
      runId: input.run.id,
      userMessageId: input.userMessage.id,
      eventSequence: queuedEvent.sequence,
      createdAt: input.run.createdAt,
    };

    // All validation is complete before this in-memory fixture mutates its state.
    this.#runs.set(input.run.id, copy(input.run));
    this.#messages.set(input.userMessage.id, copy(input.userMessage));
    this.#receipts.set(receipt.operationId, copy(receipt));
    this.#events.set(input.run.id, [copy(queuedEvent)]);
    return copy({ run: input.run, userMessage: input.userMessage, receipt, queuedEvent, replayed: false });
  }

  async startRun(input: StartAgentRunInput): Promise<StartedAgentRun> {
    const current = this.#runs.get(input.runId);
    if (!current) throw new Error("AgentRun not found");
    const run = transitionAgentRun(current, "running", input.startedAt, {
      ...(input.providerId === undefined ? {} : { providerId: input.providerId }),
      ...(input.modelId === undefined ? {} : { modelId: input.modelId }),
    });
    const events = this.#events.get(input.runId);
    if (!events) throw new Error("AgentRun event history not found");
    const startedEvent: AgentRunEvent = {
      id: "event:" + this.#nextEventSequence,
      runId: input.runId,
      sequence: this.#nextEventSequence,
      occurredAt: input.startedAt,
      type: "started",
    };
    this.#nextEventSequence += 1;
    this.#runs.set(input.runId, copy(run));
    events.push(copy(startedEvent));
    return copy({ run, startedEvent });
  }

  async finishRun(input: FinishAgentRunInput): Promise<FinishedAgentRun> {
    const current = this.#runs.get(input.runId);
    if (!current) throw new Error("AgentRun not found");
    if (input.assistantMessage && (
      input.status !== "completed" ||
      input.assistantMessage.role !== "assistant" ||
      input.assistantMessage.runId !== input.runId ||
      input.assistantMessage.sessionId !== current.sessionId
    )) {
      throw new Error("Assistant message must belong to a completed run in the same Session");
    }
    const run = transitionAgentRun(current, input.status, input.finishedAt, {
      ...(input.failure === undefined ? {} : { failure: input.failure }),
    });
    const events = this.#events.get(input.runId);
    if (!events) throw new Error("AgentRun event history not found");
    const terminalEvent: AgentRunEvent = {
      id: "event:" + this.#nextEventSequence,
      runId: input.runId,
      sequence: this.#nextEventSequence,
      occurredAt: input.finishedAt,
      type: input.status,
      ...(input.failure === undefined ? {} : { payload: input.failure }),
    };
    this.#nextEventSequence += 1;
    if (input.assistantMessage) this.#messages.set(input.assistantMessage.id, copy(input.assistantMessage));
    this.#runs.set(input.runId, copy(run));
    events.push(copy(terminalEvent));
    return copy({
      run,
      terminalEvent,
      ...(input.assistantMessage === undefined ? {} : { assistantMessage: input.assistantMessage }),
    });
  }

  async getRun(runId: string): Promise<AgentRun | null> {
    const run = this.#runs.get(runId);
    return run ? copy(run) : null;
  }

  async getOperationReceipt(operationId: string): Promise<AgentOperationReceipt | null> {
    const receipt = this.#receipts.get(operationId);
    return receipt ? copy(receipt) : null;
  }

  async listMessages(sessionId: string): Promise<readonly AgentMessage[]> {
    return copy([...this.#messages.values()]
      .filter((message) => message.sessionId === sessionId)
      .sort((left, right) => left.createdAt - right.createdAt));
  }

  async listEvents(runId: string, afterSequence = 0): Promise<readonly AgentRunEvent[]> {
    return copy((this.#events.get(runId) ?? [])
      .filter((event) => event.sequence > afterSequence)
      .sort((left, right) => left.sequence - right.sequence));
  }
}

function createInput(overrides: Partial<AcceptAgentRunInput> = {}): AcceptAgentRunInput {
  const userMessage: AgentMessage = {
    id: "message-1",
    sessionId: "session-1",
    role: "user",
    content: "Hello",
    createdAt: 100,
  };
  const run: AgentRun = {
    id: "run-1",
    sessionId: "session-1",
    operationId: "operation-1",
    status: "queued",
    createdAt: 100,
  };
  return {
    operationId: "operation-1",
    payloadHash: "sha256:payload-a",
    userMessage,
    run,
    ...overrides,
  };
}

test("Agent Runtime persistence accepts a message, run, receipt, and first event as one logical operation", async () => {
  const persistence = new MemoryAgentRuntimePersistence();
  const accepted = await persistence.acceptRun(createInput());

  assert.equal(accepted.replayed, false);
  assert.equal(accepted.run.status, "queued");
  assert.equal(accepted.receipt.operationId, "operation-1");
  assert.equal(accepted.receipt.runId, "run-1");
  assert.equal(accepted.receipt.userMessageId, "message-1");
  assert.equal(accepted.receipt.eventSequence, accepted.queuedEvent.sequence);
  assert.equal(accepted.queuedEvent.sequence, 1);
  assert.deepEqual(await persistence.getRun("run-1"), accepted.run);
  assert.deepEqual(await persistence.getOperationReceipt("operation-1"), accepted.receipt);
  assert.deepEqual(await persistence.listMessages("session-1"), [accepted.userMessage]);
  assert.deepEqual(await persistence.listEvents("run-1"), [accepted.queuedEvent]);
});

test("same operation and payload replay the committed acceptance without duplicate records", async () => {
  const persistence = new MemoryAgentRuntimePersistence();
  const input = createInput();
  const first = await persistence.acceptRun(input);
  const replay = await persistence.acceptRun(input);

  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.run, first.run);
  assert.deepEqual(replay.userMessage, first.userMessage);
  assert.deepEqual(replay.receipt, first.receipt);
  assert.deepEqual(replay.queuedEvent, first.queuedEvent);
  assert.equal((await persistence.listMessages("session-1")).length, 1);
  assert.equal((await persistence.listEvents("run-1")).length, 1);
});

test("reusing an operation ID with a different payload is rejected", async () => {
  const persistence = new MemoryAgentRuntimePersistence();
  await persistence.acceptRun(createInput());

  await assert.rejects(
    persistence.acceptRun(createInput({ payloadHash: "sha256:different-payload" })),
    /different payload/,
  );
  assert.equal((await persistence.listMessages("session-1")).length, 1);
  assert.equal((await persistence.listEvents("run-1")).length, 1);
});

test("run lifecycle events have increasing durable sequence and can be replayed after a cursor", async () => {
  const persistence = new MemoryAgentRuntimePersistence();
  await persistence.acceptRun(createInput());
  const started = await persistence.startRun({
    runId: "run-1",
    startedAt: 110,
    providerId: "test-provider",
    modelId: "deterministic",
  });
  const assistantMessage: AgentMessage = {
    id: "assistant-1",
    sessionId: "session-1",
    runId: "run-1",
    role: "assistant",
    content: "Hi there",
    createdAt: 120,
  };
  const finished = await persistence.finishRun({
    runId: "run-1",
    status: "completed",
    finishedAt: 120,
    assistantMessage,
  });

  assert.equal(started.run.status, "running");
  assert.equal(started.startedEvent.sequence, 2);
  assert.equal(finished.run.status, "completed");
  assert.equal(finished.terminalEvent.sequence, 3);
  assert.deepEqual(await persistence.listEvents("run-1", 1), [
    started.startedEvent,
    finished.terminalEvent,
  ]);
  const messages = await persistence.listMessages("session-1");
  assert.deepEqual(messages.map(({ role, content }) => ({ role, content })), [
    { role: "user", content: "Hello" },
    { role: "assistant", content: "Hi there" },
  ]);
});

test("failed run requires structured failure details and does not persist an assistant message", async () => {
  const persistence = new MemoryAgentRuntimePersistence();
  await persistence.acceptRun(createInput());
  await persistence.startRun({ runId: "run-1", startedAt: 110 });

  await assert.rejects(
    persistence.finishRun({ runId: "run-1", status: "failed", finishedAt: 120 }),
    /requires structured failure details/,
  );
  assert.equal((await persistence.getRun("run-1"))?.status, "running");

  const failure = { code: "PROVIDER_UNAVAILABLE", message: "Provider unavailable", retryable: true };
  const result = await persistence.finishRun({
    runId: "run-1",
    status: "failed",
    finishedAt: 120,
    failure,
  });
  assert.equal(result.run.status, "failed");
  assert.deepEqual(result.run.failure, failure);
  assert.equal(result.terminalEvent.type, "failed");
  assert.equal((await persistence.listMessages("session-1")).length, 1);
});
