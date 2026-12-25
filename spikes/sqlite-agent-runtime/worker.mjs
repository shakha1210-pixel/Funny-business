import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";

if (!parentPort) throw new Error("SQLite worker must run in a Worker Thread");

const db = new DatabaseSync(workerData.filename);
db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
const settings = db.prepare("PRAGMA synchronous").get();
if (settings.synchronous !== 2) throw new Error("SQLite synchronous=FULL could not be enabled");

db.exec(`
  CREATE TABLE IF NOT EXISTS agent_runs (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    operation_id TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER,
    record_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS agent_messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    run_id TEXT REFERENCES agent_runs(id),
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    record_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS agent_messages_session_order
    ON agent_messages(session_id, created_at, id);
  CREATE TABLE IF NOT EXISTS agent_operation_receipts (
    operation_id TEXT PRIMARY KEY,
    operation_kind TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    run_id TEXT NOT NULL REFERENCES agent_runs(id),
    user_message_id TEXT NOT NULL REFERENCES agent_messages(id),
    event_sequence INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS agent_run_events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    run_id TEXT NOT NULL REFERENCES agent_runs(id),
    occurred_at INTEGER NOT NULL,
    type TEXT NOT NULL,
    payload_json TEXT
  );
  CREATE INDEX IF NOT EXISTS agent_run_events_run_sequence
    ON agent_run_events(run_id, sequence);
`);

const json = (value) => JSON.stringify(value);
const parse = (value) => value === null || value === undefined ? undefined : JSON.parse(value);

function readRun(id) {
  const row = db.prepare("SELECT record_json FROM agent_runs WHERE id = ?").get(id);
  return row ? parse(row.record_json) : null;
}
function readMessage(id) {
  const row = db.prepare("SELECT record_json FROM agent_messages WHERE id = ?").get(id);
  return row ? parse(row.record_json) : null;
}
function readEvent(sequence) {
  const row = db.prepare("SELECT sequence, id, run_id, occurred_at, type, payload_json FROM agent_run_events WHERE sequence = ?").get(sequence);
  if (!row) return null;
  return {
    id: row.id, runId: row.run_id, sequence: row.sequence,
    occurredAt: row.occurred_at, type: row.type,
    ...(row.payload_json === null ? {} : { payload: parse(row.payload_json) }),
  };
}
function appendEvent(runId, occurredAt, type, payload) {
  const result = db.prepare(
    "INSERT INTO agent_run_events(id, run_id, occurred_at, type, payload_json) VALUES (?, ?, ?, ?, ?)"
  ).run("event:" + randomUUID(), runId, occurredAt, type, payload === undefined ? null : json(payload));
  return readEvent(Number(result.lastInsertRowid));
}
function transaction(action) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = action();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  }
}
function transition(run, nextStatus, at, details = {}) {
  if (!Number.isFinite(at) || at < run.createdAt || (run.startedAt !== undefined && at < run.startedAt)) {
    throw new RangeError("Agent run transition timestamp is invalid");
  }
  const allowed = {
    queued: ["running", "failed", "cancelled", "interrupted"],
    running: ["completed", "failed", "cancelled", "interrupted"],
    completed: [], failed: [], cancelled: [], interrupted: [],
  };
  if (!allowed[run.status]?.includes(nextStatus)) {
    throw new Error("Invalid AgentRun transition: " + run.status + " -> " + nextStatus);
  }
  if (nextStatus === "failed" && !details.failure) throw new Error("A failed AgentRun requires structured failure details");
  if (nextStatus !== "failed" && details.failure) throw new Error("Failure details are only valid for a failed AgentRun");
  const terminal = ["completed", "failed", "cancelled", "interrupted"].includes(nextStatus);
  return {
    ...run, status: nextStatus,
    ...(nextStatus === "running" ? { startedAt: at } : {}),
    ...(terminal ? { finishedAt: at } : {}),
    ...(details.providerId === undefined ? {} : { providerId: details.providerId }),
    ...(details.modelId === undefined ? {} : { modelId: details.modelId }),
    ...(details.failure === undefined ? {} : { failure: details.failure }),
  };
}
function acceptRun(input) {
  return transaction(() => {
    const prior = db.prepare("SELECT * FROM agent_operation_receipts WHERE operation_id = ?").get(input.operationId);
    if (prior) {
      if (prior.operation_kind !== "agent.run.submit" || prior.payload_hash !== input.payloadHash) {
        throw new Error("Idempotency key reused with a different payload");
      }
      const run = readRun(prior.run_id);
      const userMessage = readMessage(prior.user_message_id);
      const queuedEvent = readEvent(prior.event_sequence);
      if (!run || !userMessage || !queuedEvent) throw new Error("Committed operation receipt is incomplete");
      return {
        run, userMessage,
        receipt: {
          operationId: prior.operation_id, operationKind: prior.operation_kind,
          payloadHash: prior.payload_hash, runId: prior.run_id,
          userMessageId: prior.user_message_id, eventSequence: prior.event_sequence,
          createdAt: prior.created_at,
        },
        queuedEvent, replayed: true,
      };
    }
    const { run, userMessage, operationId, payloadHash } = input;
    if (!operationId || !payloadHash) throw new Error("Operation identity is required");
    if (!run || run.status !== "queued" || run.operationId !== operationId) throw new Error("Accepted run must be queued and use the operation ID");
    if (!userMessage || userMessage.role !== "user" || userMessage.runId !== undefined ||
        userMessage.sessionId !== run.sessionId || !userMessage.content) {
      throw new Error("Accepted user message does not match the run");
    }
    db.prepare("INSERT INTO agent_runs(id, session_id, operation_id, status, created_at, record_json) VALUES (?, ?, ?, ?, ?, ?)")
      .run(run.id, run.sessionId, run.operationId, run.status, run.createdAt, json(run));
    db.prepare("INSERT INTO agent_messages(id, session_id, run_id, role, content, created_at, record_json) VALUES (?, ?, NULL, ?, ?, ?, ?)")
      .run(userMessage.id, userMessage.sessionId, userMessage.role, userMessage.content, userMessage.createdAt, json(userMessage));
    const queuedEvent = appendEvent(run.id, run.createdAt, "queued", { messageId: userMessage.id });
    const receipt = {
      operationId, operationKind: "agent.run.submit", payloadHash,
      runId: run.id, userMessageId: userMessage.id,
      eventSequence: queuedEvent.sequence, createdAt: run.createdAt,
    };
    db.prepare("INSERT INTO agent_operation_receipts(operation_id, operation_kind, payload_hash, run_id, user_message_id, event_sequence, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(receipt.operationId, receipt.operationKind, receipt.payloadHash, receipt.runId, receipt.userMessageId, receipt.eventSequence, receipt.createdAt);
    return { run, userMessage, receipt, queuedEvent, replayed: false };
  });
}
function startRun(input) {
  return transaction(() => {
    const current = readRun(input.runId);
    if (!current) throw new Error("AgentRun not found");
    const run = transition(current, "running", input.startedAt, {
      ...(input.providerId === undefined ? {} : { providerId: input.providerId }),
      ...(input.modelId === undefined ? {} : { modelId: input.modelId }),
    });
    db.prepare("UPDATE agent_runs SET status = ?, started_at = ?, record_json = ? WHERE id = ? AND status = 'queued'")
      .run(run.status, run.startedAt, json(run), input.runId);
    if (db.prepare("SELECT changes() AS count").get().count !== 1) throw new Error("AgentRun was concurrently claimed");
    const startedEvent = appendEvent(input.runId, input.startedAt, "started");
    return { run, startedEvent };
  });
}
function finishRun(input) {
  return transaction(() => {
    const current = readRun(input.runId);
    if (!current) throw new Error("AgentRun not found");
    const message = input.assistantMessage;
    if (message && (input.status !== "completed" || message.role !== "assistant" ||
        message.runId !== input.runId || message.sessionId !== current.sessionId)) {
      throw new Error("Assistant message must belong to a completed run in the same Session");
    }
    const run = transition(current, input.status, input.finishedAt, {
      ...(input.failure === undefined ? {} : { failure: input.failure }),
    });
    if (message) {
      db.prepare("INSERT INTO agent_messages(id, session_id, run_id, role, content, created_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(message.id, message.sessionId, message.runId, message.role, message.content, message.createdAt, json(message));
    }
    db.prepare("UPDATE agent_runs SET status = ?, finished_at = ?, record_json = ? WHERE id = ? AND status = ?")
      .run(run.status, run.finishedAt, json(run), input.runId, current.status);
    if (db.prepare("SELECT changes() AS count").get().count !== 1) throw new Error("AgentRun terminal transition lost a race");
    const terminalEvent = appendEvent(input.runId, input.finishedAt, input.status, input.failure);
    return { run, terminalEvent, ...(message ? { assistantMessage: message } : {}) };
  });
}
function handle(method, input) {
  switch (method) {
    case "acceptRun": return acceptRun(input);
    case "startRun": return startRun(input);
    case "finishRun": return finishRun(input);
    case "getRun": return readRun(input.runId);
    case "diagnostics": return {
      journalMode: db.prepare("PRAGMA journal_mode").get().journal_mode,
      synchronous: db.prepare("PRAGMA synchronous").get().synchronous,
      foreignKeys: db.prepare("PRAGMA foreign_keys").get().foreign_keys,
    };
    case "getOperationReceipt": {
      const row = db.prepare("SELECT * FROM agent_operation_receipts WHERE operation_id = ?").get(input.operationId);
      return row ? {
        operationId: row.operation_id, operationKind: row.operation_kind,
        payloadHash: row.payload_hash, runId: row.run_id,
        userMessageId: row.user_message_id, eventSequence: row.event_sequence,
        createdAt: row.created_at,
      } : null;
    }
    case "listMessages":
      return db.prepare("SELECT record_json FROM agent_messages WHERE session_id = ? ORDER BY created_at, id")
        .all(input.sessionId).map((row) => parse(row.record_json));
    case "listEvents":
      return db.prepare("SELECT sequence FROM agent_run_events WHERE run_id = ? AND sequence > ? ORDER BY sequence")
        .all(input.runId, input.afterSequence ?? 0).map((row) => readEvent(row.sequence));
    case "close": db.close(); return { closed: true };
    default: throw new Error("Unsupported SQLite worker method: " + method);
  }
}

parentPort.postMessage({ type: "ready" });
parentPort.on("message", ({ id, method, input }) => {
  try {
    const result = handle(method, input ?? {});
    parentPort.postMessage({ id, ok: true, result });
    if (method === "close") parentPort.close();
  } catch (error) {
    parentPort.postMessage({
      id, ok: false,
      error: { name: error?.name ?? "Error", message: error?.message ?? String(error) },
    });
  }
});
