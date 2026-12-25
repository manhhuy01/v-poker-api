const { Pool } = require('pg')
const bcrypt = require('bcrypt');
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
//
// queryTimeoutMs: quá thời gian này thì coi như mất kết nối (huỷ kết nối, DB tự rollback
// transaction đang dở). Không đặt thì chờ không giới hạn như cũ.
class PooledClient {
  constructor({ queryTimeoutMs } = {}) {
    this.client = null;
    this.broken = false;
    this.queryTimeoutMs = queryTimeoutMs;
    // Đang mượn thì pool không nghe 'error' giúp nữa: DB ngắt kết nối giữa chừng mà không ai
    // nghe là dừng cả process. Query đang chạy vẫn nhận lỗi riêng của nó.
    this.onError = (err) => {
      this.broken = true;
      console.log('db: mất kết nối khi đang dùng:', err?.message || err);
    };
  }

  async connect() {
    this.client = await pool.connect();
    this.client.on('error', this.onError);
  }

  async run(args) {
    const running = this.client.query(...args);
    if (!this.queryTimeoutMs) return running;
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`db: query quá ${this.queryTimeoutMs}ms`)), this.queryTimeoutMs);
    });
    try {
      return await Promise.race([running, timeout]);
    } finally {
      clearTimeout(timer);
      running.catch(() => {}); // query bị bỏ sau timeout sẽ reject khi kết nối bị huỷ
    }
  }

  async query(...args) {
    if (!this.client) throw new Error('db: query trước khi connect()');
    try {
      return await this.run(args);
    } catch (err) {
      if (isConnectionError(err)) this.broken = true;
      throw err;
    }
  }

  async end() {
    const client = this.client;
    this.client = null;
    if (client) {
      client.release(this.broken || undefined);
      client.removeListener('error', this.onError);
    }
  }
}

// ---------- Ghi số dư ----------
// Mọi chỗ ghi số dư + log đều đi qua runTransaction: hoặc ghi đủ, hoặc không ghi gì, và chỉ
// báo thành công khi DB đã COMMIT.
const TX_QUERY_TIMEOUT_MS = 10000;
const COMMIT_CHECK_ATTEMPTS = 3;
const COMMIT_CHECK_DELAY_MS = 1000;

// Kết quả thật của một transaction: 'committed' | 'aborted' | 'in progress'.
const getTransactionStatus = async ({ txid }) => {
  const client = new PooledClient({ queryTimeoutMs: TX_QUERY_TIMEOUT_MS });
  try {
    await client.connect();
    const res = await client.query('SELECT txid_status($1::bigint) AS status', [txid]);
    return { error: null, data: res.rows[0]?.status || null };
  } catch (err) {
    console.log('getTransactionStatus error:', err?.message || err);
    return { error: err, data: null };
  } finally {
    await client.end();
  }
}

// work(query) chạy trong transaction và trả về data. Ít nhất một câu ghi phải
// RETURNING txid_current() AS txid: mất kết nối đúng lúc COMMIT thì không biết DB đã ghi hay
// chưa, phải hỏi lại bằng txid.
// Trả { error, data }. Hỏi lại vẫn không được thì error kèm unknownTxid + data để nơi gọi
// hỏi lại sau, không được coi là "chưa ghi".
const runTransaction = async (name, work) => {
  const client = new PooledClient({ queryTimeoutMs: TX_QUERY_TIMEOUT_MS });
  let txid = null;
  let data = null;
  let inTransaction = false;
  let committing = false;
  const query = async (...args) => {
    const res = await client.query(...args);
    txid = res?.rows?.[0]?.txid || txid;
    return res;
  };
  try {
    await client.connect();
    await query('BEGIN');
    inTransaction = true;
    data = await work(query);
    committing = true;
    await query('COMMIT');
    return { error: null, data };
  } catch (err) {
    console.log(`${name} error:`, err);
    if (!committing) {
      // Kết nối hỏng thì không gửi được ROLLBACK; DB tự rollback khi kết nối đóng.
      if (inTransaction && !client.broken) {
        await query('ROLLBACK').catch((e) => console.log(`${name} rollback error:`, e));
      }
      return { error: err, data: null };
    }
    client.broken = true;
    if (!txid) return { error: err, data: null };
  } finally {
    await client.end();
  }

  for (let i = 0; i < COMMIT_CHECK_ATTEMPTS; i++) {
    if (i) await new Promise((r) => setTimeout(r, COMMIT_CHECK_DELAY_MS));
    const { data: status } = await getTransactionStatus({ txid });
    if (status === 'committed') return { error: null, data };
    if (status === 'aborted') return { error: new Error(`${name}: transaction đã rollback`), data: null };
  }
  return { error: new Error(`${name}: chưa rõ DB đã ghi hay chưa`), data, unknownTxid: txid };
}

const createUser = async ({ userName, password }) => {
  const client = new PooledClient()
  await client.connect();
  let error = null;
  try {
    let hashPw = bcrypt.hashSync(password, saltRounds);
    const res = await client.query("Insert into accounts (username, password) values ($1, $2)", [userName, hashPw]);
  } catch (err) {
    console.log(err)
    error = err;
  } finally {
    await client.end();
  }
  return { error };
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
  const client = new PooledClient({ queryTimeoutMs: TX_QUERY_TIMEOUT_MS })
  let error = null;
  try {
    await client.connect();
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

// Ghi kết quả ván cho một hoặc nhiều người trong một transaction: poker_log (nếu có), game_log
// của người có chơi, và số dư mới.
// players: [{ userName, startBalance, balance, isPlaying }], startBalance/balance là số dư
// đầu/cuối ván. pokerLog: snapshot bàn, bỏ trống khi một người rời bàn giữa ván.
const saveHandResult = ({ players, pokerLog = null }) => runTransaction('saveHandResult', async (query) => {
  const invalid = players.find(p => !Number.isFinite(p.balance) || (p.isPlaying && !Number.isFinite(p.startBalance)));
  if (invalid) {
    throw new Error(`saveHandResult: số dư không hợp lệ (${invalid.userName}: ${invalid.startBalance} -> ${invalid.balance})`);
  }

  const accounts = await query(
    'SELECT id, username FROM accounts WHERE username = ANY($1::text[]) ORDER BY id FOR UPDATE',
    [players.map(p => p.userName)]
  );
  const idByName = new Map(accounts.rows.map(row => [row.username, row.id]));
  const missing = players.find(p => !idByName.has(p.userName));
  if (missing) throw new Error(`saveHandResult: user không tồn tại (${missing.userName})`);

  let pokerLogId = null;
  if (pokerLog) {
    const res = await query(
      'INSERT INTO poker_log (data) VALUES ($1) RETURNING id, txid_current() AS txid',
      [JSON.stringify(pokerLog)]
    );
    pokerLogId = res.rows[0].id;
  }

  const changed = players.filter(p => p.isPlaying && p.balance !== p.startBalance);
  if (changed.length) {
    await query(
      `INSERT INTO game_log (user_id, amount, type, balance_after, poker_log_id)
       SELECT v.user_id, v.amount, v.type, v.balance_after, $5
       FROM unnest($1::bigint[], $2::numeric[], $3::text[], $4::numeric[]) AS v(user_id, amount, type, balance_after)`,
      [
        changed.map(p => idByName.get(p.userName)),
        changed.map(p => Math.abs(p.balance - p.startBalance)),
        changed.map(p => (p.balance > p.startBalance ? 'win' : 'lose')),
        changed.map(p => p.balance),
        pokerLogId,
      ]
    );
  }

  if (players.length) {
    await query(
      `UPDATE accounts a SET balance = v.balance
       FROM unnest($1::bigint[], $2::numeric[]) AS v(id, balance)
       WHERE a.id = v.id
       RETURNING txid_current() AS txid`,
      [players.map(p => idByName.get(p.userName)), players.map(p => p.balance)]
    );
  }
  return { pokerLogId };
});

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
          a.id as "id",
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

// cumulative_profit: lời/lỗ cộng dồn từ đầu kỳ tới hết ván đó, tính trước LIMIT/OFFSET nên
// đúng ở mọi trang.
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
      SELECT id, amount, type, balance_after, poker_log_id, created_at,
        SUM(CASE WHEN type = 'lose' THEN -amount ELSE amount END)
          OVER (ORDER BY created_at, id ROWS UNBOUNDED PRECEDING) AS cumulative_profit
      FROM game_log
      WHERE user_id = $1 AND created_at >= NOW() - INTERVAL '${interval}'
      ORDER BY created_at DESC, id DESC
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

// Lợi nhuận của mọi người chơi trong cả 3 kỳ của trang report, cùng công thức và cùng mốc thời
// gian với getUserGameLogs. Xem ranking.js.
// expires_in_ms: sau bao lâu thì ván cũ nhất của một kỳ trôi ra khỏi kỳ đó.
const getRankingRows = async () => {
  const client = new PooledClient()
  let error = null;
  let data = [];
  try {
    await client.connect();
    const res = await client.query(`
      SELECT a.id, a.username,
        COALESCE(SUM(s.v) FILTER (WHERE s.created_at >= NOW() - INTERVAL '7 days'), 0) AS net_7,
        COUNT(*) FILTER (WHERE s.created_at >= NOW() - INTERVAL '7 days') AS hands_7,
        COALESCE(SUM(s.v) FILTER (WHERE s.created_at >= NOW() - INTERVAL '30 days'), 0) AS net_30,
        COUNT(*) FILTER (WHERE s.created_at >= NOW() - INTERVAL '30 days') AS hands_30,
        SUM(s.v) AS net_365,
        COUNT(*) AS hands_365,
        EXTRACT(EPOCH FROM LEAST(
          MIN(s.created_at) FILTER (WHERE s.created_at >= NOW() - INTERVAL '7 days') + INTERVAL '7 days',
          MIN(s.created_at) FILTER (WHERE s.created_at >= NOW() - INTERVAL '30 days') + INTERVAL '30 days',
          MIN(s.created_at) + INTERVAL '1 year'
        ) - NOW()) * 1000 AS expires_in_ms
      FROM (
        SELECT user_id, created_at, CASE WHEN type = 'lose' THEN -amount ELSE amount END AS v
        FROM game_log
        WHERE created_at >= NOW() - INTERVAL '1 year'
      ) s
      JOIN accounts a ON a.id = s.user_id
      GROUP BY a.id, a.username
    `);
    data = res.rows;
  } catch (err) {
    console.log('getRankingRows error:', err)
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
      FROM updated
      RETURNING txid_current() AS txid;
    `;

const resetBalanceAllPlayers = () => runTransaction('resetBalanceAllPlayers', async (query) => {
  await query(RESET_BALANCE_ALL_PLAYERS_SQL);
  return {};
});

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
const setBalanceWithLog = ({ userName, balance, inHandOffset = 0 }) => runTransaction('setBalanceWithLog', async (query) => {
  const targetBalance = +balance;
  const offset = +inHandOffset || 0;
  if (!Number.isFinite(targetBalance) || !Number.isFinite(offset)) {
    throw new Error(`setBalanceWithLog: balance không hợp lệ (${balance}, ${inHandOffset})`);
  }
  const res = await query(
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
  await query('UPDATE accounts SET balance = $1 WHERE id = $2 RETURNING txid_current() AS txid', [newBalance, userId]);
  await query(
    'INSERT INTO transaction_log (user_id, amount, type, balance_after) VALUES ($1, $2, $3, $4)',
    [userId, amount, type, newBalance]
  );
  return { userId, oldBalance, balance: newBalance, amount, type };
});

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
  getTransactionStatus,
  logTransaction,
  saveHandResult,
  getSummaryReport,
  getUserGameLogs,
  getRankingRows,
  getPokerLogById,
  resetBalanceAllPlayers,
  setBalanceWithLog,
  getTransactionType,
  RESET_BALANCE_ALL_PLAYERS_SQL,
  getRecapPokerLogBatch,
  getRecapGameLogs,
  getRecapDeposits,
}
