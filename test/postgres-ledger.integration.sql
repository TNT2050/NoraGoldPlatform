-- Executed only by the isolated PostgreSQL CI service.
BEGIN;

-- A normal application role must not be able to call privileged financial functions.
DO $privilege$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nora_untrusted_runtime') THEN
    EXECUTE 'CREATE ROLE nora_untrusted_runtime NOLOGIN';
  END IF;

  IF has_function_privilege(
    'nora_untrusted_runtime',
    'approve_nora_trade(uuid,character varying,numeric,uuid,integer)',
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'untrusted runtime unexpectedly has approval function EXECUTE';
  END IF;

  IF has_function_privilege(
    'nora_untrusted_runtime',
    'reverse_nora_trade(uuid,character varying,text)',
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'untrusted runtime unexpectedly has reversal function EXECUTE';
  END IF;
END;
$privilege$;

DO $test$
DECLARE
  v_admin constant varchar(16) := '09111111111';
  v_customer constant varchar(16) := '09222222222';
  v_snapshot uuid := gen_random_uuid();
  v_buy_trade uuid := gen_random_uuid();
  v_sell_trade uuid := gen_random_uuid();
  v_rows integer;
  v_sum numeric;
  v_balance numeric;
BEGIN
  INSERT INTO app_users(phone, role) VALUES (v_admin, 'admin'), (v_customer, 'customer');

  INSERT INTO price_snapshots(
    id, instrument, raw_price, reference_price, customer_buy, customer_sell,
    source_key, source_message_at, captured_at
  ) VALUES (
    v_snapshot, 'melt', 100000000, 100000000, 101000000, 99000000,
    'ci-fixture', clock_timestamp(), clock_timestamp()
  );

  INSERT INTO trades(
    id, customer_phone, instrument, direction, weight, unit_price_irr,
    total_irr, gold_quantity_grams, price_snapshot_id, price_multiplier, request_key
  ) VALUES
    (v_buy_trade, v_customer, 'melt', 'cust_buy', 2.5, 100800000,
     252000000, 2.5, v_snapshot, 1, gen_random_uuid()),
    (v_sell_trade, v_customer, 'melt', 'cust_sell', 1.25, 99000000,
     123750000, 1.25, v_snapshot, 1, gen_random_uuid());

  PERFORM approve_nora_trade(v_buy_trade, v_admin, 101000000, v_snapshot);
  PERFORM approve_nora_trade(v_sell_trade, v_admin, 99000000, v_snapshot);

  SELECT count(*) INTO v_rows FROM ledger_entries
   WHERE trade_id IN (v_buy_trade, v_sell_trade);
  IF v_rows <> 8 THEN
    RAISE EXCEPTION 'expected 8 ledger rows, got %', v_rows;
  END IF;

  SELECT sum(amount) INTO v_sum FROM ledger_entries
   WHERE trade_id = v_buy_trade AND asset = 'IRR';
  IF v_sum <> 0 THEN RAISE EXCEPTION 'buy cash entries do not balance: %', v_sum; END IF;
  SELECT sum(amount) INTO v_sum FROM ledger_entries
   WHERE trade_id = v_buy_trade AND asset = 'GOLD_GRAM';
  IF v_sum <> 0 THEN RAISE EXCEPTION 'buy gold entries do not balance: %', v_sum; END IF;

  SELECT amount INTO v_balance FROM ledger_entries
   WHERE trade_id = v_buy_trade AND asset = 'IRR'
     AND account_id IN (SELECT id FROM ledger_accounts WHERE owner_phone = v_customer AND asset = 'IRR');
  IF v_balance <> 252500000 THEN
    RAISE EXCEPTION 'customer buy cash balance mismatch: %', v_balance;
  END IF;

  SELECT amount INTO v_balance FROM ledger_entries
   WHERE trade_id = v_buy_trade AND asset = 'GOLD_GRAM'
     AND account_id IN (SELECT id FROM ledger_accounts WHERE owner_phone = v_customer AND asset = 'GOLD_GRAM');
  IF v_balance <> -2.5 THEN
    RAISE EXCEPTION 'customer buy gold balance mismatch: %', v_balance;
  END IF;

  IF (SELECT status FROM trades WHERE id = v_buy_trade) <> 'approved'
     OR (SELECT status FROM trades WHERE id = v_sell_trade) <> 'approved' THEN
    RAISE EXCEPTION 'approved trade status not persisted';
  END IF;

  BEGIN
    PERFORM approve_nora_trade(v_buy_trade, v_admin, 101000000, v_snapshot);
    RAISE EXCEPTION 'duplicate approval unexpectedly succeeded';
  EXCEPTION WHEN SQLSTATE '40001' THEN
    NULL;
  END;

  BEGIN
    PERFORM approve_nora_trade(gen_random_uuid(), v_customer, 101000000, v_snapshot);
    RAISE EXCEPTION 'customer approval unexpectedly succeeded';
  EXCEPTION WHEN SQLSTATE '42501' THEN
    NULL;
  END;

  PERFORM reverse_nora_trade(v_buy_trade, v_admin, 'CI reversal test');

  SELECT count(*) INTO v_rows FROM ledger_entries
   WHERE trade_id = v_buy_trade AND entry_kind IN ('reversal_cash', 'reversal_gold');
  IF v_rows <> 4 THEN
    RAISE EXCEPTION 'expected 4 compensating entries, got %', v_rows;
  END IF;

  SELECT sum(amount) INTO v_sum FROM ledger_entries
   WHERE trade_id = v_buy_trade AND asset = 'IRR';
  IF v_sum <> 0 THEN RAISE EXCEPTION 'cash ledger did not net to zero after reversal: %', v_sum; END IF;
  SELECT sum(amount) INTO v_sum FROM ledger_entries
   WHERE trade_id = v_buy_trade AND asset = 'GOLD_GRAM';
  IF v_sum <> 0 THEN RAISE EXCEPTION 'gold ledger did not net to zero after reversal: %', v_sum; END IF;

  IF (SELECT status FROM trades WHERE id = v_buy_trade) <> 'cancelled' THEN
    RAISE EXCEPTION 'trade was not marked cancelled after reversal';
  END IF;

  BEGIN
    PERFORM reverse_nora_trade(v_buy_trade, v_admin, 'duplicate reversal');
    RAISE EXCEPTION 'duplicate reversal unexpectedly succeeded';
  EXCEPTION WHEN SQLSTATE '40001' THEN
    NULL;
  END;

  BEGIN
    UPDATE ledger_entries SET amount = 0 WHERE trade_id = v_buy_trade;
    RAISE EXCEPTION 'ledger mutation unexpectedly succeeded';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'Financial ledger and audit records are append-only%' THEN
      RAISE;
    END IF;
  END;
END;
$test$;

ROLLBACK;
