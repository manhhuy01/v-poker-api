const db = require('./db')
const ranking = require('./ranking')

const getRank = ({ userId, days }) => ranking.getRankAround({ userId, days }).catch((err) => {
  console.log('getRank error:', err?.message || err);
  return null;
});

// Dòng mới nhất của lịch sử (điểm cuối biểu đồ) phải bằng lợi nhuận ở bảng hạng.
const isSameProfit = (logs, rank) => {
  const profit = logs.length ? Number(logs[0].cumulative_profit) : undefined;
  return rank.rows.find((r) => r.isMe)?.net === profit;
};

const getSummaryReport = async (req, res) => {
  const { error, data } = await db.getSummaryReport();
  if (error) {
    return res.status(500).send({ error: 'Internal Server Error' });
  }
  res.send({ data });
}

const getUserGameLogs = async (req, res) => {
  const { userId } = req.params;
  const days = parseInt(req.query.days) || 365;
  const page = parseInt(req.query.page) || 1;
  const limit = parseInt(req.query.limit) || 20;
  const offset = (page - 1) * limit;

  if (!userId) {
    return res.status(400).send({ error: 'UserId is required' });
  }

  // rank=1: trả kèm hạng quanh userId; lỗi khi tính hạng thì rank là null, lịch sử vẫn trả.
  const withRank = req.query.rank === '1';
  const read = () => Promise.all([
    db.getUserGameLogs({ userId, days, limit, offset }),
    withRank ? getRank({ userId, days }) : undefined,
  ]);
  let [logs, rank] = await read();
  // Có ván vừa lưu hoặc vừa ra khỏi kỳ đúng giữa hai lần đọc thì hai số lệch nhau: đọc lại một lần.
  if (page === 1 && rank && !logs.error && !isSameProfit(logs.data, rank)) {
    ranking.invalidate();
    [logs, rank] = await read();
  }
  const { error, data } = logs;
  if (error) {
    return res.status(500).send({ error: 'Internal Server Error' });
  }
  res.send({ data, page, limit, rank });
}

const getPokerLog = async (req, res) => {
  const { pokerLogId } = req.params;

  if (!pokerLogId || Number.isNaN(+pokerLogId)) {
    return res.status(400).send({ error: 'PokerLogId is required' });
  }

  const { error, data } = await db.getPokerLogById({ pokerLogId });
  if (error) {
    return res.status(500).send({ error: 'Internal Server Error' });
  }
  if (!data) {
    return res.status(404).send({ error: 'Poker log not found' });
  }
  if (!data.is_available) {
    return res.status(403).send({
      error: 'Poker log is not available yet',
      code: 'POKER_LOG_NOT_AVAILABLE_YET',
      data: {
        created_at: data.created_at,
        available_at: data.available_at,
      },
    });
  }
  res.send({ data });
}

module.exports = {
  getSummaryReport,
  getUserGameLogs,
  getPokerLog,
}
