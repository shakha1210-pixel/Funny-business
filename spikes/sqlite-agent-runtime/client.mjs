import { Worker } from "node:worker_threads";
import { randomUUID } from "node:crypto";

export class SqliteWorkerQueueFullError extends Error {
  constructor(limit) {
    super("SQLite worker request queue is full (limit " + limit + ")");
    this.name = "SqliteWorkerQueueFullError";
  }
}

export class SqliteWorkerUnavailableError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "SqliteWorkerUnavailableError";
  }
}

/**
 * Experimental host-side RPC client for the SQLite Agent Runtime spike.
 * The database handle and all synchronous SQLite calls stay inside worker.mjs.
 */
export class SqliteAgentRuntimeWorker {
  #worker;
  #pending = new Map();
  #admittedRequests = 0;
  #nextId = 1;
  #maxPending;
  #state = "starting";
  #failure;
  #readyResolve;
  #readyReject;
  #ready;
  #termination;

  constructor({ filename, maxPendingRequests = 64, workerUrl = new URL("./worker.mjs", import.meta.url) }) {
    if (!filename) throw new TypeError("A SQLite database filename is required");
    if (!Number.isInteger(maxPendingRequests) || maxPendingRequests < 1) {
      throw new RangeError("maxPendingRequests must be a positive integer");
    }
    this.#maxPending = maxPendingRequests;
    this.#ready = new Promise((resolve, reject) => {
      this.#readyResolve = resolve;
      this.#readyReject = reject;
    });
    this.#worker = new Worker(workerUrl, {
      workerData: { filename },
      name: "funny-business-sqlite",
    });
    this.#worker.on("message", (message) => this.#onMessage(message));
    this.#worker.on("error", (error) => this.#fail(new SqliteWorkerUnavailableError("SQLite worker failed", { cause: error })));
    this.#worker.on("exit", (code) => {
      if (this.#state === "closed") return;
      if (this.#state === "closing" && code === 0) {
        this.#state = "closed";
        return;
      }
      this.#fail(new SqliteWorkerUnavailableError("SQLite worker exited unexpectedly with code " + code));
    });
  }

  get pendingRequests() {
    return this.#admittedRequests;
  }

  get state() {
    return this.#state;
  }

  async #request(method, input = {}, allowClosing = false) {
    if (this.#failure) throw this.#failure;
    if (this.#state !== "starting" && this.#state !== "ready" &&
        !(allowClosing && this.#state === "closing")) {
      throw new SqliteWorkerUnavailableError("SQLite worker is " + this.#state);
    }
    if (this.#admittedRequests >= this.#maxPending) {
      throw new SqliteWorkerQueueFullError(this.#maxPending);
    }

    // Reserve capacity before awaiting startup so calls made during worker
    // initialization are subject to the same bound as ready-state RPCs.
    this.#admittedRequests += 1;
    try {
      await this.#ready;
      if (this.#failure) throw this.#failure;
      if (this.#state !== "ready" && !(allowClosing && this.#state === "closing")) {
        throw new SqliteWorkerUnavailableError("SQLite worker is " + this.#state);
      }

      const id = this.#nextId++;
      return await new Promise((resolve, reject) => {
        this.#pending.set(id, { resolve, reject, method });
        try {
          this.#worker.postMessage({ id, method, input });
        } catch (error) {
          this.#pending.delete(id);
          reject(error);
        }
      });
    } finally {
      this.#admittedRequests -= 1;
    }
  }

  #onMessage(message) {
    if (message?.type === "ready") {
      if (this.#state === "starting") {
        this.#state = "ready";
        this.#readyResolve();
      }
      return;
    }
    const pending = this.#pending.get(message?.id);
    if (!pending) return;
    this.#pending.delete(message.id);
    if (message.ok) pending.resolve(message.result);
    else {
      const error = new Error(message.error?.message ?? "SQLite worker request failed");
      error.name = message.error?.name ?? "Error";
      pending.reject(error);
    }
  }

  #fail(error) {
    if (this.#state === "closed" || this.#state === "failed") return;
    this.#state = "failed";
    this.#failure = error;
    this.#readyReject(error);
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
  }

  acceptRun(input) { return this.#request("acceptRun", input); }
  startRun(input) { return this.#request("startRun", input); }
  finishRun(input) { return this.#request("finishRun", input); }
  diagnostics() { return this.#request("diagnostics"); }
  getRun(runId) { return this.#request("getRun", { runId }); }
  getOperationReceipt(operationId) { return this.#request("getOperationReceipt", { operationId }); }
  listMessages(sessionId) { return this.#request("listMessages", { sessionId }); }
  listEvents(runId, afterSequence = 0) { return this.#request("listEvents", { runId, afterSequence }); }

  async close() {
    if (this.#state === "closed") return;
    if (this.#state === "failed") {
      await this.terminate();
      return;
    }
    await this.#ready;
    if (this.#state !== "ready") return;
    this.#state = "closing";
    try {
      await this.#request("close", {}, true);
      this.#state = "closed";
      await this.#worker.terminate();
    } catch (error) {
      this.#fail(new SqliteWorkerUnavailableError("SQLite worker failed during shutdown", { cause: error }));
      await this.#worker.terminate();
      throw error;
    }
  }

  /** Force termination is exposed for crash/recovery tests and host emergency shutdown. */
  async terminate() {
    if (this.#state === "closed") return;
    if (!this.#termination) {
      this.#state = "failed";
      const error = new SqliteWorkerUnavailableError("SQLite worker was terminated");
      this.#failure = error;
      this.#readyReject(error);
      for (const pending of this.#pending.values()) pending.reject(error);
      this.#pending.clear();
      this.#termination = this.#worker.terminate();
    }
    await this.#termination;
  }
}

export function createOperationId() {
  return randomUUID();
}
