// Dựng 1 bàn mock để xem turn timer chạy trên server LOCAL.
//
// CHỈ dùng với server local + DB local (docker), KHÔNG chạy vào server/DB thật:
// script đăng ký user, nạp tiền và chơi ván (ghi poker_log/game_log) vào DB của server.
//
//   API=http://localhost:7001 TIMER_SEC=10 node scripts/mock-table.js
//
// - Đăng ký (hoặc đăng nhập) user `huy` / 123456 và 3 bot: bot_an, bot_binh, bot_chi.
// - `huy` vào phòng trước nên làm dealer; ngồi ghế 1, bot ngồi ghế 3/5/7, mỗi người 200.
// - Setting: bật timer TIMER_SEC giây/lượt; tự bắt đầu ván, hết ván thì tự reset + chia ván mới.
// - Bot tới lượt: ~50% cố tình để hết giờ (server tự FOLD/CHECK), còn lại tự CHECK/CALL sau 2-4s.
// - Người dùng mở UI, đăng nhập `huy` để xem; tới lượt huy mà không bấm thì server cũng tự action.
const { io } = require('socket.io-client')

const API = process.env.API || 'http://localhost:7001'
const TIMER_SEC = +process.env.TIMER_SEC || 10
const PASSWORD = process.env.MOCK_PASSWORD || '123456'
const HUMAN = process.env.MOCK_USER || 'huy'
const BOTS = ['bot_an', 'bot_binh', 'bot_chi']
const SEATS = { [HUMAN]: 1, bot_an: 3, bot_binh: 5, bot_chi: 7 }
const BALANCE = 200

if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(API)) {
  console.error(`Từ chối chạy: API=${API} không phải server local.`)
  process.exit(1)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const post = async (path, body, token) => {
  const res = await fetch(`${API}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { token } : {}) },
    body: JSON.stringify(body || {}),
  })
  const text = await res.text()
  let json
  try { json = JSON.parse(text) } catch (e) { json = { raw: text } }
  return { status: res.status, ...json }
}

const getToken = async (userName) => {
  let rs = await post('/login', { userName, password: PASSWORD })
  if (!rs.token) rs = await post('/register', { userName, password: PASSWORD })
  if (!rs.token) throw new Error(`Không lấy được token cho ${userName}: ${JSON.stringify(rs)}`)
  return rs.token
}

const connect = (userName, token) => new Promise((resolve) => {
  const socket = io(API, { query: { token }, transports: ['websocket'] })
  const client = { userName, token, socket, state: null }
  socket.on('data', (d) => { client.state = d; onState(client) })
  socket.once('data', () => resolve(client))
})

const clients = {}
let human
let looping = false

const myPosition = (state, userName) => Object.values(state.position || {}).find((p) => p?.user?.userName === userName)

// bot: mỗi lượt (theo seq của turnTimer) chỉ quyết định 1 lần
const decided = new Set()
const onState = (client) => {
  if (!BOTS.includes(client.userName)) return
  const state = client.state
  const timer = state?.table?.turnTimer
  if (!timer || timer.userName !== client.userName || decided.has(timer.seq)) return
  decided.add(timer.seq)
  if (Math.random() < 0.5) {
    console.log(`[${client.userName}] lượt #${timer.seq}: để hết giờ (${timer.timeoutSec}s)`)
    return
  }
  const delay = 2000 + Math.random() * 2000
  setTimeout(async () => {
    const s = client.state
    if (s?.table?.turnTimer?.seq !== timer.seq) return
    const me = myPosition(s, client.userName)
    const type = (me?.betBalance || 0) < (s.table.currentBet || 0) ? 'CALL' : 'CHECK'
    const rs = await post('/player/action', { type }, client.token)
    console.log(`[${client.userName}] lượt #${timer.seq}: ${type}${rs.error ? ' lỗi ' + rs.error : ''}`)
  }, delay)
}

// dealer (huy) tự chia ván mới khi ván trước xong
const dealerLoop = async () => {
  if (looping) return
  looping = true
  for (;;) {
    const s = human.state
    if (s?.table?.finish) {
      await sleep(5000)
      await post('/game/reset', {}, human.token)
      await topUp()
      await sleep(1000)
      const rs = await post('/game/start', {}, human.token)
      console.log(`[dealer] ván mới${rs.error ? ' lỗi ' + rs.error : ''}`)
    } else if (s && !s.table?.start) {
      await topUp()
      const rs = await post('/game/start', {}, human.token)
      console.log(`[dealer] bắt đầu ván${rs.error ? ' lỗi ' + rs.error : ''}`)
      await sleep(1000)
    }
    await sleep(1000)
  }
}

// nạp lại cho ai hết tiền để ván sau vẫn đủ người (chỉ DB local)
const topUp = async () => {
  const players = human.state?.players || []
  for (const p of players) {
    if (SEATS[p.userName] && !(p.accBalance > 0)) {
      await post('/game/updateProfile', { userName: p.userName, accBalance: BALANCE }, human.token)
    }
  }
}

const main = async () => {
  const humanToken = await getToken(HUMAN)
  human = await connect(HUMAN, humanToken)
  clients[HUMAN] = human
  if (human.state.dealer !== HUMAN) {
    console.warn(`Dealer hiện tại là ${human.state.dealer}, không phải ${HUMAN}; restart server local rồi chạy lại script.`)
  }
  for (const bot of BOTS) {
    clients[bot] = await connect(bot, await getToken(bot))
  }
  await sleep(500)

  // reset ván dở (nếu có) để setting timer áp dụng cho ván mới
  if (human.state.table?.start) await post('/game/reset', {}, humanToken)

  const smallBlind = human.state.setting?.smallBlind || 1
  console.log('updateSetting', await post('/game/updateSetting', { smallBlind, turnTimerEnabled: true, turnTimeoutSec: TIMER_SEC }, humanToken))

  for (const userName of [HUMAN, ...BOTS]) {
    await post('/game/updateProfile', { userName, accBalance: BALANCE }, humanToken)
    const pos = myPosition(human.state, userName)
    if (!pos) {
      const rs = await post('/game/joinTable', { userName, position: SEATS[userName] }, clients[userName].token)
      if (rs.error) console.log(`joinTable ${userName}:`, rs.error)
    }
  }
  await sleep(500)
  console.log(`Bàn mock sẵn sàng: timer ${TIMER_SEC}s. Mở UI và đăng nhập ${HUMAN}/${PASSWORD}.`)
  dealerLoop()
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
