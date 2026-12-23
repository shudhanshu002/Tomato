-- Expose transitions for audits without copying or rewriting historical events.
-- Filter before lag() so payments, assignments and refunds never count as statuses.
CREATE VIEW order_status_history AS
SELECT id, order_id,
       lag(kind) OVER (PARTITION BY order_id ORDER BY id) AS from_status,
       kind AS to_status, actor_id, at
FROM order_events
WHERE kind IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED');
