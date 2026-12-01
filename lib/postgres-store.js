"use strict";

/**
 * Minimal PostgreSQL infrastructure adapter for the Nora Gold preview branch.
 *
 * This module is intentionally not wired into server.js yet. It provides
 * connection pooling and transaction boundaries only; it does not expose
 * financial write methods or call approval SQL functions.
 */
function createPostgresStore(options = {}) {
  let pool = options.pool || null;
  let ownsPool = false;

  if (!pool) {
    const connectionString = options.connectionString || process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error("DATABASE_URL is required before PostgreSQL can be initialized.");
    }

    // Lazy-load pg so the existing JSON-backed demo and unit tests do not
    // require a database connection or load the driver.
    const { Pool } = require("pg");
    const sslRequired = options.sslRequired ?? process.env.PGSSLMODE === "require";
    pool = new Pool({
      connectionString,
      max: options.max ?? 5,
      idleTimeoutMillis: options.idleTimeoutMillis ?? 30000,
      connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5000,
      application_name: options.applicationName || "nora-gold-preview",
      ...(sslRequired ? { ssl: { rejectUnauthorized: true } } : {}),
    });
    ownsPool = true;
  }

  if (typeof pool.query !== "function" || typeof pool.connect !== "function") {
    throw new TypeError("A PostgreSQL-compatible pool with query() and connect() is required.");
  }

  async function query(text, values = []) {
    if (typeof text !== "string" || !text.trim()) {
      throw new TypeError("SQL query text must be a non-empty string.");
    }
    return pool.query(text, values);
  }

  async function healthCheck() {
    const result = await pool.query("SELECT 1 AS ok");
    return result.rows?.[0]?.ok === 1;
  }

  async function withTransaction(work) {
    if (typeof work !== "function") {
      throw new TypeError("withTransaction requires a callback.");
    }

    const client = await pool.connect();
    let began = false;
    try {
      await client.query("BEGIN");
      began = true;
      const result = await work(client);
      await client.query("COMMIT");
      began = false;
      return result;
    } catch (error) {
      if (began) {
        try {
          await client.query("ROLLBACK");
        } catch (rollbackError) {
          // Preserve the original operation error; callers should log it.
          error.rollbackError = rollbackError;
        }
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async function close() {
    if (ownsPool) await pool.end();
  }

  return Object.freeze({
    query,
    healthCheck,
    withTransaction,
    close,
    get isConnectedByConfiguration() { return ownsPool; },
  });
}

module.exports = { createPostgresStore };
