DROP TRIGGER IF EXISTS usage_cap;
CREATE TRIGGER usage_cap BEFORE INSERT ON usage_records
WHEN NOT EXISTS (
  SELECT 1 FROM credit_reservations
  WHERE tenant_id = NEW.tenant_id AND id = NEW.reservation_id AND state = 'held' AND NEW.amount <= amount
)
BEGIN
  SELECT CASE WHEN (SELECT spend_cap FROM credit_accounts WHERE tenant_id = NEW.tenant_id) IS NOT NULL AND
    COALESCE((SELECT SUM(amount) FROM usage_records WHERE tenant_id = NEW.tenant_id AND created_at >= (CAST(strftime('%s', 'now', 'start of month') AS INTEGER) * 1000)), 0) +
    COALESCE((SELECT SUM(amount) FROM credit_reservations WHERE tenant_id = NEW.tenant_id AND state = 'held' AND id != NEW.reservation_id), 0) + NEW.amount >
    (SELECT spend_cap FROM credit_accounts WHERE tenant_id = NEW.tenant_id)
  THEN RAISE(ABORT, 'spend cap exceeded') END;
END;
