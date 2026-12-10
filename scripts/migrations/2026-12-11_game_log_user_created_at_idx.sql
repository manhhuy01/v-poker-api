-- Recap 2026: index cho truy vấn game_log theo user + khoảng thời gian.
-- Chạy trên prod DB trước khi launch (2026-12-12). CONCURRENTLY để không khoá ghi
-- game_log trong lúc tạo; không chạy được trong transaction block (psql -c / file thường là ok).
CREATE INDEX CONCURRENTLY IF NOT EXISTS game_log_user_id_created_at_idx
  ON game_log (user_id, created_at);
