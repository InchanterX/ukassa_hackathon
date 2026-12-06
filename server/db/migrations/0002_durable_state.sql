-- PostgreSQL is the authority for ownership, money, barriers and durable work.
CREATE TYPE order_state AS ENUM ('awaiting_confirmation','awaiting_payment','paid_pending_business','paid_confirmed','canceled','requires_review');
CREATE TYPE attempt_state AS ENUM ('created','pending','unknown','succeeded','canceled','failed_to_create');
CREATE TYPE reservation_state AS ENUM ('active','committed','released','expired');
CREATE TYPE refund_state AS ENUM ('pending','succeeded','canceled');
CREATE TYPE delivery_state AS ENUM ('pending','processing','delivered','needs_retry');
CREATE TYPE intent_state AS ENUM ('prepared','processing','unknown','completed','failed');

CREATE TABLE currencies (code text PRIMARY KEY CHECK (code ~ '^[A-Z]{3}$'), exponent smallint NOT NULL CHECK (exponent BETWEEN 0 AND 6));
INSERT INTO currencies VALUES ('RUB',2),('USD',2),('EUR',2),('JPY',0),('KWD',3);
CREATE TABLE principals (
  id text NOT NULL, store_id text NOT NULL, kind text NOT NULL CHECK (kind IN ('guest','operator')),
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (store_id,id)
);
CREATE TABLE guest_sessions (
  id text PRIMARY KEY, store_id text NOT NULL, principal_id text NOT NULL,
  credential_hash text NOT NULL UNIQUE, issued_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL, revoked_at timestamptz,
  FOREIGN KEY (store_id,principal_id) REFERENCES principals(store_id,id),
  UNIQUE (store_id,principal_id,id), CHECK (expires_at > issued_at)
);
CREATE TABLE operator_sessions (
  id text PRIMARY KEY, store_id text NOT NULL, principal_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('operator')), credential_hash text NOT NULL UNIQUE,
  issued_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL, revoked_at timestamptz,
  FOREIGN KEY (store_id,principal_id) REFERENCES principals(store_id,id), CHECK (expires_at > issued_at)
);
CREATE TABLE mcp_credentials (
  id text PRIMARY KEY, store_id text NOT NULL, principal_id text NOT NULL, guest_session_id text NOT NULL,
  credential_hash text NOT NULL UNIQUE, scope text[] NOT NULL CHECK (cardinality(scope)>0),
  issued_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL, revoked_at timestamptz,
  FOREIGN KEY (store_id,principal_id,guest_session_id) REFERENCES guest_sessions(store_id,principal_id,id) ON DELETE CASCADE,
  CHECK (expires_at > issued_at)
);
CREATE TABLE conversations (
  id text PRIMARY KEY, store_id text NOT NULL, principal_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
  FOREIGN KEY (store_id,principal_id) REFERENCES principals(store_id,id), UNIQUE (store_id,principal_id,id)
);
CREATE TABLE messages (
  id text PRIMARY KEY, conversation_id text NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('user','assistant','tool')), content jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE carts (
  id text PRIMARY KEY, store_id text NOT NULL, principal_id text NOT NULL, conversation_id text NOT NULL,
  revision bigint NOT NULL DEFAULT 0 CHECK (revision>=0), items jsonb NOT NULL DEFAULT '[]', fulfillment jsonb,
  FOREIGN KEY (store_id,principal_id,conversation_id) REFERENCES conversations(store_id,principal_id,id) ON DELETE CASCADE
);
CREATE TABLE selected_snapshots (
  id text PRIMARY KEY, store_id text NOT NULL, principal_id text NOT NULL, conversation_id text NOT NULL,
  product_id text NOT NULL, variant_id text, detail jsonb NOT NULL, selected_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (store_id,principal_id,conversation_id) REFERENCES conversations(store_id,principal_id,id) ON DELETE CASCADE
);
CREATE TABLE tool_results (
  id text PRIMARY KEY, store_id text NOT NULL, principal_id text NOT NULL, conversation_id text NOT NULL,
  integration_version_id text, result jsonb NOT NULL, expires_at timestamptz NOT NULL,
  FOREIGN KEY (store_id,principal_id,conversation_id) REFERENCES conversations(store_id,principal_id,id) ON DELETE CASCADE
);
CREATE TABLE integration_versions (
  id text PRIMARY KEY, store_id text NOT NULL, source_url text NOT NULL, source_checksum text NOT NULL,
  api_version text NOT NULL, plan jsonb NOT NULL, plan_digest text NOT NULL,
  status text NOT NULL CHECK (status IN ('candidate','active','rejected')), validated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (store_id,id), UNIQUE (store_id,plan_digest)
);
CREATE UNIQUE INDEX one_active_integration ON integration_versions(store_id) WHERE status='active';
ALTER TABLE tool_results ADD FOREIGN KEY (store_id,integration_version_id) REFERENCES integration_versions(store_id,id);
CREATE TABLE integration_capabilities (
  integration_version_id text NOT NULL REFERENCES integration_versions(id), capability text NOT NULL,
  status text NOT NULL CHECK (status IN ('supported','unsupported','suspended')), reason text,
  dependencies text[] NOT NULL DEFAULT '{}', PRIMARY KEY (integration_version_id,capability)
);
CREATE TABLE logical_orders (
  id text PRIMARY KEY, store_id text NOT NULL, principal_id text NOT NULL, conversation_id text,
  current_version_id text, paid_version_id text, revision bigint NOT NULL DEFAULT 0 CHECK (revision>=0),
  status order_state NOT NULL DEFAULT 'awaiting_confirmation', created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (store_id,principal_id) REFERENCES principals(store_id,id),
  FOREIGN KEY (store_id,principal_id,conversation_id) REFERENCES conversations(store_id,principal_id,id) ON DELETE SET NULL (conversation_id),
  UNIQUE (store_id,principal_id,id), UNIQUE (store_id,id),
  CHECK ((paid_version_id IS NOT NULL) = (status IN ('paid_pending_business','paid_confirmed','requires_review')))
);
CREATE TABLE order_versions (
  id text PRIMARY KEY, logical_order_id text NOT NULL, store_id text NOT NULL,
  external_order_id text NOT NULL, integration_version_id text NOT NULL,
  lines jsonb NOT NULL CHECK (jsonb_typeof(lines)='array' AND jsonb_array_length(lines)>0),
  fulfillment jsonb NOT NULL, total_minor bigint NOT NULL CHECK (total_minor>=0),
  currency text NOT NULL REFERENCES currencies(code), charges jsonb,
  store_version text, reservation_id text NOT NULL, reservation_expires_at timestamptz NOT NULL,
  fingerprint text NOT NULL, prepared_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (store_id,logical_order_id) REFERENCES logical_orders(store_id,id),
  FOREIGN KEY (store_id,integration_version_id) REFERENCES integration_versions(store_id,id),
  UNIQUE (logical_order_id,id), UNIQUE (logical_order_id,id,total_minor,currency), UNIQUE (logical_order_id,id,reservation_id)
);
ALTER TABLE logical_orders ADD FOREIGN KEY (id,current_version_id) REFERENCES order_versions(logical_order_id,id);
ALTER TABLE logical_orders ADD FOREIGN KEY (id,paid_version_id) REFERENCES order_versions(logical_order_id,id);
CREATE TABLE consents (
  id text PRIMARY KEY, logical_order_id text NOT NULL, order_version_id text NOT NULL,
  store_id text NOT NULL, principal_id text NOT NULL, fingerprint text NOT NULL,
  consented_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (store_id,principal_id,logical_order_id) REFERENCES logical_orders(store_id,principal_id,id),
  FOREIGN KEY (logical_order_id,order_version_id) REFERENCES order_versions(logical_order_id,id),
  UNIQUE (logical_order_id,order_version_id)
);
CREATE TABLE reservations (
  logical_order_id text NOT NULL, order_version_id text NOT NULL, reservation_id text NOT NULL,
  status reservation_state NOT NULL DEFAULT 'active', expires_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (logical_order_id,order_version_id),
  FOREIGN KEY (logical_order_id,order_version_id,reservation_id) REFERENCES order_versions(logical_order_id,id,reservation_id)
);
CREATE TABLE operation_intents (
  id text PRIMARY KEY, logical_order_id text NOT NULL, order_version_id text,
  reservation_version_id text, store_id text NOT NULL, integration_version_id text NOT NULL,
  tool text NOT NULL, operation_key text NOT NULL, args_fingerprint text NOT NULL,
  scope text NOT NULL CHECK (scope IN ('prepare','reprepare','cancel','payment')),
  mutates boolean NOT NULL, status intent_state NOT NULL DEFAULT 'prepared',
  revision bigint NOT NULL CHECK (revision>=0), fence bigint NOT NULL DEFAULT 1 CHECK (fence>0),
  result jsonb, created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (store_id,logical_order_id) REFERENCES logical_orders(store_id,id),
  FOREIGN KEY (store_id,integration_version_id) REFERENCES integration_versions(store_id,id),
  FOREIGN KEY (logical_order_id,order_version_id) REFERENCES order_versions(logical_order_id,id),
  FOREIGN KEY (logical_order_id,reservation_version_id) REFERENCES reservations(logical_order_id,order_version_id),
  UNIQUE (logical_order_id,id), UNIQUE (store_id,integration_version_id,tool,operation_key)
);
CREATE TABLE operation_steps (
  id text PRIMARY KEY, logical_order_id text NOT NULL, intent_id text NOT NULL, step_id text NOT NULL,
  derived_key text NOT NULL, args_fingerprint text NOT NULL,
  status intent_state NOT NULL DEFAULT 'prepared', result jsonb,
  FOREIGN KEY (logical_order_id,intent_id) REFERENCES operation_intents(logical_order_id,id),
  UNIQUE (intent_id,step_id), UNIQUE (intent_id,derived_key)
);
CREATE TABLE payment_attempts (
  id text PRIMARY KEY, logical_order_id text NOT NULL, order_version_id text NOT NULL,
  store_id text NOT NULL, principal_id text NOT NULL, provider text NOT NULL,
  operation_key text NOT NULL, correlation text NOT NULL, args_fingerprint text NOT NULL,
  provider_payment_id text, payment_url text, expected_minor bigint NOT NULL CHECK (expected_minor>=0),
  currency text NOT NULL REFERENCES currencies(code), status attempt_state NOT NULL DEFAULT 'created',
  evidence_ref text, next_reconcile_at timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (store_id,principal_id,logical_order_id) REFERENCES logical_orders(store_id,principal_id,id),
  FOREIGN KEY (logical_order_id,order_version_id,expected_minor,currency) REFERENCES order_versions(logical_order_id,id,total_minor,currency),
  UNIQUE (logical_order_id,id), UNIQUE (store_id,provider,provider_payment_id),
  UNIQUE (store_id,provider,operation_key), UNIQUE (store_id,provider,correlation),
  CHECK (status NOT IN ('succeeded','canceled','failed_to_create') OR evidence_ref IS NOT NULL),
  CHECK (status<>'succeeded' OR provider_payment_id IS NOT NULL)
);
-- This barrier intentionally survives a full refund and spans every version/replica.
CREATE UNIQUE INDEX payment_attempts_logical_order_barrier ON payment_attempts(logical_order_id)
  WHERE status IN ('created','pending','unknown','succeeded');
CREATE TABLE refunds (
  id text PRIMARY KEY, logical_order_id text NOT NULL, payment_attempt_id text NOT NULL,
  store_id text NOT NULL, provider text NOT NULL, provider_refund_id text NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor>0), currency text NOT NULL REFERENCES currencies(code),
  status refund_state NOT NULL, evidence_ref text NOT NULL, provider_occurred_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (logical_order_id,payment_attempt_id) REFERENCES payment_attempts(logical_order_id,id),
  UNIQUE (logical_order_id,payment_attempt_id,id), UNIQUE (store_id,provider,provider_refund_id)
);
CREATE TABLE outbox (
  event_id text PRIMARY KEY, logical_order_id text NOT NULL, order_version_id text NOT NULL,
  payment_attempt_id text NOT NULL, refund_id text, type text NOT NULL CHECK (type IN ('payment.succeeded','refund.succeeded')),
  payload jsonb NOT NULL, payload_hash text NOT NULL, status delivery_state NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts>=0), last_error text, next_at timestamptz NOT NULL DEFAULT now(),
  lease_token bigint NOT NULL DEFAULT 0 CHECK (lease_token>=0), lease_until timestamptz,
  ack jsonb, fulfillment_outcome text CHECK (fulfillment_outcome IN ('fulfilled','cannot_fulfill')), reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (logical_order_id,order_version_id) REFERENCES order_versions(logical_order_id,id),
  FOREIGN KEY (logical_order_id,payment_attempt_id) REFERENCES payment_attempts(logical_order_id,id),
  FOREIGN KEY (logical_order_id,payment_attempt_id,refund_id) REFERENCES refunds(logical_order_id,payment_attempt_id,id),
  CHECK ((type='refund.succeeded')=(refund_id IS NOT NULL)),
  CHECK ((status='processing')=(lease_until IS NOT NULL)),
  CHECK (status<>'delivered' OR ack IS NOT NULL)
);
CREATE UNIQUE INDEX one_payment_event ON outbox(payment_attempt_id) WHERE type='payment.succeeded';
CREATE UNIQUE INDEX one_refund_event ON outbox(refund_id) WHERE type='refund.succeeded';
CREATE INDEX outbox_due ON outbox(next_at) WHERE status<>'delivered';
CREATE TABLE reconciliation_jobs (
  id text PRIMARY KEY, logical_order_id text NOT NULL, payment_attempt_id text NOT NULL, refund_id text,
  kind text NOT NULL CHECK (kind IN ('payment','refund')), status delivery_state NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts>=0), last_error text, next_at timestamptz NOT NULL DEFAULT now(),
  lease_token bigint NOT NULL DEFAULT 0 CHECK (lease_token>=0), lease_until timestamptz, result jsonb,
  FOREIGN KEY (logical_order_id,payment_attempt_id) REFERENCES payment_attempts(logical_order_id,id),
  FOREIGN KEY (logical_order_id,payment_attempt_id,refund_id) REFERENCES refunds(logical_order_id,payment_attempt_id,id),
  CHECK ((status='processing')=(lease_until IS NOT NULL)), CHECK (kind<>'payment' OR refund_id IS NULL)
);
CREATE UNIQUE INDEX one_payment_job ON reconciliation_jobs(payment_attempt_id) WHERE kind='payment';
CREATE UNIQUE INDEX one_refund_job ON reconciliation_jobs(refund_id) WHERE refund_id IS NOT NULL;
CREATE INDEX reconciliation_due ON reconciliation_jobs(next_at) WHERE status<>'delivered';
CREATE TABLE agent_usage (
  guest_session_id text PRIMARY KEY REFERENCES guest_sessions(id) ON DELETE CASCADE,
  input_tokens bigint NOT NULL DEFAULT 0 CHECK (input_tokens>=0), output_tokens bigint NOT NULL DEFAULT 0 CHECK (output_tokens>=0),
  cost_minor bigint NOT NULL DEFAULT 0 CHECK (cost_minor>=0), cost_currency text NOT NULL REFERENCES currencies(code),
  run_id text, run_deadline timestamptz, revision bigint NOT NULL DEFAULT 0 CHECK (revision>=0)
);
