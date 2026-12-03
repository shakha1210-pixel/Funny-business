import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";

test("WAL contention harness runs four readers with one writer and preserves receipts", () => {
  const child = spawnSync(process.execPath, [
    "spikes/sqlite-benchmark/concurrency-v2.mjs",
    "--iterations=40",
    "--synchronous=FULL",
  ], { encoding: "utf8", timeout: 120_000 });

  assert.equal(child.status, 0, child.stderr || child.stdout);
  const result = JSON.parse(child.stdout);
  assert.equal(result.benchmark, "sqlite-wal-contention-v1");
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
});
