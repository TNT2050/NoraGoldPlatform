-- Nora Gold transactional ledger schema
-- Apply only to a dedicated development database after review.
-- Never run against production as part of this preview change.

BEGIN;

CREATE TABLE IF NOT EXISTS app_users (
  phone              varchar(16) PRIMARY KEY,
  first_name         text NOT NULL DEFAULT '',
  last_name          text NOT NULL DEFAULT '',
  role               text NOT NULL DEFAULT 'customer'
                     CHECK (role IN ('admin', 'operator', 'customer')),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS price_snapshots (
  id                 uuid PRIMARY KEY,
  instrument         text NOT NULL CHECK (instrument IN ('melt', 'g18')),
  raw_price          numeric(24, 8) NOT NULL CHECK (raw_price > 0),
  reference_price    numeric(24, 8) NOT NULL CHECK (reference_price > 0),
  customer_buy       numeric(24, 8) NOT NULL CHECK (customer_buy > 0),
  customer_sell      numeric(24, 8) NOT NULL CHECK (customer_sell > 0),
  source_key         text NOT NULL,
  source_message_at  timestamptz NOT NULL,
  captured_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (customer_buy > customer_sell)
);
CREATE INDEX IF NOT EXISTS price_snapshots_instrument_time_idx
  ON price_snapshots (instrument, captured_at DESC);

CREATE TABLE IF NOT EXISTS trades (
  id                 uuid PRIMARY KEY,
  customer_phone     varchar(16) NOT NULL REFERENCES app_users(phone),
  instrument         text NOT NULL CHECK (instrument IN ('melt', 'g18')),
  direction          text NOT NULL CHECK (direction IN ('cust_buy', 'cust_sell')),
  status             text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  weight             numeric(24, 8) NOT NULL CHECK (weight > 0),
  unit_price_irr     numeric(24, 8) NOT NULL CHECK (unit_price_irr > 0),
  total_irr          numeric(24, 0) NOT NULL CHECK (total_irr > 0),
  price_snapshot_id  uuid REFERENCES price_snapshots(id),
  price_multiplier   numeric(18, 8) NOT NULL DEFAULT 1 CHECK (price_multiplier > 0),
  request_key        uuid NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  approved_at        timestamptz,
  approved_by        varchar(16) REFERENCES app_users(phone),
  rejected_at        timestamptz,
  rejected_by        varchar(16) REFERENCES app_users(phone),
  rejection_reason   text,
  UNIQUE (customer_phone, request_key),
  CHECK (
    (status = 'approved' AND approved_at IS NOT NULL AND approved_by IS NOT NULL)
    OR status <> 'approved'
  ),
  CHECK (
    (status = 'rejected' AND rejected_at IS NOT NULL AND rejected_by IS NOT NULL)
    OR status <> 'rejected'
  )
);
CREATE INDEX IF NOT EXISTS trades_customer_created_idx
  ON trades (customer_phone, created_at DESC);
CREATE INDEX IF NOT EXISTS trades_status_created_idx
  ON trades (status, created_at);

-- Customer and house/treasury accounts share one ledger account model.
-- owner_phone is null for controlled system accounts such as NORA_CASH.
CREATE TABLE IF NOT EXISTS ledger_accounts (
  id                 uuid PRIMARY KEY,
  account_code       text NOT NULL UNIQUE,
  owner_phone        varchar(16) REFERENCES app_users(phone),
  asset              text NOT NULL CHECK (asset IN ('IRR', 'GOLD_GRAM')),
  is_system          boolean NOT NULL DEFAULT false,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK ((is_system AND owner_phone IS NULL) OR (NOT is_system AND owner_phone IS NOT NULL))
);

-- Immutable double-entry ledger. Account balances are derived from these rows;
-- never maintain financial balances by overwriting a cached user balance.
CREATE TABLE IF NOT EXISTS ledger_entries (
  id                 uuid PRIMARY KEY,
  trade_id           uuid NOT NULL REFERENCES trades(id),
  entry_kind         text NOT NULL CHECK (entry_kind IN ('trade_cash', 'trade_gold', 'reversal_cash', 'reversal_gold')),
  account_id         uuid NOT NULL REFERENCES ledger_accounts(id),
  asset              text NOT NULL CHECK (asset IN ('IRR', 'GOLD_GRAM')),
  amount             numeric(24, 8) NOT NULL CHECK (amount <> 0),
  created_at         timestamptz NOT NULL DEFAULT now(),
  created_by         varchar(16) NOT NULL REFERENCES app_users(phone),
  UNIQUE (trade_id, entry_kind, asset, account_id)
);
CREATE INDEX IF NOT EXISTS ledger_entries_account_time_idx
  ON ledger_entries (account_id, asset, created_at DESC);

CREATE TABLE IF NOT EXISTS audit_events (
  id                 uuid PRIMARY KEY,
  actor_phone        varchar(16) NOT NULL REFERENCES app_users(phone),
  action             text NOT NULL,
  entity_type        text NOT NULL,
  entity_id          uuid,
  details            jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_events_created_idx
  ON audit_events (created_at DESC);
CREATE INDEX IF NOT EXISTS audit_events_entity_idx
  ON audit_events (entity_type, entity_id, created_at DESC);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  scope              text NOT NULL,
  request_key        uuid NOT NULL,
  response_status    integer,
  response_body      jsonb,
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, request_key)
);

-- Prevent edits/deletes to posted ledger and audit rows. Corrections must be
-- represented by new reversal rows/events inside a controlled DB transaction.
CREATE OR REPLACE FUNCTION prevent_financial_record_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Financial ledger and audit records are append-only';
END;
$$;

DROP TRIGGER IF EXISTS ledger_entries_append_only ON ledger_entries;
CREATE TRIGGER ledger_entries_append_only
  BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION prevent_financial_record_mutation();

DROP TRIGGER IF EXISTS audit_events_append_only ON audit_events;
CREATE TRIGGER audit_events_append_only
  BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION prevent_financial_record_mutation();

COMMIT;
