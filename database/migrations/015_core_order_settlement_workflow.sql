-- Step 1 core order lifecycle and settlement metadata.
-- Backward-compatible additions for existing D1 databases.
ALTER TABLE orders ADD COLUMN accepted_at DATETIME;
ALTER TABLE orders ADD COLUMN shipped_at DATETIME;
ALTER TABLE orders ADD COLUMN delivered_at DATETIME;
ALTER TABLE orders ADD COLUMN cancelled_at DATETIME;
ALTER TABLE orders ADD COLUMN cancellation_reason TEXT;
ALTER TABLE orders ADD COLUMN seller_note TEXT;
ALTER TABLE orders ADD COLUMN tracking_number TEXT;

CREATE INDEX IF NOT EXISTS idx_orders_buyer_status ON orders(buyer_id, order_status, created_at);
CREATE INDEX IF NOT EXISTS idx_orders_seller_status ON orders(seller_id, order_status, created_at);

INSERT OR IGNORE INTO system_config (config_key, config_value)
VALUES ('core_order_workflow_version', '1');

INSERT OR IGNORE INTO schema_migrations (version, description)
VALUES ('0004', 'Core order lifecycle and settlement workflow');
