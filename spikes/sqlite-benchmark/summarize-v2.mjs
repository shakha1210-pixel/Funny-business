import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";

function option(name, fallback) {
  const prefix = `--${name}=`;
  const value = process.argv.find((item) => item.startsWith(prefix));
  return value ? value.slice(prefix.length) : fallback;
}
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
function range(values) {
  return values.length ? [Math.min(...values), Math.max(...values)] : null;
}
function normalizePlatform(value) {
  return ({ win32: "windows", darwin: "macos" })[value] ?? value;
}
async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await walk(path));
    else if (entry.isFile() && /^repeat-.*\\.json$/i.test(entry.name)) files.push(path);
  }
  return files;
}

const root = process.argv[2] ?? "benchmark-results/sqlite-v2";
const expectedRepeats = Number(option("expected-repeats", "5"));
if (!Number.isSafeInteger(expectedRepeats) || expectedRepeats < 1) {
  throw new Error("--expected-repeats must be a positive integer");
}
const files = await walk(root);
if (!files.length) throw new Error(`No repeat-*.json raw artifacts found under ${root}`);
const groups = new Map();
for (const file of files) {
  let artifact;
  try { artifact = JSON.parse(await readFile(file, "utf8")); }
  catch (error) { throw new Error(`Invalid JSON in ${relative(root, file)}: ${error.message}`); }
  const result = artifact.result;
  if (artifact.artifactSchemaVersion !== 1 || !artifact.runId ||
      !Number.isSafeInteger(artifact.repetition) || artifact.repetition < 1 ||
      !Number.isSafeInteger(artifact.repeats) || artifact.repeats < 1 ||
      artifact.repetition > artifact.repeats ||
      result?.benchmark !== "sqlite-mixed-application-v1" ||
      typeof result.runtime !== "string" || typeof result.arch !== "string" ||
      (!result.dataset || typeof result.dataset !== "object") || typeof result.workloadFingerprint !== "string" ||
      !Number.isFinite(result.operationsPerSecond) || result.operationsPerSecond <= 0 ||
      !Number.isFinite(result.totalMs) || result.totalMs <= 0 ||
      !Number.isFinite(result.latencyMs?.operation?.p50) ||
      !Number.isFinite(result.latencyMs?.operation?.p95) ||
      !Number.isFinite(result.latencyMs?.operation?.p99) ||
      result.integrity?.result !== "ok" ||
      result.integrity?.foreignKeyViolations !== 0) {
    throw new Error(`Unexpected or incomplete v2 benchmark artifact: ${relative(root, file)}`);
  }
  const platform = normalizePlatform(result.platform);
  const datasetKey = JSON.stringify(result.dataset);
  const key = JSON.stringify([
    platform, result.runtime, result.arch, datasetKey,
    result.synchronous, result.adapter, result.workloadFingerprint,
  ]);
  const samples = groups.get(key) ?? [];
  if (samples.some((sample) => sample.repetition === artifact.repetition)) {
    throw new Error(`Duplicate repetition ${artifact.repetition} in group ${key}: ${relative(root, file)}`);
  }
  if (samples.some((sample) => sample.runId !== artifact.runId || sample.repeats !== artifact.repeats)) {
    throw new Error(`Mixed run metadata in group ${key}: ${relative(root, file)}`);
  }
  samples.push({
    ...result,
    repetition: artifact.repetition,
    repeats: artifact.repeats,
    runId: artifact.runId,
    source: relative(root, file),
  });
  groups.set(key, samples);
}
let incomplete = 0;
console.log(`SQLite benchmark v2 summary — ${files.length} raw repetitions`);
console.log(`Expected repetitions per OS/runtime/arch/dataset/sync/adapter/workload group: ${expectedRepeats}`);
console.log("");
console.log("| OS | Node | Arch | Dataset | Sync | Adapter | Runs | Median ops/s (min–max) | Median op p50 ms | Median op p95 ms | Median op p99 ms | Median total ms |");
console.log("|---|---|---|---|---|---|---:|---:|---:|---:|---:|---:|");
for (const [key, samples] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
  const [platform, runtime, arch, dataset, synchronous, adapter] = JSON.parse(key);
  const throughput = samples.map((sample) => sample.operationsPerSecond);
  const p50 = samples.map((sample) => sample.latencyMs.operation.p50);
  const p95 = samples.map((sample) => sample.latencyMs.operation.p95);
  const p99 = samples.map((sample) => sample.latencyMs.operation.p99);
  const total = samples.map((sample) => sample.totalMs);
  const span = range(throughput);
  const count = samples.length === expectedRepeats ? String(samples.length) : `**${samples.length}** (expected ${expectedRepeats})`;
  if (samples.length !== expectedRepeats ||
      samples.some((sample) => sample.repeats !== expectedRepeats)) incomplete += 1;
  console.log(`| ${platform} | ${runtime} | ${arch} | ${dataset} | ${synchronous} | ${adapter} | ${count} | ${median(throughput).toFixed(1)} (${span[0].toFixed(1)}–${span[1].toFixed(1)}) | ${median(p50).toFixed(4)} | ${median(p95).toFixed(4)} | ${median(p99).toFixed(4)} | ${median(total).toFixed(3)} |`);
}
console.log("");
console.log("Each JSON file preserves the complete per-run result plus run ID, repetition index, and capture timestamp. Groups keep OS, Node runtime, architecture, dataset, sync mode, adapter, and workload fingerprint separate. Hosted CI measurements are noisy smoke evidence, not physical-device performance claims.");
if (incomplete) {
  console.error(`Warning: ${incomplete} group(s) do not have the expected repetition count.`);
  process.exitCode = 2;
}
