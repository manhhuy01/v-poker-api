const game = require('./game')
const db = require('./db')

jest.mock('./db');

const emptyPositions = () => ({ 1: {}, 2: {}, 3: {}, 4: {}, 5: {}, 6: {}, 7: {}, 8: {}, 9: {} });

const baseTable = (overrides = {}) => ({
  start: false,
  preFlop: '',
  flop: '',
  turn: '',
  river: '',
  finish: false,
  firstActionPlayer: undefined,
  pot: [{ users: [], balance: 0, isHavePlayerAllIn: false }],
  currentBet: 0,
  isShowDown: false,
  showDownAt: undefined,
  actions: [],
  ...overrides,
});

const seat = (user, extra = {}) => ({
  user,
  betBalance: 0,
  isFold: false,
  namePos: '',
  cards: [],
  isThinking: false,
  isPlaying: true,
  winBalance: 0,
  showCard: false,
  action: '',
  ...extra,
});

describe('game.updateProfile', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.setBalanceWithLog.mockResolvedValue({ error: null, data: {} });
    db.updateBalance.mockResolvedValue({});
    db.logGame.mockResolvedValue({});
    db.logPoker.mockResolvedValue({ data: 99 });
    db.resetBalanceAllPlayers.mockResolvedValue({ error: null });
  });

  test('same-value set still goes through setBalanceWithLog (logged as set by db)', async () => {
    const a = { userName: 'a', userId: 1, accBalance: 20 };
    game.setData({ setting: { smallBlind: 1 }, players: [a], position: emptyPositions(), table: baseTable(), cards: [] });
    const rs = await game.updateProfile({ userName: 'a', accBalance: 20 });
    expect(rs).toEqual({});
    expect(db.setBalanceWithLog).toHaveBeenCalledWith({ userName: 'a', balance: 20, inHandOffset: 0 });
    expect(db.logTransaction).not.toHaveBeenCalled();
  });

  test('does not touch memory when DB fails', async () => {
    db.setBalanceWithLog.mockResolvedValue({ error: new Error('db down') });
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const a = { userName: 'a', userId: 1, accBalance: 20 };
    game.setData({ setting: { smallBlind: 1 }, players: [a], position: emptyPositions(), table: baseTable(), cards: [] });
    const rs = await game.updateProfile({ userName: 'a', accBalance: 40 });
    expect(rs.error).toBeTruthy();
    expect(a.accBalance).toBe(20);
    console.log.mockRestore();
  });

  test('unknown player returns error and skips DB', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    game.setData({ setting: { smallBlind: 1 }, players: [], position: emptyPositions(), table: baseTable(), cards: [] });
    const rs = await game.updateProfile({ userName: 'x', accBalance: 10 });
    expect(rs.error).toBeTruthy();
    expect(db.setBalanceWithLog).not.toHaveBeenCalled();
    console.log.mockRestore();
  });

  test('outside a hand, startBalance is not shifted and no offset is passed', async () => {
    const a = { userName: 'a', userId: 1, accBalance: 20, startBalance: 15 };
    const position = emptyPositions();
    position[1] = seat(a, { isPlaying: false });
    game.setData({ setting: { smallBlind: 1 }, players: [a], position, table: baseTable(), cards: [] });
    await game.updateProfile({ userName: 'a', accBalance: 40 });
    expect(db.setBalanceWithLog).toHaveBeenCalledWith({ userName: 'a', balance: 40, inHandOffset: 0 });
    expect(a.accBalance).toBe(40);
    expect(a.startBalance).toBe(15);
  });

  test('deposit while all-in mid-hand keeps the lose row correct in reset()', async () => {
    // a all-in 20 (start 20 -> acc 0), b called 20. b wins pot 40.
    const a = { userName: 'a', userId: 1, accBalance: 0, startBalance: 20 };
    const b = { userName: 'b', userId: 2, accBalance: 30, startBalance: 50 };
    const position = emptyPositions();
    position[1] = seat(a, { betBalance: 20, namePos: 'D', action: 'all-in' });
    position[2] = seat(b, { betBalance: 20 });
    game.setData({
      setting: { smallBlind: 1 }, players: [a, b], position,
      table: baseTable({ start: true, preFlop: true }), cards: [],
    });

    // dealer nạp 20 cho a khi a đang all-in
    await game.updateProfile({ userName: 'a', accBalance: 20 });
    expect(db.setBalanceWithLog).toHaveBeenCalledWith({ userName: 'a', balance: 20, inHandOffset: -20 });
    expect(a.accBalance).toBe(20);
    expect(a.startBalance).toBe(40);

    // kết thúc ván: b thắng cả pot
    const pos = game.getData().position;
    pos[1].betBalance = 0;
    pos[2].betBalance = 0;
    pos[2].winBalance = 40;
    game.getData().table.finish = true;

    await game.reset();

    const aLog = db.logGame.mock.calls.find(([x]) => x.userId === 1)[0];
    expect(aLog).toMatchObject({ type: 'lose', amount: 20, balanceAfter: 20 });
    const bLog = db.logGame.mock.calls.find(([x]) => x.userId === 2)[0];
    expect(bLog).toMatchObject({ type: 'win', amount: 20, balanceAfter: 70 });
    expect(a.accBalance).toBe(20);
  });

  test('withdraw mid-hand then undo restores to the post-withdraw amount', async () => {
    const a = { userName: 'a', userId: 1, accBalance: 48, startBalance: 50 };
    const b = { userName: 'b', userId: 2, accBalance: 48, startBalance: 50 };
    const position = emptyPositions();
    position[1] = seat(a, { betBalance: 2, namePos: 'D' });
    position[2] = seat(b, { betBalance: 2 });
    game.setData({
      setting: { smallBlind: 1 }, players: [a, b], position,
      table: baseTable({ start: true, preFlop: true }), cards: [],
    });

    await game.updateProfile({ userName: 'a', accBalance: 38 });
    expect(a.startBalance).toBe(40);

    await game.reset(); // undo: ván chưa finish
    expect(db.logGame).not.toHaveBeenCalled();
    expect(a.accBalance).toBe(40);
    expect(b.accBalance).toBe(50);
  });
});

describe('game.resetBalanceAllPlayers', () => {
  beforeEach(() => jest.clearAllMocks());

  test('awaits db and zeroes memory on success', async () => {
    db.resetBalanceAllPlayers.mockResolvedValue({ error: null });
    const a = { userName: 'a', accBalance: 20 };
    game.setData({ setting: { smallBlind: 1 }, players: [a], position: emptyPositions(), table: baseTable(), cards: [] });
    const rs = await game.resetBalanceAllPlayers();
    expect(rs).toEqual({});
    expect(a.accBalance).toBe(0);
  });

  test('keeps memory and returns error when db fails', async () => {
    db.resetBalanceAllPlayers.mockResolvedValue({ error: new Error('boom') });
    const a = { userName: 'a', accBalance: 20 };
    game.setData({ setting: { smallBlind: 1 }, players: [a], position: emptyPositions(), table: baseTable(), cards: [] });
    const rs = await game.resetBalanceAllPlayers();
    expect(rs.error).toBeTruthy();
    expect(a.accBalance).toBe(20);
  });
});
