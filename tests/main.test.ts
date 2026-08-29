import {
  AbstractContainer,
  ContainerDescription,
  ContainerImplementation,
  type Dependencies,
  OnDispose,
  OnEvent,
  abstract,
  container,
  resolve,
} from "../src/main.js";

describe("container", () => {
  it("creates a description with id, dependencies, factory and name", () => {
    const factory = () => ({ value: 1 });
    const desc = container({
      name: "settings",
      dependencies: {},
      factory,
    });

    expect(desc).toBeInstanceOf(ContainerDescription);
    expect(desc.name).toBe("settings");
    expect(desc.dependencies).toEqual({});
    expect(desc.factory).toBe(factory);
    expect(typeof desc.id).toBe("string");
    expect(typeof desc.replace).toBe("function");
  });

  it("allows omitting name", () => {
    const desc = container({
      dependencies: {},
      factory: () => 0,
    });

    expect(desc.name).toBeUndefined();
  });

  it("replace binds original id to a new concrete container", () => {
    const original = container({
      name: "original",
      dependencies: {},
      factory: () => ({ version: 1 }),
    });
    const replacement = container({
      name: "replacement",
      dependencies: {},
      factory: () => ({ version: 2 }),
    });

    const impl = original.replace(replacement);

    expect(impl).toBeInstanceOf(ContainerImplementation);
    expect(impl.id).toBe(original.id);
    expect(impl.container).toBe(replacement);
  });
});

describe("abstract", () => {
  it("creates an abstract with id and name", () => {
    const abs = abstract<{ name: string }>("character");

    expect(abs).toBeInstanceOf(AbstractContainer);
    expect(abs.name).toBe("character");
    expect(typeof abs.id).toBe("string");
    expect(typeof abs.implement).toBe("function");
  });

  it("allows omitting name", () => {
    const abs = abstract();

    expect(abs.name).toBeUndefined();
  });

  it("implement binds abstract id to a concrete container", () => {
    const abs = abstract<{ name: string }>("character");
    const concrete = container({
      name: "john",
      dependencies: {},
      factory: () => ({ name: "John" }),
    });

    const impl = abs.implement(concrete);

    expect(impl).toBeInstanceOf(ContainerImplementation);
    expect(impl.id).toBe(abs.id);
    expect(impl.container).toBe(concrete);
  });
});

describe("resolve", () => {
  it("resolves a leaf container and exposes data", async () => {
    const settings = container({
      name: "settings",
      dependencies: {},
      factory: () => ({ hp: 100, mp: 50 }),
    });

    const resolved = await resolve(settings);

    expect(resolved.data).toEqual({ hp: 100, mp: 50 });
    expect(resolved.getNode(settings)).toBe(resolved.data);
  });

  it("resolves nested dependencies and injects them into factory", async () => {
    const settings = container({
      name: "settings",
      dependencies: {},
      factory: () => ({ hp: 100, mp: 100 }),
    });
    const app = container({
      name: "app",
      dependencies: { settings },
      factory: ({ settings }) => ({
        text: `${settings.hp}/${settings.mp}`,
      }),
    });

    const resolved = await resolve(app);

    expect(resolved.data.text).toBe("100/100");
    expect(resolved.getNode(settings)).toEqual({ hp: 100, mp: 100 });
  });

  it("supports async factories", async () => {
    const settings = container({
      name: "settings",
      dependencies: {},
      factory: async () => {
        await Promise.resolve();
        return { hp: 10 };
      },
    });

    const resolved = await resolve(settings);

    expect(resolved.data).toEqual({ hp: 10 });
  });

  it("builds a chain strictly from the deepest dependency up", async () => {
    const built: string[] = [];
    const a = container({
      name: "a",
      dependencies: {},
      factory: () => {
        built.push("a");
        return "a";
      },
    });
    const b = container({
      name: "b",
      dependencies: { a },
      factory: () => {
        built.push("b");
        return "b";
      },
    });
    const c = container({
      name: "c",
      dependencies: { b },
      factory: () => {
        built.push("c");
        return "c";
      },
    });

    await resolve(c);

    expect(built).toEqual(["a", "b", "c"]);
  });

  it("creates dependencies before dependents", async () => {
    const sequence: string[] = [];
    const settings = container({
      name: "settings",
      dependencies: {},
      factory: () => {
        sequence.push("settings");
        return { hp: 1 };
      },
    });
    const character = container({
      name: "character",
      dependencies: {},
      factory: () => {
        sequence.push("character");
        return { name: "John" };
      },
    });
    const app = container({
      name: "app",
      dependencies: { character, settings },
      factory: () => {
        sequence.push("app");
        return {};
      },
    });

    await resolve(app);

    expect(sequence.at(-1)).toBe("app");
    expect(sequence).toContain("settings");
    expect(sequence).toContain("character");
    expect(sequence.indexOf("settings")).toBeLessThan(sequence.indexOf("app"));
    expect(sequence.indexOf("character")).toBeLessThan(sequence.indexOf("app"));
  });

  it("resolves abstract via implementations list", async () => {
    const character = abstract<{ name: string }>("abstract-character");
    const characterImplementation = character.implement(
      container({
        name: "character-implementation",
        dependencies: {},
        factory: () => ({ name: "John" }),
      }),
    );
    const app = container({
      name: "app",
      dependencies: { character },
      factory: ({ character }) => ({ greet: `hi ${character.name}` }),
    });

    const resolved = await resolve(app, {
      implementations: [characterImplementation],
    });

    expect(resolved.data.greet).toBe("hi John");
  });

  it("resolves inline implementation used as a dependency", async () => {
    const character = abstract<{ name: string }>("abstract-character");
    const characterImplementation = character.implement(
      container({
        name: "character-implementation",
        dependencies: {},
        factory: () => ({ name: "John" }),
      }),
    );
    const settings = container({
      name: "settings",
      dependencies: {},
      factory: () => ({ hp: 100, mp: 100 }),
    });
    const app2 = container({
      name: "app2",
      dependencies: {
        character: characterImplementation,
        settings,
      },
      factory: ({ character, settings }) => ({
        print: () =>
          `${character.name} is printing ${settings.hp} hp and ${settings.mp} mp`,
      }),
    });

    const resolved = await resolve(app2, {});

    expect(resolved.data.print()).toBe("John is printing 100 hp and 100 mp");
    expect(resolved.getNode(settings)).toEqual({ hp: 100, mp: 100 });
  });

  it("keeps unlimited implementations of one abstract apart", async () => {
    const character = abstract<{ who: string }>("character");
    const names = ["john", "jane", "jack", "judy", "jim"];
    const implementations = Object.fromEntries(
      names.map((who) => [
        who,
        character.implement(
          container({ name: who, dependencies: {}, factory: () => ({ who }) }),
        ),
      ]),
    );
    const app = container({
      name: "app",
      dependencies: implementations,
      factory: (characters) =>
        Object.values(characters).map((each) => each.who),
    });

    const resolved = await resolve(app);

    expect(resolved.data).toEqual(names);
  });

  it("keeps implementations apart regardless of declaration order", async () => {
    const character = abstract<{ who: string }>("character");
    const john = character.implement(
      container({
        name: "john",
        dependencies: {},
        factory: () => ({ who: "john" }),
      }),
    );
    const jane = character.implement(
      container({
        name: "jane",
        dependencies: {},
        factory: () => ({ who: "jane" }),
      }),
    );
    const straight = container({
      name: "straight",
      dependencies: { first: john, second: jane },
      factory: ({ first, second }) => `${first.who}+${second.who}`,
    });
    const reversed = container({
      name: "reversed",
      dependencies: { second: jane, first: john },
      factory: ({ first, second }) => `${first.who}+${second.who}`,
    });

    expect((await resolve(straight)).data).toBe("john+jane");
    expect((await resolve(reversed)).data).toBe("john+jane");
  });

  it("builds implementations that have their own dependencies", async () => {
    const character = abstract<{ who: string }>("character");
    const settings = container({
      name: "settings",
      dependencies: {},
      factory: () => ({ hp: 7 }),
    });
    const named = (who: string) =>
      character.implement(
        container({
          name: who,
          dependencies: { settings },
          factory: ({ settings }) => ({ who: `${who}-${settings.hp}` }),
        }),
      );
    const app = container({
      name: "app",
      dependencies: { john: named("john"), jane: named("jane") },
      factory: ({ john, jane }) => [john.who, jane.who],
    });

    const resolved = await resolve(app);

    expect(resolved.data).toEqual(["john-7", "jane-7"]);
    expect(resolved.getNode(settings)).toEqual({ hp: 7 });
  });

  it("builds one description once no matter how it is referenced", async () => {
    const calls: string[] = [];
    const concrete = container({
      name: "concrete",
      dependencies: {},
      factory: () => {
        calls.push("concrete");
        return { n: 1 };
      },
    });
    const character = abstract<{ n: number }>("character");
    const app = container({
      name: "app",
      dependencies: {
        direct: concrete,
        viaAbstract: character.implement(concrete),
        viaAbstractAgain: character.implement(concrete),
      },
      factory: ({ direct, viaAbstract, viaAbstractAgain }) => ({
        shared: direct === viaAbstract && direct === viaAbstractAgain,
      }),
    });

    const resolved = await resolve(app);

    expect(calls).toEqual(["concrete"]);
    expect(resolved.data.shared).toBe(true);
  });

  it("getNode finds an implementation by its concrete container", async () => {
    const character = abstract<{ who: string }>("character");
    const john = container({
      name: "john",
      dependencies: {},
      factory: () => ({ who: "john" }),
    });
    const app = container({
      name: "app",
      dependencies: { character: character.implement(john) },
      factory: ({ character }) => character,
    });

    const resolved = await resolve(app);

    expect(resolved.getNode(john)).toEqual({ who: "john" });
  });

  it("applies replace to a description reached through an implementation", async () => {
    const character = abstract<{ who: string }>("character");
    const john = container({
      name: "john",
      dependencies: {},
      factory: () => ({ who: "john" }),
    });
    const jane = container({
      name: "jane",
      dependencies: {},
      factory: () => ({ who: "jane" }),
    });
    const app = container({
      name: "app",
      dependencies: { character: character.implement(john) },
      factory: ({ character }) => character,
    });

    const resolved = await resolve(app, {
      implementations: [john.replace(jane)],
    });

    expect(resolved.data).toEqual({ who: "jane" });
  });

  it("lets a registered implementation win over an inline one", async () => {
    const character = abstract<{ who: string }>("character");
    const inline = container({
      name: "inline",
      dependencies: {},
      factory: () => ({ who: "inline" }),
    });
    const registered = container({
      name: "registered",
      dependencies: {},
      factory: () => ({ who: "registered" }),
    });
    const app = container({
      name: "app",
      dependencies: { character: character.implement(inline) },
      factory: ({ character }) => character,
    });

    const resolved = await resolve(app, {
      implementations: [character.implement(registered)],
    });

    expect(resolved.data).toEqual({ who: "registered" });
  });

  it("resolves via replace implementation", async () => {
    const settings = container({
      name: "settings",
      dependencies: {},
      factory: () => ({ hp: 1 }),
    });
    const settingsV2 = container({
      name: "settings-v2",
      dependencies: {},
      factory: () => ({ hp: 2 }),
    });
    const app = container({
      name: "app",
      dependencies: { settings },
      factory: ({ settings }) => settings,
    });

    const resolved = await resolve(app, {
      implementations: [settings.replace(settingsV2)],
    });

    expect(resolved.data).toEqual({ hp: 2 });
    expect(resolved.getNode(settings)).toEqual({ hp: 2 });
  });

  it("chains implementations that replace each other", async () => {
    const base = container({
      name: "base",
      dependencies: {},
      factory: () => ({ n: 1 }),
    });
    const mid = container({
      name: "mid",
      dependencies: {},
      factory: () => ({ n: 2 }),
    });
    const final = container({
      name: "final",
      dependencies: {},
      factory: () => ({ n: 3 }),
    });

    const resolved = await resolve(base, {
      implementations: [base.replace(mid), mid.replace(final)],
    });

    expect(resolved.data).toEqual({ n: 3 });
  });

  it("gives every resolve its own instances", async () => {
    const calls: string[] = [];
    const settings = container({
      name: "settings",
      dependencies: {},
      factory: () => {
        calls.push("settings");
        return { hp: 100 };
      },
    });
    const app = container({
      name: "app",
      dependencies: { settings },
      factory: ({ settings }) => ({ settings }),
    });

    const first = await resolve(app);
    const second = await resolve(app);

    expect(calls).toEqual(["settings", "settings"]);
    expect(first.data.settings).not.toBe(second.data.settings);
  });

  it("shares one node value across the whole resolve", async () => {
    const settings = container({
      name: "settings",
      dependencies: {},
      factory: () => ({ hp: 100 }),
    });
    const left = container({
      name: "left",
      dependencies: { settings },
      factory: ({ settings }) => settings,
    });
    const right = container({
      name: "right",
      dependencies: { settings },
      factory: ({ settings }) => settings,
    });
    const app = container({
      name: "app",
      dependencies: { left, right },
      factory: ({ left, right }) => ({ left, right }),
    });

    const resolved = await resolve(app);
    resolved.getNode(settings).hp = 999;

    expect(resolved.data.left).toBe(resolved.data.right);
    expect(resolved.data.left.hp).toBe(999);
  });

  it("getNode returns data for dependency nodes", async () => {
    const settings = container({
      name: "settings",
      dependencies: {},
      factory: () => ({ hp: 7 }),
    });
    const app = container({
      name: "app",
      dependencies: { settings },
      factory: () => ({ ok: true }),
    });

    const resolved = await resolve(app);

    expect(resolved.getNode(settings)).toEqual({ hp: 7 });
    expect(resolved.getNode(app)).toEqual({ ok: true });
  });
});

describe("resolve errors", () => {
  it("throws iae when the same implementation id is registered twice", async () => {
    const character = abstract<{ name: string }>("character");
    const first = character.implement(
      container({
        name: "first",
        dependencies: {},
        factory: () => ({ name: "A" }),
      }),
    );
    const second = character.implement(
      container({
        name: "second",
        dependencies: {},
        factory: () => ({ name: "B" }),
      }),
    );
    const app = container({
      name: "app",
      dependencies: { character },
      factory: () => ({}),
    });

    await expect(
      resolve(app, { implementations: [first, second] }),
    ).rejects.toThrow(/\[di:resolve:iae\]/);
  });

  it("throws icc when implementations replace each other in a cycle", async () => {
    const a = container({
      name: "a",
      dependencies: {},
      factory: () => ({ n: 1 }),
    });
    const b = container({
      name: "b",
      dependencies: {},
      factory: () => ({ n: 2 }),
    });

    await expect(
      resolve(a, { implementations: [a.replace(b), b.replace(a)] }),
    ).rejects.toThrow(/\[di:resolve:icc\]/);
  });

  it("throws icc when an implementation replaces itself", async () => {
    const a = container({
      name: "a",
      dependencies: {},
      factory: () => ({ n: 1 }),
    });

    await expect(
      resolve(a, { implementations: [a.replace(a)] }),
    ).rejects.toThrow(/\[di:resolve:icc\]/);
  });

  it("throws ccnf when abstract has no concrete implementation", async () => {
    const character = abstract<{ name: string }>("abstract-character");
    const app = container({
      name: "app",
      dependencies: { character },
      factory: () => ({}),
    });

    await expect(resolve(app)).rejects.toThrow(
      /\[di:resolve:ccnf\].*abstract-character/,
    );
  });

  it("throws ic for an invalid container object", async () => {
    await expect(resolve({} as never)).rejects.toThrow(/\[di:resolve:ic\]/);
  });

  it("throws nnf when getNode asks for a container not in the graph", async () => {
    const settings = container({
      name: "settings",
      dependencies: {},
      factory: () => ({ hp: 1 }),
    });
    const other = container({
      name: "other",
      dependencies: {},
      factory: () => ({ x: 1 }),
    });

    const resolved = await resolve(settings);

    expect(() => resolved.getNode(other)).toThrow(/\[di:resolve:nnf\]/);
  });

  it("freezes dependencies so the graph cannot be mutated later", () => {
    const desc = container({
      name: "settings",
      dependencies: {},
      factory: () => 1,
    });

    expect(Object.isFrozen(desc.dependencies)).toBe(true);
    expect(() => {
      (desc.dependencies as Record<string, unknown>)["extra"] = desc;
    }).toThrow();
  });

  it("throws dc with container names on cyclic dependencies", async () => {
    // Bypass container() so the cycle can be wired after both nodes exist;
    // public construction freezes dependencies and forbids this mutation.
    const depsA: Record<string, ContainerDescription> = {};
    const depsB: Record<string, ContainerDescription> = {};
    const a = new ContainerDescription("id-a", "a", depsA, () => "a");
    const b = new ContainerDescription("id-b", "b", depsB, () => "b");
    depsA["b"] = b;
    depsB["a"] = a;

    await expect(resolve(a)).rejects.toThrow(
      /\[di:resolve:dc\] Dependency cycle: a -> b -> a/,
    );
  });

  it("throws ui when a registered implementation is never asked for", async () => {
    const settings = container({
      name: "settings",
      dependencies: {},
      factory: () => ({ hp: 1 }),
    });
    const unused = container({
      name: "unused",
      dependencies: {},
      factory: () => ({ hp: 99 }),
    });
    const app = container({
      name: "app",
      dependencies: {},
      factory: () => ({ ok: true }),
    });

    await expect(
      resolve(app, { implementations: [settings.replace(unused)] }),
    ).rejects.toThrow(/\[di:resolve:ui\].*unused/);
  });

  it("does not report intermediate links of an implementation chain as unused", async () => {
    const base = container({
      name: "base",
      dependencies: {},
      factory: () => ({ n: 1 }),
    });
    const mid = container({
      name: "mid",
      dependencies: {},
      factory: () => ({ n: 2 }),
    });
    const final = container({
      name: "final",
      dependencies: {},
      factory: () => ({ n: 3 }),
    });

    const resolved = await resolve(base, {
      implementations: [base.replace(mid), mid.replace(final)],
    });

    expect(resolved.data).toEqual({ n: 3 });
  });

  it("throws nnf with a hint when getNode asks for an abstract", async () => {
    const character = abstract<{ who: string }>("character");
    const john = container({
      name: "john",
      dependencies: {},
      factory: () => ({ who: "john" }),
    });
    const app = container({
      name: "app",
      dependencies: { character: character.implement(john) },
      factory: ({ character }) => character,
    });

    const resolved = await resolve(app);

    expect(() => resolved.getNode(character)).toThrow(
      /\[di:resolve:nnf\] Node character not found.*implementations/,
    );
  });
});

describe("container validation", () => {
  it("throws if when the factory is not a function", () => {
    expect(() =>
      container({ name: "broken", dependencies: {}, factory: 1 as never }),
    ).toThrow(/\[di:container:if\].*broken/);
  });

  it("throws id when dependencies are not an object", () => {
    expect(() =>
      container({
        name: "broken",
        dependencies: undefined as never,
        factory: () => 1,
      }),
    ).toThrow(/\[di:container:id\].*broken/);
  });

  it("throws ic naming the slot that is not a container", () => {
    expect(() =>
      container({
        name: "broken",
        dependencies: { settings: {} as never },
        factory: () => 1,
      }),
    ).toThrow(/\[di:container:ic\].*broken.*"settings"/);
  });

  it("throws when an implementation is not built by container()", () => {
    const character = abstract<{ who: string }>("character");
    const settings = container({
      name: "settings",
      dependencies: {},
      factory: () => ({ who: "x" }),
    });

    expect(() => character.implement(undefined as never)).toThrow(
      /\[di:implementation:ic\]/,
    );
    expect(() => settings.replace(character as never)).toThrow(
      /\[di:implementation:ic\]/,
    );
  });
});

describe("dispose", () => {
  const graphOf = (released: string[]) => {
    const settings = container({
      name: "settings",
      dependencies: {},
      factory: () => ({
        hp: 1,
        [OnDispose]: () => released.push("settings"),
      }),
    });
    return container({
      name: "app",
      dependencies: { settings },
      factory: () => ({
        ok: true,
        [OnDispose]: () => released.push("app"),
      }),
    });
  };

  it("releases containers against build order", async () => {
    const released: string[] = [];
    const resolved = await resolve(graphOf(released));

    await resolved.dispose();

    expect(released).toEqual(["app", "settings"]);
  });

  it("awaits async dispose before releasing the next container", async () => {
    const released: string[] = [];
    const slow = container({
      name: "slow",
      dependencies: {},
      factory: () => ({
        [OnDispose]: async () => {
          await new Promise((done) => setTimeout(done, 5));
          released.push("slow");
        },
      }),
    });
    const app = container({
      name: "app",
      dependencies: { slow },
      factory: () => ({ [OnDispose]: () => released.push("app") }),
    });

    const resolved = await resolve(app);
    await resolved.dispose();

    expect(released).toEqual(["app", "slow"]);
  });

  it("skips containers that own nothing", async () => {
    const plain = container({
      name: "plain",
      dependencies: {},
      factory: () => ({ hp: 1 }),
    });
    const primitive = container({
      name: "primitive",
      dependencies: {},
      factory: () => 42,
    });
    const app = container({
      name: "app",
      dependencies: { plain, primitive },
      factory: () => ({ ok: true }),
    });

    const resolved = await resolve(app);

    await expect(resolved.dispose()).resolves.toBeUndefined();
  });

  it("does nothing on a second dispose", async () => {
    const released: string[] = [];
    const resolved = await resolve(graphOf(released));

    await resolved.dispose();
    await resolved.dispose();

    expect(released).toEqual(["app", "settings"]);
  });

  it("releases everyone even when one dispose fails and reports them together", async () => {
    const released: string[] = [];
    const first = container({
      name: "first",
      dependencies: {},
      factory: () => ({ [OnDispose]: () => released.push("first") }),
    });
    const second = container({
      name: "second",
      dependencies: { first },
      factory: () => ({
        [OnDispose]: () => {
          throw new Error("second is stuck");
        },
      }),
    });
    const app = container({
      name: "app",
      dependencies: { second },
      factory: () => ({
        [OnDispose]: () => {
          throw new Error("app is stuck");
        },
      }),
    });

    const resolved = await resolve(app);

    await expect(resolved.dispose()).rejects.toThrow(
      /\[di:dispose:df\] 2 container\(s\) failed to dispose/,
    );
    expect(released).toEqual(["first"]);
  });

  it("keeps disposal of separate resolves apart", async () => {
    const released: string[] = [];
    const app = graphOf(released);

    const first = await resolve(app);
    await resolve(app);
    await first.dispose();

    expect(released).toEqual(["app", "settings"]);
  });

  it("releases a shared container once", async () => {
    const released: string[] = [];
    const shared = container({
      name: "shared",
      dependencies: {},
      factory: () => ({ [OnDispose]: () => released.push("shared") }),
    });
    const left = container({
      name: "left",
      dependencies: { shared },
      factory: () => ({}),
    });
    const right = container({
      name: "right",
      dependencies: { shared },
      factory: () => ({}),
    });
    const app = container({
      name: "app",
      dependencies: { left, right },
      factory: () => ({}),
    });

    const resolved = await resolve(app);
    await resolved.dispose();

    expect(released).toEqual(["shared"]);
  });

  it("throws ad when data is read after dispose", async () => {
    const resolved = await resolve(graphOf([]));

    await resolved.dispose();

    expect(() => resolved.data).toThrow(/\[di:resolve:ad\]/);
  });

  it("throws ad when getNode is called after dispose", async () => {
    const settings = container({
      name: "settings",
      dependencies: {},
      factory: () => ({ hp: 1 }),
    });
    const app = container({
      name: "app",
      dependencies: { settings },
      factory: () => ({ ok: true }),
    });

    const resolved = await resolve(app);
    await resolved.dispose();

    expect(() => resolved.getNode(settings)).toThrow(/\[di:resolve:ad\]/);
  });
});

describe("failed build", () => {
  const brokenApp = (dependencies: Dependencies) =>
    container({
      name: "app",
      dependencies,
      factory: () => {
        throw new Error("app is broken");
      },
    });

  it("releases what was already built", async () => {
    const released: string[] = [];
    const connection = container({
      name: "connection",
      dependencies: {},
      factory: () => ({ [OnDispose]: () => released.push("connection") }),
    });

    await expect(resolve(brokenApp({ connection }))).rejects.toThrow(
      "app is broken",
    );
    expect(released).toEqual(["connection"]);
  });

  it("releases the built part against build order", async () => {
    const released: string[] = [];
    const first = container({
      name: "first",
      dependencies: {},
      factory: () => ({ [OnDispose]: () => released.push("first") }),
    });
    const second = container({
      name: "second",
      dependencies: { first },
      factory: () => ({ [OnDispose]: () => released.push("second") }),
    });

    await expect(resolve(brokenApp({ second }))).rejects.toThrow(
      "app is broken",
    );
    expect(released).toEqual(["second", "first"]);
  });

  it("reports release failures together with the reason", async () => {
    const stuck = container({
      name: "stuck",
      dependencies: {},
      factory: () => ({
        [OnDispose]: () => {
          throw new Error("stuck is stuck");
        },
      }),
    });

    await expect(resolve(brokenApp({ stuck }))).rejects.toThrow(
      /\[di:resolve:rf\] Build failed and 1 container\(s\) failed to release/,
    );
  });

  it("keeps the reason first among reported errors", async () => {
    const stuck = container({
      name: "stuck",
      dependencies: {},
      factory: () => ({
        [OnDispose]: () => {
          throw new Error("stuck is stuck");
        },
      }),
    });

    const error = await resolve(brokenApp({ stuck })).catch(
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toMatchObject([
      { message: "app is broken" },
      { message: "stuck is stuck" },
    ]);
  });

  it("throws the reason as is when nothing needs releasing", async () => {
    const error = await resolve(brokenApp({})).catch(
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(AggregateError);
  });

  it("leaves an already resolved graph untouched", async () => {
    const released: string[] = [];
    const connection = container({
      name: "connection",
      dependencies: {},
      factory: () => ({ [OnDispose]: () => released.push("connection") }),
    });

    const resolved = await resolve(connection);
    await expect(resolve(brokenApp({ connection }))).rejects.toThrow(
      "app is broken",
    );

    // The failed resolve built its own connection and released only that one.
    expect(released).toEqual(["connection"]);
    expect(resolved.data).toBeDefined();
  });

  it("waits for factories still in flight before releasing", async () => {
    const released: string[] = [];
    const slow = container({
      name: "slow",
      dependencies: {},
      factory: async () => {
        await new Promise((done) => setTimeout(done, 30));
        return { [OnDispose]: () => released.push("slow") };
      },
    });
    const fast = container({
      name: "fast",
      dependencies: {},
      factory: () => {
        throw new Error("fast is broken");
      },
    });

    await expect(resolve(brokenApp({ slow, fast }))).rejects.toThrow(
      "fast is broken",
    );

    // Without the wait, slow would open its resource after the rollback.
    expect(released).toEqual(["slow"]);
  });

  it("reports several factory failures together", async () => {
    const first = container({
      name: "first",
      dependencies: {},
      factory: () => {
        throw new Error("first is broken");
      },
    });
    const second = container({
      name: "second",
      dependencies: {},
      factory: () => {
        throw new Error("second is broken");
      },
    });
    const app = container({
      name: "app",
      dependencies: { first, second },
      factory: () => ({}),
    });

    const error = await resolve(app).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).message).toMatch(
      /\[di:resolve:mf\] 2 factories failed/,
    );
    expect((error as AggregateError).errors).toMatchObject([
      { message: "first is broken" },
      { message: "second is broken" },
    ]);
  });
});

describe("parallel work", () => {
  const slowBuild = (name: string, ms: number) =>
    container({
      name,
      dependencies: {},
      factory: async () => {
        await new Promise((done) => setTimeout(done, ms));
        return name;
      },
    });

  it("builds independent branches at once", async () => {
    const app = container({
      name: "app",
      dependencies: {
        a: slowBuild("a", 80),
        b: slowBuild("b", 80),
        c: slowBuild("c", 80),
      },
      factory: (parts) => Object.values(parts).join(""),
    });

    const started = Date.now();
    const resolved = await resolve(app);

    expect(resolved.data).toBe("abc");
    expect(Date.now() - started).toBeLessThan(200);
  });

  it("still waits along a chain", async () => {
    const a = slowBuild("a", 40);
    const b = container({
      name: "b",
      dependencies: { a },
      factory: async ({ a }) => {
        await new Promise((done) => setTimeout(done, 40));
        return `${a}b`;
      },
    });
    const c = container({
      name: "c",
      dependencies: { b },
      factory: async ({ b }) => {
        await new Promise((done) => setTimeout(done, 40));
        return `${b}c`;
      },
    });

    const started = Date.now();
    const resolved = await resolve(c);

    expect(resolved.data).toBe("abc");
    expect(Date.now() - started).toBeGreaterThanOrEqual(110);
  });

  it("releases independent branches at once", async () => {
    const slowRelease = (name: string) =>
      container({
        name,
        dependencies: {},
        factory: () => ({
          [OnDispose]: () => new Promise((done) => setTimeout(done, 80)),
        }),
      });

    const app = container({
      name: "app",
      dependencies: {
        a: slowRelease("a"),
        b: slowRelease("b"),
        c: slowRelease("c"),
      },
      factory: () => ({}),
    });

    const resolved = await resolve(app);
    const started = Date.now();

    await resolved.dispose();

    expect(Date.now() - started).toBeLessThan(200);
  });
});

describe("standard disposal protocol", () => {
  it("releases data carrying Symbol.asyncDispose", async () => {
    const released: string[] = [];
    const app = container({
      name: "app",
      dependencies: {},
      factory: () => ({
        [Symbol.asyncDispose]: async () => {
          await Promise.resolve();
          released.push("app");
        },
      }),
    });

    const resolved = await resolve(app);
    await resolved.dispose();

    expect(released).toEqual(["app"]);
  });

  it("releases data carrying Symbol.dispose", async () => {
    const released: string[] = [];
    const app = container({
      name: "app",
      dependencies: {},
      factory: () => ({
        [Symbol.dispose]: () => {
          released.push("app");
        },
      }),
    });

    const resolved = await resolve(app);
    await resolved.dispose();

    expect(released).toEqual(["app"]);
  });

  it("prefers OnDispose when data carries both", async () => {
    const released: string[] = [];
    const app = container({
      name: "app",
      dependencies: {},
      factory: () => ({
        [OnDispose]: () => released.push("ours"),
        [Symbol.asyncDispose]: async () => released.push("standard"),
      }),
    });

    const resolved = await resolve(app);
    await resolved.dispose();

    expect(released).toEqual(["ours"]);
  });

  it("releases a resolve through await using", async () => {
    const released: string[] = [];
    const app = container({
      name: "app",
      dependencies: {},
      factory: () => ({ ok: true, [OnDispose]: () => released.push("app") }),
    });

    {
      await using resolved = await resolve(app);

      expect(resolved.data.ok).toBe(true);
      expect(released).toEqual([]);
    }

    expect(released).toEqual(["app"]);
  });
});

describe("send / OnEvent", () => {
  it("broadcasts to every owned node that carries OnEvent", async () => {
    const seen: string[] = [];
    const leaf = container({
      name: "leaf",
      dependencies: {},
      factory: () => ({
        [OnEvent]: (name: string, ...args: unknown[]) => {
          seen.push(`leaf:${name}:${args.join(",")}`);
        },
      }),
    });
    const app = container({
      name: "app",
      dependencies: { leaf },
      factory: () => ({
        [OnEvent]: (name: string) => {
          seen.push(`app:${name}`);
        },
      }),
    });

    const resolved = await resolve(app);
    await resolved.send("stop", 1, 2);

    expect(seen).toEqual(expect.arrayContaining(["leaf:stop:1,2", "app:stop"]));
    expect(seen).toHaveLength(2);
    await resolved.dispose();
  });

  it("skips nodes without OnEvent", async () => {
    const seen: string[] = [];
    const plain = container({
      name: "plain",
      dependencies: {},
      factory: () => ({ ok: true }),
    });
    const app = container({
      name: "app",
      dependencies: { plain },
      factory: () => ({
        [OnEvent]: (name: string) => {
          seen.push(name);
        },
      }),
    });

    const resolved = await resolve(app);
    await resolved.send("ping");

    expect(seen).toEqual(["ping"]);
    await resolved.dispose();
  });

  it("reports several handler failures together", async () => {
    const app = container({
      name: "app",
      dependencies: {
        a: container({
          name: "a",
          dependencies: {},
          factory: () => ({
            [OnEvent]: () => {
              throw new Error("a failed");
            },
          }),
        }),
        b: container({
          name: "b",
          dependencies: {},
          factory: () => ({
            [OnEvent]: () => {
              throw new Error("b failed");
            },
          }),
        }),
      },
      factory: () => ({}),
    });

    const resolved = await resolve(app);
    const error = await resolved.send("x").catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).message).toMatch(/\[di:event:ef\]/);
    await resolved.dispose();
  });

  it("throws ad when send is called after dispose", async () => {
    const resolved = await resolve(
      container({ name: "app", dependencies: {}, factory: () => ({}) }),
    );
    await resolved.dispose();

    await expect(resolved.send("x")).rejects.toThrow(/\[di:resolve:ad\]/);
  });
});

describe("dispose timeout", () => {
  const stuckGraph = (released: string[]) => {
    const leaf = container({
      name: "leaf",
      dependencies: {},
      factory: () => ({ [OnDispose]: () => released.push("leaf") }),
    });
    const stuck = container({
      name: "stuck",
      dependencies: { leaf },
      factory: () => ({ [OnDispose]: () => new Promise<void>(() => {}) }),
    });

    return container({
      name: "app",
      dependencies: { stuck },
      factory: () => ({ [OnDispose]: () => released.push("app") }),
    });
  };

  it("stops waiting for a stuck release and frees the rest", async () => {
    const released: string[] = [];
    const resolved = await resolve(stuckGraph(released), {
      disposeTimeout: 20,
    });

    const error = await resolved.dispose().catch((reason: unknown) => reason);

    // leaf sits under the stuck one and would never be reached without a budget.
    expect(released).toEqual(["app", "leaf"]);
    expect((error as AggregateError).errors[0]).toMatchObject({
      message: expect.stringContaining("[di:dispose:to] Container stuck"),
    });
  });

  it("waits forever when no budget is set", async () => {
    const released: string[] = [];
    const app = container({
      name: "app",
      dependencies: {},
      factory: () => ({
        [OnDispose]: async () => {
          await new Promise((done) => setTimeout(done, 60));
          released.push("app");
        },
      }),
    });

    const resolved = await resolve(app);

    await expect(resolved.dispose()).resolves.toBeUndefined();
    expect(released).toEqual(["app"]);
  });

  it("does not fire when releases finish in time", async () => {
    const released: string[] = [];
    const app = container({
      name: "app",
      dependencies: {},
      factory: () => ({ [OnDispose]: () => released.push("app") }),
    });

    const resolved = await resolve(app, { disposeTimeout: 500 });

    await expect(resolved.dispose()).resolves.toBeUndefined();
    expect(released).toEqual(["app"]);
  });

  it("applies the budget to a failed build too", async () => {
    const released: string[] = [];
    const stuck = container({
      name: "stuck",
      dependencies: {},
      factory: () => ({ [OnDispose]: () => new Promise<void>(() => {}) }),
    });
    const leaf = container({
      name: "leaf",
      dependencies: {},
      factory: () => ({ [OnDispose]: () => released.push("leaf") }),
    });
    const app = container({
      name: "app",
      dependencies: { stuck, leaf },
      factory: () => {
        throw new Error("app is broken");
      },
    });

    const error = await resolve(app, { disposeTimeout: 20 }).catch(
      (reason: unknown) => reason,
    );

    expect(released).toEqual(["leaf"]);
    expect((error as AggregateError).message).toMatch(/\[di:resolve:rf\]/);
  });
});

describe("copies of the package side by side", () => {
  // Two versions of this package can be installed at once, and then a container
  // from the other copy is a plain object here, known only by the shared key.
  const foreign = (name: string, data: unknown) =>
    ({
      [Symbol.for("@machine202502/di/kind")]: "description",
      id: `foreign-${name}`,
      name,
      dependencies: {},
      factory: () => data,
    }) as unknown as ContainerDescription;

  it("resolves a container built by another copy", async () => {
    const resolved = await resolve(foreign("settings", { hp: 7 }));

    expect(resolved.data).toEqual({ hp: 7 });
  });

  it("accepts a container from another copy as a dependency", async () => {
    const app = container({
      name: "app",
      dependencies: { settings: foreign("settings", { hp: 7 }) },
      factory: ({ settings }) => settings,
    });

    const resolved = await resolve(app);

    expect(resolved.data).toEqual({ hp: 7 });
  });

  it("releases data of another copy through the shared dispose key", async () => {
    const released: string[] = [];
    const settings = foreign("settings", {
      [Symbol.for("@machine202502/di/OnDispose")]: () =>
        released.push("settings"),
    });

    const resolved = await resolve(settings);
    await resolved.dispose();

    expect(released).toEqual(["settings"]);
  });

  it("delivers OnEvent on data from another copy", async () => {
    const seen: string[] = [];
    const settings = foreign("settings", {
      [Symbol.for("@machine202502/di/OnEvent")]: (name: string) => {
        seen.push(name);
      },
    });

    const resolved = await resolve(settings);
    await resolved.send("ping");

    expect(seen).toEqual(["ping"]);
    await resolved.dispose();
  });

  it("blames the version when a container carries no shared key", () => {
    expect(() =>
      container({
        name: "app",
        dependencies: {
          settings: { id: "container-0" } as unknown as ContainerDescription,
        },
        factory: () => 1,
      }),
    ).toThrow(/incompatible version of this package/);
  });

  it("gives ids a per-copy scope so copies never collide", () => {
    const settings = container({ dependencies: {}, factory: () => 1 });

    expect(settings.id).toMatch(/^container-[a-z0-9]+-\d+$/);
  });
});
