import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";

function runHarness(args) {
  const child = spawnSync(process.execPath, [
    "spikes/sqlite-benchmark/concurrency-v2.mjs",
    "--iterations=40",
    "--synchronous=FULL",
    ...args,
  ], { encoding: "utf8", timeout: 120_000 });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  return JSON.parse(child.stdout);
}

test("WAL contention harness runs four readers with one writer and reports busy accounting", () => {
  const result = runHarness([]);
  assert.equal(result.benchmark, "sqlite-wal-contention-v2");
  assert.equal(result.readerCount, 4);
  assert.equal(result.iterationsPerWorker, 40);
  assert.equal(result.readers.length, 4);
  assert.ok(result.readers.every((reader) => reader.rowsRead === 40));
  assert.equal(result.writer.iterations, 40);
  assert.equal(result.verified.receipts, 40);
  assert.equal(result.verified.changeLogRows, 40);
  assert.equal(result.verified.integrity, "ok");
  assert.equal(result.verified.foreignKeyViolations, 0);
  assert.ok(result.checkpoint.logFrames >= result.checkpoint.checkpointedFrames);
  assert.deepEqual(result.busy, {
    busyErrors: 0,
    busyRetries: 0,
    exhaustedRetries: 0,
    failedOperations: 0,
  });
});

test("WAL contention harness retries SQLITE_BUSY after an injected writer lock", () => {
  const result = runHarness([
    "--busy-timeout-ms=0",
    "--max-busy-retries=20",
    "--retry-base-delay-ms=5",
    "--inject-busy-ms=100",
  ]);
  assert.equal(result.busyPolicy.busyTimeoutMs, 0);
  assert.equal(result.busyPolicy.injectedLockMs, 100);
  assert.ok(result.busy.busyErrors > 0);
  assert.ok(result.busy.busyRetries > 0);
  assert.equal(result.busy.exhaustedRetries, 0);
  assert.equal(result.busy.failedOperations, 0);
  assert.equal(result.writer.busy.busyRetries, result.busy.busyRetries);
  assert.equal(result.verified.receipts, 40);
  assert.equal(result.verified.changeLogRows, 40);
});
