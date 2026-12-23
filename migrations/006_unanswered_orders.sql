CREATE INDEX orders_unanswered ON orders (paid_at) WHERE status = 'PLACED' AND payment_status = 'PAID';
