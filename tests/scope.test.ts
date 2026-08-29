import {
  OnDispose,
  OnEvent,
  abstract,
  container,
  resolve,
} from "../src/main.js";
import { isScoped } from "../src/main.js";
import { openScope, scoped, value } from "../src/scope.js";

describe("scoped", () => {
  it("creates a description marked as scoped", () => {
    const unit = scoped({
      name: "unit",
      dependencies: {},
      factory: () => 1,
    });

    expect(isScoped(unit)).toBe(true);
    expect(unit.name).toBe("unit");
    expect(unit.factory({})).toBe(1);
  });

  it("does not mark a plain container as scoped", () => {
    const unit = container({
      name: "unit",
      dependencies: {},
      factory: () => 1,
    });

    expect(isScoped(unit)).toBe(false);
  });
});

describe("value", () => {
  it("yields the given data from its factory", async () => {
    const ready = { id: "req-1" };
    const unit = value(ready, "request");

    expect(unit.name).toBe("request");
    await expect(resolve(unit).then((r) => r.data)).resolves.toBe(ready);
  });
});

describe("openScope", () => {
  it("builds scoped nodes and borrows process nodes from the parent", async () => {
    let databaseBuilds = 0;

    const database = container({
      name: "database",
      dependencies: {},
      factory: () => {
        databaseBuilds += 1;
        return { name: "db" };
      },
    });

    const request = abstract<{ id: string }>("request");

    const handler = scoped({
      name: "handler",
      dependencies: { database, request },
      factory: ({ database, request }) => ({
        run: () => `${database.name}:${request.id}`,
      }),
    });

    const app = await resolve(database);

    await using scope = await openScope(handler, {
      parent: app,
      implementations: [request.implement(value({ id: "r1" }))],
    });

    expect(scope.data.run()).toBe("db:r1");
    expect(databaseBuilds).toBe(1);
    expect(scope.getNode(database)).toBe(app.data);
  });

  it("releases only what the scope built, not borrowed parent nodes", async () => {
    const released: string[] = [];

    const database = container({
      name: "database",
      dependencies: {},
      factory: () => ({
        [OnDispose]: () => {
          released.push("database");
        },
      }),
    });

    const tx = scoped({
      name: "tx",
      dependencies: { database },
      factory: ({ database: _database }) => ({
        [OnDispose]: () => {
          released.push("tx");
        },
      }),
    });

    const app = await resolve(database);

    const scope = await openScope(tx, { parent: app });
    await scope.dispose();

    expect(released).toEqual(["tx"]);
    expect(app.data).toBeDefined();

    await app.dispose();
    expect(released).toEqual(["tx", "database"]);
  });

  it("builds a fresh scoped graph per openScope call", async () => {
    const request = abstract<{ id: string }>("request");
    let builds = 0;

    const handler = scoped({
      name: "handler",
      dependencies: { request },
      factory: ({ request }) => {
        builds += 1;
        return { id: request.id, builds };
      },
    });

    const parent = await resolve(
      container({ name: "root", dependencies: {}, factory: () => ({}) }),
    );

    const first = await openScope(handler, {
      parent,
      implementations: [request.implement(value({ id: "a" }))],
    });
    const second = await openScope(handler, {
      parent,
      implementations: [request.implement(value({ id: "b" }))],
    });

    expect(first.data).toEqual({ id: "a", builds: 1 });
    expect(second.data).toEqual({ id: "b", builds: 2 });
    expect(first.data).not.toBe(second.data);

    await first.dispose();
    await second.dispose();
    await parent.dispose();
  });

  it("supports nested scopes that borrow from an outer scope", async () => {
    const released: string[] = [];

    const process = container({
      name: "process",
      dependencies: {},
      factory: () => ({
        [OnDispose]: () => {
          released.push("process");
        },
      }),
    });

    const outer = scoped({
      name: "outer",
      dependencies: { process },
      factory: ({ process: _process }) => ({
        label: "outer",
        [OnDispose]: () => {
          released.push("outer");
        },
      }),
    });

    const inner = scoped({
      name: "inner",
      dependencies: { outer, process },
      factory: ({ outer, process: _process }) => ({
        from: outer.label,
        [OnDispose]: () => {
          released.push("inner");
        },
      }),
    });

    const app = await resolve(process);
    const mid = await openScope(outer, { parent: app });
    const leaf = await openScope(inner, { parent: mid });

    expect(leaf.data.from).toBe("outer");
    expect(leaf.getNode(process)).toBe(app.data);
    expect(leaf.getNode(outer)).toBe(mid.data);

    await leaf.dispose();
    expect(released).toEqual(["inner"]);

    await mid.dispose();
    expect(released).toEqual(["inner", "outer"]);

    await app.dispose();
    expect(released).toEqual(["inner", "outer", "process"]);
  });

  it("waits for an inner scope before releasing the outer scope", async () => {
    const released: string[] = [];

    const process = container({
      name: "process",
      dependencies: {},
      factory: () => ({}),
    });

    const outer = scoped({
      name: "outer",
      dependencies: { process },
      factory: ({ process: _process }) => ({
        [OnDispose]: () => {
          released.push("outer");
        },
      }),
    });

    const inner = scoped({
      name: "inner",
      dependencies: { outer, process },
      factory: ({ outer: _outer, process: _process }) => ({
        [OnDispose]: () => {
          released.push("inner");
        },
      }),
    });

    const app = await resolve(process);
    const mid = await openScope(outer, { parent: app });
    const leaf = await openScope(inner, { parent: mid });

    let midDone = false;
    const disposing = mid.dispose().then(() => {
      midDone = true;
    });

    await new Promise((done) => setTimeout(done, 30));
    expect(midDone).toBe(false);
    expect(released).toEqual([]);

    await leaf.dispose();
    await disposing;

    expect(midDone).toBe(true);
    expect(released).toEqual(["inner", "outer"]);

    await app.dispose();
  });

  it("releases scoped nodes on a failed openScope", async () => {
    const released: string[] = [];

    const process = container({
      name: "process",
      dependencies: {},
      factory: () => ({
        [OnDispose]: () => {
          released.push("process");
        },
      }),
    });

    const ok = scoped({
      name: "ok",
      dependencies: { process },
      factory: ({ process: _process }) => ({
        [OnDispose]: () => {
          released.push("ok");
        },
      }),
    });

    const boom = scoped({
      name: "boom",
      dependencies: { ok },
      factory: () => {
        throw new Error("factory failed");
      },
    });

    const app = await resolve(process);

    await expect(openScope(boom, { parent: app })).rejects.toThrow(
      "factory failed",
    );
    expect(released).toEqual(["ok"]);

    await app.dispose();
    expect(released).toEqual(["ok", "process"]);
  });

  it("propagates request data through a deep scoped graph", async () => {
    const request = abstract<{ userId: string }>("request");

    const process = container({
      name: "process",
      dependencies: {},
      factory: () => ({ store: new Map<string, string[]>() }),
    });

    const log = scoped({
      name: "log",
      dependencies: { request },
      factory: ({ request }) => {
        const lines: string[] = [];
        return {
          lines,
          info: (message: string) => {
            lines.push(`${request.userId}:${message}`);
          },
        };
      },
    });

    const repo = scoped({
      name: "repo",
      dependencies: { process, request, log },
      factory: ({ process, request, log }) => ({
        add: (text: string) => {
          const list = process.store.get(request.userId) ?? [];
          list.push(text);
          process.store.set(request.userId, list);
          log.info(`added:${text}`);
        },
        list: () => process.store.get(request.userId) ?? [],
      }),
    });

    const handler = scoped({
      name: "handler",
      dependencies: { repo, log },
      factory: ({ repo, log }) => ({ repo, log }),
    });

    const app = await resolve(process);

    await using one = await openScope(handler, {
      parent: app,
      implementations: [request.implement(value({ userId: "u1" }))],
    });
    one.data.repo.add("a");

    await using two = await openScope(handler, {
      parent: app,
      implementations: [request.implement(value({ userId: "u2" }))],
    });
    two.data.repo.add("b");

    expect(one.data.repo.list()).toEqual(["a"]);
    expect(two.data.repo.list()).toEqual(["b"]);
    expect(one.data.log.lines).toEqual(["u1:added:a"]);
    expect(two.data.log.lines).toEqual(["u2:added:b"]);
    expect(app.data.store.get("u1")).toEqual(["a"]);
    expect(app.data.store.get("u2")).toEqual(["b"]);
  });

  it("honours disposeTimeout on scoped release", async () => {
    const process = container({
      name: "process",
      dependencies: {},
      factory: () => ({}),
    });

    const stuck = scoped({
      name: "stuck",
      dependencies: { process },
      factory: ({ process: _process }) => ({
        [OnDispose]: () => new Promise<void>(() => {}),
      }),
    });

    const peer = scoped({
      name: "peer",
      dependencies: { process },
      factory: ({ process: _process }) => {
        const state = { done: false };
        return {
          state,
          [OnDispose]: () => {
            state.done = true;
          },
        };
      },
    });

    const root = scoped({
      name: "root",
      dependencies: { stuck, peer },
      factory: (parts) => parts,
    });

    const app = await resolve(process);
    const scope = await openScope(root, {
      parent: app,
      disposeTimeout: 20,
    });
    const peerState = scope.getNode(peer).state;

    const error = await scope.dispose().catch((reason: unknown) => reason);

    expect(peerState.done).toBe(true);
    expect((error as AggregateError).errors[0]).toMatchObject({
      message: expect.stringContaining("[di:dispose:to] Container stuck"),
    });

    await app.dispose();
  });

  it("works with await using", async () => {
    const released: string[] = [];

    const process = container({
      name: "process",
      dependencies: {},
      factory: () => ({}),
    });

    const unit = scoped({
      name: "unit",
      dependencies: { process },
      factory: ({ process: _process }) => ({
        [OnDispose]: () => {
          released.push("unit");
        },
      }),
    });

    const app = await resolve(process);

    {
      await using scope = await openScope(unit, { parent: app });
      expect(scope.data).toBeDefined();
    }

    expect(released).toEqual(["unit"]);
    await app.dispose();
  });
});

describe("resolve and scoped", () => {
  it("rejects a scoped container in a plain resolve", async () => {
    const unit = scoped({
      name: "unit",
      dependencies: {},
      factory: () => 1,
    });

    await expect(resolve(unit)).rejects.toThrow(/\[di:resolve:sc\]/);
  });

  it("rejects a process graph that depends on a scoped container", async () => {
    const unit = scoped({
      name: "unit",
      dependencies: {},
      factory: () => 1,
    });

    const app = container({
      name: "app",
      dependencies: { unit },
      factory: ({ unit }) => unit,
    });

    await expect(resolve(app)).rejects.toThrow(/\[di:resolve:sc\]/);
  });

  it("builds a scoped container through openScope without a process parent graph", async () => {
    const unit = scoped({
      name: "unit",
      dependencies: {},
      factory: () => 7,
    });

    const parent = await resolve(
      container({ name: "root", dependencies: {}, factory: () => ({}) }),
    );
    const resolved = await openScope(unit, { parent });
    expect(resolved.data).toBe(7);
    await resolved.dispose();
    await parent.dispose();
  });

  it("borrows process nodes through openScope", async () => {
    let builds = 0;

    const shared = container({
      name: "shared",
      dependencies: {},
      factory: () => {
        builds += 1;
        return { n: builds };
      },
    });

    const child = scoped({
      name: "child",
      dependencies: { shared },
      factory: ({ shared }) => shared.n,
    });

    const parent = await resolve(shared);
    const nested = await openScope(child, { parent });

    expect(nested.data).toBe(1);
    expect(builds).toBe(1);

    await nested.dispose();
    await parent.dispose();
  });

  it("rejects a process container missing from the parent", async () => {
    const orphan = container({
      name: "orphan",
      dependencies: {},
      factory: () => ({ ok: true }),
    });

    const child = scoped({
      name: "child",
      dependencies: { orphan },
      factory: ({ orphan }) => orphan,
    });

    const parent = await resolve(
      container({ name: "root", dependencies: {}, factory: () => ({}) }),
    );

    await expect(openScope(child, { parent })).rejects.toThrow(
      /\[di:resolve:np\]/,
    );
    await parent.dispose();
  });

  it("allows value() nodes that are not on the parent", async () => {
    const child = scoped({
      name: "child",
      dependencies: { label: value("hello") },
      factory: ({ label }) => label,
    });

    const parent = await resolve(
      container({ name: "root", dependencies: {}, factory: () => ({}) }),
    );

    const scope = await openScope(child, { parent });
    expect(scope.data).toBe("hello");
    await scope.dispose();
    await parent.dispose();
  });
});

describe("parent dispose and nested scopes", () => {
  it("waits for open scopes before releasing parent nodes", async () => {
    const released: string[] = [];

    const database = container({
      name: "database",
      dependencies: {},
      factory: () => ({
        [OnDispose]: () => {
          released.push("database");
        },
      }),
    });

    const unit = scoped({
      name: "unit",
      dependencies: { database },
      factory: ({ database: _database }) => ({
        [OnDispose]: () => {
          released.push("unit");
        },
      }),
    });

    const app = await resolve(database);
    const scope = await openScope(unit, { parent: app });

    let parentDone = false;
    const disposing = app.dispose().then(() => {
      parentDone = true;
    });

    await new Promise((done) => setTimeout(done, 30));
    expect(parentDone).toBe(false);
    expect(released).toEqual([]);

    await scope.dispose();
    await disposing;

    expect(parentDone).toBe(true);
    expect(released).toEqual(["unit", "database"]);
  });

  it("refuses openScope after parent dispose has started", async () => {
    const database = container({
      name: "database",
      dependencies: {},
      factory: () => ({}),
    });

    const unit = scoped({
      name: "unit",
      dependencies: { database },
      factory: () => ({}),
    });

    const app = await resolve(database);
    const scope = await openScope(unit, { parent: app });

    const disposing = app.dispose();

    await expect(openScope(unit, { parent: app })).rejects.toThrow(
      /\[di:resolve:sd\]/,
    );

    await scope.dispose();
    await disposing;
  });

  it("refuses openScope after parent dispose has finished", async () => {
    const database = container({
      name: "database",
      dependencies: {},
      factory: () => ({}),
    });

    const unit = scoped({
      name: "unit",
      dependencies: { database },
      factory: () => ({}),
    });

    const app = await resolve(database);
    await app.dispose();

    await expect(openScope(unit, { parent: app })).rejects.toThrow(
      /\[di:resolve:ad\]/,
    );
  });

  it("times out waiting for nested scopes without releasing parent nodes", async () => {
    const released: string[] = [];

    const database = container({
      name: "database",
      dependencies: {},
      factory: () => ({
        [OnDispose]: () => {
          released.push("database");
        },
      }),
    });

    const unit = scoped({
      name: "unit",
      dependencies: { database },
      factory: () => ({}),
    });

    const app = await resolve(database, { disposeTimeout: 20 });
    const scope = await openScope(unit, { parent: app });

    await expect(app.dispose()).rejects.toThrow(/\[di:dispose:ct\]/);
    expect(released).toEqual([]);
    expect(app.data).toBeDefined();

    // Shutdown was started: new scopes stay refused even though dispose timed out.
    await expect(openScope(unit, { parent: app })).rejects.toThrow(
      /\[di:resolve:sd\]/,
    );

    await scope.dispose();
    await app.dispose();
    expect(released).toEqual(["database"]);
  });

  it("allows send while dispose is waiting for nested scopes", async () => {
    const seen: string[] = [];

    const database = container({
      name: "database",
      dependencies: {},
      factory: () => ({
        [OnEvent]: (name: string) => {
          seen.push(name);
        },
      }),
    });

    const unit = scoped({
      name: "unit",
      dependencies: { database },
      factory: () => ({}),
    });

    const app = await resolve(database);
    const scope = await openScope(unit, { parent: app });

    const disposing = app.dispose();
    await app.send("stop-listening");
    expect(seen).toEqual(["stop-listening"]);

    await scope.dispose();
    await disposing;
  });

  it("does not deliver scope send to borrowed parent nodes", async () => {
    const parentHits: string[] = [];
    const scopeHits: string[] = [];

    const database = container({
      name: "database",
      dependencies: {},
      factory: () => ({
        [OnEvent]: (name: string) => {
          parentHits.push(name);
        },
      }),
    });

    const unit = scoped({
      name: "unit",
      dependencies: { database },
      factory: ({ database: _database }) => ({
        [OnEvent]: (name: string) => {
          scopeHits.push(name);
        },
      }),
    });

    const app = await resolve(database);
    const scope = await openScope(unit, { parent: app });

    await scope.send("from-scope");
    expect(scopeHits).toEqual(["from-scope"]);
    expect(parentHits).toEqual([]);

    await app.send("from-parent");
    expect(parentHits).toEqual(["from-parent"]);

    await scope.dispose();
    await app.dispose();
  });

  it("releases the retain when openScope fails to build", async () => {
    const released: string[] = [];

    const database = container({
      name: "database",
      dependencies: {},
      factory: () => ({
        [OnDispose]: () => {
          released.push("database");
        },
      }),
    });

    const boom = scoped({
      name: "boom",
      dependencies: { database },
      factory: () => {
        throw new Error("factory failed");
      },
    });

    const app = await resolve(database);

    await expect(openScope(boom, { parent: app })).rejects.toThrow(
      "factory failed",
    );

    await app.dispose();
    expect(released).toEqual(["database"]);
  });
});
