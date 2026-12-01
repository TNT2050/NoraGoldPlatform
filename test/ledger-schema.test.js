const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const sql = fs.readFileSync(
  path.join(__dirname, "..", "migrations", "001_initial_ledger.sql"),
  "utf8"
).toLowerCase();

test("PostgreSQL preview migration defines the financial core", () => {
  for (const table of [
    "app_users",
    "price_snapshots",
    "trades",
    "ledger_accounts",
    "ledger_entries",
    "audit_events",
    "idempotency_keys"
  ]) {
    assert.match(sql, new RegExp("create table if not exists " + table));
  }
});

test("trade creation is idempotent and ledger records are append-only", () => {
  assert.match(sql, /unique\s*\(customer_phone,\s*request_key\)/);
  assert.match(sql, /account_id\s+uuid not null references ledger_accounts\(id\)/);
  assert.match(sql, /before update or delete on ledger_entries/);
  assert.match(sql, /before update or delete on audit_events/);
  assert.match(sql, /financial ledger and audit records are append-only/);
  assert.match(sql, /create or replace function approve_nora_trade/);
  assert.match(sql, /for update/);
  assert.match(sql, /fresh price snapshot required/);
  assert.match(sql, /price moved beyond approval threshold/);
  assert.match(sql, /insert into ledger_entries/);
  assert.match(sql, /insert into audit_events/);
});

test("financial values use exact numeric columns and positive trade amounts", () => {
  assert.match(sql, /unit_price_irr\s+numeric\(/);
  assert.match(sql, /total_irr\s+numeric\(/);
  assert.match(sql, /weight\s+numeric\(/);
  assert.match(sql, /check\s*\(total_irr > 0\)/);
  assert.match(sql, /gold_quantity_grams\s+numeric\(/);
});
