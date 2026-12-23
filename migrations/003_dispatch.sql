CREATE TABLE offers (
  id         text PRIMARY KEY,
  order_id   text NOT NULL REFERENCES orders,
  rider_id   text NOT NULL REFERENCES riders,
  status     text NOT NULL DEFAULT 'PENDING'
             CHECK (status IN ('PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'WITHDRAWN', 'RELEASED')),
  distance_m int NOT NULL,
  batched    boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL
);
-- Two workers may race to offer one order. The second one fails here, whatever the code does.
CREATE UNIQUE INDEX one_open_offer_per_order ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX one_accepted_offer_per_order ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX offers_open_by_rider ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX offers_by_order ON offers (order_id, created_at);

-- One row per order still looking for a rider. run_at is "look again then", and while an offer
-- is open it is that offer's deadline. Being a table, it survives a restart.
CREATE TABLE dispatch_jobs (
  order_id text PRIMARY KEY REFERENCES orders,
  run_at   timestamptz NOT NULL DEFAULT now(),
  attempts int NOT NULL DEFAULT 0
);
CREATE INDEX dispatch_jobs_due ON dispatch_jobs (run_at);
