-- Harden identities that remain referenced by financial snapshots.
ALTER TABLE principals ADD UNIQUE (store_id,id,kind);
ALTER TABLE guest_sessions ADD COLUMN principal_kind text NOT NULL DEFAULT 'guest' CHECK (principal_kind='guest');
ALTER TABLE guest_sessions ADD FOREIGN KEY (store_id,principal_id,principal_kind) REFERENCES principals(store_id,id,kind);
ALTER TABLE operator_sessions ADD COLUMN principal_kind text NOT NULL DEFAULT 'operator' CHECK (principal_kind='operator');
ALTER TABLE operator_sessions ADD FOREIGN KEY (store_id,principal_id,principal_kind) REFERENCES principals(store_id,id,kind);
ALTER TABLE order_versions ADD UNIQUE (logical_order_id,id,fingerprint);
ALTER TABLE consents ADD FOREIGN KEY (logical_order_id,order_version_id,fingerprint) REFERENCES order_versions(logical_order_id,id,fingerprint);

CREATE FUNCTION guard_integration_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW)-ARRAY['status','validated_at']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','validated_at']) THEN
    RAISE EXCEPTION 'integration_immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER integration_snapshot BEFORE UPDATE ON integration_versions FOR EACH ROW EXECUTE FUNCTION guard_integration_update();
CREATE FUNCTION guard_reconciliation_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW)-ARRAY['status','attempts','last_error','next_at','lease_token','lease_until','result']) IS DISTINCT FROM
     (to_jsonb(OLD)-ARRAY['status','attempts','last_error','next_at','lease_token','lease_until','result'])
     OR NEW.lease_token<OLD.lease_token OR (OLD.status='delivered' AND NEW IS DISTINCT FROM OLD) THEN
    RAISE EXCEPTION 'job_state_conflict' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER reconciliation_identity BEFORE UPDATE ON reconciliation_jobs FOR EACH ROW EXECUTE FUNCTION guard_reconciliation_update();
