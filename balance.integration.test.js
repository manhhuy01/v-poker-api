// Server thật + Postgres thật ở local, đi qua một proxy TCP để giả lập DB chậm / chết / đứt
// kết nối. Chỉ chạy khi có TEST_DATABASE_URL (DB trống, sẽ bị xoá dữ liệu):
//   TEST_DATABASE_URL='postgres://user@127.0.0.1:5432/test' yarn test balance.integration
const net = require('net')
const http = require('http')
const fs = require('fs')
const path = require('path')
const { Pool } = require('pg')
const { io } = require('socket.io-client')

const TEST_URL = process.env.TEST_DATABASE_URL
const target = TEST_URL && new URL(TEST_URL)
if (target && !['127.0.0.1', 'localhost'].includes(target.hostname)) {
  throw new Error('TEST_DATABASE_URL phải là DB local')
}
const suite = TEST_URL ? describe : describe.skip

suite('số dư và report với Postgres thật', () => {
  // mode: ok | down | slow | dropBeforeCommit | dropAfterCommit (đứt rồi DB chạy lại bình thường)
  // | loseCommit (đứt ngay sau COMMIT rồi DB chết hẳn)
  let mode = 'ok'
  let pipes = new Set()
  let proxy, sql, server, port
  const tokens = {}
  const states = {}
  const sockets = []

  const setMode = (next) => {
    mode = next
    if (next === 'down') pipes.forEach((kill) => kill())
  }

  const startProxy = () => new Promise((resolve) => {
    proxy = net.createServer((client) => {
      const kill = () => { client.destroy(); upstream.destroy(); pipes.delete(kill) }
      const upstream = net.connect(+target.port || 5432, target.hostname)
      pipes.add(kill)
      if (mode === 'down') return kill()
      client.on('error', kill).on('close', kill)
      upstream.on('error', kill).on('close', kill)
      upstream.on('data', (d) => client.write(d))
      client.on('data', (d) => {
        const isCommit = d.includes('COMMIT\0')
        if (isCommit && mode === 'dropBeforeCommit') { mode = 'ok'; return kill() }
        if (isCommit && (mode === 'dropAfterCommit' || mode === 'loseCommit')) {
          const lost = mode === 'loseCommit'
          mode = lost ? 'down' : 'ok'
          upstream.removeAllListeners('data')
          upstream.once('data', () => (lost ? pipes.forEach((k) => k()) : kill()))
          return upstream.write(d)
        }
        if (mode === 'slow') return setTimeout(() => upstream.writable && upstream.write(d), 60)
        upstream.write(d)
      })
    }).listen(0, '127.0.0.1', () => resolve(proxy.address().port))
  })

  const request = (method, url, body, token) => new Promise((resolve, reject) => {
    const req = http.request({ port, path: url, method, headers: { 'content-type': 'application/json', ...(token ? { token } : {}) } }, (res) => {
      let text = ''
      res.on('data', (c) => { text += c })
      res.on('end', () => {
        let json = {}
        try { json = JSON.parse(text) } catch (e) { /* sendStatus trả text */ }
        resolve({ status: res.statusCode, ...json })
      })
    })
    req.on('error', reject)
    req.end(body && JSON.stringify(body))
  })
  const post = (url, body = {}, who = 'a') => request('POST', url, body, tokens[who])
  const until = async (check, ms = 5000) => {
    const end = Date.now() + ms
    while (!check()) {
      if (Date.now() > end) throw new Error('until: quá thời gian chờ')
      await new Promise((r) => setTimeout(r, 10))
    }
  }
  const connect = async (who) => {
    const socket = io(`http://localhost:${port}`, { query: { token: tokens[who] }, transports: ['websocket'], forceNew: true, reconnectionDelay: 50, reconnectionDelayMax: 100 })
    sockets.push(socket)
    socket.on('data', (d) => { states[who] = d })
    await until(() => states[who])
    return socket
  }

  const rows = async (text) => (await sql.query(text)).rows
  const dbBalances = async () => Object.fromEntries((await rows('SELECT username, balance FROM accounts')).map((r) => [r.username, +r.balance]))
  // số dư client nhìn thấy qua socket
  const seenBalances = () => Object.fromEntries(states.a.players.map((p) => [p.userName, p.accBalance]))
  const count = async (table) => +(await rows(`SELECT count(*) FROM ${table}`))[0].count
  const report = async () => (await request('GET', '/report/summary', undefined, tokens.a)).data
  const settle = () => new Promise((r) => setTimeout(r, 150))

  // Một ván: người tới lượt fold ngay. Trả số dư đúng sau ván.
  const playHand = async () => {
    expect((await post('/game/start')).status).toBe(200)
    await until(() => states.a.table.start)
    const loser = Object.values(states.a.position).find((p) => p.isThinking).user.userName
    expect((await post('/player/action', { type: 'FOLD' }, loser)).status).toBe(200)
    await until(() => states.a.table.finish)
    return Object.fromEntries(Object.values(states.a.position).filter((p) => p.user)
      .map((p) => [p.user.userName, p.user.accBalance + p.winBalance + p.betBalance]))
  }

  beforeAll(async () => {
    ;['log', 'error'].forEach((m) => jest.spyOn(console, m).mockImplementation(() => {}))
    sql = new Pool({ connectionString: TEST_URL })
    await sql.query('DROP TABLE IF EXISTS accounts, transaction_log, game_log, poker_log')
    await sql.query(fs.readFileSync(path.join(__dirname, 'scripts/init_db.sql'), 'utf8'))
    const proxied = new URL(TEST_URL)
    proxied.port = await startProxy()
    proxied.searchParams.set('sslmode', 'disable')
    process.env.DATABASE_URL = proxied.href
    process.env.PORT = '0'
    server = require('./index')
    if (!server.listening) await new Promise((r) => server.once('listening', r))
    port = server.address().port
    for (const who of ['a', 'b', 'late']) tokens[who] = (await request('POST', '/register', { userName: who, password: 'pw' })).token
    for (const who of ['a', 'b']) await connect(who)
    for (const [i, who] of ['a', 'b'].entries()) expect((await post('/game/joinTable', { userName: who, position: i + 1 }, who)).status).toBe(200)
  })

  afterAll(async () => {
    sockets.forEach((s) => s.disconnect())
    await new Promise((r) => server.close(r))
    await require('./db').pool.end()
    pipes.forEach((kill) => kill())
    await new Promise((r) => proxy.close(r))
    await sql.end()
  })

  beforeEach(async () => {
    setMode('ok')
    await post('/game/reset')
    expect((await post('/game/resetBalanceAllPlayers')).status).toBe(200)
    await sql.query('TRUNCATE transaction_log, game_log, poker_log')
    for (const who of ['a', 'b']) expect((await post('/game/updateProfile', { userName: who, accBalance: 100 })).status).toBe(200)
    await settle()
  })

  const expectSaved = async (expected, hands = 1) => {
    await settle()
    expect(await dbBalances()).toMatchObject(expected)
    expect(seenBalances()).toMatchObject(expected)
    expect(await count('poker_log')).toBe(hands)
    expect(await count('game_log')).toBe(hands * 2)
    const summary = await report()
    expect(summary.map((r) => [r.username, +r.totalDeposit, +r.currentBalance, +r.totalGame])).toEqual(
      ['a', 'b'].map((who) => [who, 100, expected[who], hands])
    )
  }

  test('dọn ván khi DB chậm: trả lời xong là DB và report đã đúng', async () => {
    const expected = await playHand()
    setMode('slow')
    expect((await post('/game/reset')).status).toBe(200)
    expect(await dbBalances()).toMatchObject(expected)
    expect(await count('game_log')).toBe(2)
    setMode('ok')
    await expectSaved(expected)
  })

  test.each(['down', 'dropBeforeCommit'])('dọn ván khi DB lỗi (%s): báo lỗi, không ghi nửa chừng, bấm lại thì đúng', async (failure) => {
    const expected = await playHand()
    setMode(failure)
    const rs = await post('/game/reset')
    expect(rs.status).toBe(500)
    expect(rs.error).toEqual(expect.any(String))
    expect(await dbBalances()).toMatchObject({ a: 100, b: 100 })
    expect([await count('poker_log'), await count('game_log')]).toEqual([0, 0])
    expect(states.a.table.finish).toBe(true)
    setMode('ok')
    expect((await post('/game/reset')).status).toBe(200)
    await expectSaved(expected)
  })

  test('một câu ghi bị DB từ chối: cả ván không ghi gì', async () => {
    const expected = await playHand()
    await sql.query("ALTER TABLE game_log ADD CONSTRAINT boom CHECK (type <> 'win') NOT VALID")
    try {
      expect((await post('/game/reset')).status).toBe(500)
      expect(await dbBalances()).toMatchObject({ a: 100, b: 100 })
      expect([await count('poker_log'), await count('game_log')]).toEqual([0, 0])
    } finally {
      await sql.query('ALTER TABLE game_log DROP CONSTRAINT boom')
    }
    expect((await post('/game/reset')).status).toBe(200)
    await expectSaved(expected)
  })

  test('đứt kết nối ngay sau COMMIT: nhận ra là đã ghi, không ghi lần hai', async () => {
    const expected = await playHand()
    setMode('dropAfterCommit')
    expect((await post('/game/reset')).status).toBe(200)
    await expectSaved(expected)
  })

  test('đứt ngay sau COMMIT rồi DB chết: bấm lại khi DB sống thì không ghi lần hai', async () => {
    const expected = await playHand()
    setMode('loseCommit')
    expect((await post('/game/reset')).status).toBe(500)
    setMode('ok')
    expect((await post('/game/reset')).status).toBe(200)
    await expectSaved(expected)
  }, 15000)

  test('bấm dọn ván ba lần liền: chỉ ghi một ván', async () => {
    const expected = await playHand()
    setMode('slow')
    const all = await Promise.all([post('/game/reset'), post('/game/reset'), post('/game/reset')])
    expect(all.map((r) => r.status)).toEqual([200, 200, 200])
    setMode('ok')
    await expectSaved(expected)
  })

  test('reset số dư ngay khi ván trước đang lưu: mọi số dư về 0, log ván không lọt sang kỳ mới', async () => {
    const expected = await playHand()
    setMode('slow')
    const saving = post('/game/reset')
    await new Promise((r) => setTimeout(r, 30))
    const reset = post('/game/resetBalanceAllPlayers')
    expect((await saving).status).toBe(200)
    expect((await reset).status).toBe(200)
    setMode('ok')
    await settle()
    expect(await dbBalances()).toMatchObject({ a: 0, b: 0 })
    expect(seenBalances()).toMatchObject({ a: 0, b: 0 })
    const withdraws = await rows("SELECT a.username, t.amount FROM transaction_log t JOIN accounts a ON a.id = t.user_id WHERE t.type = 'withdraw' AND t.amount > 0")
    expect(Object.fromEntries(withdraws.map((r) => [r.username, +r.amount]))).toEqual(expected)
    expect(await report()).toEqual([])
  })

  test('sau reset số dư, bấm dọn bàn rồi chơi kỳ mới: report chỉ tính kỳ mới', async () => {
    await playHand()
    await post('/game/reset')
    expect((await post('/game/resetBalanceAllPlayers')).status).toBe(200)
    expect((await post('/game/reset')).status).toBe(200)
    await settle()
    expect(seenBalances()).toMatchObject({ a: 0, b: 0 })
    for (const who of ['a', 'b']) await post('/game/updateProfile', { userName: who, accBalance: 100 })
    const expected = await playHand()
    expect((await post('/game/reset')).status).toBe(200)
    await settle()
    expect(await dbBalances()).toMatchObject(expected)
    expect(seenBalances()).toMatchObject(expected)
    expect((await report()).map((r) => [r.username, +r.totalDeposit, +r.currentBalance, +r.totalGame])).toEqual(
      ['a', 'b'].map((who) => [who, 100, expected[who], 1])
    )
  })

  test.each(['down', 'dropBeforeCommit'])('reset số dư khi DB lỗi (%s): báo lỗi, không ai bị đổi', async (failure) => {
    setMode(failure)
    expect((await post('/game/resetBalanceAllPlayers')).status).toBe(500)
    await settle()
    expect(await dbBalances()).toMatchObject({ a: 100, b: 100 })
    expect(seenBalances()).toMatchObject({ a: 100, b: 100 })
    expect((await rows('SELECT 1 FROM transaction_log WHERE balance_after = 0 AND amount > 0')).length).toBe(0)
    setMode('ok')
    expect((await post('/game/resetBalanceAllPlayers')).status).toBe(200)
    await settle()
    expect(await dbBalances()).toMatchObject({ a: 0, b: 0 })
  })

  test('đang có ván: từ chối reset số dư, ván chơi tiếp bình thường', async () => {
    const expected = await playHand()
    const rs = await post('/game/resetBalanceAllPlayers')
    expect(rs).toMatchObject({ status: 400, error: expect.stringContaining('Thu dọn') })
    expect((await post('/game/reset')).status).toBe(200)
    await expectSaved(expected)
  })

  test('DB giết kết nối khi đang ghi: server không sập', async () => {
    const expected = await playHand()
    const locker = await sql.connect()
    await locker.query('BEGIN')
    await locker.query('LOCK accounts')
    const resetting = post('/game/reset')
    await new Promise((r) => setTimeout(r, 100))
    await locker.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()")
    await locker.query('COMMIT')
    locker.release()
    expect((await resetting).status).toBe(500)
    expect((await request('GET', '/')).status).toBe(200)
    expect((await post('/game/reset')).status).toBe(200)
    await expectSaved(expected)
  })

  describe("loại log 'set' trong transaction_log", () => {
    const runFile = async (name) => sql.query(fs.readFileSync(path.join(__dirname, 'scripts/migrations', name), 'utf8'))
    const MIGRATION = '2026-12-22_transaction_log_type_set'
    const setRows = () => rows("SELECT amount, balance_after FROM transaction_log WHERE type = 'set'")
    const setBalance = async (accBalance) => (await post('/game/updateProfile', { userName: 'a', accBalance })).status

    afterAll(() => runFile(`${MIGRATION}.sql`))

    test('ràng buộc cũ: chỉ lỗi khi đặt đúng số đang có (khác 0), các thao tác khác vẫn chạy', async () => {
      await runFile(`${MIGRATION}.rollback.sql`)
      expect(await setBalance(100)).toBe(500)
      expect(await dbBalances()).toMatchObject({ a: 100 })
      expect(await setBalance(120)).toBe(200)
      expect(await setBalance(0)).toBe(200)
      expect(await setBalance(0)).toBe(200) // 0 -> 0 ghi withdraw 0
      expect((await post('/game/resetBalanceAllPlayers')).status).toBe(200)
      expect((await post('/game/resetBalanceAllPlayers')).status).toBe(200) // mọi người đang ở 0
      for (const who of ['a', 'b']) expect((await post('/game/updateProfile', { userName: who, accBalance: 100 })).status).toBe(200)
      expect((await post('/game/joinTable', { userName: 'a', position: 3 })).status).toBe(200)
      expect((await post('/game/joinTable', { userName: 'a', position: 1 })).status).toBe(200)
      const expected = await playHand()
      expect((await post('/game/reset')).status).toBe(200)
      await settle()
      expect(await dbBalances()).toMatchObject(expected)
    })

    test('sau migration (chạy lại nhiều lần): ghi được, report không đổi', async () => {
      await runFile(`${MIGRATION}.rollback.sql`)
      const expected = await playHand()
      expect((await post('/game/reset')).status).toBe(200)
      const before = await report()
      for (let i = 0; i < 2; i++) await runFile(`${MIGRATION}.sql`)
      expect(await setBalance(expected.a)).toBe(200)
      expect((await setRows()).map((r) => [+r.amount, +r.balance_after])).toEqual([[0, expected.a]])
      expect(await report()).toEqual(before)
      await expectSaved(expected)

      // quay lui giữ dòng đã ghi, chỉ chặn dòng mới
      for (let i = 0; i < 2; i++) await runFile(`${MIGRATION}.rollback.sql`)
      expect(await setRows()).toHaveLength(1)
      expect(await setBalance(expected.a)).toBe(500)
      await expect(sql.query("INSERT INTO transaction_log (user_id, amount, type) VALUES (1, 0, 'khac')")).rejects.toMatchObject({ code: '23514' })
      await runFile(`${MIGRATION}.sql`)
      expect(await setBalance(expected.a)).toBe(200)
      expect(await report()).toEqual(before)
    })
  })

  test('người vào phòng lúc DB lỗi: tự kết nối lại, không bị ghi đè số dư', async () => {
    await sql.query("UPDATE accounts SET balance = 77 WHERE username = 'late'")
    setMode('down')
    const joining = connect('late')
    await settle()
    expect(states.late).toBeUndefined()
    setMode('ok')
    await joining
    expect(states.late.players.find((p) => p.userName === 'late').accBalance).toBe(77)
  })
})
