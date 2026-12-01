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
  gold_quantity_grams numeric(24, 8) NOT NULL CHECK (gold_quantity_grams > 0),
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



-- Atomic approval: the caller supplies a server-validated current unit price
-- and its persisted price snapshot. All financial effects commit together.
CREATE OR REPLACE FUNCTION approve_nora_trade(
  p_trade_id uuid,
  p_admin_phone varchar,
  p_current_unit numeric,
  p_price_snapshot_id uuid,
  p_max_price_age_seconds integer DEFAULT 120
)
RETURNS trades
LANGUAGE plpgsql
AS $nora$
DECLARE
  v_trade trades%ROWTYPE;
  v_admin app_users%ROWTYPE;
  v_snapshot price_snapshots%ROWTYPE;
  v_expected_unit numeric(24, 8);
  v_total numeric(24, 0);
  v_cash_sign numeric(1,0);
  v_gold_sign numeric(1,0);
  v_customer_cash uuid;
  v_customer_gold uuid;
  v_house_cash uuid;
  v_house_gold uuid;
  v_now timestamptz := clock_timestamp();
BEGIN
  SELECT * INTO v_admin
    FROM app_users
   WHERE phone = p_admin_phone
   FOR SHARE;
  IF NOT FOUND OR v_admin.role <> 'admin' THEN
    RAISE EXCEPTION 'admin authorization required' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_trade
    FROM trades
   WHERE id = p_trade_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'trade not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_trade.status <> 'pending' THEN
    RAISE EXCEPTION 'trade is not pending' USING ERRCODE = '40001';
  END IF;

  SELECT * INTO v_snapshot
    FROM price_snapshots
   WHERE id = p_price_snapshot_id
     AND instrument = v_trade.instrument
   FOR SHARE;
  IF NOT FOUND
     OR v_snapshot.captured_at < v_now - make_interval(secs => p_max_price_age_seconds)
     OR v_snapshot.source_message_at < v_now - make_interval(secs => p_max_price_age_seconds)
     OR v_snapshot.source_message_at > v_now + interval '60 seconds' THEN
    RAISE EXCEPTION 'fresh price snapshot required' USING ERRCODE = '22023';
  END IF;

  v_expected_unit := round(
    (CASE WHEN v_trade.direction = 'cust_buy'
      THEN v_snapshot.customer_buy ELSE v_snapshot.customer_sell END)
    * v_trade.price_multiplier
  );
  IF p_current_unit IS DISTINCT FROM v_expected_unit THEN
    RAISE EXCEPTION 'approved unit does not match persisted snapshot' USING ERRCODE = '22023';
  END IF;
  IF abs(p_current_unit - v_trade.unit_price_irr) / v_trade.unit_price_irr > 0.005 THEN
    RAISE EXCEPTION 'price moved beyond approval threshold' USING ERRCODE = '40001';
  END IF;

  v_total := round(v_trade.weight * p_current_unit);
  v_cash_sign := CASE WHEN v_trade.direction = 'cust_buy' THEN 1 ELSE -1 END;
  v_gold_sign := -v_cash_sign;

  INSERT INTO ledger_accounts(id, account_code, owner_phone, asset, is_system)
  VALUES
    (gen_random_uuid(), 'CUSTOMER:' || v_trade.customer_phone || ':IRR', v_trade.customer_phone, 'IRR', false),
    (gen_random_uuid(), 'CUSTOMER:' || v_trade.customer_phone || ':GOLD_GRAM', v_trade.customer_phone, 'GOLD_GRAM', false),
    (gen_random_uuid(), 'NORA:TREASURY:IRR', NULL, 'IRR', true),
    (gen_random_uuid(), 'NORA:TREASURY:GOLD_GRAM', NULL, 'GOLD_GRAM', true)
  ON CONFLICT (account_code) DO NOTHING;

  SELECT id INTO STRICT v_customer_cash FROM ledger_accounts
   WHERE account_code = 'CUSTOMER:' || v_trade.customer_phone || ':IRR';
  SELECT id INTO STRICT v_customer_gold FROM ledger_accounts
   WHERE account_code = 'CUSTOMER:' || v_trade.customer_phone || ':GOLD_GRAM';
  SELECT id INTO STRICT v_house_cash FROM ledger_accounts
   WHERE account_code = 'NORA:TREASURY:IRR';
  SELECT id INTO STRICT v_house_gold FROM ledger_accounts
   WHERE account_code = 'NORA:TREASURY:GOLD_GRAM';

  INSERT INTO ledger_entries(id, trade_id, entry_kind, account_id, asset, amount, created_by)
  VALUES
    (gen_random_uuid(), v_trade.id, 'trade_cash', v_customer_cash, 'IRR', v_cash_sign * v_total, p_admin_phone),
    (gen_random_uuid(), v_trade.id, 'trade_cash', v_house_cash, 'IRR', -v_cash_sign * v_total, p_admin_phone),
    (gen_random_uuid(), v_trade.id, 'trade_gold', v_customer_gold, 'GOLD_GRAM', v_gold_sign * v_trade.gold_quantity_grams, p_admin_phone),
    (gen_random_uuid(), v_trade.id, 'trade_gold', v_house_gold, 'GOLD_GRAM', -v_gold_sign * v_trade.gold_quantity_grams, p_admin_phone);

  UPDATE trades
     SET status = 'approved',
         unit_price_irr = p_current_unit,
         total_irr = v_total,
         price_snapshot_id = p_price_snapshot_id,
         approved_at = v_now,
         approved_by = p_admin_phone
   WHERE id = v_trade.id
   RETURNING * INTO v_trade;

  INSERT INTO audit_events(id, actor_phone, action, entity_type, entity_id, details)
  VALUES (
    gen_random_uuid(), p_admin_phone, 'approved', 'trade', v_trade.id,
    jsonb_build_object('unitPrice', p_current_unit, 'totalIrr', v_total,
                       'priceSnapshotId', p_price_snapshot_id,
                       'goldQuantityGrams', v_trade.gold_quantity_grams)
  );

  RETURN v_trade;
END;
$nora$;

-- Reverse an approved trade with compensating entries; never edit posted rows.
CREATE OR REPLACE FUNCTION reverse_nora_trade(
  p_trade_id uuid,
  p_admin_phone varchar,
  p_reason text
)
RETURNS trades
LANGUAGE plpgsql
AS $reverse$
DECLARE
  v_trade trades%ROWTYPE;
  v_admin app_users%ROWTYPE;
  v_entry ledger_entries%ROWTYPE;
  v_count integer := 0;
BEGIN
  SELECT * INTO v_admin
    FROM app_users
   WHERE phone = p_admin_phone
   FOR SHARE;
  IF NOT FOUND OR v_admin.role <> 'admin' THEN
    RAISE EXCEPTION 'admin authorization required' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_trade
    FROM trades
   WHERE id = p_trade_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'trade not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_trade.status <> 'approved' THEN
    RAISE EXCEPTION 'only approved trades can be reversed' USING ERRCODE = '40001';
  END IF;

  FOR v_entry IN
    SELECT * FROM ledger_entries
     WHERE trade_id = v_trade.id
       AND entry_kind IN ('trade_cash', 'trade_gold')
     FOR SHARE
  LOOP
    INSERT INTO ledger_entries(
      id, trade_id, entry_kind, account_id, asset, amount, created_by
    ) VALUES (
      gen_random_uuid(), v_trade.id,
      CASE WHEN v_entry.asset = 'IRR' THEN 'reversal_cash' ELSE 'reversal_gold' END,
      v_entry.account_id, v_entry.asset, -v_entry.amount, p_admin_phone
    );
    v_count := v_count + 1;
  END LOOP;

  IF v_count <> 4 THEN
    RAISE EXCEPTION 'expected four original ledger entries; found %', v_count;
  END IF;

  UPDATE trades
     SET status = 'cancelled'
   WHERE id = v_trade.id
   RETURNING * INTO v_trade;

  INSERT INTO audit_events(id, actor_phone, action, entity_type, entity_id, details)
  VALUES (
    gen_random_uuid(), p_admin_phone, 'reversed', 'trade', v_trade.id,
    jsonb_build_object('reason', left(coalesce(p_reason, ''), 500),
                       'reversalEntries', v_count)
  );

  RETURN v_trade;
END;
$reverse$;

-- Approval functions are privileged entry points. PostgreSQL grants EXECUTE
-- to PUBLIC by default; remove that default until a separately authenticated
-- ledger executor role is designed and explicitly granted access.
REVOKE ALL ON FUNCTION approve_nora_trade(uuid, varchar, numeric, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION reverse_nora_trade(uuid, varchar, text) FROM PUBLIC;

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
