CREATE TABLE orders (
  id             text PRIMARY KEY,
  customer_id    text NOT NULL REFERENCES users,
  restaurant_id  text NOT NULL REFERENCES restaurants,
  rider_id       text REFERENCES riders,
  status         text NOT NULL DEFAULT 'PLACED'
                 CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status text NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING', 'PAID', 'REFUND_DUE')),
  total_paise    int NOT NULL CHECK (total_paise > 0),
  notes          text,
  pickup_lat     float8 NOT NULL,
  pickup_lng     float8 NOT NULL,
  dropoff_lat    float8 NOT NULL,
  dropoff_lng    float8 NOT NULL,
  prep_minutes   int NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  paid_at        timestamptz,
  promised_at    timestamptz, -- fixed when the customer pays; "late" is measured against this
  accepted_at    timestamptz,
  ready_at       timestamptz,
  assigned_at    timestamptz,
  picked_up_at   timestamptz,
  delivered_at   timestamptz,
  cancelled_at   timestamptz,
  -- The rules the application follows, repeated where a bug cannot skip them.
  CONSTRAINT accepted_only_after_payment
    CHECK (status IN ('PLACED', 'CANCELLED') OR payment_status = 'PAID'),
  CONSTRAINT moving_order_has_a_rider
    CHECK (status NOT IN ('PICKED_UP', 'DELIVERED') OR rider_id IS NOT NULL)
);
CREATE INDEX orders_by_customer ON orders (customer_id, created_at DESC);
CREATE INDEX orders_by_restaurant ON orders (restaurant_id, created_at DESC);
CREATE INDEX orders_by_rider ON orders (rider_id, created_at DESC) WHERE rider_id IS NOT NULL;
CREATE INDEX orders_live ON orders (created_at DESC) WHERE status NOT IN ('DELIVERED', 'CANCELLED');
CREATE INDEX orders_recent ON orders (created_at DESC);

CREATE TABLE order_items (
  order_id    text NOT NULL REFERENCES orders,
  position    int NOT NULL,
  name        text NOT NULL,
  quantity    int NOT NULL CHECK (quantity > 0),
  price_paise int NOT NULL CHECK (price_paise >= 0),
  PRIMARY KEY (order_id, position)
);

CREATE TABLE order_events (
  id       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id text NOT NULL REFERENCES orders,
  kind     text NOT NULL,
  actor_id text,
  at       timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX order_events_by_order ON order_events (order_id, id);

CREATE TABLE idempotency_keys (
  customer_id text NOT NULL REFERENCES users,
  key         text NOT NULL,
  body_hash   text NOT NULL,
  order_id    text REFERENCES orders,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, key)
);

CREATE TABLE payment_events (
  id           text PRIMARY KEY, -- the provider's event id, which is what makes a replay harmless
  order_id     text NOT NULL REFERENCES orders,
  amount_paise int NOT NULL,
  body_hash    text NOT NULL,
  outcome      text NOT NULL CHECK (outcome IN ('PAID', 'REFUND_DUE', 'ALREADY_PAID')),
  received_at  timestamptz NOT NULL DEFAULT now()
);
