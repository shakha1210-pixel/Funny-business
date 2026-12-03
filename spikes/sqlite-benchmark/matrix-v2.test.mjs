import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const directory = await mkdtemp(join(tmpdir(), "funny-business-sqlite-v2-matrix-"));
const runner = fileURLToPath(new URL("./matrix-v2.mjs", import.meta.url));
const summarizer = fileURLToPath(new URL("./summarize-v2.mjs", import.meta.url));

test("matrix runner stores complete raw repetitions and summarizer groups by OS and sync mode", async (t) => {
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, "raw");
  const run = spawnSync(process.execPath, [
    runner, `--output=${output}`, "--repeats=2", "--iterations=8",
    "--warmup=0", "--sync=FULL,NORMAL", "--seed=matrix-test",
  ], { encoding: "utf8", timeout: 120_000 });
  assert.equal(run.status, 0, run.stderr || run.stdout);

  const files = await readdir(output);
  const rawFiles = files.filter((name) => name.startsWith("repeat-"));
  assert.equal(rawFiles.length, 4);
  assert.ok(files.includes("manifest.json"));
  for (const filename of rawFiles) {
    const artifact = JSON.parse(await readFile(join(output, filename), "utf8"));
    assert.equal(artifact.artifactSchemaVersion, 1);
    assert.ok(artifact.runId);
    assert.ok(artifact.repetition >= 1 && artifact.repetition <= 2);
    assert.equal(artifact.result.benchmark, "sqlite-mixed-application-v1");
    assert.equal(artifact.result.iterations, 8);
    assert.equal(artifact.result.seed, "matrix-test");
    assert.equal(artifact.result.integrity.result, "ok");
    assert.equal(artifact.result.integrity.foreignKeyViolations, 0);
  }

  const manifest = JSON.parse(await readFile(join(output, "manifest.json"), "utf8"));
  assert.equal(manifest.artifacts.length, 4);
  assert.equal(manifest.configuration.repeats, 2);
  const summary = spawnSync(process.execPath, [summarizer, output, "--expected-repeats=2"], { encoding: "utf8" });
  assert.equal(summary.status, 0, summary.stderr);
  assert.match(summary.stdout, /SQLite benchmark v2 summary — 4 raw repetitions/);
  const platform = ({ win32: "windows", darwin: "macos" })[process.platform] ?? process.platform;
  assert.ok(summary.stdout.includes(`| ${platform} | ${process.version} | ${process.arch} |`));
  assert.ok(summary.stdout.includes("| FULL | node:sqlite DatabaseSync | 2 |"));
  assert.ok(summary.stdout.includes("| NORMAL | node:sqlite DatabaseSync | 2 |"));
});

test("v2 summarizer rejects incomplete repetition groups", async (t) => {
  const output = join(directory, "incomplete");
  t.after(() => rm(output, { recursive: true, force: true }));
  const run = spawnSync(process.execPath, [
    runner, `--output=${output}`, "--repeats=1", "--iterations=5",
    "--warmup=0", "--sync=FULL",
  ], { encoding: "utf8", timeout: 120_000 });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const summary = spawnSync(process.execPath, [summarizer, output, "--expected-repeats=3"], { encoding: "utf8" });
  assert.equal(summary.status, 2);
  assert.match(summary.stderr, /do not have the expected repetition count/);
});


test("v2 summarizer rejects duplicate repetition indexes instead of inflating sample counts", async (t) => {
  const output = join(directory, "duplicates");
  t.after(() => rm(output, { recursive: true, force: true }));
  const run = spawnSync(process.execPath, [
    runner, `--output=${output}`, "--repeats=1", "--iterations=5",
    "--warmup=0", "--sync=FULL",
  ], { encoding: "utf8", timeout: 120_000 });
  assert.equal(run.status, 0, run.stderr || run.stdout);

  const original = JSON.parse(await readFile(join(output, "repeat-full-001.json"), "utf8"));
  await import("node:fs/promises").then(({ writeFile }) =>
    writeFile(join(output, "repeat-full-duplicate.json"), JSON.stringify(original))
  );
  const summary = spawnSync(process.execPath, [summarizer, output, "--expected-repeats=1"], { encoding: "utf8" });
  assert.notEqual(summary.status, 0);
  assert.match(summary.stderr, /Duplicate repetition 1/);
});
