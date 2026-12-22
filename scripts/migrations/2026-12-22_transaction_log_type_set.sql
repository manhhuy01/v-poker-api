-- Cho phép transaction_log nhận type 'set' (đặt số dư bằng đúng số đang có, amount 0).
-- Chạy trên prod DB TRƯỚC khi deploy. Chạy lại nhiều lần được, không đổi dữ liệu.
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/migrations/2026-12-22_transaction_log_type_set.sql
-- Quay lui: file .rollback.sql cùng tên. Deploy lại bản code cũ thì KHÔNG cần quay lui file này.
BEGIN;
-- Không lấy được khoá bảng trong 5s thì dừng, không để các lần ghi khác phải xếp hàng chờ.
SET LOCAL lock_timeout = '5s';
ALTER TABLE transaction_log
  DROP CONSTRAINT IF EXISTS transaction_log_type_check,
  ADD CONSTRAINT transaction_log_type_check CHECK (type IN ('deposit', 'withdraw', 'set'));
COMMIT;
