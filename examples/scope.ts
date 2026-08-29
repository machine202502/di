/**
 * Express + SQLite with per-request scopes and a visible graceful shutdown.
 *
 * Process graph (resolve once): config, database, users, HTTP server.
 * Request graph (openScope per hit): request id, current user, its own SQLite
 * connection + transaction, notes bound to that user.
 *
 * Shutdown is three steps the application owns:
 *
 *   1. `send("stop-listening")` — close the listen socket (OnEvent).
 *   2. In-flight scopes finish on their own (`await using` / dispose).
 *   3. `dispose()` — waits for those scopes, then releases the process graph
 *      (database last).
 *
 * The demo starts a slow request, stops listening while it runs, shows that a
 * late request cannot connect, then disposes and prints that the slow scope
 * committed before the database closed.
 *
 * Run it with `npm run example:scope`.
 */
import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import express, { type Request, type Response } from "express";
import sqlite3 from "sqlite3";
import {
  OnDispose,
  OnEvent,
  abstract,
  container,
  resolve,
  type ResolvedContainer,
} from "../src/main.js";
import { openScope, scoped, value } from "../src/scope.js";

interface Note {
  id: number;
  text: string;
}

interface User {
  id: string;
  name: string;
  token: string;
}

type Sql = {
  run: (sql: string, params?: unknown[]) => Promise<void>;
  all: <Row>(sql: string, params?: unknown[]) => Promise<Row[]>;
  get: <Row>(sql: string, params?: unknown[]) => Promise<Row | undefined>;
  close: () => Promise<void>;
};

function openSqlite(file: string): Sql {
  const db = new sqlite3.Database(file);

  return {
    run: (sql, params = []) =>
      new Promise<void>((done, fail) => {
        db.run(sql, params, (error: Error | null) =>
          error ? fail(error) : done(),
        );
      }),

    all: <Row>(sql: string, params: unknown[] = []) =>
      new Promise<Row[]>((done, fail) => {
        db.all(sql, params, (error: Error | null, rows: Row[]) =>
          error ? fail(error) : done(rows),
        );
      }),

    get: <Row>(sql: string, params: unknown[] = []) =>
      new Promise<Row | undefined>((done, fail) => {
        db.get(sql, params, (error: Error | null, row: Row | undefined) =>
          error ? fail(error) : done(row),
        );
      }),

    close: () =>
      new Promise<void>((done, fail) => {
        db.close((error) => (error ? fail(error) : done()));
      }),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/* Bound per request as a plain bag. Passing the IncomingMessage itself would
 * register its Symbol.asyncDispose with the scope, and a failed openScope would
 * destroy the socket while aborting the build. */
const httpRequest = abstract<{ request: Request }>("http-request");

/* openScope needs the ResolvedContainer; the server factory runs before resolve
 * returns, so handlers read it from here once main assigns it. */
const runtime: { app?: ResolvedContainer } = {};

/* ------------------------------------------------------------------ */
/* Process services                                                    */
/* ------------------------------------------------------------------ */

const config = container({
  name: "config",
  dependencies: {},
  factory: () => ({
    port: Number(process.env["PORT"] ?? 0),
    // A real file so parallel request scopes can each open a connection.
    databaseFile:
      process.env["DATABASE"] ??
      join(tmpdir(), `di-scope-${process.pid}.sqlite`),
  }),
});

const database = container({
  name: "database",
  dependencies: { config },
  factory: async ({ config }) => {
    const setup = openSqlite(config.databaseFile);

    await setup.run(`
      create table if not exists users (
        id text primary key,
        name text not null,
        token text not null unique
      )
    `);
    await setup.run(`
      create table if not exists notes (
        id integer primary key autoincrement,
        user_id text not null,
        text text not null
      )
    `);
    await setup.run("delete from users");
    await setup.run("delete from notes");
    await setup.run("insert into users (id, name, token) values (?, ?, ?)", [
      "u-alice",
      "alice",
      "token-alice",
    ]);
    await setup.run("insert into users (id, name, token) values (?, ?, ?)", [
      "u-bob",
      "bob",
      "token-bob",
    ]);
    await setup.close();

    console.log(`database: ${config.databaseFile} is ready`);

    return {
      file: config.databaseFile,

      /** One connection per caller — request scopes each take their own. */
      connect: () => openSqlite(config.databaseFile),

      [OnDispose]: async () => {
        await unlink(config.databaseFile).catch(() => {});
        console.log("database: closed (process dispose)");
      },
    };
  },
});

const users = container({
  name: "users",
  dependencies: { database },
  factory: ({ database }) => ({
    byToken: async (token: string | undefined): Promise<User | undefined> => {
      if (token === undefined) {
        return undefined;
      }

      const sql = database.connect();
      try {
        return await sql.get<User>(
          "select id, name, token from users where token = ?",
          [token],
        );
      } finally {
        await sql.close();
      }
    },
  }),
});

const services = container({
  name: "services",
  dependencies: { config, database, users },
  factory: (parts) => parts,
});

/* ------------------------------------------------------------------ */
/* Per-request graph — rebuilt on every openScope                      */
/* ------------------------------------------------------------------ */

const requestId = scoped({
  name: "request-id",
  dependencies: { httpRequest },
  factory: ({ httpRequest }) =>
    httpRequest.request.header("x-request-id") ?? randomUUID(),
});

const log = scoped({
  name: "log",
  dependencies: { requestId },
  factory: ({ requestId }) => ({
    info: (message: string, extra?: Record<string, unknown>) =>
      console.log(JSON.stringify({ requestId, message, ...extra })),
  }),
});

const currentUser = scoped({
  name: "current-user",
  dependencies: { httpRequest, users, log },
  factory: async ({ httpRequest, users, log }) => {
    const user = await users.byToken(
      httpRequest.request.header("authorization"),
    );

    if (user === undefined) {
      throw Object.assign(new Error("unauthorized"), { status: 401 });
    }

    log.info("authenticated", { user: user.id });
    return user;
  },
});

/** Opens only after the user is known — no connection on unauthorized requests. */
const connection = scoped({
  name: "connection",
  dependencies: { database, log, currentUser },
  factory: ({ database, log }) => {
    log.info("connection open");
    const sql = database.connect();
    return {
      ...sql,
      [OnDispose]: async () => {
        await sql.close();
        log.info("connection closed");
      },
    };
  },
});

const transaction = scoped({
  name: "transaction",
  dependencies: { connection, log },
  factory: async ({ connection, log }) => {
    await connection.run("begin");
    log.info("begin");

    let failed = false;

    return {
      all: <Row>(sql: string, params?: unknown[]) =>
        connection.all<Row>(sql, params),

      run: (sql: string, params?: unknown[]) => connection.run(sql, params),

      fail: () => {
        failed = true;
      },

      [OnDispose]: async () => {
        await connection.run(failed ? "rollback" : "commit");
        log.info(failed ? "rollback" : "commit");
      },
    };
  },
});

/**
 * No userId argument: the scope already bound this repository to currentUser.
 * Calling list() from alice's request cannot return bob's rows.
 */
const notes = scoped({
  name: "notes",
  dependencies: { transaction, currentUser, log },
  factory: ({ transaction, currentUser, log }) => ({
    list: () =>
      transaction.all<Note>(
        "select id, text from notes where user_id = ? order by id",
        [currentUser.id],
      ),

    add: async (text: string): Promise<Note> => {
      await transaction.run("insert into notes (user_id, text) values (?, ?)", [
        currentUser.id,
        text,
      ]);

      const [note] = await transaction.all<Note>(
        "select id, text from notes where id = last_insert_rowid()",
      );

      if (note === undefined) {
        throw new Error("the inserted note is not there");
      }

      log.info("added", { note: note.id });
      return note;
    },
  }),
});

const handler = scoped({
  name: "handler",
  dependencies: { notes, transaction, currentUser, requestId },
  factory: (parts) => parts,
});

type Handler = Awaited<ReturnType<typeof openScope<typeof handler>>>["data"];

/* ------------------------------------------------------------------ */
/* HTTP — in the process graph; stop listening via OnEvent / send      */
/* ------------------------------------------------------------------ */

function statusOf(error: unknown): number {
  if (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    typeof error.status === "number"
  ) {
    return error.status;
  }

  return 500;
}

function withScope(
  run: (scope: Handler, request: Request, response: Response) => Promise<void>,
) {
  return async (request: Request, response: Response): Promise<void> => {
    const app = runtime.app;

    if (app === undefined) {
      response.status(503).json({ error: "server is not ready" });
      return;
    }

    try {
      await using scope = await openScope(handler, {
        parent: app,
        implementations: [httpRequest.implement(value({ request }))],
      });

      try {
        await run(scope.data, request, response);
      } catch (error) {
        scope.data.transaction.fail();
        throw error;
      }
    } catch (error) {
      if (!response.headersSent) {
        response.status(statusOf(error)).json({
          error: error instanceof Error ? error.message : "unknown error",
          requestId: request.header("x-request-id") ?? null,
        });
      }
    }
  };
}

const server = container({
  name: "server",
  dependencies: { config, services },
  factory: async ({ config }) => {
    const http = express();
    http.use(express.json());

    http.get(
      "/notes",
      withScope(async ({ notes }, _request, response) => {
        response.json(await notes.list());
      }),
    );

    http.post(
      "/notes",
      withScope(async ({ notes }, request, response) => {
        const { text } = request.body as { text?: unknown };

        if (typeof text !== "string" || text.length === 0) {
          response.status(400).json({ error: "text is required" });
          return;
        }

        response.status(201).json(await notes.add(text));
      }),
    );

    http.post(
      "/notes/fail",
      withScope(async ({ notes }, request, _response) => {
        const { text } = request.body as { text?: unknown };

        if (typeof text !== "string" || text.length === 0) {
          throw Object.assign(new Error("text is required"), { status: 400 });
        }

        await notes.add(text);
        throw Object.assign(new Error("forced failure after insert"), {
          status: 500,
        });
      }),
    );

    // Holds the scope open long enough for shutdown to stop listening first.
    http.post(
      "/notes/slow",
      withScope(async ({ notes, requestId }, request, response) => {
        const { text } = request.body as { text?: unknown };

        if (typeof text !== "string" || text.length === 0) {
          response.status(400).json({ error: "text is required" });
          return;
        }

        console.log(`slow: ${requestId} working (scope still open)...`);
        await sleep(400);
        const note = await notes.add(text);
        console.log(`slow: ${requestId} done, about to leave the scope`);
        response.status(201).json(note);
      }),
    );

    const socket = await new Promise<Server>((done) => {
      const listening = http.listen(config.port, () => done(listening));
    });

    const address = socket.address();
    const bound =
      typeof address === "object" && address !== null
        ? address.port
        : config.port;

    console.log(`server: listening on ${bound}`);

    let accepting = true;
    let drained: Promise<void> = Promise.resolve();

    const stopAccepting = () => {
      if (!accepting) {
        return;
      }

      accepting = false;
      // close() refuses new connections immediately; the callback runs only
      // after existing HTTP connections finish. send() must not await that —
      // in-flight work belongs to scopes, and dispose() waits for those.
      drained = new Promise<void>((done, fail) => {
        socket.close((error) => {
          if (error) {
            fail(error);
            return;
          }

          console.log("server: listen socket drained");
          done();
        });
      });
      console.log("server: stopped accepting (OnEvent stop-listening)");
    };

    return {
      url: `http://localhost:${bound}`,

      [OnEvent]: async (name: string) => {
        if (name === "stop-listening") {
          stopAccepting();
        }
      },

      // Runs after nested scopes finish. Finishes socket drain if send already
      // stopped accepting, or stops + drains if send was skipped.
      [OnDispose]: async () => {
        stopAccepting();
        await drained;
        console.log("server: released (process dispose)");
      },
    };
  },
});

async function call(
  method: "GET" | "POST",
  url: string,
  options: { token?: string; requestId?: string; body?: unknown } = {},
): Promise<unknown> {
  const headers: Record<string, string> = {};

  if (options.token !== undefined) {
    headers["authorization"] = options.token;
  }
  if (options.requestId !== undefined) {
    headers["x-request-id"] = options.requestId;
  }
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
  }

  try {
    const response = await fetch(url, {
      method,
      headers,
      ...(options.body === undefined
        ? {}
        : { body: JSON.stringify(options.body) }),
    });

    const text = await response.text();
    let body: unknown = text;

    try {
      body = text.length === 0 ? null : JSON.parse(text);
    } catch {
      body = text;
    }

    return { status: response.status, body };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function main(): Promise<void> {
  const app = await resolve(server, { disposeTimeout: 10_000 });
  runtime.app = app;
  const { url } = app.data;

  console.log("\n-- alice and bob write in parallel --");
  console.log(
    "each request: own scope, own user, own connection, own transaction\n",
  );

  const [aliceWrite, bobWrite] = await Promise.all([
    call("POST", `${url}/notes`, {
      token: "token-alice",
      requestId: "req-alice",
      body: { text: "alice's note" },
    }),
    call("POST", `${url}/notes`, {
      token: "token-bob",
      requestId: "req-bob",
      body: { text: "bob's note" },
    }),
  ]);

  console.log("POST alice ->", aliceWrite);
  console.log("POST bob   ->", bobWrite);

  console.log(
    "\n-- notes.list() has no userId; each scope is already bound --",
  );
  console.log(
    "GET alice ->",
    await call("GET", `${url}/notes`, {
      token: "token-alice",
      requestId: "req-alice-list",
    }),
  );
  console.log(
    "GET bob   ->",
    await call("GET", `${url}/notes`, {
      token: "token-bob",
      requestId: "req-bob-list",
    }),
  );

  console.log("\n-- failed request rolls back; alice's rows stay the same --");
  console.log(
    "POST fail ->",
    await call("POST", `${url}/notes/fail`, {
      token: "token-alice",
      requestId: "req-fail",
      body: { text: "should not persist" },
    }),
  );
  console.log(
    "GET alice ->",
    await call("GET", `${url}/notes`, {
      token: "token-alice",
      requestId: "req-alice-after-fail",
    }),
  );

  console.log("\n-- no token: scope fails at currentUser, notes never run --");
  console.log(
    "GET anon  ->",
    await call("GET", `${url}/notes`, { requestId: "req-anon" }),
  );

  console.log("\n-- graceful shutdown --");
  console.log(
    "1) start a slow request (scope stays open ~400ms)\n" +
      "2) stop-listening while it runs\n" +
      "3) a late request must not get through\n" +
      "4) dispose waits for the slow scope, then closes the database\n",
  );

  const slow = call("POST", `${url}/notes/slow`, {
    token: "token-alice",
    requestId: "req-slow",
    body: { text: "written during shutdown" },
  });

  await sleep(80);
  console.log("shutdown: send(stop-listening)");
  await app.send("stop-listening");

  console.log("shutdown: late request after listen closed");
  console.log(
    "POST late ->",
    await call("POST", `${url}/notes`, {
      token: "token-bob",
      requestId: "req-late",
      body: { text: "should not connect" },
    }),
  );

  console.log(
    "shutdown: dispose() — waits for req-slow scope, then process release",
  );
  await app.dispose();

  console.log("slow request result (finished before database dispose) ->");
  console.log(await slow);
}

await main();
