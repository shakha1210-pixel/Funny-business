export type Disposer = () => void | Promise<void>;

export interface Logger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface ServiceKey<T> {
  readonly id: string;
  readonly __type?: T;
}

export function createServiceKey<T>(id: string): ServiceKey<T> {
  return Object.freeze({ id });
}

export interface ServiceRegistry {
  has<T>(key: ServiceKey<T>): boolean;
  get<T>(key: ServiceKey<T>): T;
  provide<T>(key: ServiceKey<T>, value: T): Disposer;
}

export interface PluginContext {
  readonly services: ServiceRegistry;
  readonly logger: Logger;
  /**
   * Register cleanup for a resource acquired during setup.
   * The registration function is valid only until setup settles.
   */
  defer(disposer: Disposer): void;
}

export interface PluginDefinition {
  readonly id: string;
  readonly version: string;
  readonly dependencies?: readonly string[];
  setup(context: PluginContext): void | Disposer | Promise<void | Disposer>;
}

export interface MountedPlugin {
  readonly id: string;
  readonly version: string;
  readonly dependencies: readonly string[];
  dispose(): Promise<void>;
}

/**
 * A read-only diagnostic snapshot. Cleanup callbacks and internal errors are
 * deliberately not exposed outside PluginManager.
 */
export interface PendingCleanupInfo {
  readonly id: string;
  readonly version: string;
  readonly dependencies: readonly string[];
  readonly setupError: string;
  readonly latestCleanupError: string;
}
