import type {
  Disposer,
  Logger,
  MountedPlugin,
  PendingCleanupInfo,
  PluginContext,
  PluginDefinition,
} from "./plugin.js";
import { DefaultServiceRegistry } from "./service-registry.js";

const defaultLogger: Logger = {
  info: (message, fields) => console.info(message, fields ?? {}),
  warn: (message, fields) => console.warn(message, fields ?? {}),
  error: (message, fields) => console.error(message, fields ?? {}),
};

interface PendingCleanupRecord {
  readonly id: string;
  readonly version: string;
  readonly dependencies: readonly string[];
  readonly setupError: unknown;
  latestCleanupError: unknown;
  readonly disposers: Disposer[];
}

interface PluginNode {
  readonly id: string;
  readonly dependencies: readonly string[];
}

function describeError(error: unknown): string {
  if (error instanceof AggregateError) {
    const nested = error.errors.map(describeError);
    return nested.length ? error.message + ": " + nested.join("; ") : error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

export class PluginManager {
  readonly #mounted = new Map<string, MountedPlugin>();
  readonly #pendingCleanup = new Map<string, PendingCleanupRecord>();
  readonly #services = new DefaultServiceRegistry();
  readonly #logger: Logger;
  #operationTail: Promise<void> = Promise.resolve();
  #shuttingDown = false;

  constructor(logger: Logger = defaultLogger) {
    this.#logger = logger;
  }

  list(): readonly MountedPlugin[] {
    return [...this.#mounted.values()];
  }

  listPendingCleanup(): readonly PendingCleanupInfo[] {
    return [...this.#pendingCleanup.values()].map((record) =>
      Object.freeze({
        id: record.id,
        version: record.version,
        dependencies: Object.freeze([...record.dependencies]),
        setupError: describeError(record.setupError),
        latestCleanupError: describeError(record.latestCleanupError),
      }),
    );
  }

  #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#operationTail.then(operation);
    this.#operationTail = result.then(() => undefined, () => undefined);
    return result;
  }

  mount(plugin: PluginDefinition): Promise<void> {
    return this.#exclusive(() => this.#mount(plugin));
  }

  async #mount(plugin: PluginDefinition): Promise<void> {
    if (this.#shuttingDown) throw new Error("Plugin manager is shutting down");
    if (this.#mounted.has(plugin.id)) {
      throw new Error("Plugin already mounted: " + plugin.id);
    }
    if (this.#pendingCleanup.has(plugin.id)) {
      throw new Error("Plugin has pending cleanup: " + plugin.id);
    }
    for (const dependency of plugin.dependencies ?? []) {
      if (!this.#mounted.has(dependency)) {
        throw new Error('Plugin "' + plugin.id + '" requires "' + dependency + '"');
      }
    }

    const disposers: Disposer[] = [];
    const serviceDisposers = new WeakSet<Disposer>();
    let setupActive = true;
    const context: PluginContext = {
      services: {
        has: (key) => this.#services.has(key),
        get: (key) => this.#services.get(key),
        provide: (key, value) => {
          if (!setupActive) {
            throw new Error("Plugin setup context is no longer active: " + plugin.id);
          }
          const dispose = this.#services.provide(key, value);
          serviceDisposers.add(dispose);
          disposers.push(dispose);
          return dispose;
        },
      },
      logger: this.#logger,
      defer: (dispose) => {
        if (!setupActive) {
          throw new Error("Plugin setup cleanup registration is no longer active: " + plugin.id);
        }
        if (serviceDisposers.has(dispose)) {
          throw new Error("Service cleanup is already registered automatically: " + plugin.id);
        }
        disposers.push(dispose);
      },
    };

    let pluginDisposer: void | Disposer;
    try {
      const setupResult = plugin.setup(context);
      if (
        setupResult !== undefined &&
        typeof (setupResult as Promise<void | Disposer>).then === "function"
      ) {
        pluginDisposer = await setupResult;
      } else {
        pluginDisposer = setupResult as void | Disposer;
      }
      setupActive = false;
    } catch (setupError) {
      setupActive = false;
      const cleanupErrors = await this.#runCleanup(disposers);
      if (cleanupErrors.length) {
        const latestCleanupError = new AggregateError(
          cleanupErrors,
          "Plugin setup rollback failed: " + plugin.id,
        );
        this.#pendingCleanup.set(plugin.id, {
          id: plugin.id,
          version: plugin.version,
          dependencies: [...(plugin.dependencies ?? [])],
          setupError,
          latestCleanupError,
          disposers,
        });
        this.#logger.error("Plugin setup rollback retained for retry", {
          id: plugin.id,
          error: describeError(latestCleanupError),
        });
        throw new AggregateError(
          [setupError, ...cleanupErrors],
          "Plugin setup and rollback failed: " + plugin.id,
        );
      }
      throw setupError;
    }

    // The setup-returned disposer is registered last, so it runs first.
    if (pluginDisposer) disposers.push(pluginDisposer);

    const mounted: MountedPlugin = {
      id: plugin.id,
      version: plugin.version,
      dependencies: [...(plugin.dependencies ?? [])],
      dispose: async () => {
        const errors = await this.#runCleanup(disposers);
        if (errors.length) {
          throw new AggregateError(errors, "Plugin disposal failed: " + plugin.id);
        }
      },
    };

    this.#mounted.set(plugin.id, mounted);
    this.#logger.info("Plugin mounted", { id: plugin.id, version: plugin.version });
  }

  async #runCleanup(disposers: Disposer[]): Promise<unknown[]> {
    const errors: unknown[] = [];
    for (let index = disposers.length - 1; index >= 0; index -= 1) {
      try {
        await disposers[index]!();
        disposers.splice(index, 1);
      } catch (error) {
        errors.push(error);
      }
    }
    return errors;
  }

  retryPendingCleanup(pluginId: string): Promise<void> {
    return this.#exclusive(() => this.#retryPendingCleanup(pluginId));
  }

  async #retryPendingCleanup(pluginId: string): Promise<void> {
    const record = this.#pendingCleanup.get(pluginId);
    if (!record) return;

    const errors = await this.#runCleanup(record.disposers);
    if (errors.length) {
      record.latestCleanupError = new AggregateError(
        errors,
        "Pending plugin cleanup failed: " + pluginId,
      );
      throw record.latestCleanupError;
    }

    this.#pendingCleanup.delete(pluginId);
    this.#logger.info("Pending plugin cleanup completed", { id: pluginId });
  }

  unmount(pluginId: string): Promise<void> {
    return this.#exclusive(() => this.#unmount(pluginId));
  }

  async #unmount(pluginId: string): Promise<void> {
    const plugin = this.#mounted.get(pluginId);
    if (!plugin) {
      if (this.#pendingCleanup.has(pluginId)) {
        throw new Error("Plugin has pending cleanup; retry it instead: " + pluginId);
      }
      return;
    }

    const mountedDependents = [...this.#mounted.values()].filter((candidate) =>
      candidate.dependencies.includes(pluginId),
    );
    const pendingDependents = [...this.#pendingCleanup.values()].filter((candidate) =>
      candidate.dependencies.includes(pluginId),
    );
    const dependents = [
      ...mountedDependents.map((item) => item.id),
      ...pendingDependents.map((item) => item.id),
    ];
    if (dependents.length) {
      throw new Error(
        "Cannot unmount " + pluginId + "; active dependents: " + dependents.join(", "),
      );
    }

    // Keep the plugin registered if disposal fails, so its degraded state is visible
    // and shutdown can retry the remaining cleanup steps.
    await plugin.dispose();
    this.#mounted.delete(pluginId);
    this.#logger.info("Plugin unmounted", { id: pluginId });
  }

  shutdown(): Promise<void> {
    return this.#exclusive(() => this.#shutdown());
  }

  #hasDependencyCycle(plugins: readonly PluginNode[]): boolean {
    const pluginIds = new Set(plugins.map((plugin) => plugin.id));
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const byId = new Map(plugins.map((plugin) => [plugin.id, plugin]));

    const visit = (pluginId: string): boolean => {
      if (visiting.has(pluginId)) return true;
      if (visited.has(pluginId)) return false;

      visiting.add(pluginId);
      const plugin = byId.get(pluginId);
      for (const dependency of plugin?.dependencies ?? []) {
        if (pluginIds.has(dependency) && visit(dependency)) return true;
      }
      visiting.delete(pluginId);
      visited.add(pluginId);
      return false;
    };

    return plugins.some((plugin) => visit(plugin.id));
  }

  async #shutdown(): Promise<void> {
    this.#shuttingDown = true;
    const errors: unknown[] = [];
    const attempted = new Set<string>();

    while (this.#mounted.size || this.#pendingCleanup.size) {
      const plugins: PluginNode[] = [
        ...this.#mounted.values(),
        ...this.#pendingCleanup.values(),
      ];
      const leaf = plugins.find(
        (candidate) =>
          !attempted.has(candidate.id) &&
          !plugins.some((other) => other.dependencies.includes(candidate.id)),
      );
      if (!leaf) {
        const remaining = plugins.filter((plugin) => !attempted.has(plugin.id));
        if (this.#hasDependencyCycle(remaining)) {
          errors.push(new Error("Plugin dependency cycle detected during shutdown"));
        }
        // An acyclic remainder can be blocked by a plugin whose cleanup failed.
        break;
      }

      attempted.add(leaf.id);
      try {
        if (this.#pendingCleanup.has(leaf.id)) {
          await this.#retryPendingCleanup(leaf.id);
        } else {
          await this.#unmount(leaf.id);
        }
      } catch (error) {
        errors.push(error);
      }
    }

    if (errors.length) {
      throw new AggregateError(errors, "One or more plugins failed to stop");
    }
  }
}
