/**
 * Benchmark-only WAL contention probe: four reader connections, one writer.
 * Not a production persistence adapter.
 */
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? Number(sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)].toFixed(3)) : 0;
}

function isSqliteBusy(error) {
  if (Number.isInteger(error?.errcode) && (error.errcode & 0xff) === 5) return true;
  if (error?.code === "SQLITE_BUSY" || error?.code === "ERR_SQLITE_BUSY") return true;
  return /database is (locked|busy)/i.test(String(error?.message ?? ""));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withBusyRetry(operation, policy, stats) {
  let retries = 0;
  for (;;) {
    try {
      return await operation();
    } catch (error) {
      if (!isSqliteBusy(error)) {
        stats.failedOperations += 1;
        throw error;
      }
      stats.busyErrors += 1;
      if (retries >= policy.maxBusyRetries) {
        stats.exhaustedRetries += 1;
        stats.failedOperations += 1;
        throw error;
      }
      retries += 1;
      stats.busyRetries += 1;
      await sleep(Math.min(policy.retryBaseDelayMs * (2 ** (retries - 1)), 250));
    }
  }
}

async function runWorker() {
  const { filename, role, iterations, synchronous, busyTimeoutMs, maxBusyRetries, retryBaseDelayMs } = workerData;
  const db = new DatabaseSync(filename);
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=${busyTimeoutMs}; PRAGMA synchronous=${synchronous};`);
  const read = db.prepare("SELECT w.title, s.status FROM workspaces w JOIN sessions s ON s.id=? WHERE w.id=?");
  const update = db.prepare("UPDATE workspaces SET title=?, updated_at=? WHERE id=?");
  const change = db.prepare("INSERT INTO change_log(operation_id,event_type,entity_type,entity_id,created_at) VALUES (?,'workspace.renamed','workspace',?,?)");
  const receipt = db.prepare("INSERT INTO operation_receipts(operation_id,operation_kind,session_id,entity_id,change_sequence,created_at) VALUES (?,'workspace.rename',NULL,?,?,?)");
  const policy = { maxBusyRetries, retryBaseDelayMs };
  const stats = { busyErrors: 0, busyRetries: 0, exhaustedRetries: 0, failedOperations: 0 };
  parentPort.postMessage({ type: "ready" });
  await new Promise((resolve) => parentPort.once("message", resolve));
  const samples = [];
  let rowsRead = 0;
  for (let i = 0; i < iterations; i += 1) {
    const started = performance.now();
    if (role === "reader") {
      await withBusyRetry(() => {
        if (!read.get("session-0", "workspace-0")) throw new Error("seed row missing");
        rowsRead += 1;
      }, policy, stats);
    } else {
      const now = 1_800_000_000_000 + i;
      const id = "contention-op-" + i;
      await withBusyRetry(() => {
        db.exec("BEGIN IMMEDIATE");
        try {
          if (Number(update.run("Workspace " + i, now, "workspace-0").changes) !== 1) throw new Error("writer target missing");
          const result = change.run(id, "workspace-0", now);
          receipt.run(id, "workspace-0", Number(result.lastInsertRowid), now);
          db.exec("COMMIT");
        } catch (error) {
          try { db.exec("ROLLBACK"); } catch {}
          throw error;
        }
      }, policy, stats);
    }
    samples.push(performance.now() - started);
  }
  db.close();
  parentPort.postMessage({
    type: "done", role, iterations, rowsRead, busy: stats,
    latencyMs: { p50: percentile(samples, 0.5), p95: percentile(samples, 0.95), p99: percentile(samples, 0.99) },
  });
  parentPort.close();
}

async function main() {
  const arg = (name, fallback) => process.argv.find((x) => x.startsWith(`--${name}=`))?.split("=")[1] ?? fallback;
  const iterations = Number(arg("iterations", 250));
  const synchronous = String(arg("synchronous", "FULL")).toUpperCase();
  const busyTimeoutMs = Number(arg("busy-timeout-ms", 10_000));
  const maxBusyRetries = Number(arg("max-busy-retries", 3));
  const retryBaseDelayMs = Number(arg("retry-base-delay-ms", 5));
  const injectBusyMs = Number(arg("inject-busy-ms", 0));
  if (!Number.isSafeInteger(iterations) || iterations < 1 ||
      !["FULL", "NORMAL"].includes(synchronous) ||
      !Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0 ||
      !Number.isSafeInteger(maxBusyRetries) || maxBusyRetries < 0 ||
      !Number.isSafeInteger(retryBaseDelayMs) || retryBaseDelayMs < 1 ||
      !Number.isSafeInteger(injectBusyMs) || injectBusyMs < 0) {
    throw new Error("invalid arguments: iterations>0, synchronous=FULL|NORMAL, busy-timeout-ms>=0, max-busy-retries>=0, retry-base-delay-ms>=1, inject-busy-ms>=0");
  }
  const directory = await mkdtemp(join(tmpdir(), "funny-business-sqlite-contention-"));
  const filename = join(directory, "contention.sqlite");
  const db = new DatabaseSync(filename);
  const workers = [];
  let injectedLockHeld = false;
  try {
    db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=${busyTimeoutMs}; PRAGMA journal_mode=WAL; PRAGMA synchronous=${synchronous};`);
    db.exec(await readFile(new URL("./schema-v2.sql", import.meta.url), "utf8"));
    db.prepare("INSERT INTO workspaces(id,canonical_path,title,created_at,updated_at) VALUES ('workspace-0','/benchmark/workspace-0','Workspace 0',1,1)").run();
    db.prepare("INSERT INTO sessions(id,cwd,title,created_at,updated_at,status) VALUES ('session-0','/benchmark/workspace-0','Session 0',1,1,'active')").run();
    db.prepare("INSERT INTO workspace_sessions(workspace_id,session_id,attached_at) VALUES ('workspace-0','session-0',1)").run();

    const roles = ["reader", "reader", "reader", "reader", "writer"];
    const results = [];
    let readyCount = 0;
    let resolveReady;
    let rejectReady;
    const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    for (const role of roles) {
      const worker = new Worker(new URL(import.meta.url), {
        workerData: { filename, role, iterations, synchronous, busyTimeoutMs, maxBusyRetries, retryBaseDelayMs },
      });
      workers.push(worker);
      worker.on("message", (message) => {
        if (message.type === "ready" && ++readyCount === roles.length) resolveReady();
        else if (message.type === "done") results.push(message);
      });
      worker.on("error", rejectReady);
    }
    await ready;
    // Attach lifecycle listeners before releasing the start barrier: a fast worker
    // may finish while the injected lock is still being held by the parent.
    const completions = workers.map((worker) => new Promise((resolve, reject) => {
      worker.once("error", reject);
      worker.once("exit", (code) => code === 0 ? resolve() : reject(new Error("worker exit " + code)));
    }));
    if (injectBusyMs > 0) {
      db.exec("BEGIN IMMEDIATE");
      injectedLockHeld = true;
    }
    const started = performance.now();
    for (const worker of workers) worker.postMessage({ type: "start" });
    if (injectBusyMs > 0) {
      await sleep(injectBusyMs);
      db.exec("COMMIT");
      injectedLockHeld = false;
    }
    await Promise.all(completions);
    const elapsedMs = performance.now() - started;
    const receipts = Number(db.prepare("SELECT count(*) AS count FROM operation_receipts").get().count);
    const changes = Number(db.prepare("SELECT count(*) AS count FROM change_log").get().count);
    const integrity = db.prepare("PRAGMA integrity_check").get().integrity_check;
    const foreignKeys = db.prepare("PRAGMA foreign_key_check").all();
    const checkpoint = db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
    const readers = results.filter((x) => x.role === "reader");
    const writer = results.find((x) => x.role === "writer");
    const busy = results.reduce((total, result) => ({
      busyErrors: total.busyErrors + result.busy.busyErrors,
      busyRetries: total.busyRetries + result.busy.busyRetries,
      exhaustedRetries: total.exhaustedRetries + result.busy.exhaustedRetries,
      failedOperations: total.failedOperations + result.busy.failedOperations,
    }), { busyErrors: 0, busyRetries: 0, exhaustedRetries: 0, failedOperations: 0 });
    if (results.length !== 5 || readers.length !== 4 || !writer ||
        readers.some((x) => x.rowsRead !== iterations) || writer.iterations !== iterations ||
        receipts !== iterations || changes !== iterations || integrity !== "ok" || foreignKeys.length ||
        busy.exhaustedRetries !== 0 || busy.failedOperations !== 0) {
      throw new Error("WAL contention correctness validation failed");
    }
    console.log(JSON.stringify({
      benchmark: "sqlite-wal-contention-v2", adapter: "node:sqlite DatabaseSync",
      runtime: process.version, platform: process.platform, arch: process.arch,
      journal: "WAL", synchronous, readerCount: 4, iterationsPerWorker: iterations,
      busyPolicy: { busyTimeoutMs, maxBusyRetries, retryBaseDelayMs, injectedLockMs: injectBusyMs },
      busy, elapsedMs: Number(elapsedMs.toFixed(3)),
      readers: readers.map(({ rowsRead, latencyMs, busy: readerBusy }) => ({ rowsRead, latencyMs, busy: readerBusy })),
      writer: { iterations: writer.iterations, latencyMs: writer.latencyMs, busy: writer.busy },
      verified: { receipts, changeLogRows: changes, integrity, foreignKeyViolations: foreignKeys.length },
      checkpoint: { busy: checkpoint.busy, logFrames: checkpoint.log, checkpointedFrames: checkpoint.checkpointed },
    }));
  } finally {
    if (injectedLockHeld) { try { db.exec("ROLLBACK"); } catch {} }
    for (const worker of workers) { try { await worker.terminate(); } catch {} }
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
}

if (isMainThread) await main();
else await runWorker();
