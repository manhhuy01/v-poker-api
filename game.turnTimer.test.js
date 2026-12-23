const game = require('./game')
const db = require('./db')

jest.mock('./db');

const cards = [
  '2s', '3s', '4s', '5s', '6s', '7s', '8s', '9s', '10s', 'Js', 'Qs', 'Ks', 'As',
  '2h', '3h', '4h', '5h', '6h', '7h', '8h', '9h', '10h', 'Jh', 'Qh', 'Kh', 'Ah',
  '2d', '3d', '4d', '5d', '6d', '7d', '8d', '9d', '10d', 'Jd', 'Qd', 'Kd', 'Ad',
  '2c', '3c', '4c', '5c', '6c', '7c', '8c', '9c', '10c', 'Jc', 'Qc', 'Kc', 'Ac',
]

const seat = (userName, namePos = '') => ({
  user: { userName, accBalance: 20 },
  betBalance: 0,
  isFold: false,
  namePos,
  cards: [],
  isThinking: false,
  isPlaying: false,
  winBalance: 0,
})

// Bàn 3 người: a (D) ở ghế 1, b (SB) ghế 2, c (BB) ghế 3 -> preflop a action trước.
const buildData = (setting = {}) => ({
  setting: { smallBlind: 1, ...setting },
  players: [
    { userName: 'a', accBalance: 20 },
    { userName: 'b', accBalance: 20 },
    { userName: 'c', accBalance: 20 },
  ],
  position: {
    1: seat('a', 'D'), 2: seat('b'), 3: seat('c'),
    4: {}, 5: {}, 6: {}, 7: {}, 8: {}, 9: {},
  },
  table: {
    start: false, preFlop: '', flop: '', turn: '', river: '', finish: false,
    firstActionPlayer: undefined,
    pot: [{ users: [], balance: 0, isHavePlayerAllIn: false }],
    currentBet: 0,
    actions: [],
  },
  cards: [...cards],
})

const thinking = () => Object.keys(game.getData().position).find(p => game.getData().position[p].isThinking)

describe('turn timer', () => {
  let onAuto;
  beforeEach(() => {
    jest.useFakeTimers('modern');
    jest.setSystemTime(new Date('2026-12-13T10:00:00Z'));
    onAuto = jest.fn();
    game.setOnAutoAction(onAuto);
  });
  afterEach(() => {
    game.clearTurnTimer();
    game.setOnAutoAction(null);
    jest.useRealTimers();
  });

  test('setting mặc định (không có field timer) -> bật với setting 60s, ghi turnTimer cho người tới lượt', () => {
    game.setData(buildData());
    game.startGame();
    const table = game.getData().table;
    expect(table.turnTimeoutSec).toBe(60);
    expect(thinking()).toBe('1');
    expect(table.turnTimer).toMatchObject({
      position: 1,
      userName: 'a',
      timeoutSec: 65, // 60 + 5 pre-flop
      startedAt: Date.now(),
      deadline: Date.now() + 65000,
    });
    // state gửi client có turnTimer + serverNow
    const info = game.getRoomInfo({ userName: 'b' });
    expect(info.table.turnTimer.deadline).toBe(Date.now() + 65000);
    expect(info.serverNow).toBe(Date.now());
  });

  test('setting tắt -> không có timer, không tự action', () => {
    game.setData(buildData({ turnTimerEnabled: false, turnTimeoutSec: 10 }));
    game.startGame();
    expect(game.getData().table.turnTimeoutSec).toBe(0);
    expect(game.getData().table.turnTimer).toBeUndefined();
    jest.advanceTimersByTime(60000);
    expect(thinking()).toBe('1');
    expect(onAuto).not.toHaveBeenCalled();
  });

  test('hết giờ khi phải bỏ thêm tiền -> FOLD, đi qua đường action bình thường', () => {
    game.setData(buildData({ turnTimerEnabled: true, turnTimeoutSec: 10 }));
    game.startGame();
    // a (D) phải theo BB=2 mà mới bet 0
    expect(game.getAutoActionType(1)).toBe('FOLD');
    jest.advanceTimersByTime(14999);
    expect(game.getData().position[1].isFold).toBe(false);
    jest.advanceTimersByTime(1);
    const d = game.getData();
    expect(d.position[1].isFold).toBe(true);
    expect(d.position[1].action).toBe('fold');
    expect(d.table.actions[d.table.actions.length - 1]).toEqual({ user: 'a', action: 'fold', amount: 0, auto: true });
    expect(thinking()).toBe('2');
    expect(d.table.turnTimer).toMatchObject({ position: 2, userName: 'b' });
    expect(onAuto).toHaveBeenCalledWith(expect.objectContaining({ userName: 'a', type: 'FOLD' }));
  });

  test('hết giờ khi không cần bỏ thêm tiền -> CHECK (BB preflop, rồi postflop)', () => {
    game.setData(buildData({ turnTimeoutSec: 10 }));
    game.startGame();
    game.playerAction({ type: 'CALL', userName: 'a' });
    game.playerAction({ type: 'CALL', userName: 'b' });
    // tới c (BB) đã đủ 2 -> check
    expect(thinking()).toBe('3');
    expect(game.getAutoActionType(3)).toBe('CHECK');
    jest.advanceTimersByTime(15000);
    let d = game.getData();
    expect(d.position[3].isFold).toBe(false);
    expect(d.table.flop.length).toBe(3);
    expect(d.table.pot[0].balance).toBe(6);
    // flop: b (SB) đi trước, chưa ai bet -> hết giờ thì check
    expect(thinking()).toBe('2');
    jest.advanceTimersByTime(20000);
    d = game.getData();
    expect(d.position[2].isFold).toBe(false);
    expect(d.position[2].action).toBe('check');
    expect(thinking()).toBe('3');
  });

  test('người chơi action trước khi hết giờ -> timer cũ huỷ, lượt mới có timer mới', () => {
    game.setData(buildData({ turnTimeoutSec: 10 }));
    game.startGame();
    const firstSeq = game.getData().table.turnTimer.seq;
    jest.advanceTimersByTime(8000);
    game.playerAction({ type: 'CALL', userName: 'a' });
    const t = game.getData().table.turnTimer;
    expect(t.seq).toBeGreaterThan(firstSeq);
    expect(t.position).toBe(2);
    expect(t.deadline).toBe(Date.now() + 15000);
    // mốc 15s của a đã qua: không được fold b
    jest.advanceTimersByTime(7000);
    expect(game.getData().position[2].isFold).toBe(false);
    expect(thinking()).toBe('2');
    expect(onAuto).not.toHaveBeenCalled();
  });

  test('timer bắn trễ với seq cũ không action nhầm lượt mới', () => {
    game.setData(buildData({ turnTimeoutSec: 10 }));
    game.startGame();
    const oldSeq = game.getData().table.turnTimer.seq;
    game.playerAction({ type: 'CALL', userName: 'a' });
    expect(game.handleTurnTimeout(oldSeq)).toEqual({ skipped: true });
    expect(game.getData().position[2].isFold).toBe(false);
    expect(thinking()).toBe('2');
  });

  test('ván kết thúc -> huỷ timer', () => {
    game.setData(buildData({ turnTimeoutSec: 10 }));
    game.startGame();
    game.playerAction({ type: 'FOLD', userName: 'a' });
    game.playerAction({ type: 'FOLD', userName: 'b' });
    const d = game.getData();
    expect(d.table.finish).toBe(true);
    expect(d.table.turnTimer).toBeUndefined();
    jest.advanceTimersByTime(60000);
    expect(onAuto).not.toHaveBeenCalled();
  });

  test('auto fold tới khi còn 1 người -> kết thúc ván, chia pot', () => {
    game.setData(buildData({ turnTimeoutSec: 10 }));
    game.startGame();
    jest.advanceTimersByTime(15000); // a fold
    jest.advanceTimersByTime(15000); // b (SB 1 < 2) fold
    const d = game.getData();
    expect(d.table.finish).toBe(true);
    expect(d.position[3].winBalance).toBe(3);
    expect(d.table.turnTimer).toBeUndefined();
    expect(onAuto).toHaveBeenCalledTimes(2);
  });

  test('reset (thu hồi ván) -> huỷ timer', async () => {
    game.setData(buildData({ turnTimeoutSec: 10 }));
    game.startGame();
    await game.reset();
    expect(game.getData().table.turnTimer).toBeUndefined();
    jest.advanceTimersByTime(60000);
    expect(onAuto).not.toHaveBeenCalled();
  });

  test('đổi setting giữa ván không đổi timer của ván đang chơi', () => {
    game.setData(buildData({ turnTimeoutSec: 10 }));
    game.startGame();
    game.updateSetting({ smallBlind: 1, turnTimerEnabled: true, turnTimeoutSec: 30 });
    game.playerAction({ type: 'CALL', userName: 'a' });
    expect(game.getData().table.turnTimer.timeoutSec).toBe(15);
    expect(game.getData().setting.turnTimeoutSec).toBe(30);
  });

  test('updateSetting giữ giá trị cũ khi không gửi field timer, kẹp số giây vào khoảng hợp lệ', () => {
    game.setData(buildData({ turnTimerEnabled: true, turnTimeoutSec: 15 }));
    game.updateSetting({ smallBlind: 2 });
    expect(game.getData().setting).toMatchObject({ smallBlind: 2, turnTimerEnabled: true, turnTimeoutSec: 15 });
    game.updateSetting({ smallBlind: 2, turnTimerEnabled: false, turnTimeoutSec: 1 });
    expect(game.getData().setting).toMatchObject({ turnTimerEnabled: false, turnTimeoutSec: 5 });
  });

  test('người đã fold rời bàn giữa ván không làm mất timer của người đang tới lượt', async () => {
    game.setData(buildData({ turnTimeoutSec: 10 }));
    game.startGame();
    game.playerAction({ type: 'FOLD', userName: 'a' });
    expect(await game.removeFromTable({ userName: 'a' })).toEqual({});
    // b vẫn đang tới lượt, timer của b vẫn chạy
    expect(game.getData().table.turnTimer.userName).toBe('b');
  });

  describe('cộng thêm giây theo vòng', () => {
    const table = () => game.getData().table
    const act = (type, betBalance) => {
      const userName = game.getData().position[thinking()].user.userName
      expect(game.playerAction({ userName, type, betBalance }).error).toBeUndefined()
    }
    // lượt hiện tại phải có đúng tổng số giây, cả trong state gửi client
    const expectTurn = (userName, sec) => {
      const { turnTimer } = game.getRoomInfo({ userName: 'a' }).table
      expect(turnTimer).toMatchObject({
        userName,
        timeoutSec: sec,
        startedAt: Date.now(),
        deadline: Date.now() + sec * 1000,
      })
    }
    // preflop: a, b call, c check; các vòng sau: b, c, a check
    const playHand = (onTurn) => {
      onTurn('a', 'preFlop'); act('CALL');
      onTurn('b', 'preFlop'); act('CALL');
      onTurn('c', 'preFlop'); act('CHECK');
      ['flop', 'turn', 'river'].forEach((street) => {
        expect(table()[street]).toBeTruthy()
        ;['b', 'c', 'a'].forEach((userName) => { onTurn(userName, street); act('CHECK') })
      })
      expect(table().finish).toBe(true)
      expect(table().turnTimer).toBeUndefined()
    }

    test.each([
      ['mặc định 60', {}, { preFlop: 65, flop: 70, turn: 75, river: 80 }],
      ['30', { turnTimeoutSec: 30 }, { preFlop: 35, flop: 40, turn: 45, river: 50 }],
      ['tối thiểu 5', { turnTimeoutSec: 5 }, { preFlop: 10, flop: 15, turn: 20, river: 25 }],
      ['tối đa 300 (tổng được vượt 300)', { turnTimeoutSec: 300 }, { preFlop: 305, flop: 310, turn: 315, river: 320 }],
    ])('setting %s: mọi lượt của cả 4 vòng dùng đúng số giây, không cộng dồn', (_, setting, expected) => {
      game.setData(buildData(setting));
      game.startGame();
      playHand((userName, street) => {
        expectTurn(userName, expected[street])
        jest.advanceTimersByTime(3000) // thời gian đã dùng không ảnh hưởng lượt sau
      });
      // setting gốc không bị đổi
      expect(table().turnTimeoutSec).toBe(setting.turnTimeoutSec || 60);
      expect(onAuto).not.toHaveBeenCalled();
    });

    test('chuyển vòng do hết giờ: hẹn giờ thật chạy đúng tổng số giây ở từng vòng', () => {
      game.setData(buildData({ turnTimeoutSec: 60 }));
      game.startGame();
      act('CALL'); act('CALL'); // còn c (BB) ở pre-flop
      const expectTimeoutAfter = (userName, sec) => {
        expectTurn(userName, sec);
        const calls = onAuto.mock.calls.length;
        jest.advanceTimersByTime(sec * 1000 - 1);
        expect(onAuto).toHaveBeenCalledTimes(calls);
        jest.advanceTimersByTime(1);
        expect(onAuto).toHaveBeenCalledTimes(calls + 1);
        expect(onAuto).toHaveBeenLastCalledWith(expect.objectContaining({ userName, type: 'CHECK' }));
      };
      expectTimeoutAfter('c', 65);
      [70, 75, 80].forEach(sec => ['b', 'c', 'a'].forEach(u => expectTimeoutAfter(u, sec)));
      expect(table().finish).toBe(true);
    });

    test('bị raise phải action lại trong cùng vòng -> vẫn dùng số giây của vòng đó', () => {
      game.setData(buildData({ turnTimeoutSec: 60 }));
      game.startGame();
      act('CALL'); act('CALL'); act('CHECK');
      act('CHECK'); // b
      act('BET', 4); // c
      expectTurn('a', 70);
      act('CALL');
      expectTurn('b', 70);
    });

    test('ván mới quay lại số giây pre-flop', async () => {
      game.setData(buildData({ turnTimeoutSec: 60 }));
      game.startGame();
      act('CALL'); act('CALL'); act('CHECK');
      expectTurn('b', 70);
      await game.reset();
      game.startGame();
      expectTurn('a', 65);
    });

    test('timer tắt -> không có timer ở cả 4 vòng', () => {
      game.setData(buildData({ turnTimerEnabled: false, turnTimeoutSec: 60 }));
      game.startGame();
      playHand((userName) => {
        expect(game.getData().position[thinking()].user.userName).toBe(userName);
        expect(table().turnTimer).toBeUndefined();
        jest.advanceTimersByTime(400000);
      });
      expect(onAuto).not.toHaveBeenCalled();
    });
  });

  describe('timer không được nhảy tới người đã fold / all-in / rời bàn', () => {
    // ghi lại userName của mọi turnTimer được set trong suốt ván
    const timerUsers = []
    const record = () => {
      const t = game.getData().table.turnTimer
      if (t && timerUsers[timerUsers.length - 1] !== `${t.seq}:${t.userName}`) {
        timerUsers.push(`${t.seq}:${t.userName}`)
      }
    }
    const act = (userName, type, betBalance) => {
      const rs = game.playerAction({ userName, type, betBalance })
      expect(rs.error).toBeUndefined()
      record()
    }
    const usersOnly = () => timerUsers.map(x => x.split(':')[1])
    beforeEach(() => { timerUsers.length = 0 })

    test('a call, b fold, c call; flop c check, a raise -> timer tới c (bỏ qua b), hết giờ auto FOLD cho c', () => {
      game.setData(buildData({ turnTimeoutSec: 10 }));
      game.startGame(); record();
      act('a', 'CALL');
      act('b', 'FOLD');
      act('c', 'CALL');
      let d = game.getData();
      expect(d.table.flop.length).toBe(3);
      // flop: người đầu tiên sau dealer là b nhưng b đã fold -> c
      expect(d.table.turnTimer).toMatchObject({ userName: 'c', position: 3 });
      act('c', 'CHECK');
      expect(game.getData().table.turnTimer).toMatchObject({ userName: 'a', position: 1 });
      act('a', 'BET', 4);
      d = game.getData();
      expect(d.table.turnTimer).toMatchObject({ userName: 'c', position: 3 });
      expect(d.position[2].isThinking).toBeFalsy();

      jest.advanceTimersByTime(20000);
      d = game.getData();
      expect(onAuto).toHaveBeenCalledTimes(1);
      expect(onAuto).toHaveBeenCalledWith(expect.objectContaining({ userName: 'c', type: 'FOLD' }));
      expect(d.position[3].isFold).toBe(true);
      expect(d.table.actions[d.table.actions.length - 1]).toEqual({ user: 'c', action: 'fold', amount: 0, auto: true });
      // b vẫn chỉ có đúng 1 action fold của chính b, không bị auto action
      const bActions = d.table.actions.filter(x => x.user === 'b');
      expect(bActions).toHaveLength(1);
      expect(bActions[0]).toMatchObject({ action: 'fold' });
      expect(bActions[0].auto).toBeUndefined();
      expect(d.table.finish).toBe(true);
      expect(d.position[1].winBalance).toBe(9); // pot 5 preflop + 4 a bet ở flop
      expect(usersOnly()).toEqual(['a', 'b', 'c', 'c', 'a', 'c']);
    });

    test('hết giờ khi tới lượt c ở flop (chưa ai bet) -> auto CHECK cho c, lượt chuyển sang a, không qua b', () => {
      game.setData(buildData({ turnTimeoutSec: 10 }));
      game.startGame(); record();
      act('a', 'CALL');
      act('b', 'FOLD');
      act('c', 'CHECK');
      jest.advanceTimersByTime(20000); record();
      const d = game.getData();
      expect(d.position[3].action).toBe('check');
      expect(d.table.turnTimer).toMatchObject({ userName: 'a' });
      // a, b (preflop) -> c (preflop) -> c (flop, bỏ qua b) -> a
      expect(usersOnly()).toEqual(['a', 'b', 'c', 'c', 'a']);
    });

    test('b đã all-in -> các vòng sau timer bỏ qua b', () => {
      const data = buildData({ turnTimeoutSec: 10 });
      data.position[2].user.accBalance = 3;
      data.players[1].accBalance = 3;
      game.setData(data);
      game.startGame(); record();
      act('a', 'CALL');
      act('b', 'BET', 3); // all-in
      expect(game.getData().position[2].user.accBalance).toBe(0);
      act('c', 'CALL');
      act('a', 'CALL');
      let d = game.getData();
      expect(d.table.flop.length).toBe(3);
      expect(d.table.turnTimer).toMatchObject({ userName: 'c' });
      act('c', 'CHECK');
      act('a', 'BET', 4);
      expect(game.getData().table.turnTimer).toMatchObject({ userName: 'c' });
      jest.advanceTimersByTime(20000);
      d = game.getData();
      expect(onAuto).toHaveBeenCalledWith(expect.objectContaining({ userName: 'c', type: 'FOLD' }));
      expect(d.position[3].isFold).toBe(true);
      expect(d.position[2].isFold).toBeFalsy();
      // sau flop chỉ a và b (all-in) còn lại: không ai phải action nữa
      expect(d.table.turnTimer).toBeUndefined();
      expect(usersOnly().slice(4)).toEqual(['c', 'a', 'c']);
    });

    test('b fold rồi rời bàn giữa ván -> timer vẫn đi a -> c, không lỗi', async () => {
      game.setData(buildData({ turnTimeoutSec: 10 }));
      game.startGame(); record();
      act('a', 'CALL');
      act('b', 'FOLD');
      expect(await game.removeFromTable({ userName: 'b' })).toEqual({});
      expect(game.getData().table.turnTimer).toMatchObject({ userName: 'c' });
      act('c', 'CALL');
      expect(game.getData().table.turnTimer).toMatchObject({ userName: 'c' });
      act('c', 'CHECK');
      act('a', 'BET', 4);
      expect(game.getData().table.turnTimer).toMatchObject({ userName: 'c', position: 3 });
      jest.advanceTimersByTime(20000);
      expect(onAuto).toHaveBeenCalledWith(expect.objectContaining({ userName: 'c', type: 'FOLD' }));
      expect(game.getData().table.finish).toBe(true);
      // sau khi b fold + rời bàn, b không bao giờ có timer nữa
      expect(usersOnly().slice(2)).toEqual(['c', 'c', 'a', 'c']);
    });
  });
});
