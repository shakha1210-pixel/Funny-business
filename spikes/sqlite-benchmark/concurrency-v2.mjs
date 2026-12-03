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

async function runWorker() {
  const { filename, role, iterations, synchronous } = workerData;
  const db = new DatabaseSync(filename);
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=${synchronous};`);
  const read = db.prepare("SELECT w.title, s.status FROM workspaces w JOIN sessions s ON s.id=? WHERE w.id=?");
  const update = db.prepare("UPDATE workspaces SET title=?, updated_at=? WHERE id=?");
  const change = db.prepare("INSERT INTO change_log(operation_id,event_type,entity_type,entity_id,created_at) VALUES (?,'workspace.renamed','workspace',?,?)");
  const receipt = db.prepare("INSERT INTO operation_receipts(operation_id,operation_kind,session_id,entity_id,change_sequence,created_at) VALUES (?,'workspace.rename',NULL,?,?,?)");
  parentPort.postMessage({ type: "ready" });
  await new Promise((resolve) => parentPort.once("message", resolve));
  const samples = [];
  let rowsRead = 0;
  for (let i = 0; i < iterations; i += 1) {
    const started = performance.now();
    if (role === "reader") {
      if (!read.get("session-0", "workspace-0")) throw new Error("seed row missing");
      rowsRead += 1;
    } else {
      const now = 1_800_000_000_000 + i;
      const id = "contention-op-" + i;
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
    }
    samples.push(performance.now() - started);
  }
  db.close();
  parentPort.postMessage({
    type: "done", role, iterations, rowsRead,
    latencyMs: { p50: percentile(samples, 0.5), p95: percentile(samples, 0.95), p99: percentile(samples, 0.99) },
  });
  parentPort.close();
}

async function main() {
  const iterations = Number(process.argv.find((x) => x.startsWith("--iterations="))?.split("=")[1] ?? 250);
  const synchronous = (process.argv.find((x) => x.startsWith("--synchronous="))?.split("=")[1] ?? "FULL").toUpperCase();
  if (!Number.isSafeInteger(iterations) || iterations < 1 || !["FULL", "NORMAL"].includes(synchronous)) {
    throw new Error("iterations must be positive and synchronous must be FULL|NORMAL");
  }
  const directory = await mkdtemp(join(tmpdir(), "funny-business-sqlite-contention-"));
  const filename = join(directory, "contention.sqlite");
  const db = new DatabaseSync(filename);
  const workers = [];
  try {
    db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=${synchronous};`);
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
      const worker = new Worker(new URL(import.meta.url), { workerData: { filename, role, iterations, synchronous } });
      workers.push(worker);
      worker.on("message", (message) => {
        if (message.type === "ready" && ++readyCount === roles.length) resolveReady();
        else if (message.type === "done") results.push(message);
        else if (message.type === "error") rejectReady(new Error(message.message));
      });
      worker.on("error", rejectReady);
    }
    await ready;
    const started = performance.now();
    for (const worker of workers) worker.postMessage({ type: "start" });
    await Promise.all(workers.map((worker) => new Promise((resolve, reject) => {
      worker.once("error", reject);
      worker.once("exit", (code) => code === 0 ? resolve() : reject(new Error("worker exit " + code)));
    })));
    const elapsedMs = performance.now() - started;
    const receipts = Number(db.prepare("SELECT count(*) AS count FROM operation_receipts").get().count);
    const changes = Number(db.prepare("SELECT count(*) AS count FROM change_log").get().count);
    const integrity = db.prepare("PRAGMA integrity_check").get().integrity_check;
    const foreignKeys = db.prepare("PRAGMA foreign_key_check").all();
    const checkpoint = db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
    const readers = results.filter((x) => x.role === "reader");
    const writer = results.find((x) => x.role === "writer");
    if (results.length !== 5 || readers.length !== 4 || !writer ||
        readers.some((x) => x.rowsRead !== iterations) || writer.iterations !== iterations ||
        receipts !== iterations || changes !== iterations || integrity !== "ok" || foreignKeys.length) {
      throw new Error("WAL contention correctness validation failed");
    }
    console.log(JSON.stringify({
      benchmark: "sqlite-wal-contention-v1", adapter: "node:sqlite DatabaseSync",
      runtime: process.version, platform: process.platform, arch: process.arch,
      journal: "WAL", synchronous, readerCount: 4, iterationsPerWorker: iterations,
      elapsedMs: Number(elapsedMs.toFixed(3)),
      readers: readers.map(({ rowsRead, latencyMs }) => ({ rowsRead, latencyMs })),
      writer: { iterations: writer.iterations, latencyMs: writer.latencyMs },
      verified: { receipts, changeLogRows: changes, integrity, foreignKeyViolations: foreignKeys.length },
      checkpoint: { busy: checkpoint.busy, logFrames: checkpoint.log, checkpointedFrames: checkpoint.checkpointed },
    }));
  } finally {
    for (const worker of workers) { try { await worker.terminate(); } catch {} }
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
}

if (isMainThread) await main();
else await runWorker();
