CREATE FUNCTION immutable_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'immutable_record' USING ERRCODE='23514';
END $$;
CREATE TRIGGER immutable_order_version BEFORE UPDATE OR DELETE ON order_versions FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TRIGGER immutable_consent BEFORE UPDATE OR DELETE ON consents FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TRIGGER immutable_selected_detail BEFORE UPDATE ON selected_snapshots FOR EACH ROW EXECUTE FUNCTION immutable_record();

CREATE FUNCTION check_order_lines() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE line jsonb; price numeric; quantity numeric; line_sum numeric := 0; charge_sum numeric := 0; charge jsonb;
BEGIN
  FOR line IN SELECT * FROM jsonb_array_elements(NEW.lines) LOOP
    IF jsonb_typeof(line->'product_id') IS DISTINCT FROM 'string' OR length(line->>'product_id')=0
      OR jsonb_typeof(line->'name') IS DISTINCT FROM 'string' OR length(line->>'name')=0
      OR (line ? 'variant_id' AND (jsonb_typeof(line->'variant_id') IS DISTINCT FROM 'string' OR length(line->>'variant_id')=0))
      OR jsonb_typeof(line->'quantity') IS DISTINCT FROM 'number' OR (line->>'quantity') !~ '^[1-9][0-9]*$'
      OR jsonb_typeof(line->'unit_price'->'minor') IS DISTINCT FROM 'string'
      OR jsonb_typeof(line->'line_total'->'minor') IS DISTINCT FROM 'string'
      OR (line->'unit_price'->>'minor') !~ '^(0|[1-9][0-9]*)$'
      OR (line->'line_total'->>'minor') !~ '^(0|[1-9][0-9]*)$'
      OR (line->'unit_price'->>'currency') IS DISTINCT FROM NEW.currency
      OR (line->'line_total'->>'currency') IS DISTINCT FROM NEW.currency THEN
      RAISE EXCEPTION 'invalid_line_money' USING ERRCODE='23514';
    END IF;
    price := (line->'unit_price'->>'minor')::numeric;
    quantity := (line->>'quantity')::numeric;
    IF price>9223372036854775807 OR quantity>2147483647 OR price*quantity>9223372036854775807
       OR price*quantity<>(line->'line_total'->>'minor')::numeric THEN
      RAISE EXCEPTION 'line_arithmetic' USING ERRCODE='23514';
    END IF;
    line_sum := line_sum + price*quantity;
  END LOOP;
  IF line_sum>9223372036854775807 THEN RAISE EXCEPTION 'total_overflow' USING ERRCODE='23514'; END IF;
  -- Only an explicit store breakdown authorizes deriving the confirmed total.
  IF NEW.charges IS NOT NULL THEN
    IF jsonb_typeof(NEW.charges)<>'array' THEN RAISE EXCEPTION 'invalid_charges' USING ERRCODE='23514'; END IF;
    FOR charge IN SELECT * FROM jsonb_array_elements(NEW.charges) LOOP
      IF jsonb_typeof(charge->'minor') IS DISTINCT FROM 'string' OR (charge->>'minor') !~ '^(0|[1-9][0-9]*)$'
         OR (charge->>'currency') IS DISTINCT FROM NEW.currency THEN
        RAISE EXCEPTION 'invalid_charge_money' USING ERRCODE='23514';
      END IF;
      charge_sum := charge_sum + (charge->>'minor')::numeric;
    END LOOP;
    IF line_sum+charge_sum<>NEW.total_minor THEN RAISE EXCEPTION 'total_arithmetic' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER order_line_arithmetic BEFORE INSERT ON order_versions FOR EACH ROW EXECUTE FUNCTION check_order_lines();

CREATE FUNCTION guard_attempt_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'financial_retention' USING ERRCODE='23514'; END IF;
  IF (to_jsonb(NEW)-ARRAY['status','provider_payment_id','payment_url','evidence_ref','next_reconcile_at'])
     IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','provider_payment_id','payment_url','evidence_ref','next_reconcile_at'])
     OR (OLD.provider_payment_id IS NOT NULL AND NEW.provider_payment_id IS DISTINCT FROM OLD.provider_payment_id)
     OR (NEW.status<>OLD.status AND NOT (
       (OLD.status IN ('created','pending','unknown') AND NEW.status IN ('pending','unknown','succeeded','canceled','failed_to_create'))
       OR (OLD.status IN ('canceled','failed_to_create') AND NEW.status='succeeded')
     )) THEN RAISE EXCEPTION 'attempt_state_conflict' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER attempt_history BEFORE UPDATE OR DELETE ON payment_attempts FOR EACH ROW EXECUTE FUNCTION guard_attempt_update();

CREATE FUNCTION guard_intent_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW)-ARRAY['status','fence','result']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','fence','result'])
     OR NEW.fence<OLD.fence OR (OLD.status IN ('completed','failed') AND NEW IS DISTINCT FROM OLD) THEN
    RAISE EXCEPTION 'intent_state_conflict' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER intent_history BEFORE UPDATE ON operation_intents FOR EACH ROW EXECUTE FUNCTION guard_intent_update();
CREATE FUNCTION guard_step_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW)-ARRAY['status','result']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','result'])
     OR (OLD.status IN ('completed','failed') AND NEW IS DISTINCT FROM OLD) THEN
    RAISE EXCEPTION 'step_state_conflict' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER step_history BEFORE UPDATE ON operation_steps FOR EACH ROW EXECUTE FUNCTION guard_step_update();

CREATE FUNCTION check_refund() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE payment payment_attempts; already_refunded numeric;
BEGIN
  PERFORM 1 FROM logical_orders WHERE id=NEW.logical_order_id FOR UPDATE;
  SELECT * INTO payment FROM payment_attempts WHERE logical_order_id=NEW.logical_order_id AND id=NEW.payment_attempt_id FOR UPDATE;
  IF NOT FOUND OR payment.status<>'succeeded' OR NEW.store_id<>payment.store_id OR NEW.provider<>payment.provider
     OR NEW.currency<>payment.currency THEN RAISE EXCEPTION 'refund_payment_mismatch' USING ERRCODE='23514'; END IF;
  IF TG_OP='UPDATE' AND ((to_jsonb(NEW)-ARRAY['status','evidence_ref','provider_occurred_at']) IS DISTINCT FROM
     (to_jsonb(OLD)-ARRAY['status','evidence_ref','provider_occurred_at'])
     OR (OLD.status IN ('succeeded','canceled') AND NEW.status<>OLD.status)) THEN
    RAISE EXCEPTION 'refund_state_conflict' USING ERRCODE='23514';
  END IF;
  IF NEW.status='succeeded' THEN
    SELECT COALESCE(sum(amount_minor::numeric),0) INTO already_refunded FROM refunds
      WHERE payment_attempt_id=NEW.payment_attempt_id AND status='succeeded' AND id<>NEW.id;
    IF already_refunded+NEW.amount_minor>payment.expected_minor THEN
      RAISE EXCEPTION 'refund_cap' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER refund_limits BEFORE INSERT OR UPDATE ON refunds FOR EACH ROW EXECUTE FUNCTION check_refund();
CREATE TRIGGER retain_refund BEFORE DELETE ON refunds FOR EACH ROW EXECUTE FUNCTION immutable_record();

CREATE FUNCTION check_outbox() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE payment payment_attempts; version order_versions; refund refunds; amount bigint;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF (to_jsonb(NEW)-ARRAY['status','attempts','last_error','next_at','lease_token','lease_until','ack','fulfillment_outcome','reason']) IS DISTINCT FROM
       (to_jsonb(OLD)-ARRAY['status','attempts','last_error','next_at','lease_token','lease_until','ack','fulfillment_outcome','reason'])
       OR NEW.lease_token<OLD.lease_token OR (OLD.status='delivered' AND NEW IS DISTINCT FROM OLD) THEN
      RAISE EXCEPTION 'event_immutable' USING ERRCODE='23514';
    END IF;
  END IF;
  SELECT * INTO payment FROM payment_attempts WHERE id=NEW.payment_attempt_id AND logical_order_id=NEW.logical_order_id;
  SELECT * INTO version FROM order_versions WHERE id=NEW.order_version_id AND logical_order_id=NEW.logical_order_id;
  amount := payment.expected_minor;
  IF NEW.type='refund.succeeded' THEN
    SELECT * INTO refund FROM refunds WHERE id=NEW.refund_id AND payment_attempt_id=NEW.payment_attempt_id;
    IF refund.status IS DISTINCT FROM 'succeeded' THEN RAISE EXCEPTION 'refund_not_succeeded' USING ERRCODE='23514'; END IF;
    amount := refund.amount_minor;
    IF NEW.payload->>'refund_id' IS DISTINCT FROM refund.provider_refund_id THEN RAISE EXCEPTION 'refund_event_mismatch' USING ERRCODE='23514'; END IF;
  END IF;
  IF payment.status IS DISTINCT FROM 'succeeded' OR payment.order_version_id IS DISTINCT FROM NEW.order_version_id
     OR NEW.payload->>'event_id' IS DISTINCT FROM NEW.event_id OR NEW.payload->>'type' IS DISTINCT FROM NEW.type
     OR NEW.payload->>'logical_order_id' IS DISTINCT FROM NEW.logical_order_id
     OR NEW.payload->>'local_order_id' IS DISTINCT FROM NEW.logical_order_id
     OR NEW.payload->>'order_version_id' IS DISTINCT FROM NEW.order_version_id
     OR NEW.payload->>'external_order_id' IS DISTINCT FROM version.external_order_id
     OR NEW.payload->>'payment_id' IS DISTINCT FROM payment.provider_payment_id
     OR NEW.payload->'amount' IS DISTINCT FROM jsonb_build_object('minor',amount::text,'currency',payment.currency) THEN
    RAISE EXCEPTION 'event_context_mismatch' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER outbox_context BEFORE INSERT OR UPDATE ON outbox FOR EACH ROW EXECUTE FUNCTION check_outbox();
CREATE TRIGGER retain_outbox BEFORE DELETE ON outbox FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TRIGGER retain_jobs BEFORE DELETE ON reconciliation_jobs FOR EACH ROW EXECUTE FUNCTION immutable_record();

-- Deferred checks permit the three writes in either order, but never a partial commit.
CREATE FUNCTION check_financial_bundle() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE order_id text; payment payment_attempts; paid_id text;
BEGIN
  IF TG_TABLE_NAME='logical_orders' THEN order_id:=NEW.id; ELSE order_id:=NEW.logical_order_id; END IF;
  SELECT paid_version_id INTO paid_id FROM logical_orders WHERE id=order_id;
  SELECT * INTO payment FROM payment_attempts WHERE logical_order_id=order_id AND status='succeeded';
  IF FOUND THEN
    IF paid_id IS DISTINCT FROM payment.order_version_id OR NOT EXISTS (
      SELECT 1 FROM outbox WHERE payment_attempt_id=payment.id AND type='payment.succeeded'
    ) THEN RAISE EXCEPTION 'incomplete_success_bundle' USING ERRCODE='23514'; END IF;
  ELSIF paid_id IS NOT NULL THEN RAISE EXCEPTION 'paid_without_success' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER payment_bundle AFTER INSERT OR UPDATE ON payment_attempts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_financial_bundle();
CREATE CONSTRAINT TRIGGER order_bundle AFTER INSERT OR UPDATE ON logical_orders DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_financial_bundle();
CREATE FUNCTION check_refund_bundle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM refunds WHERE id=NEW.id AND status='succeeded')
     AND NOT EXISTS (SELECT 1 FROM outbox WHERE refund_id=NEW.id AND type='refund.succeeded') THEN
    RAISE EXCEPTION 'incomplete_refund_bundle' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER refund_bundle AFTER INSERT OR UPDATE ON refunds DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_refund_bundle();
