/**
 * Nested lifetimes for `@machine202502/di/scope`.
 *
 * Builds on the core resolve without exposing its nested-entry helpers on the
 * main package surface.
 */
import {
  type AnyData,
  type Container,
  type ContainerDescription,
  type ContainerImplementation,
  type DataOf,
  type Dependencies,
  type Factory,
  type ResolvedContainer,
  ScopedKey,
  LocalKey,
  container,
  resolveNested,
} from "./main.js";

/**
 * Like {@link container}, but the description may only be built by
 * {@link openScope}. A plain `resolve` that reaches it fails with
 * `di:resolve:sc`, so a process graph cannot capture a per-request node.
 *
 * @param params.dependencies - Other containers this one needs.
 * @param params.factory - Builds the request-local data.
 * @param params.name - Optional label used in error messages.
 *
 * @example
 * ```ts
 * const handler = scoped({
 *   name: "handler",
 *   dependencies: { database, httpRequest },
 *   factory: ({ database, httpRequest }) =>
 *     makeHandler(database, httpRequest.request),
 * });
 * ```
 */
export function scoped<
  Data extends AnyData,
  Deps extends Dependencies,
>(params: {
  dependencies: Deps;
  factory: Factory<Data, Deps>;
  name?: string;
}): ContainerDescription<Data, Deps> {
  const description = container(params);
  Object.defineProperty(description, ScopedKey, { value: true });
  return description;
}

/**
 * A container that yields a ready value. Typical use is binding request-time
 * input to an abstract: `slot.implement(value(request))`.
 *
 * Prefer a plain object bag over Node streams / `IncomingMessage`: those carry
 * `Symbol.asyncDispose`, and disposing the scope would dispose the stream.
 *
 * @param data - Value returned as this container's data.
 * @param name - Optional label used in error messages (defaults to `"value"`).
 */
export function value<Data extends AnyData>(
  data: Data,
  name?: string,
): ContainerDescription<Data, Record<string, never>> {
  const description = container({
    name: name ?? "value",
    dependencies: {},
    factory: () => data,
  });
  Object.defineProperty(description, LocalKey, { value: true });
  return description;
}

/**
 * Builds a scoped graph against a parent resolve. Nodes already present on the
 * parent are borrowed (not owned); everything this call builds is released by
 * its `dispose()`. Refused once the parent has started disposing
 * (`di:resolve:sd`).
 *
 * @param root - Usually a {@link scoped} container (may depend on process nodes
 *   and other scoped nodes).
 * @param extra.parent - Process (or outer scope) resolve to borrow from.
 * @param extra.implementations - Request-time bindings (often `abstract.implement(value(...))`).
 * @param extra.disposeTimeout - Budget for waiting on nested scopes and each release.
 *
 * @example
 * ```ts
 * await using scope = await openScope(handler, {
 *   parent: app,
 *   implementations: [httpRequest.implement(value({ request }))],
 * });
 * ```
 */
export async function openScope<Some extends Container>(
  root: Some,
  extra: {
    parent: ResolvedContainer;
    implementations?: readonly ContainerImplementation[];
    disposeTimeout?: number;
  },
): Promise<ResolvedContainer<DataOf<Some>>> {
  return resolveNested(root, {
    parent: extra.parent,
    ...(extra.implementations !== undefined
      ? { implementations: extra.implementations }
      : {}),
    ...(extra.disposeTimeout !== undefined
      ? { disposeTimeout: extra.disposeTimeout }
      : {}),
  });
}
