-- Different HTTP operations may use the SAME original key. A step suffix is
-- optional and requires a validated mapping; uniqueness belongs to intent/step.
ALTER TABLE operation_steps DROP CONSTRAINT operation_steps_intent_id_derived_key_key;
COMMENT ON COLUMN operation_steps.derived_key IS 'Immutable validated binding of the original operation key, scoped by intent_id and step_id; no mandatory suffix';
