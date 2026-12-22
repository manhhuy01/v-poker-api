// Test đầu-cuối: server thật (index.js) + socket.io-client thật, chỉ giả lập DB.
// Mọi kịch bản chung chạy cho cả REST và socket để chắc hai đường xử lý giống nhau.
jest.mock('./db')
process.env.PORT = '0'

const http = require('http')
const Cryptr = require('cryptr')
const { io } = require('socket.io-client')
const db = require('./db')
const game = require('./game')

const cryptr = new Cryptr('manhhuy-v-poker-keys')
const NAMES = ['a', 'b', 'c']
const tokens = Object.fromEntries([...NAMES, 'a|x'].map((n) => [n, cryptr.encrypt(n)]))

let server
let port
let sockets = {}

const until = async (check, ms = 3000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('until: quá thời gian chờ')
    await new Promise((r) => setTimeout(r, 5))
  }
}

const connect = async (token) => {
  const socket = io(`http://localhost:${port}`, { query: { token }, transports: ['websocket'], forceNew: true, reconnection: false })
  const client = { socket, states: [], notifications: [], ready: false }
  socket.on('data', (d) => client.states.push(d))
  socket.on('notification', (d) => client.notifications.push(d))
  socket.on('actionReady', () => { client.ready = true })
  await until(() => client.ready && client.states.length)
  return client
}

const rest = (token, payload) => new Promise((resolve, reject) => {
  const req = http.request({
    port, path: '/player/action', method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { token } : {}) },
  }, (res) => {
    let text = ''
    res.on('data', (c) => { text += c })
    res.on('end', () => {
      let body = {}
      try { body = JSON.parse(text) } catch (e) { /* sendStatus trả text */ }
      resolve({ status: res.statusCode, ...body })
    })
  })
  req.on('error', reject)
  req.end(JSON.stringify(payload))
})

const viaSocket = (name, payload) => new Promise((resolve) => sockets[name].socket.emit('playerAction', payload, resolve))
const send = { REST: (name, payload) => rest(tokens[name], payload), socket: viaSocket }

const table = () => game.getData().table
const seatOf = (name) => Object.values(game.getData().position).find((p) => p.user?.userName === name)
const thinker = () => Object.values(game.getData().position).find((p) => p.isThinking)?.user.userName

beforeAll(async () => {
  jest.spyOn(console, 'log').mockImplementation(() => {})
  db.getInfoAccount.mockImplementation(async ({ userName }) => ({ data: { id: userName, balance: 100 } }))
  db.logPoker.mockResolvedValue({ data: 1 })
  server = require('./index')
  if (!server.listening) await new Promise((r) => server.once('listening', r))
  port = server.address().port
  for (const n of NAMES) sockets[n] = await connect(tokens[n])
  NAMES.forEach((userName, i) => game.joinTable({ userName, position: i + 1 }))
})

afterAll(async () => {
  Object.values(sockets).forEach((c) => c.socket.disconnect())
  await new Promise((r) => server.close(r))
})

beforeEach(async () => {
  await game.reset()
  game.getData().players.forEach((p) => { p.accBalance = 100; delete p.startBalance })
  game.startGame() // bàn 3 người: người ở nút D đi trước
  // chờ hết event còn trên đường của test trước (ack về sau mọi event đã gửi trước đó)
  await Promise.all(NAMES.map((n) => viaSocket(n, { type: 'CALL', turnId: 'flush' })))
  NAMES.forEach((n) => { sockets[n].states = []; sockets[n].notifications = [] })
})

describe.each(['REST', 'socket'])('player action qua %s', (via) => {
  const act = (name, payload) => send[via](name, payload)

  test('call, raise, check, fold, all-in đều chạy; cả bàn nhận state và âm thanh', async () => {
    const p1 = thinker()
    expect(await act(p1, { type: 'CALL', turnId: table().turnId, actionId: `call-${via}` })).toEqual({ status: 200 })
    expect(seatOf(p1).betBalance).toBe(2)
    await until(() => NAMES.every((n) => sockets[n].states.length === 1 && sockets[n].notifications.length === 1))
    expect(sockets.a.notifications[0]).toMatchObject({ action: 'CALL', userName: p1 })
    expect(sockets.a.states[0].table.turnId).toBe(table().turnId)

    const p2 = thinker()
    expect(await act(p2, { type: 'BET', betBalance: 6 })).toEqual({ status: 200 })
    expect(seatOf(p2)).toMatchObject({ betBalance: 6, action: 'raise' })

    const p3 = thinker()
    expect(await act(p3, { type: 'BET', isAllIn: true })).toEqual({ status: 200 })
    expect(seatOf(p3)).toMatchObject({ betBalance: 100, action: 'all-in' })

    expect(await act(p1, { type: 'FOLD' })).toEqual({ status: 200 })
    expect(seatOf(p1).isFold).toBe(true)
  })

  test('check', async () => {
    await act(thinker(), { type: 'CALL' })
    await act(thinker(), { type: 'CALL' })
    expect(await act(thinker(), { type: 'CHECK' })).toEqual({ status: 200 })
    expect(table().flop).toHaveLength(3)
  })

  test('lỗi validate giống nhau', async () => {
    const p1 = thinker()
    const other = NAMES.find((n) => n !== p1)
    expect(await act(other, { type: 'CALL' })).toEqual({ status: 400, error: 'Chưa tới lượt' })
    expect(await act(p1, { type: 'CHECK' })).toEqual({ status: 400, error: 'Không được check' })
    expect(await act(p1, { type: 'BET', betBalance: 1000 })).toEqual({ status: 400, error: 'Số tiền bet lớn hơn số tiền hiện có' })
    expect(await act(p1, { type: 'BET', betBalance: 'abc' })).toEqual({ status: 400, error: 'Số tiền bet phải là số' })
    expect(await act(p1, { type: 'XXX' })).toEqual({ status: 400, error: 'Không có action nào đc diễn ra' })
    expect(await act(p1, {})).toEqual({ status: 400, error: 'Không có action nào đc diễn ra' })
    expect(thinker()).toBe(p1)
    expect(sockets.a.notifications).toHaveLength(0)
  })

  test('không tin userName / isAuto client gửi', async () => {
    const p1 = thinker()
    const other = NAMES.find((n) => n !== p1)
    expect(await act(other, { type: 'FOLD', userName: p1 })).toEqual({ status: 400, error: 'Chưa tới lượt' })
    expect(await act(p1, { type: 'CALL', isAuto: true })).toEqual({ status: 200 })
    expect(table().actions[0]).toEqual({ user: p1, action: 'call', amount: 2 })
  })

  test('gửi lại cùng actionId: trả kết quả cũ, không thực hiện lần hai', async () => {
    const p1 = thinker()
    const payload = { type: 'CALL', turnId: table().turnId, actionId: `dup-${via}` }
    expect(await act(p1, payload)).toEqual({ status: 200 })
    const after = JSON.stringify(game.getData())
    expect(await act(p1, payload)).toEqual({ status: 200 })
    expect(JSON.stringify(game.getData())).toBe(after)
    expect(table().actions).toHaveLength(1)
  })

  test('action của lượt trước không áp vào lượt sau của cùng người', async () => {
    const p1 = thinker()
    const oldTurn = table().turnId
    await act(p1, { type: 'CALL' })
    await act(thinker(), { type: 'CALL' })
    await act(thinker(), { type: 'BET', betBalance: 10 })
    expect(thinker()).toBe(p1) // lại tới lượt p1, action cũ (id khác) giờ mới đến
    const rs = await act(p1, { type: 'CALL', turnId: oldTurn, actionId: `late-${via}` })
    expect(rs).toEqual({ status: 400, error: 'Lượt này đã qua, thao tác không được áp dụng' })
    expect(seatOf(p1).betBalance).toBe(2)
    expect(thinker()).toBe(p1)
  })

  test('hết giờ server tự fold, action đến sau bị từ chối', async () => {
    const p1 = thinker()
    const { turnId, turnTimer } = table()
    game.handleTurnTimeout(turnTimer.seq)
    const rs = await act(p1, { type: 'CALL', turnId, actionId: `timeout-${via}` })
    expect(rs.error).toMatch('Lượt này đã qua')
    expect(seatOf(p1).isFold).toBe(true)
  })

  test('lỗi bất ngờ trong game trả 500, không làm chết server', async () => {
    jest.spyOn(console, 'error').mockImplementationOnce(() => {})
    const p1 = thinker()
    const spy = jest.spyOn(game, 'playerAction').mockImplementationOnce(() => { throw new Error('boom') })
    expect(await act(p1, { type: 'CALL' })).toEqual({ status: 500, error: 'Internal server error' })
    spy.mockRestore()
    expect(await act(p1, { type: 'CALL' })).toEqual({ status: 200 })
  })
})

describe('giữa hai đường', () => {
  test.each([['socket', 'REST'], ['REST', 'socket']])('gửi %s rồi gửi lại qua %s cùng actionId -> một action', async (first, second) => {
    const p1 = thinker()
    const payload = { type: 'CALL', turnId: table().turnId, actionId: `cross-${first}` }
    const results = await Promise.all([send[first](p1, payload), send[second](p1, payload)])
    expect(results).toEqual([{ status: 200 }, { status: 200 }])
    expect(table().actions).toHaveLength(1)
    await until(() => sockets.a.notifications.length)
    expect(sockets.a.notifications).toHaveLength(1)
  })

  test('actionId trùng của người khác không dùng chung kết quả', async () => {
    const p1 = thinker()
    await viaSocket(p1, { type: 'CALL', actionId: 'same' })
    const waiting = NAMES.find((n) => n !== p1 && n !== thinker())
    expect(await rest(tokens[waiting], { type: 'CALL', actionId: 'same' })).toEqual({ status: 400, error: 'Chưa tới lượt' })
  })

  test('tài khoản "a|x" không action được thay cho "a"', async () => {
    const guest = await connect(tokens['a|x'])
    const rs = await new Promise((r) => guest.socket.emit('playerAction', { type: 'FOLD' }, r))
    expect(rs).toEqual(await rest(tokens['a|x'], { type: 'FOLD' }))
    expect(rs).toEqual({ status: 400, error: 'Bạn đang không trên bàn' })
    guest.socket.disconnect()
  })

  test('REST không có token -> 401; socket gửi payload rác / không ack không làm chết server', async () => {
    expect((await rest(undefined, { type: 'CALL' })).status).toBe(401)
    const { socket } = sockets[thinker()]
    socket.emit('playerAction')
    socket.emit('playerAction', 'rác', 123)
    socket.emit('playerAction', null, 'x')
    expect(await viaSocket(thinker(), null)).toEqual({ status: 400, error: 'Không có action nào đc diễn ra' })
  })

  test('turnId đổi khi hết ván; SHOW của ván cũ không lật bài ở ván sau', async () => {
    const before = table().turnId
    await viaSocket(thinker(), { type: 'FOLD' })
    await viaSocket(thinker(), { type: 'FOLD' })
    expect(table().finish).toBe(true)
    const showId = table().turnId
    expect(showId).not.toBe(before)
    const winner = NAMES.find((n) => !seatOf(n).isFold)
    expect(await viaSocket(winner, { type: 'SHOW', turnId: showId })).toEqual({ status: 200 })
    await game.reset()
    game.startGame()
    const rs = await viaSocket(winner, { type: 'SHOW', turnId: showId })
    expect(rs.error).toMatch('Lượt này đã qua')
  })

  test('tắt timer vẫn có turnId', async () => {
    await game.reset()
    game.updateSetting({ smallBlind: 1, turnTimerEnabled: false })
    game.startGame()
    expect(table().turnTimer).toBeUndefined()
    expect(table().turnId).toBeTruthy()
    game.updateSetting({ smallBlind: 1, turnTimerEnabled: true })
  })
})
