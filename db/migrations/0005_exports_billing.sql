-- M4: export rendering and Stripe billing.

-- A canceled export is its own state (its minutes are refunded, like a failed one).
ALTER TABLE exports DROP CONSTRAINT exports_status_check;
ALTER TABLE exports ADD CONSTRAINT exports_status_check CHECK (status IN ('queued','rendering','ready','failed','canceled'));
CREATE INDEX ON exports (project_id, created_at DESC);
CREATE INDEX ON exports (job_id);

-- At most one refund per export, whoever writes it (the renderer, the Python worker or the API).
CREATE UNIQUE INDEX usage_ledger_one_refund ON usage_ledger (ref_id) WHERE reason = 'refund_failed_render';

-- Webhook events are recorded and processed in one transaction; keep the error of the last failed attempt.
ALTER TABLE billing_events ADD COLUMN received_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE billing_events ADD COLUMN error text;

-- Stripe can deliver subscription events out of order; only apply an event newer than the last one applied.
ALTER TABLE subscriptions ADD COLUMN provider_event_at timestamptz;
