const game = require('./game')
const db = require('./db')

jest.mock('./db');
db.updateBalance.mockResolvedValue({})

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

  test('setting mặc định (không có field timer) -> bật 60s, ghi turnTimer cho người tới lượt', () => {
    game.setData(buildData());
    game.startGame();
    const table = game.getData().table;
    expect(table.turnTimeoutSec).toBe(60);
    expect(thinking()).toBe('1');
    expect(table.turnTimer).toMatchObject({
      position: 1,
      userName: 'a',
      timeoutSec: 60,
      startedAt: Date.now(),
      deadline: Date.now() + 60000,
    });
    // state gửi client có turnTimer + serverNow
    const info = game.getRoomInfo({ userName: 'b' });
    expect(info.table.turnTimer.deadline).toBe(Date.now() + 60000);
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
    jest.advanceTimersByTime(9999);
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
    jest.advanceTimersByTime(10000);
    let d = game.getData();
    expect(d.position[3].isFold).toBe(false);
    expect(d.table.flop.length).toBe(3);
    expect(d.table.pot[0].balance).toBe(6);
    // flop: b (SB) đi trước, chưa ai bet -> hết giờ thì check
    expect(thinking()).toBe('2');
    jest.advanceTimersByTime(10000);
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
    expect(t.deadline).toBe(Date.now() + 10000);
    // mốc 10s của a đã qua: không được fold b
    jest.advanceTimersByTime(2000);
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
    jest.advanceTimersByTime(10000); // a fold
    jest.advanceTimersByTime(10000); // b (SB 1 < 2) fold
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
    expect(game.getData().table.turnTimer.timeoutSec).toBe(10);
    expect(game.getData().setting.turnTimeoutSec).toBe(30);
  });

  test('updateSetting giữ giá trị cũ khi không gửi field timer, kẹp số giây vào khoảng hợp lệ', () => {
    game.setData(buildData({ turnTimerEnabled: true, turnTimeoutSec: 15 }));
    game.updateSetting({ smallBlind: 2 });
    expect(game.getData().setting).toMatchObject({ smallBlind: 2, turnTimerEnabled: true, turnTimeoutSec: 15 });
    game.updateSetting({ smallBlind: 2, turnTimerEnabled: false, turnTimeoutSec: 1 });
    expect(game.getData().setting).toMatchObject({ turnTimerEnabled: false, turnTimeoutSec: 5 });
  });

  test('người đã fold rời bàn giữa ván không làm mất timer của người đang tới lượt', () => {
    game.setData(buildData({ turnTimeoutSec: 10 }));
    game.startGame();
    game.playerAction({ type: 'FOLD', userName: 'a' });
    expect(game.removeFromTable({ userName: 'a' })).toEqual({});
    // b vẫn đang tới lượt, timer của b vẫn chạy
    expect(game.getData().table.turnTimer.userName).toBe('b');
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

      jest.advanceTimersByTime(10000);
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
      jest.advanceTimersByTime(10000); record();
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
      jest.advanceTimersByTime(10000);
      d = game.getData();
      expect(onAuto).toHaveBeenCalledWith(expect.objectContaining({ userName: 'c', type: 'FOLD' }));
      expect(d.position[3].isFold).toBe(true);
      expect(d.position[2].isFold).toBeFalsy();
      // sau flop chỉ a và b (all-in) còn lại: không ai phải action nữa
      expect(d.table.turnTimer).toBeUndefined();
      expect(usersOnly().slice(4)).toEqual(['c', 'a', 'c']);
    });

    test('b fold rồi rời bàn giữa ván -> timer vẫn đi a -> c, không lỗi', () => {
      game.setData(buildData({ turnTimeoutSec: 10 }));
      game.startGame(); record();
      act('a', 'CALL');
      act('b', 'FOLD');
      expect(game.removeFromTable({ userName: 'b' })).toEqual({});
      expect(game.getData().table.turnTimer).toMatchObject({ userName: 'c' });
      act('c', 'CALL');
      expect(game.getData().table.turnTimer).toMatchObject({ userName: 'c' });
      act('c', 'CHECK');
      act('a', 'BET', 4);
      expect(game.getData().table.turnTimer).toMatchObject({ userName: 'c', position: 3 });
      jest.advanceTimersByTime(10000);
      expect(onAuto).toHaveBeenCalledWith(expect.objectContaining({ userName: 'c', type: 'FOLD' }));
      expect(game.getData().table.finish).toBe(true);
      // sau khi b fold + rời bàn, b không bao giờ có timer nữa
      expect(usersOnly().slice(2)).toEqual(['c', 'c', 'a', 'c']);
    });
  });
});
