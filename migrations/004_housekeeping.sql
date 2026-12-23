-- Eval riders may be given a larger bag than a real one.
ALTER TABLE riders DROP CONSTRAINT riders_capacity_check;
ALTER TABLE riders ADD CONSTRAINT riders_capacity_check CHECK (capacity BETWEEN 1 AND 100);

CREATE INDEX orders_unpaid ON orders (created_at) WHERE status = 'PLACED' AND payment_status = 'PENDING';
CREATE INDEX idempotency_keys_age ON idempotency_keys (created_at);
