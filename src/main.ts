import { DepGraph, DepGraphCycleError } from "dependency-graph";

export type AnyData = any;
export type AnyDependencies = any;

export type AnyDescription = ContainerDescription<AnyData, AnyDependencies>;

export type Dependencies = Record<string, Container>;

export type Container<Data extends AnyData = AnyData> =
  | ContainerDescription<Data, AnyDependencies>
  | AbstractContainer<Data>
  | ContainerImplementation<Data>;

export type DataOf<Some> =
  Some extends ContainerDescription<infer Data, AnyDependencies>
    ? Data
    : Some extends AbstractContainer<infer Data>
      ? Data
      : Some extends ContainerImplementation<infer Data>
        ? Data
        : never;

export type DependenciesData<Deps extends Dependencies> = {
  [Key in keyof Deps]: DataOf<Deps[Key]>;
};

export type Factory<
  Data extends AnyData = AnyData,
  Deps extends Dependencies = Dependencies,
> = (dependencies: DependenciesData<Deps>) => Promise<Data> | Data;

/**
 * Protocol key: put this on factory data so the resolve releases it in
 * `dispose()`. Registered with `Symbol.for`, so data from one copy of this
 * package is still recognized by another.
 *
 * @example
 * ```ts
 * factory: () => ({
 *   query,
 *   [OnDispose]: async () => pool.end(),
 * })
 * ```
 */
export const OnDispose: unique symbol = Symbol.for(
  "@machine202502/di/OnDispose",
);

/**
 * Protocol key: put this on factory data to react to `ResolvedContainer.send`.
 * Use for application-defined steps (stop listening, drain, …) that should not
 * follow `dispose()` order. Registered with `Symbol.for`.
 *
 * @example
 * ```ts
 * factory: () => ({
 *   [OnEvent]: async (name) => {
 *     if (name === "stop-listening") await closeListen();
 *   },
 * })
 * // …
 * await resolved.send("stop-listening");
 * await resolved.dispose();
 * ```
 */
export const OnEvent: unique symbol = Symbol.for("@machine202502/di/OnEvent");

/**
 * Data that owns something to release. The handler is awaited; anything it
 * returns is ignored. Data carrying `Symbol.asyncDispose` or `Symbol.dispose`
 * is released as well — those need no `OnDispose` wrapper.
 */
export interface Releasable {
  [OnDispose](): unknown;
}

/**
 * Data that reacts to {@link ResolvedContainer.send}. The handler is awaited;
 * anything it returns is ignored. Event names and arguments are application-defined.
 */
export interface Eventful {
  /**
   * @param name - Application-defined event name (for example `"stop-listening"`).
   * @param args - Optional arguments forwarded from `send`.
   */
  [OnEvent](name: string, ...args: unknown[]): unknown;
}

/**
 * This package first, then the standard async form, then the standard sync one.
 * The standard ones are filtered because a runtime old enough may not define
 * them, and an undefined key would silently match the wrong property.
 */
const releaseKeys: readonly symbol[] = [
  OnDispose,
  Symbol.asyncDispose,
  Symbol.dispose,
].filter((key): key is symbol => typeof key === "symbol");

/** The handler that releases this data, or undefined when it owns nothing. */
function releaserOf(value: unknown): (() => unknown) | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }

  const data = value as Record<symbol, unknown>;

  for (const key of releaseKeys) {
    const handler = data[key];

    if (typeof handler === "function") {
      return () => (handler as (this: unknown) => unknown).call(value);
    }
  }

  return undefined;
}

/** The `OnEvent` handler on this data, or undefined when it listens to nothing. */
function eventHandlerOf(
  value: unknown,
): ((name: string, ...args: unknown[]) => unknown) | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }

  const handler = (value as Record<symbol, unknown>)[OnEvent];

  if (typeof handler !== "function") {
    return undefined;
  }

  return (name, ...args) =>
    (
      handler as (this: unknown, name: string, ...args: unknown[]) => unknown
    ).call(value, name, ...args);
}

/**
 * Two versions of this package can end up installed side by side, and then
 * `instanceof` rejects a perfectly valid container built by the other copy.
 * A globally registered key survives that boundary.
 */
const ContainerKindKey: unique symbol = Symbol.for("@machine202502/di/kind");

/**
 * Marks a description as scoped: only `openScope` may build it. Shared via
 * `Symbol.for` so a description marked by one copy of this package is still
 * recognized by another.
 */
export const ScopedKey: unique symbol = Symbol.for("@machine202502/di/scoped");

/**
 * Marks a description as local to one resolve (see `value()`). With a parent,
 * local nodes may be built even though they are not on the parent and are not
 * scoped — unlike a plain `container()`, which must be borrowed.
 */
export const LocalKey: unique symbol = Symbol.for("@machine202502/di/local");

type ContainerKind = "description" | "abstract" | "implementation";

/** True when this description was created by `scoped()`. */
export function isScoped(container: Container): boolean {
  if (!isDescription(container)) {
    return false;
  }

  return (container as { [ScopedKey]?: unknown })[ScopedKey] === true;
}

/** True when this description was created by `value()`. */
export function isLocal(container: Container): boolean {
  if (!isDescription(container)) {
    return false;
  }

  return (container as { [LocalKey]?: unknown })[LocalKey] === true;
}

/** Salt keeps ids apart when two copies of this package share a process. */
const idScope = Math.random().toString(36).slice(2, 8);
let nextId = 0;

function generateId(): string {
  return `container-${idScope}-${nextId++}`;
}

function kindOf(value: unknown): ContainerKind | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }

  const kind = (value as { [ContainerKindKey]?: unknown })[ContainerKindKey];

  return typeof kind === "string" ? (kind as ContainerKind) : undefined;
}

function isContainer(value: unknown): value is ContainerBase {
  return kindOf(value) !== undefined;
}

function isDescription(value: unknown): value is AnyDescription {
  return kindOf(value) === "description";
}

function isAbstract(value: unknown): value is AbstractContainer {
  return kindOf(value) === "abstract";
}

function isImplementation(value: unknown): value is ContainerImplementation {
  return kindOf(value) === "implementation";
}

/** Every container kind is identified by an id: resolution works with ids only. */
export abstract class ContainerBase {
  constructor(
    readonly id: string,
    readonly name: string | undefined,
    kind: ContainerKind,
  ) {
    // Deliberately not a declared field: the kind stays out of the public type
    // and out of anything that enumerates properties.
    Object.defineProperty(this, ContainerKindKey, { value: kind });
  }
}

/**
 * A concrete container: dependencies plus a factory that builds its data.
 * Created by {@link container} (or `scoped` / `value` from
 * `@machine202502/di/scope`). Identity is the returned value — two identical
 * calls are two different containers.
 */
export class ContainerDescription<
  Data extends AnyData = AnyData,
  Deps extends Dependencies = Dependencies,
> extends ContainerBase {
  constructor(
    id: string,
    name: string | undefined,
    readonly dependencies: Deps,
    readonly factory: Factory<Data, Deps>,
  ) {
    super(id, name, "description");
  }

  /**
   * Whoever asks for this container gets `container` instead. Pass the result
   * in `resolve(..., { implementations })` or use it inline as a dependency.
   * Chains collapse: `a.replace(b)` with `b.replace(c)` resolves `a` to `c`.
   *
   * @param container - Concrete replacement with the same data type.
   */
  replace(
    container: ContainerDescription<Data, AnyDependencies>,
  ): ContainerImplementation<Data> {
    return new ContainerImplementation(this.id, container);
  }
}

/**
 * A placeholder container: has a data type but no factory until
 * {@link AbstractContainer.implement} supplies one. Lets a graph depend on a
 * contract and pick the implementation later.
 */
export class AbstractContainer<
  Data extends AnyData = AnyData,
> extends ContainerBase {
  constructor(id: string, name: string | undefined) {
    super(id, name, "abstract");
  }

  /**
   * Binds a concrete container to this abstract. Pass the result in
   * `resolve(..., { implementations })` or use it inline as a dependency.
   *
   * @param container - Concrete implementation whose data type matches this abstract.
   */
  implement<Deps extends Dependencies>(
    container: ContainerDescription<Data, Deps>,
  ): ContainerImplementation<Data> {
    return new ContainerImplementation(this.id, container);
  }
}

/**
 * Binding produced by {@link ContainerDescription.replace} or
 * {@link AbstractContainer.implement}: whoever asks for the original id gets
 * `container` instead.
 */
export class ContainerImplementation<
  Data extends AnyData = AnyData,
> extends ContainerBase {
  /** Concrete description that actually builds the data. */
  readonly container: ContainerDescription<Data, AnyDependencies>;

  constructor(
    id: string,
    container: ContainerDescription<Data, AnyDependencies>,
  ) {
    if (!isDescription(container)) {
      throw new Error(
        `[di:implementation:ic] Implementation of ${id} must be a container created by container()`,
      );
    }

    super(id, container.name, "implementation");
    this.container = container;
  }
}

/**
 * Resolves any container kind to the description that actually builds the data.
 * That description is the node identity, so referring to the same description
 * directly, through an abstract or through a replacement always hits one node.
 */
export class ImplementationRegistry {
  private readonly overrides = new Map<string, AnyDescription>();
  /** Ids replaced by a longer chain, so they are not expected to be asked for. */
  private readonly subsumed = new Set<string>();
  private readonly used = new Set<string>();

  constructor(implementations: readonly ContainerImplementation[]) {
    for (const implementation of implementations) {
      if (this.overrides.has(implementation.id)) {
        const name = implementation.name ?? implementation.id;
        throw new Error(
          `[di:resolve:iae] Implementation ${name} already exists`,
        );
      }

      this.overrides.set(implementation.id, implementation.container);
    }

    // `a.replace(b)` together with `b.replace(c)` must resolve `a` to `c`.
    for (const [id, description] of this.overrides) {
      let target = description;
      const walked = new Set<string>([id]);

      while (this.overrides.has(target.id)) {
        if (walked.has(target.id)) {
          const name = target.name ?? target.id;
          throw new Error(
            `[di:resolve:icc] Implementation chain of ${name} is cyclic`,
          );
        }

        walked.add(target.id);
        this.subsumed.add(target.id);
        target = this.overrides.get(target.id)!;
      }

      this.overrides.set(id, target);
    }
  }

  /** Concrete description for a container, or undefined for an open abstract. */
  findDescription(container: Container): AnyDescription | undefined {
    assertContainer(container);

    // A registered implementation wins over anything the container points at.
    const override = this.overrides.get(container.id);
    if (override) {
      this.used.add(container.id);
      return override;
    }

    if (isAbstract(container)) {
      return undefined;
    }

    // The wrapped container is a description, so this recurses at most once more
    // and only to let a replacement of that description apply as well.
    if (isImplementation(container)) {
      return this.findDescription(container.container);
    }

    return container;
  }

  descriptionFor(container: Container): AnyDescription {
    const description = this.findDescription(container);

    if (description) {
      return description;
    }

    // Nothing found means an open abstract; the assert only re-narrows the type,
    // the argument itself has already been validated by findDescription.
    assertContainer(container);
    const name = container.name ?? container.id;
    throw new Error(
      `[di:resolve:ccnf] Concrete container ${name}[${container.id}] not found`,
    );
  }

  /** A registered implementation nobody asked for is a wiring mistake. */
  assertEveryImplementationUsed(): void {
    for (const [id, description] of this.overrides) {
      if (this.used.has(id) || this.subsumed.has(id)) {
        continue;
      }

      const name = description.name ?? description.id;
      throw new Error(
        `[di:resolve:ui] Implementation ${name} of ${id} is not used by the graph`,
      );
    }
  }

  /** True when this description is the concrete target of a passed implementation. */
  provides(description: AnyDescription): boolean {
    for (const target of this.overrides.values()) {
      if (target.id === description.id) {
        return true;
      }
    }

    return false;
  }
}

function assertContainer(value: unknown): asserts value is ContainerBase {
  if (!isContainer(value)) {
    throw new Error(`[di:resolve:ic] Invalid container${hintFor(value)}`);
  }
}

/** Copies of this package older than the shared key look almost like containers. */
function hintFor(value: unknown): string {
  if (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string"
  ) {
    return " (looks like a container from an incompatible version of this package)";
  }

  return ` (got ${typeof value})`;
}

/**
 * Built graph from one {@link resolve} (or `openScope`) call. Holds the root
 * `data`, can look up any node with {@link ResolvedContainer.getNode}, broadcast
 * with {@link ResolvedContainer.send}, and release everything with
 * {@link ResolvedContainer.dispose}.
 */
export class ResolvedContainer<Data extends AnyData = AnyData> {
  private disposed = false;
  /** True once dispose has started: new nested scopes are refused. */
  private closing = false;
  private disposePromise: Promise<void> | undefined;
  private childCount = 0;
  private childrenIdle: Promise<void> = Promise.resolve();
  private childrenIdleResolve: (() => void) | undefined;

  constructor(
    private readonly values: Map<string, AnyData>,
    private readonly built: readonly AnyDescription[],
    private readonly rootId: string,
    private readonly registry: ImplementationRegistry,
    private readonly disposeTimeout: number | undefined,
    private readonly parent?: ResolvedContainer,
  ) {}

  /** Data of the container you resolved (the root of this graph). */
  get data(): Data {
    this.assertLive();

    return this.values.get(this.rootId);
  }

  /**
   * Whether this resolve holds a value under a description id. Used by a nested
   * resolve to borrow process-level nodes without rebuilding them.
   */
  has(id: string): boolean {
    this.assertLive();

    return this.values.has(id);
  }

  /**
   * Value stored under a description id. Only meaningful when `has(id)` is true;
   * otherwise the result is undefined both for a missing node and for a node
   * whose data is undefined.
   */
  valueOf(id: string): AnyData | undefined {
    this.assertLive();

    return this.values.get(id);
  }

  /**
   * Broadcasts `name` (and optional args) to every owned node that carries
   * {@link OnEvent}. Handlers run at once; failures are reported together as
   * `di:event:ef`. Borrowed parent nodes are not notified — call `send` on the
   * parent for those.
   *
   * Use for steps that must not follow dispose order (for example stop
   * listening before scopes drain).
   *
   * @param name - Application-defined event name.
   * @param args - Optional arguments forwarded to each handler.
   */
  async send(name: string, ...args: unknown[]): Promise<void> {
    this.assertLive();

    const failures: unknown[] = [];

    await Promise.all(
      this.built.map(async (description) => {
        const handler = eventHandlerOf(this.values.get(description.id));

        if (handler === undefined) {
          return;
        }

        try {
          await Promise.resolve(handler(name, ...args));
        } catch (error) {
          failures.push(error);
        }
      }),
    );

    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        `[di:event:ef] ${failures.length} container(s) failed to handle event ${name}`,
      );
    }
  }

  /**
   * Releases every owned container against build order: dependents first,
   * independent branches at once. Calling it twice awaits the same work.
   *
   * Nested scopes opened against this resolve are waited for first (bounded by
   * `disposeTimeout` when set). New `openScope` calls are refused once dispose
   * has started (`di:resolve:sd`). Nodes borrowed from a parent are not
   * released here.
   */
  async dispose(): Promise<void> {
    if (this.disposePromise !== undefined) {
      return this.disposePromise;
    }

    this.disposePromise = (async () => {
      try {
        await this.runDispose();
      } catch (error) {
        // Children timeout (or similar) before own nodes were released: allow a
        // later dispose once nested scopes have finished.
        if (!this.disposed) {
          this.disposePromise = undefined;
        }
        throw error;
      }
    })();

    return this.disposePromise;
  }

  /** Same as {@link ResolvedContainer.dispose}, for `await using`. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }

  /**
   * Data of any container built in this resolve, addressed by the container
   * itself. Ask for a concrete container (or a replacement target), not an
   * open abstract — abstracts may have many implementations.
   *
   * @param container - A container that was part of this resolve's graph.
   * @throws `di:resolve:nnf` when the container is not in this resolve.
   * @throws `di:resolve:ad` after {@link ResolvedContainer.dispose}.
   */
  getNode<NodeData extends AnyData = AnyData>(
    container: Container<NodeData>,
  ): NodeData {
    this.assertLive();

    const description = this.registry.findDescription(container);

    if (description && this.values.has(description.id)) {
      return this.values.get(description.id);
    }

    assertContainer(container);
    const name = container.name ?? container.id;
    const hint = isAbstract(container)
      ? ", it may have many implementations, ask for one of them instead"
      : "";

    throw new Error(`[di:resolve:nnf] Node ${name} not found${hint}`);
  }

  /**
   * Registers an open nested resolve. Package-internal: called from
   * `resolveNested` / `openScope`.
   */
  retainChild(): void {
    this.assertAcceptingChildren();
    this.childCount += 1;

    if (this.childCount === 1) {
      this.childrenIdle = new Promise<void>((done) => {
        this.childrenIdleResolve = done;
      });
    }
  }

  /**
   * Marks a nested resolve as finished. Package-internal: called when the child
   * dispose completes or its build fails after retain.
   */
  releaseChild(): void {
    if (this.childCount === 0) {
      return;
    }

    this.childCount -= 1;

    if (this.childCount === 0) {
      this.childrenIdleResolve?.();
      this.childrenIdleResolve = undefined;
      this.childrenIdle = Promise.resolve();
    }
  }

  private async runDispose(): Promise<void> {
    this.closing = true;

    await awaitChildrenIdle(
      this.childrenIdle,
      () => this.childCount,
      this.disposeTimeout,
    );

    this.disposed = true;

    try {
      const failures = await release(
        this.values,
        this.built,
        this.registry,
        this.disposeTimeout,
      );

      // Data is unreachable from here on, so holding the graph only keeps it alive.
      this.values.clear();

      if (failures.length > 0) {
        throw new AggregateError(
          failures,
          `[di:dispose:df] ${failures.length} container(s) failed to dispose`,
        );
      }
    } finally {
      this.parent?.releaseChild();
    }
  }

  private assertLive(): void {
    if (this.disposed) {
      throw new Error(
        `[di:resolve:ad] Resolved container is already disposed, resolve it again to use it`,
      );
    }
  }

  private assertAcceptingChildren(): void {
    this.assertLive();

    if (this.closing) {
      throw new Error(
        `[di:resolve:sd] Resolved container is shutting down, openScope is no longer accepted`,
      );
    }
  }
}

/**
 * Waits until every nested scope of this resolve has released, or until the
 * budget runs out. A timeout leaves children alone and fails dispose before any
 * owned node is released.
 */
async function awaitChildrenIdle(
  idle: Promise<void>,
  childCount: () => number,
  timeout: number | undefined,
): Promise<void> {
  if (childCount() === 0) {
    return;
  }

  if (timeout === undefined) {
    await idle;
    return;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    await Promise.race([
      idle,
      new Promise<never>((_, fail) => {
        timer = setTimeout(() => {
          fail(
            new Error(
              `[di:dispose:ct] ${childCount()} nested scope(s) did not finish within ${timeout}ms`,
            ),
          );
        }, timeout);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Waits for one release. A timeout only stops the waiting: the handler keeps
 * running, so its later failure is deliberately swallowed rather than surfacing
 * as an unhandled rejection nobody can act on.
 */
async function awaitRelease(
  handler: () => unknown,
  label: string,
  timeout: number | undefined,
): Promise<void> {
  const released = Promise.resolve(handler());

  if (timeout === undefined) {
    await released;
    return;
  }

  released.catch(() => {});

  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    await Promise.race([
      released,
      new Promise<never>((_, fail) => {
        timer = setTimeout(() => {
          fail(
            new Error(
              `[di:dispose:to] Container ${label} did not release within ${timeout}ms`,
            ),
          );
        }, timeout);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Releases data against build order: nobody is released before those who depend
 * on it, while independent branches go at once. Everyone is released even if a
 * handler failed, otherwise a single broken one would leak the rest, so failures
 * are collected and returned instead of thrown.
 */
async function release(
  values: Map<string, AnyData>,
  built: readonly AnyDescription[],
  registry: ImplementationRegistry,
  timeout: number | undefined,
): Promise<unknown[]> {
  const dependents = new Map<string, AnyDescription[]>();

  // Only what was actually built is linked up, so a resolve that failed halfway
  // does not wait for dependents that never came to be.
  for (const description of built) {
    for (const dependency of Object.values(description.dependencies)) {
      const id = registry.descriptionFor(dependency as Container).id;
      const waiting = dependents.get(id);

      if (waiting === undefined) {
        dependents.set(id, [description]);
      } else {
        waiting.push(description);
      }
    }
  }

  const failures: unknown[] = [];
  const releasing = new Map<string, Promise<void>>();

  const releaseNode = (description: AnyDescription): Promise<void> => {
    let pending = releasing.get(description.id);

    if (pending !== undefined) {
      return pending;
    }

    pending = (async () => {
      // These never reject, so one broken handler cannot strand the containers
      // underneath it.
      await Promise.all(
        (dependents.get(description.id) ?? []).map(releaseNode),
      );

      const handler = releaserOf(values.get(description.id));

      if (handler === undefined) {
        return;
      }

      try {
        await awaitRelease(
          handler,
          description.name ?? description.id,
          timeout,
        );
      } catch (error) {
        failures.push(error);
      }
    })();

    releasing.set(description.id, pending);

    return pending;
  };

  await Promise.all(built.map(releaseNode));

  return failures;
}

/**
 * Declares a concrete container and returns its description. `dependencies` is
 * a record of other containers; `factory` receives their data under the same
 * keys and returns this container's data (sync or async). `name` is for error
 * messages only.
 *
 * The returned value is the container's identity: two calls with identical
 * arguments are two different containers. Dependency records are frozen.
 *
 * @param params.dependencies - Other containers this one needs, keyed by the
 *   names the factory will receive.
 * @param params.factory - Builds the data once dependencies are ready.
 * @param params.name - Optional label used in error messages.
 *
 * @example
 * ```ts
 * const database = container({
 *   name: "database",
 *   dependencies: { config },
 *   factory: async ({ config }) => createDb(config.url),
 * });
 * ```
 */
export function container<
  Data extends AnyData,
  Deps extends Dependencies,
>(params: {
  dependencies: Deps;
  factory: Factory<Data, Deps>;
  name?: string;
}): ContainerDescription<Data, Deps> {
  const id = generateId();
  const label = params.name ?? id;

  if (typeof params.factory !== "function") {
    throw new Error(
      `[di:container:if] Container ${label} factory must be a function`,
    );
  }
  if (params.dependencies === null || typeof params.dependencies !== "object") {
    throw new Error(
      `[di:container:id] Container ${label} dependencies must be an object`,
    );
  }
  for (const [slot, dependency] of Object.entries(params.dependencies)) {
    if (!isContainer(dependency)) {
      throw new Error(
        `[di:container:ic] Container ${label} dependency "${slot}" is not a container${hintFor(dependency)}`,
      );
    }
  }

  return new ContainerDescription(
    id,
    params.name,
    Object.freeze(params.dependencies),
    params.factory,
  );
}

/**
 * Declares a container that has a data type but no factory. Nothing resolves
 * until {@link AbstractContainer.implement} supplies one — so a graph can depend
 * on a contract and pick the implementation later (or in tests).
 *
 * @param name - Optional label used in error messages.
 *
 * @example
 * ```ts
 * const clock = abstract<{ now(): Date }>("clock");
 * const app = container({
 *   dependencies: { clock },
 *   factory: ({ clock }) => clock.now(),
 * });
 * await resolve(app, {
 *   implementations: [clock.implement(container({
 *     dependencies: {},
 *     factory: () => ({ now: () => new Date() }),
 *   }))],
 * });
 * ```
 */
export function abstract<Data extends AnyData = AnyData>(
  name?: string,
): AbstractContainer<Data> {
  return new AbstractContainer(generateId(), name);
}

/** Options for {@link resolve}. */
export type ResolveOptions = {
  /**
   * Bindings from {@link AbstractContainer.implement} /
   * {@link ContainerDescription.replace}. A registered one wins over an inline
   * implementation used as a dependency. Unused entries are an error
   * (`di:resolve:ui`).
   */
  implementations?: readonly ContainerImplementation[];
  /**
   * Milliseconds one release may take, and how long `dispose` may wait for
   * nested scopes. Unset means waiting forever — servers should set this.
   */
  disposeTimeout?: number;
};

/**
 * Options for a nested resolve. Not part of the public `resolve` surface —
 * `openScope` is the API; this exists so `scope.ts` can call into the same
 * build without exposing parent borrow on the core entrypoint.
 */
export type ResolveNestedOptions = ResolveOptions & {
  parent: ResolvedContainer;
};

/**
 * Builds the dependency graph rooted at `container` and returns a
 * {@link ResolvedContainer}. Independent branches build concurrently; each
 * factory sees complete dependency data. Every `resolve` is independent: it
 * owns its own instances.
 *
 * Prefer `openScope` from `@machine202502/di/scope` for per-request graphs.
 *
 * @param container - Root container (concrete, abstract with an implementation,
 *   or an inline implementation).
 * @param extra - Optional implementations and dispose timeout.
 *
 * @example
 * ```ts
 * const resolved = await resolve(server, { disposeTimeout: 10_000 });
 * resolved.data; // root data
 * await resolved.dispose();
 * ```
 */
export async function resolve<Some extends Container>(
  container: Some,
  extra?: ResolveOptions,
): Promise<ResolvedContainer<DataOf<Some>>> {
  return runResolve(container, extra);
}

/**
 * Builds a graph that may include `scoped()` nodes and may borrow from a parent
 * resolve. Used by `openScope`; application code should call that instead.
 */
export async function resolveNested<Some extends Container>(
  container: Some,
  extra: ResolveNestedOptions,
): Promise<ResolvedContainer<DataOf<Some>>> {
  extra.parent.retainChild();

  try {
    return await runResolve(container, { ...extra, allowScoped: true });
  } catch (error) {
    extra.parent.releaseChild();
    throw error;
  }
}

async function runResolve<Some extends Container>(
  container: Some,
  extra?: ResolveOptions & {
    parent?: ResolvedContainer;
    allowScoped?: boolean;
  },
): Promise<ResolvedContainer<DataOf<Some>>> {
  const registry = new ImplementationRegistry(extra?.implementations ?? []);
  const root = registry.descriptionFor(container);
  const graph = buildGraph(registry, root);

  // Must come before the build: the build follows the graph by recursion, and a
  // cycle would otherwise send it round forever instead of failing.
  assertAcyclic(graph, root);

  registry.assertEveryImplementationUsed();

  const timeout = extra?.disposeTimeout;
  const parent = extra?.parent;
  const allowScoped = extra?.allowScoped === true;
  const values = new Map<string, AnyData>();
  const built: AnyDescription[] = [];
  const building = new Map<string, Promise<AnyData>>();
  const reasons: unknown[] = [];

  const build = (description: AnyDescription): Promise<AnyData> => {
    let pending = building.get(description.id);

    if (pending !== undefined) {
      return pending;
    }

    pending = (async () => {
      if (isScoped(description) && !allowScoped) {
        const name = description.name ?? description.id;
        throw new Error(
          `[di:resolve:sc] Scoped container ${name} can only be built by openScope()`,
        );
      }

      // Prefer a parent's instance: same description id means the same node, and
      // leaving it out of `built` keeps dispose from releasing it.
      if (parent?.has(description.id)) {
        const borrowed = parent.valueOf(description.id);
        values.set(description.id, borrowed);
        return borrowed;
      }

      // With a parent, a plain process container must come from there. Building a
      // second copy would look shared while being owned (and disposed) by the
      // nested resolve. Scoped and local (`value`) nodes, and targets of this
      // resolve's implementations, are allowed to be built here.
      if (
        parent !== undefined &&
        !isScoped(description) &&
        !isLocal(description) &&
        !registry.provides(description)
      ) {
        const name = description.name ?? description.id;
        throw new Error(
          `[di:resolve:np] Container ${name} is not on the parent resolve; use scoped()/value() for request-local nodes, or depend on a container the parent already built`,
        );
      }

      const slots = Object.entries(description.dependencies);

      // Independent dependencies are built at once; a dependent still waits for
      // all of its own, so a factory always sees complete data.
      const data = await Promise.all(
        slots.map(([, dependency]) =>
          build(registry.descriptionFor(dependency as Container)),
        ),
      );

      // Only a failure of this very factory is recorded. A dependency's failure
      // travels up through here too, and counting it again would report a single
      // fault as many.
      let value: AnyData;

      try {
        value = await description.factory(
          Object.fromEntries(slots.map(([name], index) => [name, data[index]])),
        );
      } catch (error) {
        reasons.push(error);
        throw error;
      }

      values.set(description.id, value);

      // Completion order is a build order in its own right: a dependency always
      // completes before those who waited for it.
      built.push(description);

      return value;
    })();

    building.set(description.id, pending);

    return pending;
  };

  try {
    await build(root);
  } catch (error) {
    // The whole graph was scheduled by the time the first factory failed, so
    // nothing new can start now. Waiting for what is still in flight keeps a
    // late factory from opening something nobody would ever release.
    await Promise.allSettled([...building.values()]);

    // A build can also fail outside any factory, and then the error that
    // surfaced is all there is to report.
    throw await abort(
      values,
      built,
      registry,
      reasons.length > 0 ? reasons : [error],
      timeout,
    );
  }

  return new ResolvedContainer(
    values,
    built,
    root.id,
    registry,
    timeout,
    parent,
  );
}

/**
 * A failed resolve never hands its containers to the caller, so this is the last
 * place that can release what was already built. Returns the error to throw.
 */
async function abort(
  values: Map<string, AnyData>,
  built: readonly AnyDescription[],
  registry: ImplementationRegistry,
  reasons: readonly unknown[],
  timeout: number | undefined,
): Promise<unknown> {
  const failures = await release(values, built, registry, timeout);
  const all = [...reasons, ...failures];

  if (all.length === 1) {
    return all[0];
  }

  // The reasons come first: they are what the caller is actually looking for.
  return new AggregateError(
    all,
    failures.length > 0
      ? `[di:resolve:rf] Build failed and ${failures.length} container(s) failed to release`
      : `[di:resolve:mf] ${reasons.length} factories failed`,
  );
}

/** The build walks the graph itself; this is only here to reject cycles. */
function assertAcyclic(
  graph: DepGraph<AnyDescription>,
  root: AnyDescription,
): void {
  try {
    graph.dependenciesOf(root.id);
  } catch (error) {
    if (!(error instanceof DepGraphCycleError)) {
      throw error;
    }

    const path = error.cyclePath
      .map((id) => graph.getNodeData(id).name ?? id)
      .join(" -> ");

    throw new Error(`[di:resolve:dc] Dependency cycle: ${path}`);
  }
}

function buildGraph(
  registry: ImplementationRegistry,
  root: AnyDescription,
): DepGraph<AnyDescription> {
  const graph = new DepGraph<AnyDescription>();

  const addNode = (description: AnyDescription): void => {
    if (!graph.hasNode(description.id)) {
      graph.addNode(description.id, description);
    }
  };

  const pending: AnyDescription[] = [root];
  const visited = new Set<string>();

  while (pending.length > 0) {
    const description = pending.pop()!;

    if (visited.has(description.id)) {
      continue;
    }
    visited.add(description.id);
    addNode(description);

    for (const dependency of Object.values(description.dependencies)) {
      const dependencyDescription = registry.descriptionFor(
        dependency as Container,
      );

      addNode(dependencyDescription);
      graph.addDependency(description.id, dependencyDescription.id);
      pending.push(dependencyDescription);
    }
  }

  return graph;
}
