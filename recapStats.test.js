const {
  holeCardForm, luckiestHoleCards, longestStreaks, styleRates, downsample,
  extractHand, createAggregator, localParts,
} = require('./recapStats');

// Fixture dựng theo shape thật của poker_log.data (v-poker/mocks/normalFull2Data.json),
// chỉ giữ các phần mà SQL recap lấy ra (position, table.actions/isShowDown/flop/turn/river).
const seat = (userName, cards, { start = 100, acc = 100, win = 0, bet = 0, isFold = false, isPlaying = true } = {}) => ({
  user: { userId: userName, userName, accBalance: acc, startBalance: start },
  cards, action: '', isFold, namePos: '', showCard: false, isPlaying, betBalance: bet, isThinking: false, winBalance: win,
});
const emptySeat = { cards: [], action: '', isFold: false, namePos: '', showCard: false, isPlaying: false, betBalance: 0, isThinking: false, winBalance: 0 };

let nextId = 1;
const handRow = ({ at, seats, actions, isShowDown = false, board = ['As', 'Kd', '7c', '10h', '2c'] }) => {
  const position = {};
  for (let i = 1; i <= 9; i += 1) position[i] = seats[i - 1] || emptySeat;
  return {
    id: nextId++, created_at: at, position, actions, isShowDown,
    flop: board.slice(0, 3), turn: board[3], river: board[4],
  };
};

describe('holeCardForm', () => {
  test('suited / offsuit / pair / ten', () => {
    expect(holeCardForm(['Ah', 'Kh'])).toBe('AKs');
    expect(holeCardForm(['Kd', 'Ah'])).toBe('AKo');
    expect(holeCardForm(['7s', '7d'])).toBe('77');
    expect(holeCardForm(['9s', '10s'])).toBe('T9s');
    expect(holeCardForm(['4h', '5h'])).toBe('54s');
  });
  test('invalid input', () => {
    expect(holeCardForm([])).toBeNull();
    expect(holeCardForm(['Xx', 'Ah'])).toBeNull();
    expect(holeCardForm(undefined)).toBeNull();
  });
});

describe('luckiestHoleCards', () => {
  test('groups by form, needs >=3 hands and positive net', () => {
    const rs = luckiestHoleCards([
      { cards: ['Ah', 'Kh'], net: 10 },
      { cards: ['Ad', 'Kd'], net: 30 },
      { cards: ['Kc', 'Ac'], net: -5 },
      { cards: ['As', 'Kd'], net: 100 }, // AKo: chỉ 1 ván
      { cards: ['7s', '7d'], net: 50 },
      { cards: ['7h', '7c'], net: -100 },
      { cards: ['7h', '7d'], net: 10 },
    ]);
    expect(rs).toEqual({ cards: ['Ad', 'Kd'], combo: 'AKs', hands: 3, net: 35 });
  });
  test('null when nothing qualifies', () => {
    expect(luckiestHoleCards([{ cards: ['2h', '7d'], net: -1 }, { cards: ['2s', '7c'], net: -1 }, { cards: ['7h', '2c'], net: -1 }])).toBeNull();
    expect(luckiestHoleCards([])).toBeNull();
  });
});

describe('longestStreaks', () => {
  test('counts win/lose runs, break-even does not break', () => {
    expect(longestStreaks([5, 2, 0, 3, -1, -2, 4, -1, -1, -1, 0, -2])).toEqual({ longestWinStreak: 3, longestLoseStreak: 4 });
  });
  test('empty', () => {
    expect(longestStreaks([])).toEqual({ longestWinStreak: 0, longestLoseStreak: 0 });
  });
});

describe('styleRates', () => {
  test('rates 0-1, null when no actions data', () => {
    expect(styleRates({ hands: 4, folds: 1, showdowns: 2, actionHands: 2, raiseHands: 1, allInHands: 0 }))
      .toEqual({ foldRate: 0.25, raiseRate: 0.5, allInRate: 0, showdownRate: 0.5 });
    expect(styleRates({ hands: 3, folds: 1, showdowns: 0, actionHands: 0, raiseHands: 0, allInHands: 0 }))
      .toEqual({ foldRate: 0.3333, raiseRate: null, allInRate: null, showdownRate: 0 });
  });
});

describe('downsample', () => {
  test('keeps short series, caps long ones and keeps first/last', () => {
    const short = [{ date: '2026-01-01', balance: 1 }];
    expect(downsample(short, 120)).toBe(short);
    const long = Array.from({ length: 340 }, (_, i) => ({ i }));
    const out = downsample(long, 120);
    expect(out).toHaveLength(120);
    expect(out[0]).toEqual({ i: 0 });
    expect(out[119]).toEqual({ i: 339 });
    for (let k = 1; k < out.length; k += 1) expect(out[k].i).toBeGreaterThan(out[k - 1].i);
  });
});

describe('localParts', () => {
  test('uses Asia/Ho_Chi_Minh (UTC+7)', () => {
    expect(localParts('2026-03-31T17:30:00Z')).toEqual({ date: '2026-04-01', month: 4, hour: 0 });
  });
});

describe('extractHand', () => {
  test('net per player = acc + win + bet - start, skips empty / not playing seats', () => {
    const row = handRow({
      at: '2026-05-01T12:00:00Z',
      seats: [
        seat('nhat', ['Ah', 'Kh'], { start: 16, acc: 14, win: 10 }),
        seat('cuongvu', ['6h', '9h'], { start: 127, acc: 125, isFold: true }),
        seat('watcher', [], { isPlaying: false }),
      ],
      actions: [{ user: 'nhat', action: 'raise', amount: 4 }, { user: 'cuongvu', action: 'fold', amount: 0 }],
    });
    const h = extractHand(row);
    expect(h.players.map((p) => [p.userName, p.net])).toEqual([['nhat', 8], ['cuongvu', -2]]);
    expect(h.actionsByUser.get('nhat').has('raise')).toBe(true);
    expect(h.board).toHaveLength(5);
  });
});

describe('createAggregator', () => {
  const build = () => {
    nextId = 1;
    const agg = createAggregator();
    // Ván 1: showdown, a thắng b (full house AAA77 vs pair)
    agg.addHand(handRow({
      at: '2026-02-10T13:00:00Z', isShowDown: true, board: ['As', 'Ad', '7c', '10h', '2c'],
      seats: [seat('a', ['Ah', '7d'], { start: 100, acc: 80, win: 40 }), seat('b', ['Ks', 'Kd'], { start: 100, acc: 80 })],
      actions: [{ user: 'a', action: 'bet', amount: 20 }, { user: 'b', action: 'call', amount: 20 }],
    }));
    // Ván 2: b all-in thắng, a fold
    agg.addHand(handRow({
      at: '2026-02-10T14:00:00Z',
      seats: [seat('a', ['2h', '7d'], { start: 120, acc: 110, isFold: true }), seat('b', ['Qs', 'Qd'], { start: 60, acc: 0, win: 70 })],
      actions: [{ user: 'b', action: 'all-in', amount: 60 }, { user: 'a', action: 'fold', amount: 0 }],
    }));
    // Ván 3: cũ, không có actions, hoà vốn cho cả hai
    agg.addHand(handRow({
      at: '2026-07-01T13:30:00Z',
      seats: [seat('a', ['3h', '4d']), seat('b', ['5s', '6d'])],
      actions: undefined,
    }));
    return agg.finalize({
      gameLogs: [
        { username: 'a', amount: '20.00', type: 'win', balance_after: '120.00', poker_log_id: 1, created_at: '2026-02-10T13:00:00Z' },
        { username: 'a', amount: '10.00', type: 'lose', balance_after: '110.00', poker_log_id: 2, created_at: '2026-02-10T14:00:00Z' },
        { username: 'b', amount: '20.00', type: 'lose', balance_after: '80.00', poker_log_id: 1, created_at: '2026-02-10T13:00:00Z' },
        { username: 'b', amount: '10.00', type: 'win', balance_after: '70.00', poker_log_id: 2, created_at: '2026-02-11T14:00:00Z' },
      ],
      deposits: [{ username: 'b', count: '2', total: '200.00' }],
    });
  };

  test('user recap', () => {
    const { recaps } = build();
    const a = recaps.get('a');
    // ván 3 hoà vốn: không tính vào winRate
    expect(a.hands).toEqual({ played: 3, won: 1, lost: 1, winRate: 0.5 });
    expect(a.activeDays).toBe(2);
    expect(a.busiestMonth).toEqual({ month: 2, hands: 2 });
    expect(a.favoriteHour).toBe(20);
    expect(a.net).toBe(10);
    expect(a.balanceSeries).toEqual([{ date: '2026-02-10', balance: 110 }]);
    expect(a.biggestWin).toEqual({ amount: 20, pokerLogId: 1, date: '2026-02-10' });
    expect(a.worstLoss).toEqual({ amount: -10, pokerLogId: 2, date: '2026-02-10' });
    expect(a.style).toEqual({ foldRate: 0.3333, raiseRate: 0.5, allInRate: 0, showdownRate: 0.3333 });
    expect(a.bestHand).toEqual({ name: 'Full House', key: 'fullHouse', pokerLogId: 1, date: '2026-02-10' });
    expect(a.tableMate).toEqual({ userName: 'b', hands: 3 });
    expect(a.nemesis).toEqual({ userName: 'b', chipsLost: 10 });
    expect(a.victim).toEqual({ userName: 'b', chipsWon: 20 });
    expect(a.rebuys).toEqual({ count: 0, total: 0 });
    expect(a.rank).toEqual({ byNet: 1, totalPlayers: 2 });

    const b = recaps.get('b');
    expect(b.style.allInRate).toBe(0.5);
    expect(b.rebuys).toEqual({ count: 2, total: 200 });
    expect(b.net).toBe(-10);
    expect(b.balanceSeries).toEqual([{ date: '2026-02-10', balance: 80 }, { date: '2026-02-11', balance: 70 }]);
    expect(b.bestHand.key).toBe('twoPair');
  });

  test('table recap', () => {
    const { table, users } = build();
    expect(users).toEqual([{ userName: 'a' }, { userName: 'b' }]);
    expect(table.totalHands).toBe(3);
    expect(table.totalPlayers).toBe(2);
    expect(table.totalPotChips).toBe(110);
    expect(table.biggestPot).toEqual({ amount: 70, pokerLogId: 2, date: '2026-02-10', winner: 'b' });
    expect(table.busiestDay).toEqual({ date: '2026-02-10', hands: 2 });
    expect(table.leaderboard.map((r) => [r.userName, r.net, r.hands, r.winRate])).toEqual([['a', 10, 3, 0.5], ['b', -10, 3, 0.5]]);
    const keys = Object.fromEntries(table.awards.map((x) => [x.key, x]));
    expect(keys.allInKing).toEqual({ key: 'allInKing', userName: 'b', value: 1 });
    expect(keys.grinder.value).toBe(3);
    expect(keys.biggestDonor).toEqual({ key: 'biggestDonor', userName: 'b', value: -10 });
    expect(keys.comeback).toEqual({ key: 'comeback', userName: 'a', value: 10 });
    // < 30 ván: không có award theo tỉ lệ
    expect(keys.mostPatient).toBeUndefined();
    expect(keys.luckiest).toBeUndefined();
  });

  test('winRate ignores break-even hands; luckiest threshold counts won + lost', () => {
    nextId = 1;
    const agg = createAggregator();
    const at = '2026-03-01T12:00:00Z';
    const hand = (results) => agg.addHand(handRow({
      at,
      actions: [],
      seats: Object.entries(results).map(([name, net]) => seat(name, ['2h', '3d'], { start: 100, acc: 100 + net })),
    }));
    // x: 40 ván, chỉ 10 ván thắng/thua (9 thắng) -> winRate 0.9 nhưng chưa đủ 30 ván có kết quả
    for (let i = 0; i < 9; i += 1) hand({ x: 5 });
    hand({ x: -5 });
    for (let i = 0; i < 30; i += 1) hand({ x: 0 });
    // y: 30 ván có kết quả, 18 thắng -> 0.6
    for (let i = 0; i < 18; i += 1) hand({ y: 5 });
    for (let i = 0; i < 12; i += 1) hand({ y: -5 });
    // z: chỉ có ván hoà -> winRate 0 (không chia cho 0)
    hand({ z: 0 });
    const { recaps, table } = agg.finalize();
    expect(recaps.get('x').hands).toEqual({ played: 40, won: 9, lost: 1, winRate: 0.9 });
    expect(recaps.get('y').hands.winRate).toBe(0.6);
    expect(recaps.get('z').hands).toEqual({ played: 1, won: 0, lost: 0, winRate: 0 });
    expect(table.leaderboard.find((r) => r.userName === 'x').winRate).toBe(0.9);
    const luckiest = table.awards.find((a) => a.key === 'luckiest');
    expect(luckiest).toEqual({ key: 'luckiest', userName: 'y', value: 0.6 });
  });
});

describe('WINDOW', () => {
  const { WINDOW } = require('./recapStats');
  test('phủ hết năm 2026 theo giờ VN (tới hết 31/12/2026)', () => {
    expect(new Date(WINDOW.from).toISOString()).toBe('2025-12-31T17:00:00.000Z');
    expect(new Date(WINDOW.to).toISOString()).toBe('2026-12-31T17:00:00.000Z');
  });
});
