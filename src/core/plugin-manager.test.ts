import assert from "node:assert/strict";
import test from "node:test";
import { createServiceKey, type PluginContext } from "./plugin.js";
import { PluginManager } from "./plugin-manager.js";

test("mounts plugins and exposes typed services", async () => {
  const manager = new PluginManager();
  const counter = createServiceKey<number>("counter");

  await manager.mount({
    id: "counter-provider",
    version: "0.1.0",
    setup(context) {
      context.services.provide(counter, 42);
    },
  });

  await manager.mount({
    id: "counter-consumer",
    version: "0.1.0",
    dependencies: ["counter-provider"],
    setup(context) {
      assert.equal(context.services.get(counter), 42);
    },
  });

  assert.deepEqual(manager.list().map((plugin) => plugin.id), [
    "counter-provider",
    "counter-consumer",
  ]);
  await manager.shutdown();
});

test("rolls back registered services when setup fails", async () => {
  const manager = new PluginManager();
  const service = createServiceKey<string>("temporary");

  await assert.rejects(
    manager.mount({
      id: "broken-plugin",
      version: "0.1.0",
      setup(context) {
        context.services.provide(service, "temporary");
        throw new Error("setup failed");
      },
    }),
    /setup failed/,
  );

  await manager.mount({
    id: "recovery-plugin",
    version: "0.1.0",
    setup(context) {
      context.services.provide(service, "recovered");
    },
  });

  assert.equal(manager.list().length, 1);
  await manager.shutdown();
});

test("does not unmount a dependency while a dependent is active", async () => {
  const manager = new PluginManager();
  await manager.mount({ id: "base", version: "1.0.0", setup: () => undefined });
  await manager.mount({
    id: "feature",
    version: "1.0.0",
    dependencies: ["base"],
    setup: () => undefined,
  });

  await assert.rejects(manager.unmount("base"), /active dependents/);
  await manager.shutdown();
  assert.equal(manager.list().length, 0);
});


test("serializes concurrent mounts with the same plugin id", async () => {
  const manager = new PluginManager();
  let setupCount = 0;
  let releaseSetup!: () => void;
  const gate = new Promise<void>((resolve) => { releaseSetup = resolve; });

  const first = manager.mount({
    id: "same-id",
    version: "1.0.0",
    async setup() {
      setupCount += 1;
      await gate;
    },
  });
  const second = manager.mount({
    id: "same-id",
    version: "1.0.0",
    setup() { setupCount += 1; },
  });

  releaseSetup();
  await first;
  await assert.rejects(second, /already mounted/);
  assert.equal(setupCount, 1);
  await manager.shutdown();
});

test("keeps a plugin visible when disposal fails and retries failed cleanup", async () => {
  const manager = new PluginManager();
  let attempts = 0;
  await manager.mount({
    id: "flaky-disposer",
    version: "1.0.0",
    setup() {
      return () => {
        attempts += 1;
        if (attempts === 1) throw new Error("temporary cleanup failure");
      };
    },
  });

  await assert.rejects(manager.shutdown(), /failed to stop/);
  assert.deepEqual(manager.list().map((plugin) => plugin.id), ["flaky-disposer"]);
  assert.equal(attempts, 1);

  await manager.shutdown();
  assert.equal(manager.list().length, 0);
  assert.equal(attempts, 2);
  await assert.rejects(
    manager.mount({ id: "too-late", version: "1.0.0", setup: () => undefined }),
    /shutting down/,
  );
});

test("does not dispose a plugin twice when concurrent unmounts race", async () => {
  const manager = new PluginManager();
  let disposeCount = 0;
  await manager.mount({
    id: "once",
    version: "1.0.0",
    setup() {
      return async () => {
        await Promise.resolve();
        disposeCount += 1;
      };
    },
  });

  await Promise.all([manager.unmount("once"), manager.unmount("once")]);
  assert.equal(disposeCount, 1);
  assert.equal(manager.list().length, 0);
});

test("shutdown reports blocked dependencies without misdiagnosing a cycle", async () => {
  const manager = new PluginManager();
  let dependentDisposeAttempts = 0;
  let independentDisposed = false;

  await manager.mount({
    id: "base",
    version: "1.0.0",
    setup: () => undefined,
  });
  await manager.mount({
    id: "dependent",
    version: "1.0.0",
    dependencies: ["base"],
    setup() {
      return () => {
        dependentDisposeAttempts += 1;
        if (dependentDisposeAttempts === 1) {
          throw new Error("temporary dependent cleanup failure");
        }
      };
    },
  });
  await manager.mount({
    id: "independent",
    version: "1.0.0",
    setup() {
      return () => {
        independentDisposed = true;
      };
    },
  });

  await assert.rejects(manager.shutdown(), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.message, /failed to stop/);
    assert.doesNotMatch(error.message, /dependency cycle/i);
    return true;
  });

  assert.equal(independentDisposed, true);
  assert.deepEqual(
    manager.list().map((plugin) => plugin.id).sort(),
    ["base", "dependent"],
  );
  assert.equal(dependentDisposeAttempts, 1);

  await manager.shutdown();
  assert.equal(manager.list().length, 0);
  assert.equal(dependentDisposeAttempts, 2);
});



test("rolls back deferred setup resources in reverse registration order", async () => {
  const manager = new PluginManager();
  const calls: string[] = [];

  await assert.rejects(
    manager.mount({
      id: "deferred-rollback",
      version: "1.0.0",
      setup(context) {
        context.defer(() => { calls.push("first"); });
        context.defer(() => { calls.push("second"); });
        throw new Error("setup interrupted");
      },
    }),
    /setup interrupted/,
  );

  assert.deepEqual(calls, ["second", "first"]);
  assert.equal(manager.list().length, 0);
  assert.deepEqual(manager.listPendingCleanup(), []);
});

test("retains only failed setup cleanup steps and retries them", async () => {
  const manager = new PluginManager();
  const calls: string[] = [];
  let secondAttempts = 0;

  await assert.rejects(
    manager.mount({
      id: "retry-rollback",
      version: "1.0.0",
      setup(context) {
        context.defer(() => { calls.push("first"); });
        context.defer(() => {
          calls.push("second");
          secondAttempts += 1;
          if (secondAttempts === 1) throw new Error("second cleanup failed");
        });
        throw new Error("setup failed");
      },
    }),
    /setup and rollback failed/,
  );

  assert.deepEqual(calls, ["second", "first"]);
  assert.equal(manager.list().length, 0);
  assert.deepEqual(manager.listPendingCleanup().map((item) => item.id), ["retry-rollback"]);
  assert.match(manager.listPendingCleanup()[0]!.setupError, /setup failed/);
  assert.match(manager.listPendingCleanup()[0]!.latestCleanupError, /second cleanup failed/);

  await manager.retryPendingCleanup("retry-rollback");
  assert.deepEqual(calls, ["second", "first", "second"]);
  assert.deepEqual(manager.listPendingCleanup(), []);

  await manager.mount({
    id: "retry-rollback",
    version: "1.0.0",
    setup: () => undefined,
  });
  await manager.shutdown();
});

test("closes deferred registration when setup settles", async () => {
  const manager = new PluginManager();
  let retainedContext: PluginContext | undefined;

  await manager.mount({
    id: "closed-context",
    version: "1.0.0",
    setup(context) {
      retainedContext = context;
    },
  });

  assert.throws(
    () => retainedContext!.defer(() => undefined),
    /registration is no longer active/,
  );
  assert.throws(
    () => retainedContext!.services.provide(createServiceKey("late-service"), "late"),
    /context is no longer active/,
  );
  await manager.shutdown();
});

test("setup-returned disposer runs before deferred cleanup", async () => {
  const manager = new PluginManager();
  const calls: string[] = [];

  await manager.mount({
    id: "cleanup-order",
    version: "1.0.0",
    setup(context) {
      context.defer(() => { calls.push("first"); });
      context.defer(() => { calls.push("second"); });
      return () => { calls.push("returned"); };
    },
  });

  await manager.shutdown();
  assert.deepEqual(calls, ["returned", "second", "first"]);
});

test("pending cleanup reserves its id and pins declared dependencies", async () => {
  const manager = new PluginManager();
  await manager.mount({ id: "pinned-base", version: "1.0.0", setup: () => undefined });
  let cleanupAttempts = 0;

  await assert.rejects(
    manager.mount({
      id: "pending-dependent",
      version: "1.0.0",
      dependencies: ["pinned-base"],
      setup(context) {
        context.defer(() => {
          cleanupAttempts += 1;
          if (cleanupAttempts === 1) throw new Error("retry me");
        });
        throw new Error("setup failed");
      },
    }),
    /setup and rollback failed/,
  );

  assert.deepEqual(manager.list().map((plugin) => plugin.id), ["pinned-base"]);
  await assert.rejects(
    manager.mount({ id: "pending-dependent", version: "1.0.0", setup: () => undefined }),
    /pending cleanup/,
  );
  await assert.rejects(manager.unmount("pinned-base"), /active dependents/);

  await manager.retryPendingCleanup("pending-dependent");
  await manager.unmount("pinned-base");
  assert.equal(cleanupAttempts, 2);
  assert.deepEqual(manager.listPendingCleanup(), []);
});

test("shutdown retries pending setup cleanup before dependencies and continues independent branches", async () => {
  const manager = new PluginManager();
  await manager.mount({ id: "shutdown-base", version: "1.0.0", setup: () => undefined });
  let pendingCleanupAttempts = 0;
  let independentDisposed = false;

  await assert.rejects(
    manager.mount({
      id: "shutdown-pending",
      version: "1.0.0",
      dependencies: ["shutdown-base"],
      setup(context) {
        context.defer(() => {
          pendingCleanupAttempts += 1;
          if (pendingCleanupAttempts <= 2) throw new Error("cleanup still failing");
        });
        throw new Error("setup failed");
      },
    }),
    /setup and rollback failed/,
  );
  await manager.mount({
    id: "shutdown-independent",
    version: "1.0.0",
    setup() {
      return () => { independentDisposed = true; };
    },
  });

  await assert.rejects(manager.shutdown(), /failed to stop/);
  assert.equal(independentDisposed, true);
  assert.deepEqual(manager.list().map((plugin) => plugin.id), ["shutdown-base"]);
  assert.deepEqual(manager.listPendingCleanup().map((item) => item.id), ["shutdown-pending"]);

  await manager.shutdown();
  assert.equal(pendingCleanupAttempts, 3);
  assert.equal(manager.list().length, 0);
  assert.deepEqual(manager.listPendingCleanup(), []);
});


test("does not allow a service disposer to be registered twice through defer", async () => {
  const manager = new PluginManager();
  const service = createServiceKey<string>("single-registration");

  await assert.rejects(
    manager.mount({
      id: "duplicate-service-cleanup",
      version: "1.0.0",
      setup(context) {
        const dispose = context.services.provide(service, "temporary");
        context.defer(dispose);
      },
    }),
    /registered automatically/,
  );

  await manager.mount({
    id: "service-after-rollback",
    version: "1.0.0",
    setup(context) {
      context.services.provide(service, "recovered");
    },
  });
  await manager.shutdown();
});


test("keeps deferred registration active until asynchronous setup settles", async () => {
  const manager = new PluginManager();
  const calls: string[] = [];
  let signalStarted!: () => void;
  let releaseSetup!: () => void;
  const started = new Promise<void>((resolve) => { signalStarted = resolve; });
  const gate = new Promise<void>((resolve) => { releaseSetup = resolve; });

  const mounting = manager.mount({
    id: "async-deferred-setup",
    version: "1.0.0",
    async setup(context) {
      context.defer(() => { calls.push("cleanup"); });
      signalStarted();
      await gate;
      throw new Error("async setup failed");
    },
  });

  await started;
  releaseSetup();
  await assert.rejects(mounting, /async setup failed/);
  assert.deepEqual(calls, ["cleanup"]);
  assert.deepEqual(manager.listPendingCleanup(), []);
});
