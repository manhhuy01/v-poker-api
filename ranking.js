// Hạng lợi nhuận của cả bàn theo 3 kỳ của trang report (7 ngày / 30 ngày / 1 năm).
// Một query tính cho mọi người chơi và cả 3 kỳ, giữ trong RAM dùng chung. Không có timer: chỉ
// tính khi có người xem. Kết quả còn đúng cho tới khi:
// - có ván được lưu: game.js gọi invalidate();
// - ván cũ nhất của một kỳ trôi ra khỏi kỳ đó: DB trả sẵn thời gian còn lại (expires_in_ms).
const db = require('./db');

const AROUND = 2;

let cache = null; // { promise, expiresAt }

// Cùng luật với db.getUserGameLogs: khác 7 và 30 thì là 1 năm.
const periodOf = (days) => (days === 7 || days === 30 ? days : 365);

const rankRows = (rows, period) => {
  const list = rows
    .map((r) => ({
      id: String(r.id),
      userName: r.username,
      net: Number(r[`net_${period}`]),
      hands: Number(r[`hands_${period}`]),
    }))
    .filter((r) => r.hands > 0)
    .sort((a, b) => b.net - a.net || b.hands - a.hands || (a.userName < b.userName ? -1 : 1));
  // Bằng lợi nhuận thì đồng hạng: 1, 1, 3.
  list.forEach((r, i) => { r.rank = i && list[i - 1].net === r.net ? list[i - 1].rank : i + 1; });
  return list;
};

const load = async (entry) => {
  const startedAt = Date.now();
  const { error, data } = await db.getRankingRows();
  if (error) throw error;
  // Tính từ lúc bắt đầu gọi nên chỉ có thể hết hạn sớm hơn một chút, không trễ hơn. Dùng thời
  // gian còn lại thay cho mốc giờ để không phụ thuộc đồng hồ của server và DB.
  entry.expiresAt = data.reduce((min, r) => Math.min(min, startedAt + Number(r.expires_in_ms)), Infinity);
  return { 7: rankRows(data, 7), 30: rankRows(data, 30), 365: rankRows(data, 365) };
};

const getBoards = () => {
  if (!cache || Date.now() >= cache.expiresAt) {
    const entry = { promise: null, expiresAt: Infinity };
    entry.promise = load(entry);
    // Lỗi thì bỏ cache để request sau thử lại.
    entry.promise.catch(() => { if (cache === entry) cache = null; });
    cache = entry;
  }
  return cache.promise;
};

// Dòng của userId cùng tối đa 2 dòng trên và 2 dòng dưới. Không có ván thắng/thua nào trong kỳ
// thì rows rỗng.
const getRankAround = async ({ userId, days }) => {
  const period = periodOf(days);
  const list = (await getBoards())[period];
  const index = list.findIndex((r) => r.id === String(userId));
  const rows = index < 0 ? [] : list
    .slice(Math.max(0, index - AROUND), index + AROUND + 1)
    .map(({ id, rank, userName, net, hands }) => ({ rank, userName, net, hands, isMe: id === String(userId) }));
  return { days: period, totalPlayers: list.length, rows };
};

const invalidate = () => { cache = null; };

module.exports = { getRankAround, invalidate, rankRows };
