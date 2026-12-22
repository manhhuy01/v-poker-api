const PORT = process.env.PORT || 7001;

const express = require('express');
const cookieParser = require('cookie-parser')

const app = express();

const asyncHandler = require('./asyncHandler')
const auth = require('./auth')
const game = require('./game')
const notification = require('./notification')
const report = require('./report')
const recap = require('./recap')

const cors = require('cors');
const socket = require('./socket');
const { runPlayerAction } = require('./playerAction');
const { corsOptions } = require('./corsConfig');


app.use(cookieParser())
app.use(express.json());
app.use(cors(corsOptions));
app.options('*', cors(corsOptions))


const http = require('http').createServer(app);
socket.init(http);




app.get('/', (req, res) => res.send('hello'));
app.post('/register', asyncHandler(auth.register))
app.post('/login', asyncHandler(auth.login))
app.get('/acc/info', auth.decryptToken, asyncHandler(auth.getInfo))
app.get('/report/summary', auth.decryptToken, asyncHandler(report.getSummaryReport))
app.get('/report/game-logs/:userId', auth.decryptToken, asyncHandler(report.getUserGameLogs))
app.get('/report/game/:pokerLogId', auth.decryptToken, asyncHandler(report.getPokerLog))
// Các route này đọc req.user của người gọi nên bắt buộc đăng nhập.
app.post(['/game/updateProfile', '/game/removeFromTable'], auth.decryptToken, auth.requireUser)
// Recap 2026: công khai, không cần token (ai có link cũng xem được).
app.get('/recap/2026/users', recap.getUsers)
app.get('/recap/2026/user/:userName', recap.getUser)
app.get('/recap/2026/table', recap.getTable)
app.post('/game/updateSetting', auth.decryptToken, game.authDealer, (req, res) => {
  if (!req?.user?.isDealer) {
    return res.sendStatus(401);
  }
  if (!req.body.smallBlind) {
    return res.sendStatus(400)
  }
  const { turnTimeoutSec } = req.body;
  if (turnTimeoutSec !== undefined && (Number.isNaN(+turnTimeoutSec) || +turnTimeoutSec < 5 || +turnTimeoutSec > 300)) {
    return res.status(400).send({ error: 'Số giây mỗi lượt phải từ 5 đến 300' })
  }
  game.updateSetting(req.body)
  socket.updateGame(req.user.userName);
  return res.send({})
})

app.post('/game/updateProfile', auth.decryptToken, game.authDealer, asyncHandler(async (req, res, next) => {
  if (!req?.user?.isDealer && req.user.userName !== req.body.userName) {
    return res.sendStatus(401);
  }
  if (!req.body.userName || Number.isNaN(+req.body.accBalance) || req.body.accBalance < 0) {
    return res.sendStatus(400)
  }
  const rs = await game.updateProfile(req.body)
  if (rs?.error) {
    return res.status(rs.status).send({ error: rs.error })
  }
  socket.updateAllPlayer();
  res.send({})
  next();
}))

app.post('/game/resetBalanceAllPlayers', auth.decryptToken, game.authDealer, asyncHandler(async (req, res) => {
  if (!req?.user?.isDealer) {
    return res.sendStatus(401);
  }
  const rs = await game.resetBalanceAllPlayers();
  if (rs?.error) {
    return res.status(rs.status).send({ error: rs.error })
  }
  socket.updateAllPlayer();
  res.send({})
}))

app.post('/game/joinTable', auth.decryptToken, asyncHandler(async (req, res) => {
  if (!req.body.userName || Number.isNaN(+req.body.position) || req.body.position < 0) {
    return res.sendStatus(400)
  }
  let rs = await game.joinTable(req.body)
  socket.updateAllPlayer();

  if (rs.error) res.status(rs.status || 400)
  return res.send({ error: rs.error })
}))

app.post('/game/removeFromTable', auth.decryptToken, game.authDealer, asyncHandler(async (req, res) => {
  if (!req?.user?.isDealer && req.user.userName !== req.body.userName) {
    return res.sendStatus(401);
  }
  if (!req.body.userName) {
    return res.sendStatus(400)
  }
  let rs = await game.removeFromTable(req.body)
  socket.updateAllPlayer();
  if (rs.error) res.status(rs.status || 400)
  return res.send({ error: rs.error })
}))

app.post('/game/transferDealerRole', auth.decryptToken, game.authDealer, (req, res) => {
  if (!req?.user?.isDealer) {
    return res.sendStatus(401);
  }
  if (!req.body.userName) {
    return res.sendStatus(400)
  }
  let rs = game.transferDealerRole(req.body)
  socket.updateAllPlayer();
  if (rs.error) res.status(400)
  return res.send({ error: rs.error })
})

app.post('/game/setDealerPosition', auth.decryptToken, game.authDealer, (req, res) => {
  if (!req?.user?.isDealer) {
    return res.sendStatus(401);
  }
  if (!req.body.userName) {
    return res.sendStatus(400)
  }
  let rs = game.setDealerPosition(req.body)
  socket.updateAllPlayer();
  if (rs.error) res.status(400)
  return res.send({ error: rs.error })
})

app.post('/game/start', auth.decryptToken, game.authDealer, asyncHandler(async (req, res) => {
  if (!req?.user?.isDealer) {
    return res.sendStatus(401);
  }
  // chờ các lần ghi số dư đang chạy xong rồi mới chốt số dư đầu ván
  let rs = await game.runExclusive(() => game.startGame())
  socket.updateAllPlayer();
  if (rs.error) res.status(rs.status || 400)
  return res.send({ error: rs.error })
}))

app.post('/game/shuffleCards', auth.decryptToken, game.authDealer, (req, res, next) => {
  if (!req?.user?.isDealer) {
    return res.sendStatus(401);
  }
  let rs = game.shuffleCards()
  // tạm thời xào bài chưa cần thông báo chơi players
  // socket.updateAllPlayer();
  if (rs.error) {
    res.status(400)
    return res.send({ error: rs.error })
  }

  res.send({})
  next();
  
})

app.post('/game/preFlop', auth.decryptToken, game.authDealer, (req, res) => {
  if (!req?.user?.isDealer) {
    return res.sendStatus(401);
  }
  let rs = game.preFlop()
  socket.updateAllPlayer();
  if (rs.error) res.status(400)
  return res.send({ error: rs.error })
})

// Cùng xử lý với event socket 'playerAction' (socket.js); giữ lại cho client cũ, cho lúc
// client chuyển về REST và làm đường dự phòng khi socket không phản hồi.
app.post('/player/action', auth.decryptToken, (req, res) => {
  if (!req?.user) {
    return res.sendStatus(401);
  }
  const rs = runPlayerAction({ userName: req.user.userName, payload: req.body })
  socket.publishPlayerAction(rs);
  return res.status(rs.status).send(rs.body)
})

app.post('/game/reset', auth.decryptToken, game.authDealer, asyncHandler(async (req, res) => {
  if (!req?.user?.isDealer) {
    return res.sendStatus(401);
  }
  const rs = await game.reset()
  if (rs.error) {
    return res.status(rs.status).send({ error: rs.error })
  }
  socket.updateAllPlayer();
  return res.send({})
}))

app.post('/game/fold', auth.decryptToken, game.authDealer, (req, res) => {
  if (!req?.user?.isDealer) {
    return res.sendStatus(401);
  }
  let rs = game.playerAction({ type: 'FOLD', userName: req.body.userName })
  socket.updateAllPlayer();
  if (rs.error) res.status(400)
  return res.send({ error: rs.error })
})

app.post('/game/showAllCards', auth.decryptToken, game.authDealer, (req, res) => {
  if (!req?.user?.isDealer) {
    return res.sendStatus(401);
  }
  let rs = game.showAllCards();
  socket.updateAllPlayer();
  if (rs.error) res.status(400)
  return res.send({ error: rs.error })
})

app.post('/player/tip', auth.decryptToken, asyncHandler(async (req, res, next) => {
  if (!req?.user) {
    return res.sendStatus(401);
  }
  let rs = await game.runExclusive(() => game.playerTip({ ...req.body, userName: req.user.userName }))
  if (rs.error) {
    res.status(rs.status || 400)
    return res.send({ error: rs.error })
  } 
  socket.updateAllPlayer();
  res.send({})
  next();
}))

app.use(notification)


http.listen(PORT, () => console.log(`Listening on ${PORT}`));

module.exports = http;
