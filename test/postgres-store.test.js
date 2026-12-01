"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createPostgresStore } = require("../lib/postgres-store");

function fakePool() {
  const poolCalls = [];
  const clientCalls = [];
  let released = 0;
  const client = {
    async query(sql, values) {
      clientCalls.push({ sql, values });
      return { rows: [] };
    },
    release() { released++; },
  };
  return {
    poolCalls,
    clientCalls,
    get released() { return released; },
    async query(sql, values) {
      poolCalls.push({ sql, values });
      if (sql === "SELECT 1 AS ok") return { rows: [{ ok: 1 }] };
      return { rows: [] };
    },
    async connect() { return client; },
  };
}

test("PostgreSQL adapter health check uses a read-only probe", async () => {
  const pool = fakePool();
  const store = createPostgresStore({ pool });
  assert.equal(await store.healthCheck(), true);
  assert.deepEqual(pool.poolCalls[0], { sql: "SELECT 1 AS ok", values: undefined });
  assert.equal(store.isConnectedByConfiguration, false);
  await store.close();
});

test("PostgreSQL adapter commits successful transaction and releases client", async () => {
  const pool = fakePool();
  const store = createPostgresStore({ pool });
  const result = await store.withTransaction(async client => {
    await client.query("SELECT $1::integer AS value", [7]);
    return "saved";
  });
  assert.equal(result, "saved");
  assert.deepEqual(pool.clientCalls.map(x => x.sql), ["BEGIN", "SELECT $1::integer AS value", "COMMIT"]);
  assert.equal(pool.released, 1);
});

test("PostgreSQL adapter rolls back failed transaction and preserves original error", async () => {
  const pool = fakePool();
  const store = createPostgresStore({ pool });
  const failure = new Error("simulated write failure");
  await assert.rejects(
    store.withTransaction(async client => {
      await client.query("INSERT INTO preview_only VALUES ($1)", [1]);
      throw failure;
    }),
    error => error === failure
  );
  assert.deepEqual(pool.clientCalls.map(x => x.sql), ["BEGIN", "INSERT INTO preview_only VALUES ($1)", "ROLLBACK"]);
  assert.equal(pool.released, 1);
});

test("PostgreSQL adapter validates SQL and transaction callbacks", async () => {
  const store = createPostgresStore({ pool: fakePool() });
  await assert.rejects(store.query("  "), /non-empty string/);
  await assert.rejects(store.withTransaction(null), /requires a callback/);
});

test("PostgreSQL adapter refuses implicit initialization without DATABASE_URL", () => {
  assert.throws(
    () => createPostgresStore({ connectionString: "" }),
    /DATABASE_URL is required/
  );
});
