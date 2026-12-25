jest.mock('./db')

const db = require('./db')
const ranking = require('./ranking')
const report = require('./report')
const game = require('./game')

const HOUR = 3600 * 1000
// nets: { tên: lợi nhuận | [lợi nhuận, số ván] }, giống nhau ở cả 3 kỳ
const rowsOf = (nets, expiresInMs = HOUR) => Object.entries(nets).map(([username, v], i) => {
  const [net, hands] = [].concat(v, 1)
  const row = { id: String(i + 1), username, expires_in_ms: String(expiresInMs) }
  ;[7, 30, 365].forEach((d) => { row[`net_${d}`] = `${net}.00`; row[`hands_${d}`] = String(hands) })
  return row
})
const mockRows = (...args) => db.getRankingRows.mockResolvedValue({ error: null, data: rowsOf(...args) })
const around = async (userId, days = 7) => (await ranking.getRankAround({ userId, days })).rows.map((r) => `${r.rank}.${r.userName}${r.isMe ? '*' : ''}`)

let now
beforeEach(() => {
  jest.resetAllMocks()
  ranking.invalidate()
  now = 1e12
  jest.spyOn(Date, 'now').mockImplementation(() => now)
  jest.spyOn(console, 'log').mockImplementation(() => {})
})
afterAll(() => jest.restoreAllMocks())

describe('dòng quanh người xem', () => {
  const seven = { a: 70, b: 60, c: 50, d: 40, e: -10, f: -20, g: -30 }
  test.each([
    ['1', ['1.a*', '2.b', '3.c']],
    ['2', ['1.a', '2.b*', '3.c', '4.d']],
    ['4', ['2.b', '3.c', '4.d*', '5.e', '6.f']],
    ['7', ['5.e', '6.f', '7.g*']],
  ])('userId %s', async (userId, expected) => {
    mockRows(seven)
    expect(await around(userId)).toEqual(expected)
  })

  test('bàn ít hơn 5 người, chỉ một người', async () => {
    mockRows({ a: 5, b: -5 })
    expect(await around('2')).toEqual(['1.a', '2.b*'])
    ranking.invalidate()
    mockRows({ a: 5 })
    expect(await around('1')).toEqual(['1.a*'])
  })

  test('bằng lợi nhuận: đồng hạng, nhiều ván hơn đứng trước rồi tới tên', async () => {
    mockRows({ z: [10, 3], b: [10, 1], a: [10, 1], c: 0 })
    expect(await around('2')).toEqual(['1.z', '1.a', '1.b*', '4.c'])
  })

  test('không có ván thắng/thua trong kỳ: rows rỗng, không tính vào tổng số người', async () => {
    mockRows({ a: 5, b: [0, 0] })
    expect(await ranking.getRankAround({ userId: '2', days: 7 })).toEqual({ days: 7, totalPlayers: 1, rows: [] })
  })

  test('mỗi kỳ dùng số của kỳ đó, days lạ là 1 năm', async () => {
    const data = rowsOf({ a: 1, b: 2 })
    Object.assign(data[0], { net_30: '100.00', net_365: '7.50', hands_365: '9' })
    db.getRankingRows.mockResolvedValue({ error: null, data })
    expect(await around('1', 7)).toEqual(['1.b', '2.a*'])
    expect(await around('1', 30)).toEqual(['1.a*', '2.b'])
    const rank = await ranking.getRankAround({ userId: 1, days: 90 })
    expect(rank.days).toBe(365)
    expect(rank.rows[0]).toEqual({ rank: 1, userName: 'a', net: 7.5, hands: 9, isMe: true })
  })
})

describe('cache', () => {
  const calls = () => db.getRankingRows.mock.calls.length

  test('nhiều người mở cùng lúc, cả 3 kỳ: một query; để lâu vẫn giữ', async () => {
    mockRows({ a: 5, b: 1 }, 100 * HOUR)
    await Promise.all([7, 30, 365].flatMap((d) => [around('1', d), around('2', d)]))
    now += 99 * HOUR
    await around('1')
    expect(calls()).toBe(1)
  })

  test('ván cũ nhất ra khỏi kỳ: tính lại ở lần mở kế tiếp', async () => {
    mockRows({ a: 5 }, 1000)
    await around('1')
    now += 999
    await around('1')
    expect(calls()).toBe(1)
    now += 1
    await around('1')
    expect(calls()).toBe(2)
  })

  test('có ván lưu giữa lúc đang tính: không giữ kết quả cũ', async () => {
    let finish
    db.getRankingRows.mockReturnValueOnce(new Promise((r) => { finish = r }))
    const first = around('1')
    ranking.invalidate()
    finish({ error: null, data: rowsOf({ a: 5 }) })
    await first
    mockRows({ a: 9 })
    expect((await ranking.getRankAround({ userId: '1', days: 7 })).rows[0].net).toBe(9)
  })

  test('lỗi thì không giữ, lần sau thử lại', async () => {
    db.getRankingRows.mockResolvedValueOnce({ error: new Error('boom'), data: [] })
    await expect(around('1')).rejects.toThrow('boom')
    mockRows({ a: 5 })
    expect(await around('1')).toEqual(['1.a*'])
  })
})

describe('GET /report/game-logs', () => {
  const get = async (query) => {
    const res = { status: jest.fn(() => res), send: jest.fn() }
    await report.getUserGameLogs({ params: { userId: '1' }, query: { days: '7', ...query } }, res)
    return { status: res.status.mock.calls[0]?.[0] || 200, body: res.send.mock.calls[0][0] }
  }
  const mockLogs = (...profits) => profits.forEach((p) => db.getUserGameLogs.mockResolvedValueOnce({ error: null, data: [{ id: 1, cumulative_profit: `${p}.00` }] }))

  test('không xin hạng thì không tính hạng', async () => {
    mockLogs(5)
    const { body } = await get({})
    expect(JSON.parse(JSON.stringify(body))).toEqual({ data: [{ id: 1, cumulative_profit: '5.00' }], page: 1, limit: 20 })
    expect(db.getRankingRows).not.toHaveBeenCalled()
  })

  test('rank=1: trả kèm hạng, mỗi loại một query', async () => {
    mockRows({ a: 5 })
    mockLogs(5)
    expect((await get({ rank: '1' })).body.rank.rows).toEqual([{ rank: 1, userName: 'a', net: 5, hands: 1, isMe: true }])
    expect([db.getUserGameLogs, db.getRankingRows].map((f) => f.mock.calls.length)).toEqual([1, 1])
  })

  test('hai số lệch nhau: đọc lại đúng một lần', async () => {
    db.getRankingRows.mockResolvedValueOnce({ error: null, data: rowsOf({ a: 5 }) })
    db.getRankingRows.mockResolvedValue({ error: null, data: rowsOf({ a: 8 }) })
    mockLogs(8, 8)
    expect((await get({ rank: '1' })).body.rank.rows[0].net).toBe(8)
    expect(db.getRankingRows).toHaveBeenCalledTimes(2)
  })

  test('trang 2 không so hai số', async () => {
    mockRows({ a: 5 })
    mockLogs(3)
    await get({ rank: '1', page: '2' })
    expect(db.getRankingRows).toHaveBeenCalledTimes(1)
  })

  test('lỗi tính hạng: lịch sử vẫn trả, rank null', async () => {
    db.getRankingRows.mockResolvedValue({ error: new Error('boom'), data: [] })
    mockLogs(5)
    const { status, body } = await get({ rank: '1' })
    expect([status, body.rank, body.data.length]).toEqual([200, null, 1])
  })

  test('lỗi lịch sử: 500', async () => {
    mockRows({ a: 5 })
    db.getUserGameLogs.mockResolvedValue({ error: new Error('boom'), data: [] })
    expect((await get({ rank: '1' })).status).toBe(500)
  })
})

describe('game.js bỏ cache khi lưu ván', () => {
  const seat = (userName, extra) => ({ user: { userName, accBalance: 70, startBalance: 100 }, betBalance: 0, winBalance: 0, isPlaying: true, isFold: false, namePos: '', cards: [], ...extra })
  const table = (finish) => game.setData({
    setting: { smallBlind: 1 }, players: [], cards: [],
    position: { 1: seat('a', { namePos: 'D' }), 2: seat('b', { winBalance: 60 }), 3: seat('c', { isFold: true }) },
    table: { start: true, finish, pot: [{ users: [], balance: 0 }], actions: [], currentBet: 0 },
  })
  const recomputed = async (act) => {
    mockRows({ a: 5 })
    await around('1')
    await act()
    await around('1')
    return db.getRankingRows.mock.calls.length === 2
  }

  test('dọn ván đã xong, và người đã fold rời bàn giữa ván', async () => {
    db.saveHandResult.mockResolvedValue({ error: null, data: {} })
    table(true)
    expect(await recomputed(() => game.reset())).toBe(true)
    db.getRankingRows.mockClear()
    ranking.invalidate()
    table(false)
    expect(await recomputed(() => game.removeFromTable({ userName: 'c' }))).toBe(true)
    expect(db.saveHandResult).toHaveBeenCalledTimes(2)
  })

  test('nạp tiền không làm tính lại', async () => {
    db.setBalanceWithLog.mockResolvedValue({ error: null, data: {} })
    table(true)
    expect(await recomputed(() => game.updateProfile({ userName: 'a', accBalance: 200 }))).toBe(false)
  })
})
