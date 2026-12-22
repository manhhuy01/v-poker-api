-- Quay lui 2026-12-22_transaction_log_type_set.sql: chỉ nhận 'deposit' và 'withdraw' như cũ.
-- NOT VALID: giữ nguyên các dòng 'set' đã ghi, chỉ chặn dòng mới. Chạy lại nhiều lần được.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE transaction_log
  DROP CONSTRAINT IF EXISTS transaction_log_type_check,
  ADD CONSTRAINT transaction_log_type_check CHECK (type IN ('deposit', 'withdraw')) NOT VALID;
COMMIT;
