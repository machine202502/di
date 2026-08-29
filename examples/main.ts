/**
 * A real application assembled from containers: an Express API over SQLite.
 *
 * Resolving builds the database, opens the schema, wires the routes and starts
 * listening, in that order. A single dispose() unwinds it: the socket closes
 * first, the database last.
 *
 * Run it with `npm run example:main`.
 */
import type { Server } from "node:http";
import express from "express";
import sqlite3 from "sqlite3";
import { OnDispose, abstract, container, resolve } from "../src/index.js";

/* Time is a contract, so it can be frozen in tests instead of being a global. */

interface Clock {
  now(): Date;
}

const clock = abstract<Clock>("clock");

interface Note {
  id: number;
  text: string;
  createdAt: string;
}

const config = container({
  name: "config",
  dependencies: {},
  factory: () => ({
    // Port 0 asks the operating system for a free one.
    port: Number(process.env["PORT"] ?? 0),
    databaseFile: process.env["DATABASE"] ?? ":memory:",
  }),
});

const database = container({
  name: "database",
  dependencies: { config },
  factory: async ({ config }) => {
    const db = new sqlite3.Database(config.databaseFile);

    const run = (sql: string, params: unknown[] = []) =>
      new Promise<void>((done, fail) => {
        db.run(sql, params, (error: Error | null) =>
          error ? fail(error) : done(),
        );
      });

    const all = <Row>(sql: string, params: unknown[] = []) =>
      new Promise<Row[]>((done, fail) => {
        db.all<Row>(sql, params, (error: Error | null, rows: Row[]) =>
          error ? fail(error) : done(rows),
        );
      });

    await run(`
      create table if not exists notes (
        id integer primary key autoincrement,
        text text not null,
        created_at text not null
      )
    `);

    console.log(`database: ${config.databaseFile} is ready`);

    return {
      run,
      all,

      [OnDispose]: () =>
        new Promise<void>((done, fail) => {
          db.close((error) => {
            if (error) {
              fail(error);
              return;
            }

            console.log("database: closed");
            done();
          });
        }),
    };
  },
});

const notes = container({
  name: "notes",
  dependencies: { database, clock },
  factory: ({ database, clock }) => {
    const columns = "id, text, created_at as createdAt";

    return {
      list: () =>
        database.all<Note>(`select ${columns} from notes order by id`),

      async add(text: string): Promise<Note> {
        await database.run(
          "insert into notes (text, created_at) values (?, ?)",
          [text, clock.now().toISOString()],
        );

        const [note] = await database.all<Note>(
          `select ${columns} from notes where id = last_insert_rowid()`,
        );

        if (note === undefined) {
          throw new Error("the inserted note is not there");
        }

        return note;
      },
    };
  },
});

const api = container({
  name: "api",
  dependencies: { notes },
  factory: ({ notes }) => {
    const app = express();

    app.use(express.json());

    app.get("/notes", async (_request, response) => {
      response.json(await notes.list());
    });

    app.post("/notes", async (request, response) => {
      const { text } = request.body as { text?: unknown };

      if (typeof text !== "string" || text.length === 0) {
        response.status(400).json({ error: "text is required" });
        return;
      }

      response.status(201).json(await notes.add(text));
    });

    return app;
  },
});

const server = container({
  name: "server",
  dependencies: { api, config },
  factory: async ({ api, config }) => {
    const socket = await new Promise<Server>((done) => {
      const listening = api.listen(config.port, () => done(listening));
    });

    const address = socket.address();
    const port =
      typeof address === "object" && address !== null
        ? address.port
        : config.port;

    console.log(`server: listening on ${port}`);

    return {
      url: `http://localhost:${port}`,

      [OnDispose]: () =>
        new Promise<void>((done, fail) => {
          socket.close((error) => {
            if (error) {
              fail(error);
              return;
            }

            console.log("server: closed");
            done();
          });
        }),
    };
  },
});

const systemClock = clock.implement(
  container({
    name: "system-clock",
    dependencies: {},
    factory: () => ({ now: () => new Date() }),
  }),
);

const frozenClock = clock.implement(
  container({
    name: "frozen-clock",
    dependencies: {},
    factory: () => ({ now: () => new Date("2026-01-01T00:00:00.000Z") }),
  }),
);

async function call(
  method: "GET" | "POST",
  url: string,
  body?: unknown,
): Promise<unknown> {
  const response = await fetch(url, {
    method,
    ...(body === undefined
      ? {}
      : {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
  });

  return { status: response.status, body: await response.json() };
}

async function main(): Promise<void> {
  console.log("-- serving requests --");

  const app = await resolve(server, { implementations: [systemClock] });
  const { url } = app.data;

  const post = (body: unknown) => call("POST", `${url}/notes`, body);

  console.log("POST /notes ->", await post({ text: "buy milk" }));
  console.log("POST /notes ->", await post({ text: "write docs" }));
  console.log("POST /notes ->", await post({}));
  console.log("GET  /notes ->", await call("GET", `${url}/notes`));

  await app.dispose();

  console.log("\n-- the same graph under test --");

  // A smaller root builds only what it needs: no express, no socket. This
  // resolve also gets a database of its own.
  const underTest = await resolve(notes, { implementations: [frozenClock] });

  console.log("added:", await underTest.data.add("written at a fixed time"));

  // getNode reaches any container of this resolve, not only the root.
  const [stats] = await underTest
    .getNode(database)
    .all<{ count: number }>("select count(*) as count from notes");

  console.log("rows in its own database:", stats?.count);

  await underTest.dispose();
}

main();
