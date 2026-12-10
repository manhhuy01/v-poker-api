const { Pool } = require('pg')
const bcrypt = require('bcrypt');
const Cryptr = require('cryptr');
const cryptr = new Cryptr('manhhuy-v-poker-keys');
const saltRounds = 10;

// Ưu tiên DATABASE_URL (connection string kiểu Neon/Supabase/Postgres khác) nếu có;
// khi đó bỏ qua hoàn toàn 5 biến DB_USER/DB_HOST/DB_DATABASE/DB_PASSWORD/DB_PORT.
// Không có DATABASE_URL thì dùng cấu hình rời như cũ (Render).
const connectionString = process.env.DATABASE_URL;

const dbConfig = connectionString
  ? {
      connectionString,
      // URL không có ?sslmode=... thì vẫn bật SSL kiểu cũ (không verify CA).
      // Nếu URL có sslmode thì pg dùng theo URL đó.
      ssl: { rejectUnauthorized: false },
    }
  : {
      user: process.env.DB_USER,
      host: process.env.DB_HOST,
      database: process.env.DB_DATABASE,
      password: process.env.DB_PASSWORD,
      port: process.env.DB_PORT,
      ssl: { rejectUnauthorized: false }
    }

if (connectionString) {
  console.log('db: dùng DATABASE_URL (bỏ qua DB_USER/DB_HOST/DB_DATABASE/DB_PASSWORD/DB_PORT)');
}

// Pool dùng chung cho cả process: trước đây mỗi query mở 1 kết nối mới (TCP + TLS +
// auth tới Postgres) rồi đóng, tốn vài round-trip server -> DB cho mỗi lần gọi.
// - max: số kết nối tối đa (DB_POOL_MAX, mặc định 5); vượt quá thì query xếp hàng chờ.
// - idleTimeoutMillis: đóng kết nối rảnh sau 60s để DB (vd Neon) vẫn được autosuspend.
// - connectionTimeoutMillis: không chờ vô hạn khi DB không phản hồi.
const pool = new Pool({
  ...dbConfig,
  max: +process.env.DB_POOL_MAX || 5,
  idleTimeoutMillis: 60000,
  connectionTimeoutMillis: 10000,
  keepAlive: true,
});

// Kết nối rảnh trong pool bị DB/mạng ngắt sẽ phát 'error' trên pool; không bắt thì
// crash process. pg tự loại kết nối đó khỏi pool, chỉ cần log.
pool.on('error', (err) => {
  console.log('db pool error (kết nối rảnh bị ngắt):', err?.message || err);
});

// Lỗi SQL thật có SQLSTATE 5 ký tự (vd '23505'); lỗi khác (ECONNRESET, timeout...) là
// lỗi kết nối -> không trả kết nối đó về pool nữa.
const isConnectionError = (err) => !(err && typeof err.code === 'string' && /^[0-9A-Z]{5}$/.test(err.code));

// Giữ nguyên kiểu dùng cũ (connect -> query -> end) nhưng lấy kết nối từ pool:
// connect() mượn 1 kết nối, end() trả lại pool thay vì đóng. Một PooledClient giữ
// đúng 1 kết nối nên BEGIN/COMMIT trong setBalanceWithLog vẫn chạy trên cùng kết nối.
class PooledClient {
  constructor() {
    this.client = null;
    this.broken = false;
  }

  async connect() {
    this.client = await pool.connect();
  }

  async query(...args) {
    if (!this.client) throw new Error('db: query trước khi connect()');
    try {
      return await this.client.query(...args);
    } catch (err) {
      if (isConnectionError(err)) this.broken = true;
      throw err;
    }
  }

  async end() {
    const client = this.client;
    this.client = null;
    if (client) client.release(this.broken || undefined);
  }
}

const createUser = async ({ userName, password }) => {
  const client = new PooledClient()
  await client.connect();
  let error = null;
  let token;
  try {
    token = cryptr.encrypt(userName);
    let hashPw = bcrypt.hashSync(password, saltRounds);
    const res = await client.query("Insert into accounts (username, password, token) values ($1, $2, $3)", [userName, hashPw, token]);
  } catch (err) {
    console.log(err)
    error = err;
  } finally {
    await client.end();
  }
  return { error, token };
}

const getUser = async ({ userName, password }) => {
  const client = new PooledClient()
  await client.connect();
  let error = null;
  try {
    const res = await client.query("select * from accounts where username = $1", [userName]);
    if (res.rows.length) {
      if (bcrypt.compareSync(password, res.rows[0].password)) {
        return {
          error,
          data: {
            userName: res.rows[0].username,
            token: res.rows[0].token
          }
        }
      } else {
        return { error: 'Password sai rồi' }
      }

    } else {
      return { error: 'user không tồn tại', data: null }
    }

  } catch (err) {
    console.log(err)
    error = err;
  } finally {
    await client.end();
  }
  return { error };
}

const getInfoAccount = async ({ userName }) => {
  const client = new PooledClient()
  await client.connect();
  let error = null;
  try {
    const res = await client.query("select * from accounts where username = $1", [userName]);
    if (res.rows.length) {
        return {
          error,
          data: {
            id: res.rows[0].id,
            userName: res.rows[0].username,
            balance: +res.rows[0].balance || 0,
          }
        }
    } else {
      return { error: 'user không tồn tại', data: null }
    }

  } catch (err) {
    console.log(err)
    error = err;
  } finally {
    await client.end();
  }
  return { error };
}

const getAccountByUserName = async ({ userName }) => {
  const client = new PooledClient()
  await client.connect();
  let error = null;
  let data = null;
  try {
    const res = await client.query(
      "SELECT id, username, balance FROM accounts WHERE username = $1",
      [userName]
    );
    data = res.rows[0] || null;
  } catch (err) {
    console.log('getAccountByUserName error:', err)
    error = err;
  } finally {
    await client.end();
  }
  return { error, data };
}

const updateBalance = async ({userName, balance}) => {
  const client = new PooledClient()
  await client.connect();
  let error = null;
  try {
    const res = await client.query("update accounts set balance = $1 where username = $2", [balance, userName]);
  } catch (err) {
    console.log(err)
    error = err;
  } finally {
    await client.end();
  }
  return { error };
}

const logTransaction = async ({ userId, amount, type, balanceAfter }) => {
  const client = new PooledClient()
  await client.connect();
  let error = null;
  try {
    await client.query("INSERT INTO transaction_log (user_id, amount, type, balance_after) VALUES ($1, $2, $3, $4)", [userId, amount, type, balanceAfter]);
  } catch (err) {
    console.log('logTransaction error:', err)
    error = err;
  } finally {
    await client.end();
  }
  return { error };
}

const logGame = async ({ userId, amount, type, balanceAfter, pokerLogId }) => {
  const client = new PooledClient()
  await client.connect();
  let error = null;
  try {
    await client.query("INSERT INTO game_log (user_id, amount, type, balance_after, poker_log_id) VALUES ($1, $2, $3, $4, $5)", [userId, amount, type, balanceAfter, pokerLogId || null]);
  } catch (err) {
    console.log('logGame error:', err)
    error = err;
  } finally {
    await client.end();
  }
  return { error };
}

const logPoker = async ({ data }) => {
  const client = new PooledClient()
  await client.connect();
  let error = null;
  let insertedId = null;
  try {
    const res = await client.query("INSERT INTO poker_log (data) VALUES ($1) RETURNING id", [JSON.stringify(data)]);
    insertedId = res.rows[0]?.id || null;
  } catch (err) {
    console.log('logPoker error:', err)
    error = err;
  } finally {
    await client.end();
  }
  return { error, data: insertedId };
}
const getSummaryReport = async () => {
  const client = new PooledClient()
  await client.connect();
  let error = null;
  let data = [];
  try {
    const query = `
      WITH user_ref AS (
          SELECT user_id, MAX(created_at) as ref_time
          FROM transaction_log
          WHERE balance_after = 0
          GROUP BY user_id
      ),
      trans_agg AS (
          SELECT 
              t.user_id,
              SUM(CASE WHEN t.type = 'deposit' THEN t.amount ELSE 0 END) as total_deposit,
              SUM(CASE WHEN t.type = 'withdraw' THEN t.amount ELSE 0 END) as total_withdraw
          FROM transaction_log t
          LEFT JOIN user_ref r ON t.user_id = r.user_id
          WHERE t.created_at > COALESCE(r.ref_time, '1970-01-01')
          GROUP BY t.user_id
      ),
      game_agg AS (
          SELECT 
              g.user_id,
              COUNT(*) as total_game
          FROM game_log g
          LEFT JOIN user_ref r ON g.user_id = r.user_id
          WHERE g.created_at > COALESCE(r.ref_time, '1970-01-01')
          GROUP BY g.user_id
      )
      SELECT 
          a.username as "username",
          COALESCE(t.total_deposit, 0) as "totalDeposit",
          COALESCE(t.total_withdraw, 0) as "totalWithdraw",
          COALESCE(a.balance, 0) as "currentBalance",
          COALESCE(g.total_game, 0) as "totalGame"
      FROM accounts a
      LEFT JOIN trans_agg t ON a.id = t.user_id
      INNER JOIN game_agg g ON a.id = g.user_id
      ORDER BY a.username ASC
    `;
    const res = await client.query(query);
    data = res.rows;
  } catch (err) {
    console.log('getSummaryReport error:', err)
    error = err;
  } finally {
    await client.end();
  }
  return { error, data };
}

const getUserGameLogs = async ({ userId, days, limit, offset }) => {
  const client = new PooledClient()
  await client.connect();
  let error = null;
  let data = [];
  try {
    let interval = '1 year';
    if (days === 7) interval = '7 days';
    if (days === 30) interval = '30 days';
    
    const query = `
      SELECT id, amount, type, balance_after, poker_log_id, created_at
      FROM game_log
      WHERE user_id = $1 AND created_at >= NOW() - INTERVAL '${interval}'
      ORDER BY created_at DESC
      LIMIT $2 OFFSET $3
    `;
    const res = await client.query(query, [userId, limit, offset]);
    data = res.rows;
  } catch (err) {
    console.log('getUserGameLogs error:', err)
    error = err;
  } finally {
    await client.end();
  }
  return { error, data };
}

const getPokerLogById = async ({ pokerLogId }) => {
  const client = new PooledClient()
  await client.connect();
  let error = null;
  let data = null;
  try {
    const res = await client.query(
      `
        SELECT
          id,
          data,
          created_at,
          created_at + INTERVAL '1 hour' AS available_at,
          created_at <= NOW() - INTERVAL '1 hour' AS is_available
        FROM poker_log
        WHERE id = $1
      `,
      [pokerLogId]
    );
    data = res.rows[0] || null;
  } catch (err) {
    console.log('getPokerLogById error:', err)
    error = err;
  } finally {
    await client.end();
  }
  return { error, data };
}

// Câu SQL reset toàn bộ balance về 0 và ghi log withdraw với số dư CŨ.
// UPDATE ... RETURNING trả về giá trị mới (0) nên phải lấy số dư cũ từ CTE khoá FOR UPDATE.
const RESET_BALANCE_ALL_PLAYERS_SQL = `
      WITH old AS (
        SELECT id, balance FROM accounts FOR UPDATE
      ),
      updated AS (
        UPDATE accounts a
        SET balance = 0
        FROM old
        WHERE a.id = old.id
        RETURNING a.id, COALESCE(old.balance, 0) AS old_balance
      )
      INSERT INTO transaction_log (user_id, amount, type, balance_after)
      SELECT id, old_balance, 'withdraw', 0
      FROM updated;
    `;

const resetBalanceAllPlayers = async () => {
  const client = new PooledClient()
  let error = null;
  try {
    await client.connect();
    await client.query(RESET_BALANCE_ALL_PLAYERS_SQL);
  } catch (err) {
    console.log('resetBalanceAllPlayers error:', err)
    error = err;
  } finally {
    await client.end().catch(() => {});
  }
  return { error };
}

// Xác định loại giao dịch theo chênh lệch giữa balance mới và balance trong DB.
// - tăng: deposit, giảm: withdraw
// - không đổi: 'set' (amount 0), riêng 0 -> 0 vẫn ghi withdraw 0 vì report dùng
//   balance_after = 0 làm mốc đầu kỳ của mỗi user.
const getTransactionType = ({ oldBalance, newBalance }) => {
  if (newBalance > oldBalance) return 'deposit';
  if (newBalance < oldBalance) return 'withdraw';
  if (newBalance === 0) return 'withdraw';
  return 'set';
}

// Cập nhật balance + ghi transaction_log trong cùng một DB transaction.
// amount/type tính từ balance trong DB (khoá FOR UPDATE), không dùng số trong bộ nhớ.
//
// inHandOffset: dùng khi player đang trong ván. Giữa ván DB vẫn giữ số dư đầu ván
// (tiền cược chỉ được ghi xuống DB ở reset()), nên số dư thật = DB + inHandOffset với
// inHandOffset = accBalance - startBalance (trong bộ nhớ). Khi đó:
//   amount = |balance - (DB + inHandOffset)|
//   DB mới = balance - inHandOffset = DB + delta  (= startBalance mới; reset() ghi đè sau)
// Ngoài ván inHandOffset = 0 -> dùng thẳng DB balance.
const setBalanceWithLog = async ({ userName, balance, inHandOffset = 0 }) => {
  const client = new PooledClient()
  let error = null;
  let data = null;
  let inTransaction = false;
  try {
    const targetBalance = +balance;
    const offset = +inHandOffset || 0;
    if (!Number.isFinite(targetBalance) || !Number.isFinite(offset)) {
      throw new Error(`setBalanceWithLog: balance không hợp lệ (${balance}, ${inHandOffset})`);
    }
    await client.connect();
    await client.query('BEGIN');
    inTransaction = true;
    const res = await client.query(
      'SELECT id, balance FROM accounts WHERE username = $1 FOR UPDATE',
      [userName]
    );
    if (!res.rows.length) {
      throw new Error(`setBalanceWithLog: user không tồn tại (${userName})`);
    }
    const userId = res.rows[0].id;
    const oldBalance = +res.rows[0].balance || 0;
    const delta = targetBalance - (oldBalance + offset);
    const newBalance = oldBalance + delta;
    const amount = Math.abs(delta);
    const type = getTransactionType({ oldBalance, newBalance });
    await client.query('UPDATE accounts SET balance = $1 WHERE id = $2', [newBalance, userId]);
    await client.query(
      'INSERT INTO transaction_log (user_id, amount, type, balance_after) VALUES ($1, $2, $3, $4)',
      [userId, amount, type, newBalance]
    );
    await client.query('COMMIT');
    inTransaction = false;
    data = { userId, oldBalance, balance: newBalance, amount, type };
  } catch (err) {
    console.log('setBalanceWithLog error:', err)
    error = err;
    if (inTransaction) {
      await client.query('ROLLBACK').catch((e) => console.log('setBalanceWithLog rollback error:', e));
    }
  } finally {
    await client.end().catch(() => {});
  }
  return { error, data };
}

// ---------- Recap 2026 (đọc 1 lần/process, xem recap.js) ----------
// Lấy poker_log theo lô (keyset theo id) và chỉ lấy các phần JSON cần dùng
// (bỏ data.cards = bộ bài 52 lá, data.players) để giảm dữ liệu truyền từ DB.
const getRecapPokerLogBatch = async ({ from, to, afterId = 0, limit = 2000 }) => {
  const client = new PooledClient()
  await client.connect();
  let error = null;
  let data = [];
  try {
    const res = await client.query(
      `
        SELECT
          id,
          created_at,
          data->'position' AS position,
          data->'table'->'actions' AS actions,
          data->'table'->'isShowDown' AS "isShowDown",
          data->'table'->'flop' AS flop,
          data->'table'->'turn' AS turn,
          data->'table'->'river' AS river
        FROM poker_log
        WHERE id > $3 AND created_at >= $1 AND created_at < $2
        ORDER BY id ASC
        LIMIT $4
      `,
      [from, to, afterId, limit]
    );
    data = res.rows;
  } catch (err) {
    console.log('getRecapPokerLogBatch error:', err)
    error = err;
  } finally {
    await client.end();
  }
  return { error, data };
}

const getRecapGameLogs = async ({ from, to }) => {
  const client = new PooledClient()
  await client.connect();
  let error = null;
  let data = [];
  try {
    const res = await client.query(
      `
        SELECT a.username, g.amount, g.type, g.balance_after, g.poker_log_id, g.created_at
        FROM game_log g
        JOIN accounts a ON a.id = g.user_id
        WHERE g.created_at >= $1 AND g.created_at < $2
        ORDER BY g.user_id ASC, g.created_at ASC, g.id ASC
      `,
      [from, to]
    );
    data = res.rows;
  } catch (err) {
    console.log('getRecapGameLogs error:', err)
    error = err;
  } finally {
    await client.end();
  }
  return { error, data };
}

const getRecapDeposits = async ({ from, to }) => {
  const client = new PooledClient()
  await client.connect();
  let error = null;
  let data = [];
  try {
    const res = await client.query(
      `
        SELECT a.username, COUNT(*) AS count, COALESCE(SUM(t.amount), 0) AS total
        FROM transaction_log t
        JOIN accounts a ON a.id = t.user_id
        WHERE t.type = 'deposit' AND t.created_at >= $1 AND t.created_at < $2
        GROUP BY a.username
      `,
      [from, to]
    );
    data = res.rows;
  } catch (err) {
    console.log('getRecapDeposits error:', err)
    error = err;
  } finally {
    await client.end();
  }
  return { error, data };
}

module.exports = {
  pool,
  createUser,
  getUser,
  getInfoAccount,
  getAccountByUserName,
  updateBalance,
  logTransaction,
  logGame,
  logPoker,
  getSummaryReport,
  getUserGameLogs,
  getPokerLogById,
  resetBalanceAllPlayers,
  setBalanceWithLog,
  getTransactionType,
  RESET_BALANCE_ALL_PLAYERS_SQL,
  getRecapPokerLogBatch,
  getRecapGameLogs,
  getRecapDeposits,
}
