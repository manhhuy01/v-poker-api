// End-to-end (game.js + db.js thật) với pg giả lập trong bộ nhớ, không kết nối DB nào.
// Case poker_log 1042 (daodaobao): đầu ván 20, all-in 20, dealer set 20 giữa ván,
// thua ván -> transaction_log phải có deposit 20, game_log phải có lose 20.
const mockAccounts = {};
const mockTransactionLog = [];
const mockGameLog = [];

jest.mock('pg', () => ({
  Pool: jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    connect: jest.fn(async () => ({
    on: jest.fn(),
    removeListener: jest.fn(),
    release: jest.fn(),
    query: jest.fn(async (sql, params = []) => {
      if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql)) return { rows: [] };
      if (/^SELECT id, balance FROM accounts WHERE username/.test(sql)) {
        const acc = mockAccounts[params[0]];
        return { rows: acc ? [{ id: acc.id, balance: String(acc.balance) }] : [] };
      }
      if (/^UPDATE accounts SET balance = \$1 WHERE id = \$2/.test(sql)) {
        Object.values(mockAccounts).find(a => a.id === params[1]).balance = params[0];
        return { rows: [] };
      }
      if (/^SELECT id, username FROM accounts/.test(sql)) {
        return { rows: params[0].filter(n => mockAccounts[n]).map(n => ({ id: mockAccounts[n].id, username: n })) };
      }
      if (/^UPDATE accounts a SET balance = v.balance/.test(sql)) {
        params[0].forEach((id, i) => { Object.values(mockAccounts).find(x => x.id === id).balance = params[1][i]; });
        return { rows: [] };
      }
      if (/^INSERT INTO transaction_log/.test(sql)) {
        const [user_id, amount, type, balance_after] = params;
        mockTransactionLog.push({ user_id, amount, type, balance_after });
        return { rows: [] };
      }
      if (/^INSERT INTO game_log/.test(sql)) {
        const [ids, amounts, types, balances] = params;
        ids.forEach((user_id, i) => mockGameLog.push({ user_id, amount: amounts[i], type: types[i], balance_after: balances[i] }));
        return { rows: [] };
      }
      if (/^INSERT INTO poker_log/.test(sql)) return { rows: [{ id: 1042 }] };
      throw new Error('unexpected sql: ' + sql);
    }),
    })),
  })),
}));

const game = require('./game');

const emptyPositions = () => ({ 1: {}, 2: {}, 3: {}, 4: {}, 5: {}, 6: {}, 7: {}, 8: {}, 9: {} });
const seat = (user, extra = {}) => ({
  user, betBalance: 0, isFold: false, namePos: '', cards: [], isThinking: false,
  isPlaying: true, winBalance: 0, showCard: false, action: '', ...extra,
});

test('all-in 20 -> set 20 mid-hand -> deposit 20 logged, hand end logs lose 20', async () => {
  mockAccounts.daodaobao = { id: 1, balance: 20 };
  mockAccounts.winner = { id: 2, balance: 50 };

  // all-in 20: bộ nhớ 0, DB vẫn 20 (chưa reset)
  const d = { userName: 'daodaobao', userId: 1, accBalance: 0, startBalance: 20 };
  const w = { userName: 'winner', userId: 2, accBalance: 30, startBalance: 50 };
  const position = emptyPositions();
  position[1] = seat(d, { betBalance: 20, namePos: 'D', action: 'all-in' });
  position[2] = seat(w, { betBalance: 20 });
  game.setData({
    setting: { smallBlind: 1 },
    players: [d, w],
    position,
    table: {
      start: true, preFlop: true, flop: '', turn: '', river: '', finish: false,
      firstActionPlayer: undefined, pot: [{ users: [], balance: 0, isHavePlayerAllIn: true }],
      currentBet: 20, isShowDown: false, showDownAt: undefined, actions: [],
    },
    cards: [],
  });

  jest.spyOn(console, 'log').mockImplementation(() => {});
  const rs = await game.updateProfile({ userName: 'daodaobao', accBalance: 20 });
  expect(rs).toEqual({});
  expect(mockTransactionLog).toEqual([{ user_id: 1, amount: 20, type: 'deposit', balance_after: 40 }]);
  // DB giữa ván = số dư đầu ván + nạp = startBalance mới
  expect(mockAccounts.daodaobao.balance).toBe(40);
  expect(d.startBalance).toBe(40);
  expect(d.accBalance).toBe(20);

  // winner thắng pot 40
  const pos = game.getData().position;
  pos[1].betBalance = 0;
  pos[2].betBalance = 0;
  pos[2].winBalance = 40;
  game.getData().table.finish = true;
  await game.reset();
  console.log.mockRestore();

  expect(mockGameLog).toEqual(expect.arrayContaining([
    { user_id: 1, amount: 20, type: 'lose', balance_after: 20 },
    { user_id: 2, amount: 20, type: 'win', balance_after: 70 },
  ]));
  // reset() ghi đè DB bằng số dư cuối ván, khớp bộ nhớ
  expect(mockAccounts.daodaobao.balance).toBe(20);
  expect(mockAccounts.winner.balance).toBe(70);
  // báo cáo: deposit 20 được tính
  const deposits = mockTransactionLog.filter(t => t.type === 'deposit').reduce((s, t) => s + t.amount, 0);
  expect(deposits).toBe(20);
});
