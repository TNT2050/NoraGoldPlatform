"use strict";

const crypto = require("node:crypto");

const INSTRUMENTS = new Set(["melt", "g18"]);
const DIRECTIONS = new Set(["cust_buy", "cust_sell"]);
const ROLES = new Set(["admin", "operator", "customer"]);

function requiredText(value, field) {
  const result = String(value ?? "").trim();
  if (!result) throw new TypeError(field + " is required.");
  return result;
}

function positive(value, field) {
  const result = Number(value);
  if (!Number.isFinite(result) || result <= 0) throw new TypeError(field + " must be a positive finite number.");
  return String(value);
}

function createPostgresRepository(store) {
  if (!store || typeof store.query !== "function" || typeof store.withTransaction !== "function") {
    throw new TypeError("A PostgreSQL store with query() and withTransaction() is required.");
  }

  // Role is supplied by the authenticated application layer; never accept it from a client request.
  async function upsertUser(user) {
    const phone = requiredText(user?.phone, "phone");
    const role = requiredText(user?.role, "role");
    if (!ROLES.has(role)) throw new TypeError("role is invalid.");
    const result = await store.query(
      `INSERT INTO app_users (phone, first_name, last_name, role)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (phone) DO UPDATE SET
         first_name = EXCLUDED.first_name,
         last_name = EXCLUDED.last_name,
         role = EXCLUDED.role,
         updated_at = now()
       RETURNING phone, first_name, last_name, role, created_at, updated_at`,
      [phone, String(user.firstName || ""), String(user.lastName || ""), role]
    );
    return result.rows[0];
  }

  async function savePriceSnapshot(snapshot) {
    const instrument = requiredText(snapshot?.instrument, "instrument");
    if (!INSTRUMENTS.has(instrument)) throw new TypeError("instrument is invalid.");
    const id = snapshot.id || crypto.randomUUID();
    const raw = positive(snapshot.rawPrice, "rawPrice");
    const reference = positive(snapshot.referencePrice, "referencePrice");
    const buy = positive(snapshot.customerBuy, "customerBuy");
    const sell = positive(snapshot.customerSell, "customerSell");
    if (Number(buy) <= Number(sell)) throw new TypeError("customerBuy must exceed customerSell.");
    const sourceKey = requiredText(snapshot.sourceKey, "sourceKey");
    const sourceAt = new Date(snapshot.sourceMessageAt);
    if (!Number.isFinite(sourceAt.getTime())) throw new TypeError("sourceMessageAt must be a valid date.");
    const result = await store.query(
      `INSERT INTO price_snapshots
         (id, instrument, raw_price, reference_price, customer_buy, customer_sell, source_key, source_message_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, instrument, captured_at`,
      [id, instrument, raw, reference, buy, sell, sourceKey, sourceAt.toISOString()]
    );
    return result.rows[0];
  }

  // The caller must pass a client-generated UUID request key and a persisted price snapshot.
  // All three writes (idempotency, pending trade, audit) share one DB transaction.
  async function createPendingTrade(input) {
    const phone = requiredText(input?.phone, "phone");
    const actorPhone = requiredText(input?.actorPhone, "actorPhone");
    const instrument = requiredText(input?.instrument, "instrument");
    const direction = requiredText(input?.direction, "direction");
    if (!INSTRUMENTS.has(instrument)) throw new TypeError("instrument is invalid.");
    if (!DIRECTIONS.has(direction)) throw new TypeError("direction is invalid.");
    const requestKey = requiredText(input?.requestKey, "requestKey");
    const snapshotId = requiredText(input?.priceSnapshotId, "priceSnapshotId");
    const weight = positive(input.weight, "weight");
    const unit = positive(input.unitPriceIrr, "unitPriceIrr");
    const total = positive(input.totalIrr, "totalIrr");
    const gold = positive(input.goldQuantityGrams, "goldQuantityGrams");
    const multiplier = positive(input.priceMultiplier ?? 1, "priceMultiplier");
    const tradeId = input.id || crypto.randomUUID();
    const auditId = crypto.randomUUID();
    const scope = "trade:create:" + phone;

    return store.withTransaction(async client => {
      const claimed = await client.query(
        `INSERT INTO idempotency_keys (scope, request_key)
         VALUES ($1, $2)
         ON CONFLICT (scope, request_key) DO NOTHING
         RETURNING request_key`,
        [scope, requestKey]
      );
      if (!claimed.rows.length) {
        const previous = await client.query(
          "SELECT response_status, response_body FROM idempotency_keys WHERE scope = $1 AND request_key = $2",
          [scope, requestKey]
        );
        if (!previous.rows[0]?.response_body) {
          throw new Error("An idempotent request is already being processed; retry shortly.");
        }
        return { duplicate: true, status: previous.rows[0].response_status, trade: previous.rows[0].response_body };
      }

      const inserted = await client.query(
        `INSERT INTO trades
          (id, customer_phone, instrument, direction, status, weight, unit_price_irr,
           total_irr, gold_quantity_grams, price_snapshot_id, price_multiplier, request_key)
         VALUES ($1, $2, $3, $4, 'pending', $5, $6, $7, $8, $9, $10, $11)
         RETURNING * `,
        [tradeId, phone, instrument, direction, weight, unit, total, gold, snapshotId, multiplier, requestKey]
      );
      const trade = inserted.rows[0];
      await client.query(
        `INSERT INTO audit_events (id, actor_phone, action, entity_type, entity_id, details)
         VALUES ($1, $2, 'submitted', 'trade', $3, $4::jsonb)`,
        [auditId, actorPhone, tradeId, JSON.stringify({ instrument, direction, weight, unitPriceIrr: unit, totalIrr: total })]
      );
      await client.query(
        `UPDATE idempotency_keys
            SET response_status = 201, response_body = $3::jsonb
          WHERE scope = $1 AND request_key = $2`,
        [scope, requestKey, JSON.stringify(trade)]
      );
      return { duplicate: false, status: 201, trade };
    });
  }

  async function listTrades({ phone, isAdmin = false, limit = 200 } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 200)));
    if (isAdmin) {
      const result = await store.query(
        "SELECT * FROM trades ORDER BY created_at DESC LIMIT $1",
        [safeLimit]
      );
      return result.rows;
    }
    const owner = requiredText(phone, "phone");
    const result = await store.query(
      "SELECT * FROM trades WHERE customer_phone = $1 ORDER BY created_at DESC LIMIT $2",
      [owner, safeLimit]
    );
    return result.rows;
  }

  // Balances are derived from immutable ledger rows, never copied into app_users.
  async function getBalances(phone) {
    const owner = requiredText(phone, "phone");
    const result = await store.query(
      `SELECT a.asset, COALESCE(SUM(e.amount), 0)::text AS balance
         FROM ledger_accounts a
         LEFT JOIN ledger_entries e ON e.account_id = a.id
        WHERE a.owner_phone = $1
        GROUP BY a.asset`,
      [owner]
    );
    return Object.fromEntries(result.rows.map(row => [row.asset, row.balance]));
  }

  async function listAudit(limit = 500) {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 500)));
    const result = await store.query(
      "SELECT * FROM audit_events ORDER BY created_at DESC LIMIT $1",
      [safeLimit]
    );
    return result.rows;
  }

  return Object.freeze({ upsertUser, savePriceSnapshot, createPendingTrade, listTrades, getBalances, listAudit });
}

module.exports = { createPostgresRepository };
