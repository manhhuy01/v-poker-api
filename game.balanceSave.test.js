// Thứ tự ghi DB / đổi bộ nhớ khi lưu ván và reset số dư. DB giả lập, điều khiển được lúc xong.
const game = require('./game')
const db = require('./db')

jest.mock('./db')

const seat = (user, extra = {}) => ({
  user, betBalance: 0, isFold: false, namePos: '', cards: [], isThinking: false,
  isPlaying: true, winBalance: 0, showCard: false, action: '', ...extra,
})

// a thua 30, b thắng 30, ván đã kết thúc nhưng chưa dọn; c chỉ ngồi xem
const setup = (table = {}) => {
  const a = { userName: 'a', userId: 1, accBalance: 70, startBalance: 100 }
  const b = { userName: 'b', userId: 2, accBalance: 70, startBalance: 100 }
  const c = { userName: 'c', userId: 3, accBalance: 50 }
  game.setData({
    setting: { smallBlind: 1 },
    players: [a, b, c],
    position: { 1: seat(a, { namePos: 'D' }), 2: seat(b, { winBalance: 60 }), 3: seat(c, { isPlaying: false }), 4: {}, 5: {}, 6: {}, 7: {}, 8: {}, 9: {} },
    table: {
      start: true, preFlop: true, flop: '', turn: '', river: '', finish: true, firstActionPlayer: undefined,
      pot: [{ users: [], balance: 0, isHavePlayerAllIn: false }], currentBet: 0, isShowDown: false,
      showDownAt: undefined, actions: [], ...table,
    },
    cards: [],
  })
  return { a, b, c }
}
const balances = ({ a, b, c }) => [a.accBalance, b.accBalance, c.accBalance]
const deferred = () => {
  const d = {}
  d.promise = new Promise((resolve) => { d.resolve = resolve })
  return d
}
const tick = () => new Promise((r) => setImmediate(r))
const FAIL = { error: new Error('db down'), data: null }

beforeEach(() => {
  jest.resetAllMocks()
  jest.spyOn(console, 'log').mockImplementation(() => {})
})

describe('dọn ván (reset)', () => {
  test('chỉ xong và chỉ đổi bộ nhớ sau khi DB đã lưu', async () => {
    const users = setup()
    const saving = deferred()
    db.saveHandResult.mockReturnValue(saving.promise)
    let done = false
    const resetting = game.reset().then((rs) => { done = true; return rs })
    await tick()
    expect(done).toBe(false)
    expect(game.getData().table.finish).toBe(true)
    saving.resolve({ error: null })
    expect(await resetting).toEqual({})
    expect(balances(users)).toEqual([70, 130, 50])
    expect(game.getData().table.start).toBe(false)
  })

  test('DB lỗi: trả lỗi, bàn giữ nguyên, bấm lại thì lưu đúng một ván', async () => {
    const users = setup()
    db.saveHandResult.mockResolvedValueOnce(FAIL).mockResolvedValueOnce({ error: null })
    const before = JSON.stringify(game.getData())
    expect(await game.reset()).toEqual({ error: expect.any(String), status: 500 })
    expect(JSON.stringify(game.getData())).toBe(before)
    expect(await game.reset()).toEqual({})
    expect(db.saveHandResult.mock.calls[1]).toEqual(db.saveHandResult.mock.calls[0])
    expect(balances(users)).toEqual([70, 130, 50])
  })

  test('bấm hai lần: lưu một lần, nút dealer chỉ chuyển một ghế', async () => {
    setup()
    expect(await Promise.all([game.reset(), game.reset()])).toEqual([{}, {}])
    expect(db.saveHandResult).toHaveBeenCalledTimes(1)
    expect(game.getData().position[2].namePos).toBe('D')
  })

  test('mất kết nối lúc COMMIT nhưng DB đã ghi: bấm lại không ghi lần hai', async () => {
    const users = setup()
    db.saveHandResult.mockResolvedValue({ error: new Error('?'), unknownTxid: '9' })
    expect((await game.reset()).error).toBeTruthy()
    db.getTransactionStatus.mockResolvedValueOnce({ error: new Error('db down'), data: null })
    expect(await game.updateProfile({ userName: 'a', accBalance: 5 })).toEqual({ error: expect.any(String), status: 503 })
    expect(db.setBalanceWithLog).not.toHaveBeenCalled()
    db.getTransactionStatus.mockResolvedValueOnce({ error: null, data: 'committed' })
    expect(await game.reset()).toEqual({})
    expect(db.saveHandResult).toHaveBeenCalledTimes(1)
    expect(balances(users)).toEqual([70, 130, 50])
  })

  test('mất kết nối lúc COMMIT và DB đã rollback: bấm lại thì lưu lại', async () => {
    const users = setup()
    db.saveHandResult.mockResolvedValueOnce({ error: new Error('?'), unknownTxid: '9' }).mockResolvedValueOnce({ error: null })
    await game.reset()
    db.getTransactionStatus.mockResolvedValueOnce({ error: null, data: 'aborted' })
    expect(await game.reset()).toEqual({})
    expect(db.saveHandResult).toHaveBeenCalledTimes(2)
    expect(balances(users)).toEqual([70, 130, 50])
  })

  test('thu hồi ván: chỉ người trong ván về số dư đầu ván', async () => {
    const { a, b, c } = setup({ finish: false })
    c.startBalance = 10 // còn lại từ một ván cũ
    await game.reset()
    expect(balances({ a, b, c })).toEqual([100, 100, 50])
  })

  test('nạp tiền rồi dọn bàn khi chưa vào ván: giữ số dư vừa nạp', async () => {
    const { a } = setup({ start: false, finish: false })
    db.setBalanceWithLog.mockResolvedValue({ error: null })
    await game.updateProfile({ userName: 'a', accBalance: 200 })
    await game.reset()
    expect(a.accBalance).toBe(200)
  })
})

describe('reset số dư mọi người', () => {
  test('đang có ván hoặc ván chưa dọn: từ chối, không đụng DB', async () => {
    for (const finish of [false, true]) {
      const users = setup({ finish })
      expect(await game.resetBalanceAllPlayers()).toEqual({ error: expect.stringContaining('Thu dọn'), status: 400 })
      expect(balances(users)).toEqual([70, 70, 50])
    }
    expect(db.resetBalanceAllPlayers).not.toHaveBeenCalled()
  })

  test('bấm khi ván trước đang lưu: chờ lưu xong mới reset, dọn bàn lần nữa vẫn là 0', async () => {
    const users = setup()
    const order = []
    const saving = deferred()
    db.saveHandResult.mockImplementation(async () => { await saving.promise; order.push('ván'); return { error: null } })
    db.resetBalanceAllPlayers.mockImplementation(async () => { order.push('reset'); return { error: null } })
    const all = Promise.all([game.reset(), game.resetBalanceAllPlayers()])
    await tick()
    expect(order).toEqual([])
    saving.resolve()
    expect(await all).toEqual([{}, {}])
    expect(order).toEqual(['ván', 'reset'])
    expect(balances(users)).toEqual([0, 0, 0])
    await game.reset()
    expect(balances(users)).toEqual([0, 0, 0])
  })

  test('bấm hai lần khi lần đầu chưa xong: ghi DB một lần, hai lần cùng kết quả', async () => {
    setup({ start: false, finish: false })
    db.resetBalanceAllPlayers.mockResolvedValue(FAIL)
    const [x, y] = await Promise.all([game.resetBalanceAllPlayers(), game.resetBalanceAllPlayers()])
    expect(x.error).toBeTruthy()
    expect(y).toEqual(x)
    expect(db.resetBalanceAllPlayers).toHaveBeenCalledTimes(1)
    db.resetBalanceAllPlayers.mockResolvedValue({ error: null })
    expect(await game.resetBalanceAllPlayers()).toEqual({})
  })
})

describe('rời bàn giữa ván', () => {
  test('DB lỗi: vẫn còn ngồi ở ghế, tiền không đổi', async () => {
    const { a } = setup({ finish: false })
    Object.assign(game.getData().position[1], { isFold: true, betBalance: 5 })
    db.saveHandResult.mockResolvedValue(FAIL)
    expect((await game.removeFromTable({ userName: 'a' })).error).toBeTruthy()
    expect(game.getData().position[1].user).toBe(a)
    expect(game.getData().position[1].betBalance).toBe(5)
    expect(game.getData().table.pot[0].balance).toBe(0)
  })

  test('ngồi lại giữa ván rồi nạp tiền: không bị tính thêm phần đã thua', async () => {
    const { a } = setup({ finish: false })
    game.getData().position[1].isFold = true
    await game.removeFromTable({ userName: 'a' })
    await game.joinTable({ userName: 'a', position: 5 })
    await game.updateProfile({ userName: 'a', accBalance: 90 })
    expect(db.setBalanceWithLog).toHaveBeenCalledWith({ userName: 'a', balance: 90, inHandOffset: 0 })
    expect(a.accBalance).toBe(90)
  })
})

describe('người mới kết nối', () => {
  test('DB lỗi hoặc không có tài khoản: không thêm vào phòng', async () => {
    setup()
    db.getInfoAccount.mockResolvedValueOnce({ error: new Error('db down') })
    expect(await game.loadPlayer({ userName: 'd' })).toMatchObject({ error: expect.anything(), notFound: false })
    db.getInfoAccount.mockResolvedValueOnce({ error: 'user không tồn tại', data: null })
    expect(await game.loadPlayer({ userName: 'd' })).toMatchObject({ notFound: true })
    expect(game.getAllPlayers()).toHaveLength(3)
    db.getInfoAccount.mockResolvedValueOnce({ error: null, data: { id: 4, balance: 12 } })
    expect(await game.loadPlayer({ userName: 'd' })).toEqual({})
    expect(game.getAllPlayers()[3]).toEqual({ userName: 'd', userId: 4, accBalance: 12 })
  })
})
