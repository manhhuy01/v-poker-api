// Recap 2026 ("year in review"): endpoint công khai, KHÔNG cần token.
// Dữ liệu trong cửa sổ cố định (xem recapStats.WINDOW) nên chỉ tính 1 lần/process rồi
// giữ trong RAM: 1 lần quét poker_log (theo lô) + game_log + transaction_log cho mọi
// user, sau đó mỗi request chỉ trả object đã tính sẵn.
const db = require('./db');
const { WINDOW, createAggregator } = require('./recapStats');

const WINDOW_END_MS = new Date(WINDOW.to).getTime();
// Trước khi cửa sổ đóng thì dữ liệu vẫn còn thay đổi -> chỉ cache ngắn.
const OPEN_WINDOW_TTL_MS = 5 * 60 * 1000;
const BATCH_SIZE = 2000;

let cache = null; // { promise, expiresAt }

const build = async () => {
  const startedAt = Date.now();
  const agg = createAggregator();
  let afterId = 0;
  for (;;) {
    const { error, data } = await db.getRecapPokerLogBatch({ from: WINDOW.from, to: WINDOW.to, afterId, limit: BATCH_SIZE });
    if (error) throw error;
    data.forEach(agg.addHand);
    if (data.length < BATCH_SIZE) break;
    afterId = data[data.length - 1].id;
  }
  const [gameLogs, deposits] = await Promise.all([
    db.getRecapGameLogs({ from: WINDOW.from, to: WINDOW.to }),
    db.getRecapDeposits({ from: WINDOW.from, to: WINDOW.to }),
  ]);
  if (gameLogs.error) throw gameLogs.error;
  if (deposits.error) throw deposits.error;
  const result = agg.finalize({ gameLogs: gameLogs.data, deposits: deposits.data });
  result.byLowerName = new Map([...result.recaps.keys()].map((k) => [k.toLowerCase(), k]));
  console.log(`recap 2026: tính xong ${result.table.totalHands} ván, ${result.table.totalPlayers} người trong ${Date.now() - startedAt}ms`);
  return result;
};

const getRecap = () => {
  const now = Date.now();
  if (!cache || (cache.expiresAt && now > cache.expiresAt)) {
    const entry = {
      expiresAt: now >= WINDOW_END_MS ? null : now + OPEN_WINDOW_TTL_MS,
      promise: build(),
    };
    // Lỗi thì bỏ cache để request sau thử lại.
    entry.promise.catch(() => { if (cache === entry) cache = null; });
    cache = entry;
  }
  return cache.promise;
};

const send = (res, body) => {
  if (Date.now() >= WINDOW_END_MS) res.set('Cache-Control', 'public, max-age=3600');
  res.send(body);
};

const wrap = (fn) => async (req, res) => {
  try {
    const recap = await getRecap();
    fn(recap, req, res);
  } catch (err) {
    console.log('recap error:', err?.message || err);
    res.status(500).send({ error: 'Internal Server Error' });
  }
};

const getUsers = wrap((recap, req, res) => send(res, recap.users));

const getUser = wrap((recap, req, res) => {
  const raw = String(req.params.userName || '');
  const name = recap.recaps.has(raw) ? raw : recap.byLowerName.get(raw.toLowerCase());
  const data = name && recap.recaps.get(name);
  if (!data || !data.hands.played) {
    return res.status(404).send({ error: 'Recap not found' });
  }
  send(res, data);
});

const getTable = wrap((recap, req, res) => send(res, recap.table));

const resetCache = () => { cache = null; };

module.exports = {
  getUsers,
  getUser,
  getTable,
  resetCache,
};
