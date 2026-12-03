import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const schema = await readFile(new URL("./schema-v2.sql", import.meta.url), "utf8");

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "funny-business-sqlite-recovery-v2-"));
  const filename = join(directory, "recovery.sqlite");
  const db = new DatabaseSync(filename);
  db.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
  db.exec(schema);
  db.prepare(
    "INSERT INTO workspaces(id,canonical_path,title,created_at,updated_at) VALUES (?,?,?,?,?)",
  ).run("workspace-0", "/benchmark/workspace-0", "Original title", 1, 1);
  db.prepare(
    "INSERT INTO sessions(id,cwd,title,created_at,updated_at,status) VALUES (?,?,?,?,?,?)",
  ).run("session-0", "/benchmark/workspace-0", "Session 0", 1, 1, "active");
  db.prepare(
    "INSERT INTO workspace_sessions(workspace_id,session_id,attached_at) VALUES (?,?,?)",
  ).run("workspace-0", "session-0", 1);
  t.after(async () => {
    try { db.close(); } catch {}
    await rm(directory, { recursive: true, force: true });
  });
  return { filename, db };
}

function applyWorkspaceRename(db, { operationId, title, entityId = "workspace-0" }, commit = () => db.exec("COMMIT")) {
  const prior = db.prepare(
    "SELECT operation_kind,session_id,entity_id,change_sequence FROM operation_receipts WHERE operation_id=?",
  ).get(operationId);
  if (prior) {
    if (prior.operation_kind !== "workspace.rename" || prior.session_id !== null ||
        prior.entity_id !== entityId) {
      throw new Error("idempotency key reused with a different operation payload");
    }
    return { replayed: true, changeSequence: prior.change_sequence };
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    const now = 1_800_000_000_000;
    const updated = db.prepare(
      "UPDATE workspaces SET title=?,updated_at=? WHERE id=?",
    ).run(title, now, entityId);
    if (Number(updated.changes) !== 1) throw new Error("workspace rename target missing");
    const change = db.prepare(
      "INSERT INTO change_log(operation_id,event_type,entity_type,entity_id,created_at) VALUES (?,?,?,?,?)",
    ).run(operationId, "workspace.renamed", "workspace", entityId, now);
    const sequence = Number(change.lastInsertRowid);
    db.prepare(
      "INSERT INTO operation_receipts(operation_id,operation_kind,session_id,entity_id,change_sequence,created_at) VALUES (?,?,?,?,?,?)",
    ).run(operationId, "workspace.rename", null, entityId, sequence, now);
    commit();
    return { replayed: false, changeSequence: sequence };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  }
}

function childCrashSource(filename, { afterCommit }) {
  return `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(${JSON.stringify(filename)});
    db.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
    db.prepare("UPDATE workspaces SET title=?,updated_at=? WHERE id=?")
      .run("Crash test title", 1800000000000, "workspace-0");
    const change = db.prepare(
      "INSERT INTO change_log(operation_id,event_type,entity_type,entity_id,created_at) VALUES (?,?,?,?,?)"
    ).run("op-process-crash", "workspace.renamed", "workspace", "workspace-0", 1800000000000);
    db.prepare(
      "INSERT INTO operation_receipts(operation_id,operation_kind,session_id,entity_id,change_sequence,created_at) VALUES (?,?,?,?,?,?)"
    ).run("op-process-crash", "workspace.rename", null, "workspace-0", Number(change.lastInsertRowid), 1800000000000);
    ${afterCommit ? 'db.exec("COMMIT"); process.exit(72);' : 'process.exit(71);'}
  `;
}

function runCrashChild(filename, afterCommit) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", childCrashSource(filename, { afterCommit })], {
    encoding: "utf8",
    timeout: 30_000,
  });
}

test("process death before COMMIT rolls back the v2 Workspace mutation and receipt", async (t) => {
  const { filename, db } = await fixture(t);
  db.close();

  const child = runCrashChild(filename, false);
  assert.equal(child.status, 71, child.stderr);

  const recovered = new DatabaseSync(filename);
  try {
    recovered.exec("PRAGMA foreign_keys=ON;");
    assert.equal(recovered.prepare("SELECT title FROM workspaces WHERE id=?").get("workspace-0").title, "Original title");
    assert.equal(recovered.prepare("SELECT count(*) AS n FROM change_log").get().n, 0);
    assert.equal(recovered.prepare("SELECT count(*) AS n FROM operation_receipts").get().n, 0);
    assert.equal(recovered.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.equal(recovered.prepare("PRAGMA foreign_key_check").all().length, 0);
  } finally {
    recovered.close();
  }
});

test("process death after COMMIT preserves the v2 receipt and replay is idempotent", async (t) => {
  const { filename, db } = await fixture(t);
  db.close();

  const child = runCrashChild(filename, true);
  assert.equal(child.status, 72, child.stderr);

  const recovered = new DatabaseSync(filename);
  try {
    recovered.exec("PRAGMA foreign_keys=ON;");
    const receipt = recovered.prepare(
      "SELECT operation_kind,session_id,entity_id,change_sequence FROM operation_receipts WHERE operation_id=?",
    ).get("op-process-crash");
    assert.equal(receipt.operation_kind, "workspace.rename");
    assert.equal(receipt.session_id, null);
    assert.equal(receipt.entity_id, "workspace-0");
    assert.equal(recovered.prepare("SELECT count(*) AS n FROM change_log").get().n, 1);
    assert.equal(recovered.prepare("SELECT title FROM workspaces WHERE id=?").get("workspace-0").title, "Crash test title");

    const replay = applyWorkspaceRename(recovered, {
      operationId: "op-process-crash",
      title: "Crash test title",
    });
    assert.deepEqual(replay, { replayed: true, changeSequence: receipt.change_sequence });
    assert.equal(recovered.prepare("SELECT count(*) AS n FROM operation_receipts").get().n, 1);
    assert.equal(recovered.prepare("SELECT count(*) AS n FROM change_log").get().n, 1);
    assert.equal(recovered.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.equal(recovered.prepare("PRAGMA foreign_key_check").all().length, 0);
  } finally {
    recovered.close();
  }
});

test("ambiguous COMMIT acknowledgement is resolved from the v2 receipt after reopen", async (t) => {
  const { filename, db } = await fixture(t);
  const input = { operationId: "op-lost-ack", title: "Committed despite lost acknowledgement" };

  assert.throws(() => applyWorkspaceRename(db, input, () => {
    db.exec("COMMIT");
    throw new Error("simulated lost COMMIT acknowledgement");
  }), /lost COMMIT acknowledgement/);
  db.close();

  const recovered = new DatabaseSync(filename);
  try {
    recovered.exec("PRAGMA foreign_keys=ON;");
    const replay = applyWorkspaceRename(recovered, input);
    assert.equal(replay.replayed, true);
    assert.equal(recovered.prepare("SELECT count(*) AS n FROM operation_receipts").get().n, 1);
    assert.equal(recovered.prepare("SELECT count(*) AS n FROM change_log").get().n, 1);
    assert.equal(
      recovered.prepare("SELECT title FROM workspaces WHERE id=?").get("workspace-0").title,
      input.title,
    );
  } finally {
    recovered.close();
  }
});

test("reusing a v2 operation receipt for a different entity is rejected", async (t) => {
  const { db } = await fixture(t);
  applyWorkspaceRename(db, { operationId: "op-payload-conflict", title: "First title" });
  assert.throws(() => applyWorkspaceRename(db, {
    operationId: "op-payload-conflict",
    title: "Different title",
    entityId: "workspace-other",
  }), /different operation payload/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM operation_receipts").get().n, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM change_log").get().n, 1);
});
