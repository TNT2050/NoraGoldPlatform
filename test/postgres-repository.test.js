"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createPostgresRepository } = require("../lib/postgres-repository");

function fakeStore() {
  const calls = [];
  let duplicate = false;
  const trade = { id: "trade-1", status: "pending", customer_phone: "09123456789" };
  const client = {
    async query(sql, values = []) {
      calls.push({ sql, values, transaction: true });
      if (sql.includes("INSERT INTO idempotency_keys")) return { rows: duplicate ? [] : [{ request_key: values[1] }] };
      if (sql.includes("SELECT response_status, response_body")) return { rows: duplicate ? [{ response_status: 201, response_body: trade }] : [] };
      if (sql.includes("INSERT INTO trades")) return { rows: [trade] };
      return { rows: [] };
    },
  };
  const store = {
    calls,
    setDuplicate(value) { duplicate = value; },
    async query(sql, values = []) {
      calls.push({ sql, values, transaction: false });
      if (sql.includes("INSERT INTO app_users")) return { rows: [{ phone: values[0], role: values[3] }] };
      if (sql.includes("INSERT INTO price_snapshots")) return { rows: [{ id: values[0], instrument: values[1] }] };
      if (sql.includes("SELECT * FROM trades WHERE")) return { rows: [{ customer_phone: values[0] }] };
      if (sql.includes("SELECT a.asset")) return { rows: [{ asset: "IRR", balance: "1250.00" }, { asset: "GOLD_GRAM", balance: "-0.25" }] };
      return { rows: [] };
    },
    async withTransaction(work) {
      calls.push({ sql: "BEGIN", transaction: true });
      const result = await work(client);
      calls.push({ sql: "COMMIT", transaction: true });
      return result;
    },
  };
  return store;
}

test("repository upserts authenticated user role with parameterized SQL", async () => {
  const store = fakeStore();
  const repo = createPostgresRepository(store);
  const row = await repo.upsertUser({ phone: "09123456789", firstName: "Nora", lastName: "Owner", role: "admin" });
  assert.equal(row.role, "admin");
  assert.deepEqual(store.calls[0].values, ["09123456789", "Nora", "Owner", "admin"]);
  await assert.rejects(repo.upsertUser({ phone: "09123456789", role: "root" }), /role is invalid/);
});

test("repository persists a validated price snapshot", async () => {
  const store = fakeStore();
  const repo = createPostgresRepository(store);
  const row = await repo.savePriceSnapshot({
    id: "snapshot-1", instrument: "g18", rawPrice: 25000000, referencePrice: 24952500,
    customerBuy: 25451550, customerSell: 24702975, sourceKey: "telegram-channel",
    sourceMessageAt: "2026-12-01T08:00:00Z",
  });
  assert.equal(row.id, "snapshot-1");
  assert.equal(store.calls[0].values[1], "g18");
  await assert.rejects(repo.savePriceSnapshot({
    instrument: "g18", rawPrice: 1, referencePrice: 1, customerBuy: 1, customerSell: 2,
    sourceKey: "x", sourceMessageAt: "2026-12-01T08:00:00Z",
  }), /customerBuy must exceed customerSell/);
});

test("pending trade, audit and idempotency response are written in one transaction", async () => {
  const store = fakeStore();
  const repo = createPostgresRepository(store);
  const result = await repo.createPendingTrade({
    phone: "09123456789", actorPhone: "09123456789", instrument: "g18", direction: "cust_buy",
    requestKey: "00000000-0000-4000-8000-000000000001", priceSnapshotId: "snapshot-1",
    weight: "0.1", unitPriceIrr: "25451550", totalIrr: "2545155",
    goldQuantityGrams: "0.1", priceMultiplier: "1",
  });
  assert.equal(result.duplicate, false);
  assert.equal(result.trade.status, "pending");
  const transactionalSql = store.calls.filter(x => x.transaction).map(x => x.sql);
  assert.equal(transactionalSql[0], "BEGIN");
  assert.match(transactionalSql[1], /INSERT INTO idempotency_keys/);
  assert.match(transactionalSql[2], /INSERT INTO trades/);
  assert.match(transactionalSql[3], /INSERT INTO audit_events/);
  assert.match(transactionalSql[4], /UPDATE idempotency_keys/);
  assert.equal(transactionalSql[5], "COMMIT");
});

test("repeated request key returns the stored result without a second trade", async () => {
  const store = fakeStore();
  store.setDuplicate(true);
  const repo = createPostgresRepository(store);
  const result = await repo.createPendingTrade({
    phone: "09123456789", actorPhone: "09123456789", instrument: "g18", direction: "cust_buy",
    requestKey: "00000000-0000-4000-8000-000000000001", priceSnapshotId: "snapshot-1",
    weight: "0.1", unitPriceIrr: "25451550", totalIrr: "2545155",
    goldQuantityGrams: "0.1",
  });
  assert.equal(result.duplicate, true);
  assert.equal(store.calls.some(x => x.sql.includes("INSERT INTO trades")), false);
});

test("customer trade listing is scoped to the authenticated phone and balances remain decimal strings", async () => {
  const store = fakeStore();
  const repo = createPostgresRepository(store);
  const rows = await repo.listTrades({ phone: "09123456789" });
  assert.equal(rows[0].customer_phone, "09123456789");
  const balances = await repo.getBalances("09123456789");
  assert.deepEqual(balances, { IRR: "1250.00", GOLD_GRAM: "-0.25" });
});
