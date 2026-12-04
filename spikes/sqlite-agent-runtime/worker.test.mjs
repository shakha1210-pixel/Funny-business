import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const workerTest = (name, fn) => test(name, { timeout: 15_000 }, fn);
import {
  SqliteAgentRuntimeWorker,
  SqliteWorkerQueueFullError,
} from "./client.mjs";

async function createWorker(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "funny-business-agent-sqlite-"));
  const filename = join(directory, "agent.sqlite");
  const worker = new SqliteAgentRuntimeWorker({ filename, ...options });
  t.after(async () => {
    try { await worker.close(); } catch { await worker.terminate().catch(() => {}); }
    await rm(directory, { recursive: true, force: true });
  });
  await worker.diagnostics();
  return { worker, filename, directory };
}

function makeInput(index = 1, overrides = {}) {
  const operationId = "operation-" + index;
  const sessionId = "session-" + index;
  const runId = "run-" + index;
  const userMessage = {
    id: "user-message-" + index,
    sessionId,
    role: "user",
    content: "Hello " + index,
    createdAt: 100 + index,
  };
  const run = {
    id: runId,
    sessionId,
    operationId,
    status: "queued",
    createdAt: 100 + index,
  };
  return {
    operationId,
    payloadHash: "sha256:payload-" + index,
    userMessage,
    run,
    ...overrides,
  };
}

workerTest("SQLite Agent Runtime worker uses WAL, FULL synchronous, and foreign keys", async (t) => {
  const { worker } = await createWorker(t);
  assert.deepEqual(await worker.diagnostics(), {
    journalMode: "wal",
    synchronous: 2,
    foreignKeys: 1,
  });
});

workerTest("worker atomically accepts a message, queued run, receipt, and durable event", async (t) => {
  const { worker } = await createWorker(t);
  const input = makeInput();
  const accepted = await worker.acceptRun(input);

  assert.equal(accepted.replayed, false);
  assert.equal(accepted.run.id, input.run.id);
  assert.equal(accepted.userMessage.id, input.userMessage.id);
  assert.equal(accepted.receipt.operationId, input.operationId);
  assert.equal(accepted.queuedEvent.type, "queued");
  assert.equal(accepted.queuedEvent.payload.messageId, input.userMessage.id);
  assert.equal(accepted.receipt.eventSequence, accepted.queuedEvent.sequence);
  assert.deepEqual(await worker.getRun(input.run.id), input.run);
  assert.deepEqual(await worker.getOperationReceipt(input.operationId), accepted.receipt);
  assert.deepEqual(await worker.listMessages(input.run.sessionId), [input.userMessage]);
  assert.deepEqual(await worker.listEvents(input.run.id), [accepted.queuedEvent]);
});

workerTest("same operation and payload replay the durable acceptance; mismatched payload is rejected", async (t) => {
  const { worker } = await createWorker(t);
  const input = makeInput();
  const first = await worker.acceptRun(input);
  const replay = await worker.acceptRun(input);

  assert.equal(replay.replayed, true);
  assert.deepEqual(replay, { ...first, replayed: true });
  await assert.rejects(
    worker.acceptRun({ ...input, payloadHash: "sha256:changed" }),
    /different payload/,
  );
  assert.equal((await worker.listMessages(input.run.sessionId)).length, 1);
  assert.equal((await worker.listEvents(input.run.id)).length, 1);
});

workerTest("a failed write rolls back the run, message, receipt, and event together", async (t) => {
  const { worker } = await createWorker(t);
  const first = makeInput(1);
  await worker.acceptRun(first);
  const second = makeInput(2, {
    userMessage: { ...makeInput(2).userMessage, id: first.userMessage.id, content: "duplicate message ID" },
  });

  await assert.rejects(worker.acceptRun(second), /UNIQUE constraint failed/);
  assert.equal(await worker.getRun(second.run.id), null);
  assert.equal(await worker.getOperationReceipt(second.operationId), null);
  assert.deepEqual(await worker.listEvents(second.run.id), []);
  assert.equal((await worker.listMessages(first.run.sessionId)).length, 1);
});

workerTest("event sequence is globally monotonic across runs and run lifecycle writes", async (t) => {
  const { worker } = await createWorker(t);
  const first = makeInput(1);
  const second = makeInput(2);
  const acceptedFirst = await worker.acceptRun(first);
  const acceptedSecond = await worker.acceptRun(second);
  const started = await worker.startRun({ runId: first.run.id, startedAt: 110 });
  const assistantMessage = {
    id: "assistant-message-1",
    sessionId: first.run.sessionId,
    runId: first.run.id,
    role: "assistant",
    content: "Hi",
    createdAt: 120,
  };
  const finished = await worker.finishRun({
    runId: first.run.id,
    status: "completed",
    finishedAt: 120,
    assistantMessage,
  });

  assert.deepEqual([
    acceptedFirst.queuedEvent.sequence,
    acceptedSecond.queuedEvent.sequence,
    started.startedEvent.sequence,
    finished.terminalEvent.sequence,
  ], [1, 2, 3, 4]);
  assert.deepEqual(await worker.listEvents(first.run.id, 1), [
    started.startedEvent,
    finished.terminalEvent,
  ]);
  assert.deepEqual(await worker.listEvents(second.run.id), [acceptedSecond.queuedEvent]);
  assert.equal((await worker.listMessages(first.run.sessionId)).length, 2);
  assert.equal((await worker.getRun(first.run.id)).status, "completed");
});

workerTest("failed terminal transition rolls back and leaves the run running", async (t) => {
  const { worker } = await createWorker(t);
  const input = makeInput();
  await worker.acceptRun(input);
  await worker.startRun({ runId: input.run.id, startedAt: 110 });

  await assert.rejects(
    worker.finishRun({ runId: input.run.id, status: "failed", finishedAt: 120 }),
    /requires structured failure details/,
  );
  assert.equal((await worker.getRun(input.run.id)).status, "running");
  assert.equal((await worker.listEvents(input.run.id)).length, 2);
});

workerTest("a restarted worker recovers a committed operation receipt without duplicating records", async (t) => {
  const { worker, filename } = await createWorker(t);
  const input = makeInput();
  const accepted = await worker.acceptRun(input);
  await worker.terminate();

  const reopened = new SqliteAgentRuntimeWorker({ filename });
  t.after(async () => {
    try { await reopened.close(); } catch { await reopened.terminate().catch(() => {}); }
  });

  const receipt = await reopened.getOperationReceipt(input.operationId);
  assert.deepEqual(receipt, accepted.receipt, "receipt must survive worker termination and database reopen");
  const replay = await reopened.acceptRun(input);
  assert.equal(replay.replayed, true, "replayed acceptance must be marked as replayed");
  assert.deepEqual(replay.receipt, accepted.receipt, "replay must return the original durable receipt");
  const messages = await reopened.listMessages(input.run.sessionId);
  assert.equal(messages.length, 1, "receipt replay must not duplicate the user message");
  const events = await reopened.listEvents(input.run.id);
  assert.equal(events.length, 1, "receipt replay must not duplicate the queued event");
  await reopened.close();
});

workerTest("worker RPC applies the pending-request limit before worker readiness", async (t) => {
  const worker = new SqliteAgentRuntimeWorker({
    filename: ":memory:",
    maxPendingRequests: 1,
    workerUrl: new URL("./startup-worker.test-fixture.mjs", import.meta.url),
  });
  t.after(async () => {
    try { await worker.close(); } catch { await worker.terminate().catch(() => {}); }
  });

  const first = worker.getRun("first");
  assert.equal(worker.pendingRequests, 1);
  await assert.rejects(worker.getRun("second"), SqliteWorkerQueueFullError);
  assert.equal(worker.pendingRequests, 1);
  assert.equal(await first, null);
  assert.equal(worker.pendingRequests, 0);

  assert.equal(await worker.getRun("after-ready"), null);
});

workerTest("worker RPC applies a bounded pending-request limit after readiness", async (t) => {
  const { worker } = await createWorker(t, { maxPendingRequests: 1 });
  const first = worker.getRun("missing-run");
  const second = worker.getRun("another-missing-run");
  await assert.rejects(second, SqliteWorkerQueueFullError);
  assert.equal(await first, null);
  assert.equal(worker.pendingRequests, 0);
});

workerTest("forced worker termination rejects outstanding work and marks the client unavailable", async (t) => {
  const { worker } = await createWorker(t);
  const pending = worker.getRun("missing-run");
  const rejection = assert.rejects(pending, /terminated|exited unexpectedly/);
  await worker.terminate();
  await rejection;
  assert.equal(worker.state, "failed");
  await assert.rejects(worker.getRun("later"), /terminated|exited unexpectedly/);
});
