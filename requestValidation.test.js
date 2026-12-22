// Server thật (index.js) + socket.io-client thật, chỉ giả lập DB: request/payload thiếu hoặc
// sai kiểu chỉ bị từ chối, server vẫn chạy.
jest.mock('./db')
process.env.PORT = '0'

const http = require('http')
const { io } = require('socket.io-client')
const db = require('./db')
const game = require('./game')
const { createToken, decryptToken } = require('./tokenCache')

let server
let port
const sockets = []

const request = (method, path, body, token) => new Promise((resolve, reject) => {
  const req = http.request({
    port, path, method,
    headers: { 'content-type': 'application/json', ...(token ? { token } : {}) },
  }, (res) => {
    let text = ''
    res.on('data', (c) => { text += c })
    res.on('end', () => {
      let json = {}
      try { json = JSON.parse(text) } catch (e) { /* sendStatus trả text */ }
      resolve({ status: res.statusCode, body: json })
    })
  })
  req.on('error', reject)
  req.end(body === undefined ? undefined : JSON.stringify(body))
})
const post = (path, body, token) => request('POST', path, body, token)

const connect = (userName) => new Promise((resolve) => {
  const socket = io(`http://localhost:${port}`, { query: { token: createToken(userName) }, transports: ['websocket'], forceNew: true, reconnection: false })
  sockets.push(socket)
  const client = { socket, chats: [], charms: [] }
  socket.on('chat', (d) => { client.chats.push(d); resolve(client) })
  socket.on('charm', (d) => client.charms.push(d))
  socket.on('data', (d) => { client.state = d })
})

// ack của playerAction về sau mọi event gửi trước đó trên cùng socket
const flush = (client) => new Promise((resolve) => client.socket.emit('playerAction', {}, resolve))

beforeAll(async () => {
  jest.spyOn(console, 'log').mockImplementation(() => {})
  jest.spyOn(console, 'error').mockImplementation(() => {})
  db.getInfoAccount.mockImplementation(async ({ userName }) => ({ data: { id: userName, balance: 100 } }))
  server = require('./index')
  if (!server.listening) await new Promise((r) => server.once('listening', r))
  port = server.address().port
})

afterAll(async () => {
  sockets.forEach((s) => s.disconnect())
  await new Promise((r) => server.close(r))
})

beforeEach(() => {
  db.createUser.mockReset().mockResolvedValue({ error: null })
  db.getUser.mockReset()
})

describe('đăng ký', () => {
  test.each([['alice'], ['player01'], ['a,b'], ['x'.repeat(32)]])('nhận tên %s, token đúng người', async (userName) => {
    const rs = await post('/register', { userName, password: 'pw' })
    expect(rs.status).toBe(200)
    expect(decryptToken(rs.body.token)).toBe(userName)
    expect(db.createUser).toHaveBeenCalledWith({ userName, password: 'pw' })
  })

  test.each([
    ['ký tự ngoài danh sách', 'a|b'], ['chữ hoa', 'Alice'], ['khoảng trắng', 'a b'], ['xuống dòng', 'alice\n'],
    ['quá dài', 'x'.repeat(33)], ['mảng', ['alice']], ['object', { a: 1 }], ['số', 5], ['rỗng', ''], ['thiếu', undefined],
  ])('từ chối tên: %s', async (_, userName) => {
    expect((await post('/register', { userName, password: 'pw' })).status).toBe(400)
    expect(db.createUser).not.toHaveBeenCalled()
  })

  test.each([[''], [123], [['pw']], [undefined]])('từ chối mật khẩu %p', async (password) => {
    expect((await post('/register', { userName: 'alice', password })).status).toBe(400)
    expect(db.createUser).not.toHaveBeenCalled()
  })

  test('tên đã tồn tại vẫn báo như cũ', async () => {
    db.createUser.mockResolvedValue({ error: { code: '23505' } })
    const rs = await post('/register', { userName: 'alice', password: 'pw' })
    expect(rs).toEqual({ status: 400, body: { error: 'Username đã tồn tại' } })
  })
})

describe('đăng nhập', () => {
  test('tạo token mới, không áp luật ký tự cho tài khoản cũ', async () => {
    db.getUser.mockResolvedValue({ error: null, data: { userName: 'Tên Cũ' } })
    const rs = await post('/login', { userName: 'Tên Cũ', password: 'pw' })
    expect(rs.status).toBe(200)
    expect(decryptToken(rs.body.token)).toBe('Tên Cũ')
  })

  test('sai mật khẩu thì không có token', async () => {
    db.getUser.mockResolvedValue({ error: 'Password sai rồi' })
    expect(await post('/login', { userName: 'alice', password: 'x' })).toEqual({ status: 404, body: { error: 'Password sai rồi' } })
  })

  test('DB không kết nối được: trả 500, server vẫn chạy', async () => {
    db.getUser.mockRejectedValue(new Error('no db'))
    expect((await post('/login', { userName: 'alice', password: 'x' })).status).toBe(500)
    expect((await request('GET', '/')).status).toBe(200)
  })
})

test.each([['/game/updateProfile'], ['/game/removeFromTable']])('%s không có token: 401, server vẫn chạy', async (path) => {
  expect((await post(path, { userName: 'alice', accBalance: 1 })).status).toBe(401)
  expect((await post(path, {}, 'sai')).status).toBe(401)
  expect((await request('GET', '/')).status).toBe(200)
})

test('người chơi vẫn tự đặt được số dư của mình', async () => {
  await connect('dealer')
  const me = await connect('me')
  db.setBalanceWithLog.mockResolvedValue({ error: null })
  expect((await post('/game/updateProfile', { userName: 'me', accBalance: 70 }, createToken('me'))).status).toBe(200)
  await flush(me)
  expect(me.state.players.find((p) => p.userName === 'me').accBalance).toBe(70)
  expect((await post('/game/updateProfile', { userName: 'dealer', accBalance: 70 }, createToken('me'))).status).toBe(401)
})

test('payload socket thiếu hoặc sai kiểu bị bỏ qua, payload đúng vẫn chạy', async () => {
  const client = await connect('chatter')
  const before = client.chats.length
  for (const event of ['sendMessage', 'sendCharm', 'playerAction']) {
    client.socket.emit(event)
    for (const payload of [null, 1, 'x', [], {}, { message: { a: 1 }, userName: 'chatter' }]) client.socket.emit(event, payload)
  }
  await flush(client)
  expect(client.chats.length).toBe(before)

  client.socket.emit('sendMessage', { message: 'hi', userName: 'chatter' })
  client.socket.emit('sendCharm', { type: 'clover' })
  await flush(client)
  expect(client.chats[client.chats.length - 1].messages.slice(-1)).toEqual([{ message: 'hi', userName: 'chatter' }])
  expect(client.charms).toHaveLength(1)
})

test('socket dùng nguyên tên trong token', async () => {
  const client = await connect('a|b')
  expect(client.state.players.map((p) => p.userName)).toContain('a|b')
  expect(client.state.players.map((p) => p.userName)).not.toContain('a')
  expect(game.getAllPlayers().map((p) => p.userName)).not.toContain('a')
})
