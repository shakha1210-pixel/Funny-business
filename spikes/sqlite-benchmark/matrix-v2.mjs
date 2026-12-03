/**
 * Repeated raw-artifact runner for the SQLite benchmark v2 mixed workload.
 * Each repetition starts a fresh node-v2 process and database.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { basename, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

function option(name, fallback) {
  const prefix = `--${name}=`;
  const value = process.argv.find((item) => item.startsWith(prefix));
  return value ? value.slice(prefix.length) : fallback;
}

const output = resolve(option("output", "benchmark-results/sqlite-v2"));
const repeats = Number(option("repeats", "5"));
const iterations = Number(option("iterations", "5000"));
const warmup = Number(option("warmup", "500"));
const seed = option("seed", "funny-business-sqlite-v2-v1");
const syncModes = option("sync", "FULL,NORMAL").split(",").map((value) => value.trim().toUpperCase());
const timeoutMs = Number(option("timeout-ms", "120000"));
if (!Number.isSafeInteger(repeats) || repeats < 1 ||
    !Number.isSafeInteger(iterations) || iterations < 1 ||
    !Number.isSafeInteger(warmup) || warmup < 0 ||
    !Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 ||
    syncModes.length === 0 || syncModes.some((mode) => !["FULL", "NORMAL"].includes(mode)) ||
    new Set(syncModes).size !== syncModes.length) {
  throw new Error("invalid matrix arguments: repeats>0, iterations>0, warmup>=0, timeout-ms>=1000, sync=FULL[,NORMAL]");
}

await mkdir(output, { recursive: true });
const runId = randomUUID();
const manifest = {
  artifactSchemaVersion: 1,
  benchmark: "sqlite-mixed-application-v1",
  runId,
  startedAt: new Date().toISOString(),
  runner: { platform: process.platform, arch: process.arch, runtime: process.version },
  configuration: { repeats, iterations, warmup, seed, syncModes, timeoutMs },
  artifacts: [],
};
const script = fileURLToPath(new URL("./node-v2.mjs", import.meta.url));
for (const synchronous of syncModes) {
  for (let repetition = 1; repetition <= repeats; repetition += 1) {
    const args = [
      script,
      `--iterations=${iterations}`,
      `--warmup=${warmup}`,
      `--seed=${seed}`,
      `--synchronous=${synchronous}`,
    ];
    const child = spawnSync(process.execPath, args, {
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (child.error || child.status !== 0) {
      throw new Error(`benchmark failed (${synchronous}, repetition ${repetition}/${repeats}): ${child.error?.message ?? child.stderr ?? child.stdout}`);
    }
    let result;
    try { result = JSON.parse(child.stdout); }
    catch (error) { throw new Error(`benchmark emitted invalid JSON (${synchronous}, repetition ${repetition}): ${error.message}`); }
    if (result.benchmark !== "sqlite-mixed-application-v1" ||
        result.synchronous !== synchronous || result.iterations !== iterations ||
        result.warmup !== warmup || result.seed !== seed) {
      throw new Error("benchmark result does not match requested matrix configuration");
    }
    const filename = `repeat-${synchronous.toLowerCase()}-${String(repetition).padStart(3, "0")}.json`;
    const artifact = {
      artifactSchemaVersion: 1,
      runId,
      repetition,
      repeats,
      capturedAt: new Date().toISOString(),
      result,
    };
    await writeFile(resolve(output, filename), JSON.stringify(artifact, null, 2) + "\n", { flag: "wx" });
    manifest.artifacts.push({ file: filename, synchronous, repetition, workloadFingerprint: result.workloadFingerprint });
    process.stdout.write(`Saved ${filename}\n`);
  }
}
manifest.completedAt = new Date().toISOString();
await writeFile(resolve(output, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
process.stdout.write(`Saved ${basename(output)} manifest: ${manifest.artifacts.length} raw repetitions\n`);
