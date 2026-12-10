jest.mock('./db', () => ({
  getRecapPokerLogBatch: jest.fn(),
  getRecapGameLogs: jest.fn(),
  getRecapDeposits: jest.fn(),
}));
const db = require('./db');
const recap = require('./recap');

const mockRes = () => {
  const res = { statusCode: 200, headers: {} };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.set = jest.fn((k, v) => { res.headers[k] = v; return res; });
  res.send = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const row = {
  id: 1,
  created_at: '2026-03-01T12:00:00Z',
  position: {
    1: { user: { userName: 'Tuan', accBalance: 90, startBalance: 100 }, cards: ['Ah', 'Kh'], isPlaying: true, isFold: false, betBalance: 0, winBalance: 20 },
    2: { user: { userName: 'haha', accBalance: 90, startBalance: 100 }, cards: ['2h', '7d'], isPlaying: true, isFold: false, betBalance: 0, winBalance: 0 },
  },
  actions: [], isShowDown: true, flop: ['As', 'Kd', '7c'], turn: '10h', river: '2c',
};

beforeEach(() => {
  recap.resetCache();
  jest.clearAllMocks();
  db.getRecapPokerLogBatch.mockResolvedValue({ error: null, data: [row] });
  db.getRecapGameLogs.mockResolvedValue({ error: null, data: [] });
  db.getRecapDeposits.mockResolvedValue({ error: null, data: [] });
});

test('user recap: found case-insensitively, 404 for unknown, computed once', async () => {
  let res = mockRes();
  await recap.getUser({ params: { userName: 'tuan' } }, res);
  expect(res.statusCode).toBe(200);
  expect(res.body.userName).toBe('Tuan');
  expect(res.body.hands.played).toBe(1);

  res = mockRes();
  await recap.getUser({ params: { userName: 'nobody' } }, res);
  expect(res.statusCode).toBe(404);

  res = mockRes();
  await recap.getTable({}, res);
  expect(res.body.totalHands).toBe(1);
  expect(db.getRecapPokerLogBatch).toHaveBeenCalledTimes(1);
});

test('db error -> 500 and cache is dropped so the next call retries', async () => {
  db.getRecapPokerLogBatch.mockResolvedValueOnce({ error: new Error('boom'), data: [] });
  let res = mockRes();
  await recap.getUsers({}, res);
  expect(res.statusCode).toBe(500);
  res = mockRes();
  await recap.getUsers({}, res);
  expect(res.body).toEqual([{ userName: 'haha' }, { userName: 'Tuan' }]);
});
