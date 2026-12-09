-- Up Migration

-- Trigram similarity for fuzzy plate and VIN lookup (F1, card S2-06).
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ---------- People ----------

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL UNIQUE CHECK (email = lower(email)),
  password_hash text NOT NULL,
  role          text NOT NULL CHECK (role IN ('resident', 'staff')),
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- ---------- Vehicles and citations ----------

-- A vehicle is known by its plate (with state), its VIN, or both. Values are stored normalized:
-- uppercase with spaces and dashes removed, and I/O/Q mapped to 1/0/0 in VINs.
CREATE TABLE vehicles (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plate_norm  text CHECK (plate_norm ~ '^[A-Z0-9]{2,8}$'),
  plate_state char(2),
  vin         text UNIQUE CHECK (vin ~ '^[A-HJ-NPR-Z0-9]{17}$'),
  make        text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT vehicles_identified CHECK (plate_norm IS NOT NULL OR vin IS NOT NULL),
  CONSTRAINT vehicles_plate_has_state CHECK ((plate_norm IS NULL) = (plate_state IS NULL)),
  CONSTRAINT vehicles_plate_unique UNIQUE (plate_state, plate_norm)
);
CREATE INDEX vehicles_plate_trgm ON vehicles USING gin (plate_norm gin_trgm_ops);
CREATE INDEX vehicles_vin_trgm ON vehicles USING gin (vin gin_trgm_ops);

-- What each violation costs, and the late fees added as days pass unpaid.
CREATE TABLE fee_rules (
  violation_code text PRIMARY KEY,
  description    text NOT NULL,
  base_cents     integer NOT NULL CHECK (base_cents > 0)
);

-- A late step adds add_cents once a citation has been open after_days days since issue.
CREATE TABLE fee_late_steps (
  violation_code text NOT NULL REFERENCES fee_rules (violation_code) ON DELETE CASCADE,
  after_days     integer NOT NULL CHECK (after_days > 0),
  add_cents      integer NOT NULL CHECK (add_cents > 0),
  PRIMARY KEY (violation_code, after_days)
);

CREATE TABLE citations (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_no      text NOT NULL UNIQUE CHECK (ticket_no ~ '^T[0-9]{8}$'),
  vehicle_id     uuid NOT NULL REFERENCES vehicles (id),
  violation_code text NOT NULL REFERENCES fee_rules (violation_code),
  issued_at      timestamptz NOT NULL,
  location       text,
  -- The base fine at issue, so a later change to fee_rules does not reprice old tickets.
  base_cents     integer NOT NULL CHECK (base_cents > 0),
  status         text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid', 'voided')),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX citations_vehicle_status ON citations (vehicle_id, status);

-- A vehicle a resident saved for one-tap lookup. It stores the identifier as typed (normalized),
-- not a vehicle id, so a resident can save a plate before it has any citations.
CREATE TABLE saved_vehicles (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  nickname   text NOT NULL CHECK (length(nickname) BETWEEN 1 AND 40),
  kind       text NOT NULL CHECK (kind IN ('ticket', 'plate', 'vin')),
  value      text NOT NULL,
  state      char(2),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT saved_vehicles_plate_has_state CHECK ((kind = 'plate') = (state IS NOT NULL))
);
CREATE UNIQUE INDEX saved_vehicles_unique ON saved_vehicles (user_id, kind, value, coalesce(state, ''));

-- ---------- Payments (F2) ----------

CREATE TABLE payments (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  citation_id       uuid NOT NULL REFERENCES citations (id),
  user_id           uuid REFERENCES users (id),
  channel           text NOT NULL CHECK (channel IN ('online', 'mail', 'walk_in')),
  state             text NOT NULL CHECK (state IN ('created', 'processing', 'succeeded', 'failed')),
  amount_cents      integer NOT NULL CHECK (amount_cents > 0),
  -- Online payments: the client's Idempotency-Key and a hash of the request body, so a replay
  -- with the same body returns the same payment and a different body is refused (422).
  idempotency_key   uuid UNIQUE,
  request_hash      text,
  gateway_token     text,
  gateway_charge_id text,
  failure_reason    text CHECK (failure_reason IN ('card_declined', 'gateway_error', 'expired')),
  -- Staff payments: the check or receipt number.
  reference         text,
  recorded_by       uuid REFERENCES users (id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  paid_at           timestamptz,
  voided_at         timestamptz,
  voided_by         uuid REFERENCES users (id),
  void_reason       text,
  CONSTRAINT payments_online_keyed CHECK (
    channel <> 'online' OR (idempotency_key IS NOT NULL AND request_hash IS NOT NULL)
  ),
  CONSTRAINT payments_staff_referenced CHECK (channel = 'online' OR reference IS NOT NULL),
  CONSTRAINT payments_paid_at CHECK ((state = 'succeeded') = (paid_at IS NOT NULL)),
  CONSTRAINT payments_failure_reason CHECK ((state = 'failed') = (failure_reason IS NOT NULL)),
  CONSTRAINT payments_void_only_succeeded CHECK (voided_at IS NULL OR state = 'succeeded')
);

-- The exactly-once guarantee: at most one payment per citation that is in flight or has
-- succeeded and not been voided. A second one fails here even if application checks are bypassed.
CREATE UNIQUE INDEX payments_one_active_per_citation ON payments (citation_id)
  WHERE state IN ('created', 'processing', 'succeeded') AND voided_at IS NULL;
-- The reconciler scans for stuck payments (card S2-11).
CREATE INDEX payments_processing_since ON payments (updated_at) WHERE state = 'processing';
CREATE INDEX payments_user ON payments (user_id, created_at DESC);

-- Payer details saved when checkout submits, keyed by the Idempotency-Key, so a reload or a
-- declined card can bring the form back (US2). Card numbers are never stored. Rows expire.
CREATE TABLE payment_drafts (
  idempotency_key uuid PRIMARY KEY,
  citation_id     uuid NOT NULL REFERENCES citations (id) ON DELETE CASCADE,
  user_id         uuid REFERENCES users (id) ON DELETE CASCADE,
  payer           jsonb NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL DEFAULT now() + interval '1 day'
);

-- Gateway webhooks, recorded by event id so a replayed or duplicate event changes nothing (T9).
CREATE TABLE webhook_events (
  event_id    text PRIMARY KEY,
  type        text NOT NULL,
  payment_id  uuid REFERENCES payments (id),
  payload     jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

-- Staff actions and their outcome, including rejected attempts (F3, US3).
CREATE TABLE audit_log (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at            timestamptz NOT NULL DEFAULT now(),
  actor_user_id uuid REFERENCES users (id),
  action        text NOT NULL,
  citation_id   uuid REFERENCES citations (id),
  payment_id    uuid REFERENCES payments (id),
  outcome       text NOT NULL,
  details       jsonb
);
CREATE INDEX audit_log_citation ON audit_log (citation_id, at);

-- Down Migration

DROP TABLE IF EXISTS audit_log;
DROP TABLE IF EXISTS webhook_events;
DROP TABLE IF EXISTS payment_drafts;
DROP TABLE IF EXISTS payments;
DROP TABLE IF EXISTS saved_vehicles;
DROP TABLE IF EXISTS citations;
DROP TABLE IF EXISTS fee_late_steps;
DROP TABLE IF EXISTS fee_rules;
DROP TABLE IF EXISTS vehicles;
DROP TABLE IF EXISTS users;
DROP EXTENSION IF EXISTS pg_trgm;
